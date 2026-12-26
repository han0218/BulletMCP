import type { Connection } from './types'

const connectionKey = 'bullet.connection'
export function loadConnection(): Connection | null {
  try {
    const value = JSON.parse(localStorage.getItem(connectionKey) || 'null') as Connection | null
    return value?.url ? {url:value.url,token:value.token ?? ''} : {url:window.location.origin,token:''}
  } catch { return {url:window.location.origin,token:''} }
}
export function saveConnection(value: Connection) {
  localStorage.setItem(connectionKey, JSON.stringify({ url: value.url.replace(/\/$/, ''), token: value.token }))
}

export class ApiError extends Error {
  status: number
  current: unknown
  retryAfter?: number
  constructor(status: number, message: string, current?: unknown, retryAfter?: number) {
    super(message)
    this.status = status
    this.current = current
    this.retryAfter = retryAfter
  }
}

function mediaType(response: Response) {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
}

const DEFAULT_RATE_LIMIT_MS = 60_000
const MAX_RATE_LIMIT_MS = 10 * 60_000

function parseRetryAfterMs(response: Response): number | undefined {
  const header = response.headers.get('retry-after')?.trim()
  if (!header) return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(1000, Math.ceil(seconds * 1000)))
  }
  const timestamp = Date.parse(header)
  if (Number.isFinite(timestamp)) {
    const delta = timestamp - Date.now()
    if (delta > 0) return Math.min(MAX_RATE_LIMIT_MS, Math.max(1000, Math.ceil(delta)))
  }
  return undefined
}

function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '')
  }
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

export type SseChangeMeta = {
  origin?: string
  serverSupportsOrigin?: boolean
}

export class Api {
  connection: Connection
  readonly clientId = generateClientId()
  private serverSupportsOrigin = false
  private rateLimitedUntil = 0
  private rateLimitTimer: number | undefined
  private rateLimitListeners = new Set<() => void>()
  constructor(connection: Connection) { this.connection = connection }
  get supportsOrigin(): boolean {
    return this.serverSupportsOrigin
  }
  getRateLimitRemainingMs(now = Date.now()): number {
    return Math.max(0, this.rateLimitedUntil - now)
  }
  isRateLimited(now = Date.now()): boolean {
    return this.getRateLimitRemainingMs(now) > 0
  }
  onRateLimitEnd(listener: () => void): () => void {
    this.rateLimitListeners.add(listener)
    if (this.isRateLimited() && this.rateLimitTimer === undefined) {
      this.scheduleRateLimitNotify()
    }
    return () => {
      this.rateLimitListeners.delete(listener)
      if (this.rateLimitListeners.size === 0 && this.rateLimitTimer !== undefined) {
        window.clearTimeout(this.rateLimitTimer)
        this.rateLimitTimer = undefined
      }
    }
  }
  private scheduleRateLimitNotify() {
    if (this.rateLimitTimer !== undefined) {
      window.clearTimeout(this.rateLimitTimer)
      this.rateLimitTimer = undefined
    }
    const remaining = this.getRateLimitRemainingMs()
    if (remaining <= 0) return
    this.rateLimitTimer = window.setTimeout(() => {
      this.rateLimitTimer = undefined
      if (this.isRateLimited()) {
        this.scheduleRateLimitNotify()
        return
      }
      for (const listener of [...this.rateLimitListeners]) {
        listener()
      }
    }, remaining)
  }
  private noteRateLimit(retryAfterMs: number) {
    const bounded = Math.min(MAX_RATE_LIMIT_MS, Math.max(1000, Math.ceil(retryAfterMs)))
    const until = Date.now() + bounded
    if (until > this.rateLimitedUntil) {
      this.rateLimitedUntil = until
      this.scheduleRateLimitNotify()
    }
  }
  async request<T>(path: string, method = 'GET', body?: unknown, options?: { keepalive?: boolean }): Promise<T> {
    const fallback = typeof AbortSignal.timeout === 'function' ? undefined : new AbortController()
    const timer = fallback && window.setTimeout(() => fallback.abort(), 15000)
    const signal = fallback?.signal ?? AbortSignal.timeout(15000)
    try {
      const isWrite = method !== 'GET' && method !== 'HEAD'
      const response = await fetch(`${this.connection.url.replace(/\/$/, '')}${path}`, {
        method, signal,
        headers: {
          ...(this.connection.token ? {Authorization: `Bearer ${this.connection.token}`} : {}),
          ...(isWrite && this.serverSupportsOrigin ? { 'X-Client-Id': this.clientId } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(options?.keepalive ? { keepalive: true } : {}),
      })
      if (response.ok && (response.status === 204 || response.status === 205 || method === 'HEAD')) return undefined as T
      const type = mediaType(response)
      let data: unknown
      if (type === 'application/json' || type?.endsWith('+json')) {
        try { data = await response.json() }
        catch (error) {
          if (signal.aborted) throw error
          if (response.ok) throw new ApiError(response.status, 'Server returned invalid JSON')
        }
      } else {
        void response.body?.cancel().catch(() => {})
        if (response.ok) throw new ApiError(response.status, 'Server returned an unexpected response')
      }
      if (!response.ok) {
        const details = data as {error?: unknown, current?: unknown} | undefined | null
        const retryAfterMs = parseRetryAfterMs(response)
        if (response.status === 429) {
          this.noteRateLimit(retryAfterMs ?? DEFAULT_RATE_LIMIT_MS)
        }
        const retryAfter = retryAfterMs !== undefined
          ? Math.ceil(retryAfterMs / 1000)
          : (response.status === 429 ? Math.ceil(DEFAULT_RATE_LIMIT_MS / 1000) : undefined)
        throw new ApiError(
          response.status,
          typeof details?.error === 'string' ? details.error : `Request failed (HTTP ${response.status})`,
          details?.current,
          retryAfter,
        )
      }
      return data as T
    } catch (error) {
      if (signal.aborted) throw new Error('Request timed out. Check the connection and try again.')
      if (error instanceof TypeError) throw new Error('Unable to reach the server. Check the connection and try again.')
      throw error
    } finally {
      window.clearTimeout(timer)
    }
  }

  subscribe(onChange: (resource?: string, meta?: SseChangeMeta) => void, onStatus: (connected: boolean) => void, onAuthError: () => void): () => void {
    const api = this
    const {url,token} = this.connection
    let stopped = false
    let online = navigator.onLine
    let inFlight: AbortController | undefined
    let timer: number | undefined
    let lastByte: number | undefined
    let retryDelay = 1000
    let hasConnectedOnce = false
    let hadConnectFailure = false
    const clearRetry = () => { window.clearTimeout(timer); timer = undefined }
    const scheduleConnect = (delayMs: number) => {
      clearRetry()
      if (stopped || !online) return
      timer = window.setTimeout(() => { timer = undefined; void connect() }, Math.max(0, delayMs))
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      clearRetry()
      inFlight?.abort()
      window.removeEventListener('offline', pause)
      window.removeEventListener('online', resume)
      document.removeEventListener('visibilitychange', visible)
      onStatus(false)
    }
    const pause = () => {
      online = false
      clearRetry()
      inFlight?.abort()
      onStatus(false)
    }
    const resume = () => {
      online = navigator.onLine
      if (!online) return
      clearRetry()
      if (lastByte !== undefined && Date.now() - lastByte >= 45000) inFlight?.abort()
      const waitMs = api.getRateLimitRemainingMs()
      if (waitMs > 0) {
        if (!inFlight) scheduleConnect(waitMs)
        return
      }
      void connect()
    }
    const visible = () => { if (document.visibilityState === 'visible') resume() }

    async function connect() {
      if (stopped || !online || inFlight) return
      const preWaitMs = api.getRateLimitRemainingMs()
      if (preWaitMs > 0) {
        scheduleConnect(preWaitMs)
        return
      }
      const attempt = new AbortController()
      inFlight = attempt
      const timeout = window.setTimeout(() => attempt.abort(), 8000)
      let idleTimer: number | undefined
      const noteActivity = () => {
        lastByte = Date.now()
        window.clearTimeout(idleTimer)
        // The server sends a heartbeat every 15 seconds.
        idleTimer = window.setTimeout(() => attempt.abort(), 45000)
      }
      let openedAt: number | undefined
      let cancelRead: (() => void) | undefined
      let rateLimitDelayMs: number | undefined
      try {
        const response = await fetch(`${url.replace(/\/$/, '')}/api/events?transport=fetch`, {
          headers: token ? {Authorization: `Bearer ${token}`} : {},
          signal: attempt.signal,
        })
        window.clearTimeout(timeout)
        if (attempt.signal.aborted) {
          void response.body?.cancel().catch(() => {})
          return
        }
        if (response.status === 401 || response.status === 403) {
          stop()
          onAuthError()
          return
        }
        if (response.status === 429) {
          const retryMs = parseRetryAfterMs(response) ?? DEFAULT_RATE_LIMIT_MS
          api.noteRateLimit(retryMs)
          rateLimitDelayMs = retryMs
          hadConnectFailure = true
          void response.body?.cancel().catch(() => {})
          return
        }
        const type = mediaType(response)
        // The fetch transport on this server uses text/plain for the SSE frames.
        if (!response.ok || !response.body || (type !== 'text/event-stream' && type !== 'text/plain')) {
          hadConnectFailure = true
          void response.body?.cancel().catch(() => {})
          return
        }
        const reader = response.body.getReader()
        cancelRead = () => { void reader.cancel().catch(() => {}) }
        attempt.signal.addEventListener('abort', cancelRead, {once:true})
        openedAt = Date.now()
        const shouldResync = hasConnectedOnce || hadConnectFailure
        hasConnectedOnce = true
        hadConnectFailure = false
        noteActivity()
        onStatus(true)
        if (shouldResync) onChange()
        const decoder = new TextDecoder()
        let buffer = ''
        let serverSupportsOrigin = false
        while (!attempt.signal.aborted) {
          const chunk = await reader.read()
          if (chunk.done || attempt.signal.aborted) break
          noteActivity()
          buffer = (buffer + decoder.decode(chunk.value, {stream:true})).replace(/\r\n/g, '\n')
          let end = buffer.indexOf('\n\n')
          while (end !== -1) {
            const event = buffer.slice(0, end).split('\n')
            buffer = buffer.slice(end + 2)
            if (event.some(line => line.trim() === 'event: ready')) {
              const payload = event.find(line => line.startsWith('data:'))?.slice(5)
              try {
                if (payload && JSON.parse(payload)?.origin === true) {
                  serverSupportsOrigin = true
                  api.serverSupportsOrigin = true
                }
              } catch { /* Ignore malformed ready payload. */ }
            } else if (event.some(line => line.trim() === 'event: change')) {
              const payload = event.find(line => line.startsWith('data:'))?.slice(5)
              let resource: unknown
              let origin: string | undefined
              try {
                if (payload) {
                  const parsed = JSON.parse(payload) as { resource?: unknown; origin?: unknown }
                  resource = parsed?.resource
                  if (typeof parsed?.origin === 'string' && parsed.origin) origin = parsed.origin
                }
              } catch { /* Refresh when the event has no usable resource. */ }
              const resStr = typeof resource === 'string' ? resource : undefined
              if (serverSupportsOrigin || origin !== undefined) {
                onChange(resStr, { origin, serverSupportsOrigin })
              } else {
                onChange(resStr)
              }
            }
            end = buffer.indexOf('\n\n')
          }
          if (buffer.length > 65536) break
        }
      } catch {
        // Failed requests and stream reads use the same retry schedule.
        if (openedAt === undefined && !stopped) hadConnectFailure = true
      } finally {
        window.clearTimeout(timeout)
        window.clearTimeout(idleTimer)
        lastByte = undefined
        if (cancelRead) {
          attempt.signal.removeEventListener('abort', cancelRead)
          cancelRead()
        }
        inFlight = undefined
        if (!stopped && online) {
          onStatus(false)
          if (openedAt !== undefined && Date.now() - openedAt >= 30000) retryDelay = 1000
          const backoffDelay = Math.min(30000, retryDelay + Math.random() * retryDelay * 0.2)
          retryDelay = Math.min(30000, retryDelay * 2)
          const delay = Math.max(backoffDelay, rateLimitDelayMs ?? 0, api.getRateLimitRemainingMs())
          scheduleConnect(delay)
        }
      }
    }

    window.addEventListener('offline', pause)
    window.addEventListener('online', resume)
    document.addEventListener('visibilitychange', visible)
    void connect()
    return stop
  }
}
