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
  constructor(status: number, message: string, current?: unknown) { super(message); this.status = status; this.current = current }
}

function mediaType(response: Response) {
  return response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
}

export class Api {
  connection: Connection
  constructor(connection: Connection) { this.connection = connection }
  async request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const fallback = typeof AbortSignal.timeout === 'function' ? undefined : new AbortController()
    const timer = fallback && window.setTimeout(() => fallback.abort(), 15000)
    const signal = fallback?.signal ?? AbortSignal.timeout(15000)
    try {
      const response = await fetch(`${this.connection.url.replace(/\/$/, '')}${path}`, {
        method, signal,
        headers: { ...(this.connection.token ? {Authorization: `Bearer ${this.connection.token}`} : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
        throw new ApiError(response.status, typeof details?.error === 'string' ? details.error : `Request failed (HTTP ${response.status})`, details?.current)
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

  subscribe(onChange: (resource?: string) => void, onStatus: (connected: boolean) => void, onAuthError: () => void): () => void {
    const {url,token} = this.connection
    let stopped = false
    let online = navigator.onLine
    let inFlight: AbortController | undefined
    let timer: number | undefined
    let lastByte: number | undefined
    let retryDelay = 1000
    const clearRetry = () => { window.clearTimeout(timer); timer = undefined }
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
      void connect()
    }
    const visible = () => { if (document.visibilityState === 'visible') resume() }

    async function connect() {
      if (stopped || !online || inFlight) return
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
        const type = mediaType(response)
        // The fetch transport on this server uses text/plain for the SSE frames.
        if (!response.ok || !response.body || (type !== 'text/event-stream' && type !== 'text/plain')) {
          void response.body?.cancel().catch(() => {})
          return
        }
        const reader = response.body.getReader()
        cancelRead = () => { void reader.cancel().catch(() => {}) }
        attempt.signal.addEventListener('abort', cancelRead, {once:true})
        openedAt = Date.now()
        noteActivity()
        onStatus(true)
        onChange()
        const decoder = new TextDecoder()
        let buffer = ''
        while (!attempt.signal.aborted) {
          const chunk = await reader.read()
          if (chunk.done || attempt.signal.aborted) break
          noteActivity()
          buffer = (buffer + decoder.decode(chunk.value, {stream:true})).replace(/\r\n/g, '\n')
          let end = buffer.indexOf('\n\n')
          while (end !== -1) {
            const event = buffer.slice(0, end).split('\n')
            buffer = buffer.slice(end + 2)
            if (event.some(line => line.trim() === 'event: change')) {
              const payload = event.find(line => line.startsWith('data:'))?.slice(5)
              let resource: unknown
              try { if (payload) resource = JSON.parse(payload)?.resource } catch { /* Refresh when the event has no usable resource. */ }
              onChange(typeof resource === 'string' ? resource : undefined)
            }
            end = buffer.indexOf('\n\n')
          }
          if (buffer.length > 65536) break
        }
      } catch {
        // Failed requests and stream reads use the same retry schedule.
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
          const delay = Math.min(30000, retryDelay + Math.random() * retryDelay * 0.2)
          retryDelay = Math.min(30000, retryDelay * 2)
          timer = window.setTimeout(() => { timer = undefined; void connect() }, delay)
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
