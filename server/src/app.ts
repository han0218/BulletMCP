import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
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
import { Releases, type WriteStreamFactory } from './releases.ts'
import { scopeKeys, today, type Scope } from './time.ts'

type Env = { Bindings: HttpBindings }
type Surface = 'api' | 'mcp' | 'release'
type AppConfig = {
  token: string
  userId: string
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
}
type IpWindow = { expires: number, requests: number, failures: Record<Surface, number> }

const windowMs = 60_000
const requestsPerWindow = 180
const failuresPerWindow = 10
const maxTrackedIps = 10_000
const maxEventStreams = 15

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

  let stopping = false
  const activeStreams = new Set<() => void>()
  const listeners = new Set<(resource: string) => void>()
  const notify = (resource: string) => {
    for (const listener of listeners) listener(resource)
  }
  const closeEventStreams = () => {
    stopping = true
    for (const close of activeStreams) close()
  }

  app.use('*', secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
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
    allowHeaders: ['Authorization', 'Content-Type'],
    exposeHeaders: ['X-APK-SHA256'],
  })
  // Known paths handle their preflights separately so unknown OPTIONS still return 404.
  app.use('/api/*', (c, next) => c.req.method === 'OPTIONS' ? next() : apiCors(c, next))
  const limitBody = bodyLimit({ maxSize: 1024 * 1024, onError: c => c.json({ error: 'Request body too large' }, 413) })
  const ipWindows = new Map<string, IpWindow>()
  let nextSweep = 0

  function protect(surface: Surface, token?: string): MiddlewareHandler<Env> {
    const expected = token ? digest(`Bearer ${token}`) : undefined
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
      const authorization = c.req.header('Authorization') ?? ''
      if (!(surface === 'api' && config.apiAuthDisabled) && (!expected || !timingSafeEqual(digest(authorization), expected))) {
        window.failures[surface]++
        return c.json({ error: 'Unauthorized' }, 401)
      }
      window.failures[surface] = 0
      await next()
    }
  }

  const protectApi = protect('api', config.token)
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
  app.all('/mcp', protect('mcp', config.mcpToken), limitBody, async c => {
    if (c.req.method === 'GET' && (stopping || activeStreams.size >= maxEventStreams)) return streamUnavailable(c)
    const server = createMcpServer(db, user, config.timeZone ?? 'Asia/Shanghai', config.mcpReadOnly ?? true, notify)
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    const response = await transport.handleRequest(c.req.raw)
    if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) return response
    if (stopping || activeStreams.size >= maxEventStreams) {
      await server.close()
      return streamUnavailable(c)
    }
    const reader = response.body.getReader()
    const close = () => {
      if (activeStreams.delete(close)) void server.close().catch(console.error)
    }
    activeStreams.add(close)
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
    const type = c.req.query('transport') === 'fetch' ? 'text/plain; charset=utf-8' : 'text/event-stream'
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }
    if (c.req.method === 'HEAD') return c.newResponse(null, 200, headers)
    if (stopping || activeStreams.size >= maxEventStreams) return streamUnavailable(c)
    const encoder = new TextEncoder()
    const pending = new Set<string>()
    let controller: ReadableStreamDefaultController<Uint8Array>
    const signal = c.req.raw.signal
    const write = (frame: string) => controller.enqueue(encoder.encode(frame))
    const flush = () => {
      for (const resource of pending) {
        if ((controller.desiredSize ?? 0) <= 0) break
        pending.delete(resource)
        write(`event: change\ndata: ${JSON.stringify({ resource })}\n\n`)
      }
    }
    const send = (resource: string) => { pending.add(resource); flush() }
    const heartbeat = setInterval(() => {
      if ((controller.desiredSize ?? 0) > 0) write(': heartbeat\n\n')
    }, 15_000)
    const cleanup = () => {
      activeStreams.delete(close)
      listeners.delete(send)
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
        write('event: ready\ndata: {}\n\n')
      },
      pull: flush,
      cancel: cleanup,
    }, { highWaterMark: 2 })
    listeners.add(send)
    activeStreams.add(close)
    signal.addEventListener('abort', close, { once: true })
    if (signal.aborted) close()
    return c.newResponse(body, 200, headers)
  })

  api('GET', '/api/context', c => c.json({ today: today(config.timeZone), time_zone: config.timeZone ?? 'Asia/Shanghai' }))
  api('GET', '/api/entries', c => {
    const status = c.req.query('status')
    const result = entries.list(user, c.req.query('scope') as Scope, c.req.query('scope_key') ?? '', c.req.query('include_children') === 'true').filter(entry => !status || entry.status === status)
    if (c.req.query('include_subentries') === 'true') {
      return c.json(result.map(entry => ({ ...entry, children: entries.children(user, entry.id) })))
    }
    return c.json(result)
  })
  api('GET', '/api/badges', c => {
    const defaults = scopeKeys(today(config.timeZone))
    const keys = Object.fromEntries(Object.entries(defaults).map(([scope, key]) => [scope, c.req.query(scope) ?? key])) as Record<Scope, string>
    for (const [scope, key] of Object.entries(keys)) entries.validateScope(scope, key)
    return c.json(entries.badges(user, keys))
  })
  api('GET', '/api/entries/:id', c => c.json(entries.getDetail(user, c.req.param('id'))))
  api('POST', '/api/entries', async c => { const item = entries.create(user, await jsonObject(c)); notify('entries'); return c.json(item, 201) })
  api('PATCH', '/api/entries/:id', async c => { const item = entries.update(user, c.req.param('id'), await jsonObject(c)); notify('entries'); return c.json(item) })
  api('DELETE', '/api/entries/:id', c => {
    const cascadeParam = c.req.query('cascade')
    if (cascadeParam !== undefined && cascadeParam !== 'true' && cascadeParam !== 'false') {
      throw new DomainError(400, 'Invalid cascade flag')
    }
    const item = entries.deleteEntry(user, c.req.param('id'), cascadeParam === 'true')
    notify('entries')
    return c.json(item)
  })
  api('POST', '/api/entries/:id/move', async c => {
    const body = await jsonObject(c)
    const { item, changed } = entries.moveEntry(user, c.req.param('id'), body)
    if (changed) notify('entries')
    return c.json(item)
  })
  api('POST', '/api/entries/:id/migrate', async c => {
    const body = await jsonObject(c)
    if (body.reassign !== undefined && typeof body.reassign !== 'boolean') {
      throw new DomainError(400, 'Invalid reassign flag')
    }
    const item = entries.migrate(user, c.req.param('id'), body.scope, body.scope_key, body.reassign ?? false)
    notify('entries')
    return c.json(item, 201)
  })
  api('GET', '/api/focus/:date', c => c.json(focus.get(user, c.req.param('date'))))
  api('PUT', '/api/focus/:date', async c => {
    const body = await jsonObject(c)
    const result = focus.set(user, c.req.param('date'), body.content, body.base_version)
    notify('daily_focus')
    return c.json(result)
  })
  api('GET', '/api/habits', c => c.json(habits.list(user, c.req.query('date'), c.req.query('includePaused') === '1')))
  api('POST', '/api/habits', async c => { const habit = habits.create(user, await jsonObject(c)); notify('habits'); return c.json(habit, 201) })
  api('PATCH', '/api/habits/:id', async c => { const habit = habits.update(user, c.req.param('id'), await jsonObject(c)); notify('habits'); return c.json(habit) })
  api('DELETE', '/api/habits/:id', c => {
    habits.delete(user, c.req.param('id'))
    notify('habits')
    return c.body(null, 204)
  })
  api('PUT', '/api/habits/:id/logs/:date', async c => {
    const body = await jsonObject(c)
    const log = habits.log(user, c.req.param('id'), c.req.param('date'), body.count)
    notify('habit_logs')
    return c.json(log)
  })
  api('GET', '/api/habits/:id/heatmap', c => c.json(habits.heatmap(user, c.req.param('id'), Number(c.req.query('days') ?? 365))))
  api('GET', '/api/app/update', c => {
    const latest = releases.getLatest()
    if (!latest) return c.json({ available: false })
    return c.json({ available: true, ...latest })
  })
  api('GET', '/api/app/update/apk', c => {
    const asset = releases.openApk(c.req.query('sha256'))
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
      })
      return c.json({ available: true, ...published }, 201)
    },
  )
  app.all('/api', c => c.json({ error: 'Not found' }, 404))
  app.all('/api/*', c => c.json({ error: 'Not found' }, 404))
  return Object.assign(app, { closeEventStreams })
}
