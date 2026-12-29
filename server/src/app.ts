import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { HttpBindings } from '@hono/node-server'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { Hono, type Context, type Handler, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { DomainError, Entries } from './entries.ts'
import { Focus } from './focus.ts'
import { Habits } from './habits.ts'
import { createMcpServer } from './mcp/tools.ts'
import { parseReleaseChannel, Releases, type WriteStreamFactory } from './releases.ts'
import { scopeKeys, today, type Scope } from './time.ts'

export type ExtraApiToken = { userId: string, token: string }
type Env = { Bindings: HttpBindings, Variables: { userId: string } }
type Surface = 'api' | 'mcp' | 'release'
type AppConfig = {
  token: string
  userId: string
  extraApiTokens?: ExtraApiToken[]
  extraMcpTokens?: ExtraApiToken[]
  timeZone?: string
  mcpToken?: string
  mcpReadOnly?: boolean
  apiAuthDisabled?: boolean
  corsOrigins?: string[]
  trustProxy?: boolean
  releasesDir?: string
  releaseUploadToken?: string
  maxApkBytes?: number
  releaseWriteStreamFactory?: WriteStreamFactory
  eventStreamHeartbeatMs?: number
  fontsDir?: string
}
type IpWindow = { expires: number, requests: number, failures: Record<Surface, number> }

const EXTRA_USER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const CLIENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
const FONT_ASSET_PATTERN = /^(?:chinese-fonts\.css|LICENSE|files\/[a-z0-9._-]+\.woff2)$/
const MIN_EXTRA_TOKEN_LENGTH = 16
const WHITESPACE_PATTERN = /\s/

function resolveDefaultFontsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(currentDir, '..', 'assets', 'fonts'),
    resolve(currentDir, '..', '..', 'assets', 'fonts'),
    resolve(process.cwd(), 'assets', 'fonts'),
  ]
  return candidates.find(candidate => existsSync(candidate)) ?? candidates[0]
}

function assertNoWhitespace(token: string, label: string) {
  if (WHITESPACE_PATTERN.test(token)) {
    throw new Error(`${label} must not contain whitespace`)
  }
}

export function validatePrimaryTokens(tokens: Array<[string, string | undefined]>) {
  const seen = new Map<string, string>()
  for (const [name, value] of tokens) {
    if (!value) continue
    assertNoWhitespace(value, name)
    const existing = seen.get(value)
    if (existing) {
      throw new Error(`Duplicate token detected between ${existing} and ${name}`)
    }
    seen.set(value, name)
  }
}

export function validateExtraTokens(
  entries: ExtraApiToken[],
  primaryUserId: string,
  primaryToken?: string,
  reservedTokens: string[] = [],
  envName = 'EXTRA_API_TOKENS',
): ExtraApiToken[] {
  const seenUsers = new Set<string>([primaryUserId])
  const seenTokens = new Set<string>()
  if (primaryToken) seenTokens.add(primaryToken)
  for (const reserved of reservedTokens) {
    if (reserved) seenTokens.add(reserved)
  }
  const normalized: ExtraApiToken[] = []
  for (const entry of entries) {
    const rawUserId = entry.userId
    const token = entry.token
    const userId = rawUserId.trim()
    if (userId !== rawUserId) {
      throw new Error(`Invalid ${envName} user_id "${rawUserId}": must not contain whitespace`)
    }
    if (!EXTRA_USER_ID_PATTERN.test(userId)) {
      throw new Error(`Invalid ${envName} user_id "${userId}"`)
    }
    if (userId === primaryUserId) {
      throw new Error(`${envName} user_id "${userId}" conflicts with primary USER_ID`)
    }
    if (seenUsers.has(userId)) {
      throw new Error(`Duplicate ${envName} user_id "${userId}"`)
    }
    assertNoWhitespace(token, `${envName} token for "${userId}"`)
    if (token.length < MIN_EXTRA_TOKEN_LENGTH) {
      throw new Error(`${envName} token for "${userId}" must be at least ${MIN_EXTRA_TOKEN_LENGTH} characters`)
    }
    if (seenTokens.has(token)) {
      throw new Error(`Duplicate token detected in ${envName} for "${userId}"`)
    }
    seenUsers.add(userId)
    seenTokens.add(token)
    normalized.push({ userId, token })
  }
  return normalized
}

export function parseExtraTokens(
  raw: string | undefined,
  primaryUserId: string,
  primaryToken?: string,
  reservedTokens: string[] = [],
  envName = 'EXTRA_API_TOKENS',
): ExtraApiToken[] {
  if (!raw || raw.trim() === '') return []
  const parsed: ExtraApiToken[] = []
  for (const rawPart of raw.split(',')) {
    const part = rawPart.trimStart()
    if (!part.trim()) throw new Error(`Invalid ${envName} entry: empty item`)
    const separator = part.indexOf(':')
    if (separator <= 0 || separator === part.length - 1) {
      throw new Error(`Invalid ${envName} entry: expected user_id:token`)
    }
    parsed.push({
      userId: part.slice(0, separator),
      token: part.slice(separator + 1),
    })
  }
  return validateExtraTokens(parsed, primaryUserId, primaryToken, reservedTokens, envName)
}

export function validateExtraApiTokens(
  entries: ExtraApiToken[],
  primaryUserId: string,
  primaryToken?: string,
  reservedTokens: string[] = [],
): ExtraApiToken[] {
  return validateExtraTokens(entries, primaryUserId, primaryToken, reservedTokens, 'EXTRA_API_TOKENS')
}

export function parseExtraApiTokens(
  raw: string | undefined,
  primaryUserId: string,
  primaryToken?: string,
  reservedTokens: string[] = [],
): ExtraApiToken[] {
  return parseExtraTokens(raw, primaryUserId, primaryToken, reservedTokens, 'EXTRA_API_TOKENS')
}

const windowMs = 60_000
const requestsPerWindow = 600
const failuresPerWindow = 10
const maxTrackedIps = 10_000
const maxEventStreams = 15
const maxEventStreamsPerUser = 5
const defaultEventStreamHeartbeatMs = 15_000
const maxStalledHeartbeats = 3

async function jsonObject(c: Context<Env>): Promise<Record<string, unknown>> {
  let value: unknown
  try {
    value = await c.req.json()
  } catch (error) {
    if (error instanceof SyntaxError) throw new DomainError(400, 'Invalid JSON')
    throw error
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError(400, 'Expected a JSON object')
  return value as Record<string, unknown>
}

const digest = (value: string) => createHash('sha256').update(value).digest()

export function createApp(db: DatabaseSync, config: AppConfig) {
  if (process.env.NODE_ENV === 'production' && config.apiAuthDisabled) {
    throw new Error('API_AUTH_DISABLED=true is forbidden in production')
  }
  if ((!config.token && !config.apiAuthDisabled) || !config.userId) throw new Error('Token and user ID are required')
  const app = new Hono<Env>()
  const entries = new Entries(db, config.timeZone)
  const habits = new Habits(db, config.timeZone)
  const focus = new Focus(db)
  const releases = new Releases(config.releasesDir ?? '/data/releases', config.maxApkBytes, config.releaseWriteStreamFactory)
  const user = config.userId
  validatePrimaryTokens([
    ['API_TOKEN', config.token],
    ['MCP_TOKEN', config.mcpToken],
    ['RELEASE_UPLOAD_TOKEN', config.releaseUploadToken],
  ])
  const extraTokens = validateExtraTokens(
    config.extraApiTokens ?? [],
    user,
    config.token,
    [config.mcpToken ?? '', config.releaseUploadToken ?? ''],
    'EXTRA_API_TOKENS',
  )
  const extraMcpTokens = validateExtraTokens(
    config.extraMcpTokens ?? [],
    user,
    config.mcpToken,
    [config.token, config.releaseUploadToken ?? '', ...extraTokens.map(entry => entry.token)],
    'EXTRA_MCP_TOKENS',
  )

  let stopping = false
  const activeStreams = new Set<() => void>()
  const activeStreamsByUser = new Map<string, Set<() => void>>()
  const listenersByUser = new Map<string, Set<(resource: string, origin?: string) => void>>()
  const canOpenStream = (targetUserId: string) =>
    !stopping
    && activeStreams.size < maxEventStreams
    && (activeStreamsByUser.get(targetUserId)?.size ?? 0) < maxEventStreamsPerUser
  const registerStream = (targetUserId: string, close: () => void) => {
    activeStreams.add(close)
    let userStreams = activeStreamsByUser.get(targetUserId)
    if (!userStreams) {
      userStreams = new Set()
      activeStreamsByUser.set(targetUserId, userStreams)
    }
    userStreams.add(close)
  }
  const unregisterStream = (targetUserId: string, close: () => void) => {
    const removed = activeStreams.delete(close)
    const userStreams = activeStreamsByUser.get(targetUserId)
    if (userStreams) {
      userStreams.delete(close)
      if (userStreams.size === 0) activeStreamsByUser.delete(targetUserId)
    }
    return removed
  }
  // Advisory client-reported echo attribution hint only (never a security identity or credential).
  const readClientId = (c: Context<Env>): string | undefined => {
    const raw = c.req.header('X-Client-Id')?.trim()
    return raw && CLIENT_ID_PATTERN.test(raw) ? raw : undefined
  }
  const notify = (targetUserId: string, resource: string, origin?: string) => {
    const userListeners = listenersByUser.get(targetUserId)
    if (!userListeners) return
    for (const listener of userListeners) listener(resource, origin)
  }
  const closeEventStreams = () => {
    stopping = true
    for (const close of activeStreams) close()
  }

  app.use('/assets/fonts/*', async (c, next) => {
    await next()
    c.res.headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
  })
  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
    xFrameOptions: 'DENY',
    referrerPolicy: 'no-referrer',
  }))
  app.onError((error, c) => {
    if (error instanceof DomainError) return c.json({ error: error.message, current: error.current }, error.status as 400 | 404 | 409 | 413 | 503)
    console.error(error)
    return c.json({ error: 'Internal server error' }, 500)
  })

  const origins = new Set(config.corsOrigins)
  const apiCors = cors({
    origin: origin => origin !== '*' && origin !== 'null' && origins.has(origin) ? origin : undefined,
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Authorization', 'Content-Type', 'X-Client-Id'],
    exposeHeaders: ['X-APK-SHA256'],
  })
  // Known paths handle their preflights separately so unknown OPTIONS still return 404.
  app.use('/api/*', (c, next) => c.req.method === 'OPTIONS' ? next() : apiCors(c, next))
  const limitBody = bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: 'Request body too large' }, 413) })
  const ipWindows = new Map<string, IpWindow>()
  let nextSweep = 0

  function protect(surface: Surface, token?: string, extraAuth: ExtraApiToken[] = []): MiddlewareHandler<Env> {
    const expectedEntries = [
      ...(token ? [{ userId: user, expected: digest(`Bearer ${token}`) }] : []),
      ...extraAuth.map(entry => ({ userId: entry.userId, expected: digest(`Bearer ${entry.token}`) })),
    ]
    return async (c, next) => {
      const forwarded = config.trustProxy ? c.req.header('X-Real-IP') : undefined
      const peer = c.env?.incoming.socket.remoteAddress
      const ip = (forwarded && isIP(forwarded) ? forwarded : peer ?? 'unknown').replace(/^::ffff:/i, '')
      const now = Date.now()
      if (now >= nextSweep) {
        for (const [address, window] of ipWindows) if (window.expires <= now) ipWindows.delete(address)
        nextSweep = now + windowMs
      }
      const throttled = (until: number) => c.json({ error: 'Too many requests' }, 429, {
        'Retry-After': String(Math.max(1, Math.ceil((until - now) / 1000))),
      })
      let window = ipWindows.get(ip)
      if (!window || window.expires <= now) {
        if (!window && ipWindows.size >= maxTrackedIps) return throttled(nextSweep)
        window = { expires: now + windowMs, requests: 0, failures: { api: 0, mcp: 0, release: 0 } }
        ipWindows.set(ip, window)
      }
      if (window.requests >= requestsPerWindow || window.failures[surface] >= failuresPerWindow) return throttled(window.expires)
      window.requests++
      if (surface === 'api' && config.apiAuthDisabled) {
        window.failures[surface] = 0
        c.set('userId', user)
        await next()
        return
      }
      const presented = digest(c.req.header('Authorization') ?? '')
      let matchedUserId: string | undefined
      for (const entry of expectedEntries) {
        if (timingSafeEqual(presented, entry.expected)) {
          matchedUserId = entry.userId
        }
      }
      if (!matchedUserId) {
        window.failures[surface]++
        return c.json({ error: 'Unauthorized' }, 401)
      }
      window.failures[surface] = 0
      c.set('userId', matchedUserId)
      await next()
    }
  }

  const protectApi = protect('api', config.token, extraTokens)
  const protectMcp = protect('mcp', config.mcpToken, extraMcpTokens)
  const preflights = new Set<string>()
  function api<P extends string>(method: string, path: P, handler: Handler<Env, P>) {
    app.on(method, path, protectApi, limitBody, handler)
    if (!preflights.has(path)) {
      app.options(path, apiCors)
      preflights.add(path)
    }
  }

  const streamUnavailable = (c: Context<Env>) => stopping
    ? c.json({ error: 'Server shutting down' }, 503)
    : c.json({ error: 'Too many event streams' }, 429, { 'Retry-After': '15' })

  app.get('/healthz', c => {
    if (stopping) return c.json({ ok: false }, 503)
    db.prepare('SELECT 1').get()
    return c.json({ ok: true })
  })

  const fontsRoot = resolve(config.fontsDir ?? resolveDefaultFontsDir())
  const fontsPrefix = fontsRoot.endsWith(sep) ? fontsRoot : `${fontsRoot}${sep}`
  const fontCorsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Origin, Accept, Range',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  } as const
  app.options('/assets/fonts/*', c => c.newResponse(null, 204, {
    ...fontCorsHeaders,
    'Access-Control-Max-Age': '86400',
  }))
  app.on(['GET', 'HEAD'], '/assets/fonts/*', c => {
    const rel = c.req.path.slice('/assets/fonts/'.length)
    if (!FONT_ASSET_PATTERN.test(rel)) {
      return c.json({ error: 'Not found' }, 404)
    }
    const filePath = resolve(fontsRoot, rel)
    if (!filePath.startsWith(fontsPrefix) || !existsSync(filePath)) {
      return c.json({ error: 'Not found' }, 404)
    }
    const stat = statSync(filePath)
    if (!stat.isFile()) {
      return c.json({ error: 'Not found' }, 404)
    }
    const contentType = rel.endsWith('.woff2')
      ? 'font/woff2'
      : rel.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : 'text/plain; charset=utf-8'
    const headers: Record<string, string> = {
      ...fontCorsHeaders,
      'Content-Type': contentType,
      'Content-Length': String(stat.size),
      'Cache-Control': 'public, max-age=31536000, immutable',
    }
    if (c.req.method === 'HEAD') {
      return c.newResponse(null, 200, headers)
    }
    return c.newResponse(readFileSync(filePath), 200, headers)
  })
  app.all('/mcp', protectMcp, limitBody, async c => {
    const mcpUserId = c.get('userId')
    if (c.req.method === 'GET' && !canOpenStream(mcpUserId)) return streamUnavailable(c)
    const server = createMcpServer(db, mcpUserId, config.timeZone ?? 'Asia/Shanghai', config.mcpReadOnly ?? true, resource => notify(mcpUserId, resource))
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    const response = await transport.handleRequest(c.req.raw)
    if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) return response
    if (!canOpenStream(mcpUserId)) {
      await server.close()
      return streamUnavailable(c)
    }
    const reader = response.body.getReader()
    const close = () => {
      if (unregisterStream(mcpUserId, close)) void server.close().catch(console.error)
    }
    registerStream(mcpUserId, close)
    return new Response(new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) { controller.close(); close() }
          else controller.enqueue(value)
        } catch (error) { close(); controller.error(error) }
      },
      async cancel() { close(); await reader.cancel() },
    }), response)
  })

  api('GET', '/api/events', c => {
    const userId = c.get('userId')
    const type = c.req.query('transport') === 'fetch' ? 'text/plain; charset=utf-8' : 'text/event-stream'
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }
    if (c.req.method === 'HEAD') return c.newResponse(null, 200, headers)
    if (!canOpenStream(userId)) return streamUnavailable(c)
    const encoder = new TextEncoder()
    const pending = new Map<string, string | null>()
    let controller: ReadableStreamDefaultController<Uint8Array>
    const signal = c.req.raw.signal
    const heartbeatMs = Math.max(5, config.eventStreamHeartbeatMs ?? defaultEventStreamHeartbeatMs)
    let stalledHeartbeats = 0
    const write = (frame: string) => {
      try {
        controller.enqueue(encoder.encode(frame))
      } catch {
        close()
      }
    }
    const flush = () => {
      if ((controller.desiredSize ?? 0) > 0) stalledHeartbeats = 0
      for (const [resource, origin] of pending) {
        if ((controller.desiredSize ?? 0) <= 0) break
        pending.delete(resource)
        const payload = origin ? { resource, origin } : { resource }
        write(`event: change\ndata: ${JSON.stringify(payload)}\n\n`)
      }
    }
    const send = (resource: string, origin?: string) => {
      const normalizedOrigin = origin ?? null
      if (!pending.has(resource)) {
        pending.set(resource, normalizedOrigin)
      } else if (pending.get(resource) !== normalizedOrigin) {
        // Coalesced notifications from distinct clients or MCP drop origin so no client suppresses them.
        pending.set(resource, null)
      }
      flush()
    }
    const heartbeat = setInterval(() => {
      if ((controller.desiredSize ?? 0) > 0) {
        stalledHeartbeats = 0
        write(': heartbeat\n\n')
      } else {
        stalledHeartbeats++
        if (stalledHeartbeats >= maxStalledHeartbeats) {
          close()
        }
      }
    }, heartbeatMs)
    const cleanup = () => {
      unregisterStream(userId, close)
      const userListeners = listenersByUser.get(userId)
      if (userListeners) {
        userListeners.delete(send)
        if (userListeners.size === 0) listenersByUser.delete(userId)
      }
      signal.removeEventListener('abort', close)
      clearInterval(heartbeat)
    }
    const close = () => {
      if (!activeStreams.has(close)) return
      cleanup()
      try { controller.close() } catch { /* The request may have already closed the stream. */ }
    }
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        controller = stream
        write(': connected\n\n')
        write('event: ready\ndata: {"origin":true}\n\n')
      },
      pull: () => {
        stalledHeartbeats = 0
        flush()
      },
      cancel: cleanup,
    }, { highWaterMark: 2 })
    let userListeners = listenersByUser.get(userId)
    if (!userListeners) {
      userListeners = new Set()
      listenersByUser.set(userId, userListeners)
    }
    userListeners.add(send)
    registerStream(userId, close)
    signal.addEventListener('abort', close, { once: true })
    if (signal.aborted) close()
    return c.newResponse(body, 200, headers)
  })

  api('GET', '/api/context', c => c.json({
    today: today(config.timeZone),
    time_zone: config.timeZone ?? 'Asia/Shanghai',
    user_id: c.get('userId'),
  }))
  api('GET', '/api/entries', c => {
    const userId = c.get('userId')
    const status = c.req.query('status')
    const result = entries.list(userId, c.req.query('scope') as Scope, c.req.query('scope_key') ?? '', c.req.query('include_children') === 'true').filter(entry => !status || entry.status === status)
    if (c.req.query('include_subentries') === 'true') {
      return c.json(result.map(entry => ({ ...entry, children: entries.children(userId, entry.id) })))
    }
    return c.json(result)
  })
  api('GET', '/api/badges', c => {
    const userId = c.get('userId')
    const defaults = scopeKeys(today(config.timeZone))
    const keys = Object.fromEntries(Object.entries(defaults).map(([scope, key]) => [scope, c.req.query(scope) ?? key])) as Record<Scope, string>
    for (const [scope, key] of Object.entries(keys)) entries.validateScope(scope, key)
    return c.json(entries.badges(userId, keys))
  })
  api('GET', '/api/entries/:id', c => c.json(entries.getDetail(c.get('userId'), c.req.param('id'))))
  api('POST', '/api/entries', async c => {
    const userId = c.get('userId')
    const item = entries.create(userId, await jsonObject(c))
    notify(userId, 'entries', readClientId(c))
    return c.json(item, 201)
  })
  api('PATCH', '/api/entries/:id', async c => {
    const userId = c.get('userId')
    const item = entries.update(userId, c.req.param('id'), await jsonObject(c))
    notify(userId, 'entries', readClientId(c))
    return c.json(item)
  })
  api('DELETE', '/api/entries/:id', c => {
    const userId = c.get('userId')
    const cascadeParam = c.req.query('cascade')
    if (cascadeParam !== undefined && cascadeParam !== 'true' && cascadeParam !== 'false') {
      throw new DomainError(400, 'Invalid cascade flag')
    }
    const item = entries.deleteEntry(userId, c.req.param('id'), cascadeParam === 'true')
    notify(userId, 'entries', readClientId(c))
    return c.json(item)
  })
  api('POST', '/api/entries/:id/move', async c => {
    const userId = c.get('userId')
    const body = await jsonObject(c)
    const { item, changed } = entries.moveEntry(userId, c.req.param('id'), body)
    if (changed) notify(userId, 'entries', readClientId(c))
    return c.json(item)
  })
  api('POST', '/api/entries/:id/migrate', async c => {
    const userId = c.get('userId')
    const body = await jsonObject(c)
    if (body.reassign !== undefined && typeof body.reassign !== 'boolean') {
      throw new DomainError(400, 'Invalid reassign flag')
    }
    const item = entries.migrate(userId, c.req.param('id'), body.scope, body.scope_key, body.reassign ?? false)
    notify(userId, 'entries', readClientId(c))
    return c.json(item, 201)
  })
  api('GET', '/api/focus/:date', c => c.json(focus.get(c.get('userId'), c.req.param('date'))))
  api('PUT', '/api/focus/:date', async c => {
    const userId = c.get('userId')
    const body = await jsonObject(c)
    const result = focus.set(userId, c.req.param('date'), body.content, body.base_version)
    notify(userId, 'daily_focus', readClientId(c))
    return c.json(result)
  })
  api('GET', '/api/habits', c => c.json(habits.list(c.get('userId'), c.req.query('date'), c.req.query('includePaused') === '1')))
  api('POST', '/api/habits', async c => {
    const userId = c.get('userId')
    const habit = habits.create(userId, await jsonObject(c))
    notify(userId, 'habits', readClientId(c))
    return c.json(habit, 201)
  })
  api('PATCH', '/api/habits/:id', async c => {
    const userId = c.get('userId')
    const habit = habits.update(userId, c.req.param('id'), await jsonObject(c))
    notify(userId, 'habits', readClientId(c))
    return c.json(habit)
  })
  api('DELETE', '/api/habits/:id', c => {
    const userId = c.get('userId')
    habits.delete(userId, c.req.param('id'))
    notify(userId, 'habits', readClientId(c))
    return c.body(null, 204)
  })
  api('PUT', '/api/habits/:id/logs/:date', async c => {
    const userId = c.get('userId')
    const body = await jsonObject(c)
    const log = habits.log(userId, c.req.param('id'), c.req.param('date'), body.count)
    notify(userId, 'habit_logs', readClientId(c))
    return c.json(log)
  })
  api('GET', '/api/habits/:id/heatmap', c => c.json(habits.heatmap(c.get('userId'), c.req.param('id'), Number(c.req.query('days') ?? 365))))
  api('GET', '/api/app/update', c => {
    const channel = parseReleaseChannel(c.req.query('channel'))
    const latest = releases.getLatest(channel)
    if (!latest) return c.json({ available: false })
    return c.json({ available: true, ...latest })
  })
  api('GET', '/api/app/update/apk', c => {
    const channel = parseReleaseChannel(c.req.query('channel'))
    const asset = releases.openApk(c.req.query('sha256'), channel)
    if (!asset) return c.json({ error: 'No release available' }, 404)
    return c.newResponse(asset.stream, 200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': String(asset.size),
      'X-APK-SHA256': asset.info.sha256,
      'Content-Disposition': `attachment; filename="bullet-${asset.info.version}.apk"`,
      'Cache-Control': 'no-store',
    })
  })
  const protectRelease = protect('release', config.releaseUploadToken)
  app.post(
    '/api/app/update/publish',
    async (c, next) => {
      if (!config.releaseUploadToken) return c.json({ error: 'Release upload is not configured' }, 503)
      return protectRelease(c, next)
    },
    async c => {
      const published = await releases.publish(c.req.raw.body, {
        version: c.req.header('X-App-Version'),
        versionCode: c.req.header('X-App-Version-Code'),
        notes: c.req.header('X-App-Notes'),
        notesEncoding: c.req.header('X-App-Notes-Encoding'),
        contentLength: c.req.header('Content-Length'),
        channel: c.req.header('X-App-Channel'),
      })
      return c.json({ available: true, ...published }, 201)
    },
  )
  app.all('/api', c => c.json({ error: 'Not found' }, 404))
  app.all('/api/*', c => c.json({ error: 'Not found' }, 404))
  return Object.assign(app, { closeEventStreams })
}
