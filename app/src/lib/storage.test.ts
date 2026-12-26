import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Api, ApiError, loadConnection, saveConnection } from './storage'

beforeEach(() => {
  const data = new Map<string,string>()
  vi.stubGlobal('localStorage', { getItem: (key:string) => data.get(key) ?? null, setItem: (key:string,value:string) => data.set(key,value) })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), {status, headers:{'content-type':'application/json'}})
describe('server connection', () => {
  it('defaults to the current origin without a token', async () => {
    expect(loadConnection()).toEqual({url:window.location.origin,token:''})
    const fetchMock = vi.fn().mockResolvedValue(json({}))
    vi.stubGlobal('fetch',fetchMock)
    await new Api(loadConnection()!).request('/api/context')
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined()
  })
  it('stores connection details and sends a bearer token', async () => {
    saveConnection({url:'http://localhost:3000/',token:'secret'})
    expect(loadConnection()).toEqual({url:'http://localhost:3000',token:'secret'})
    const fetchMock = vi.fn().mockResolvedValue(json({ok:true}))
    vi.stubGlobal('fetch',fetchMock)
    expect(await new Api(loadConnection()!).request('/api/test','POST',{title:'x'})).toEqual({ok:true})
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer secret')
  })
  it('exposes the latest entry when a body edit conflicts', async () => {
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(json({error:'Conflict',current:{version:2}},409)))
    try { await new Api({url:'http://localhost',token:'x'}).request('/api/entries/1','PATCH',{content_md:'x',base_version:1}); throw new Error('Expected conflict') }
    catch (error) { expect(error).toBeInstanceOf(ApiError); expect((error as ApiError).status).toBe(409); expect((error as ApiError).current).toEqual({version:2}) }
  })
  it.each([502,504])('reports a proxy HTTP %s without parsing the HTML as JSON', async code => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>proxy error</html>', {status:code,headers:{'content-type':'text/html'}})))
    await expect(new Api(loadConnection()!).request('/api/context')).rejects.toMatchObject({status:code,message:`Request failed (HTTP ${code})`})
  })
  it('reports a timeout while reading a JSON body', async () => {
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok:true, status:200, headers:new Headers({'content-type':'application/problem+json'}),
      json: () => new Promise((_,reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once:true})),
    }))
    const request = new Api(loadConnection()!).request('/api/context')
    const result = expect(request).rejects.toThrow('Request timed out')
    await Promise.resolve()
    controller.abort()
    await result
    expect(timeout).toHaveBeenCalledWith(15000)
  })
  it('receives change events from an authenticated stream without firing an initial resync', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: change\r'))
        controller.enqueue(encoder.encode('\ndata: {"resource":"habit_logs"}\r\n\r'))
        controller.enqueue(encoder.encode('\n'))
      },
    })
    const fetchMock = vi.fn().mockResolvedValue(new Response(stream,{headers:{'content-type':'text/plain; charset=utf-8'}}))
    vi.stubGlobal('fetch',fetchMock)
    const change = vi.fn(), status = vi.fn()
    const stop = new Api({url:'http://localhost',token:'secret'}).subscribe(change,status,vi.fn())
    try {
      await vi.waitFor(() => expect(change).toHaveBeenCalledTimes(1))
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer secret')
      expect(status).toHaveBeenCalledWith(true)
      expect(change).toHaveBeenLastCalledWith('habit_logs')
    } finally { stop() }
  })
  it('fires undefined resync only on SSE reconnect, not on first connect', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    let firstController!: ReadableStreamDefaultController<Uint8Array>
    let calls = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      calls++
      if (calls === 1) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { firstController = controller },
        }), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      }
      return new Response(new ReadableStream<Uint8Array>({}), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const change = vi.fn(), status = vi.fn()
    const stop = new Api({ url: 'http://localhost', token: 'secret' }).subscribe(change, status, vi.fn())
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(status).toHaveBeenCalledWith(true)
      expect(change).not.toHaveBeenCalled()

      // Drop first stream -> reconnect triggers undefined resync once
      firstController.close()
      await vi.advanceTimersByTimeAsync(1000)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(change).toHaveBeenCalledTimes(1)
      expect(change).toHaveBeenCalledWith()
    } finally { stop() }
  })
  it('tracks Retry-After cooldown on 429 and delays SSE reconnects until cooldown expires', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '45' },
      }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({}), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new Api({ url: 'http://localhost', token: 'secret' })
    const stop = api.subscribe(vi.fn(), vi.fn(), vi.fn())
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(api.isRateLimited()).toBe(true)
      expect(api.getRateLimitRemainingMs()).toBeGreaterThanOrEqual(44_000)

      // Foreground/online events during cooldown must NOT fire an immediate SSE reconnect
      await vi.advanceTimersByTimeAsync(20_000)
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(24_900)
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Once the full 45s Retry-After window expires, SSE reconnects cleanly and triggers resync because initial connect failed
      await vi.advanceTimersByTimeAsync(200)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(api.isRateLimited()).toBe(false)
    } finally { stop() }
  })
  it('fires undefined resync when first SSE connection succeeds after an initial 429 delay, and caps huge Retry-After values', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '99999999' },
      }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({}), {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      }))
    vi.stubGlobal('fetch', fetchMock)
    const api = new Api({ url: 'http://localhost', token: 'secret' })
    const onEnd = vi.fn()
    const off = api.onRateLimitEnd(onEnd)
    const change = vi.fn()
    const stop = api.subscribe(change, vi.fn(), vi.fn())
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // Capped at 10 minutes (600_000ms), never years
      expect(api.getRateLimitRemainingMs()).toBeLessThanOrEqual(600_000)
      expect(api.getRateLimitRemainingMs()).toBeGreaterThanOrEqual(599_000)

      await vi.advanceTimersByTimeAsync(600_100)
      expect(onEnd).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(change).toHaveBeenCalledTimes(1)
      expect(change).toHaveBeenCalledWith()
    } finally {
      off()
      stop()
    }
  })
  it('omits X-Client-Id on writes until SSE ready negotiates origin support for CORS compatibility with older servers', async () => {
    const encoder = new TextEncoder()
    let streamController!: ReadableStreamDefaultController<Uint8Array>
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/api/events')) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { streamController = controller },
        }), { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      }
      return json({ ok: true })
    })
    vi.stubGlobal('fetch', fetchMock)
    const api = new Api({ url: 'http://localhost', token: 'secret' })

    // Before SSE ready negotiation: write request MUST NOT attach X-Client-Id
    await api.request('/api/entries', 'POST', { title: 'before' })
    expect(api.supportsOrigin).toBe(false)
    expect(fetchMock.mock.calls[0][1].headers['X-Client-Id']).toBeUndefined()

    const stop = api.subscribe(vi.fn(), vi.fn(), vi.fn())
    try {
      await vi.waitFor(() => expect(streamController).toBeDefined())
      // Legacy ready frame without origin:true keeps X-Client-Id omitted
      streamController.enqueue(encoder.encode('event: ready\ndata: {}\n\n'))
      await Promise.resolve()
      await api.request('/api/entries', 'POST', { title: 'legacy' })
      expect(api.supportsOrigin).toBe(false)
      expect(fetchMock.mock.calls.at(-1)![1].headers['X-Client-Id']).toBeUndefined()

      // Negotiated origin:true enables X-Client-Id on subsequent writes (still omitted on GET)
      streamController.enqueue(encoder.encode('event: ready\ndata: {"origin":true}\n\n'))
      await vi.waitFor(() => expect(api.supportsOrigin).toBe(true))
      await api.request('/api/entries', 'POST', { title: 'negotiated' })
      expect(fetchMock.mock.calls.at(-1)![1].headers['X-Client-Id']).toBe(api.clientId)
      await api.request('/api/context', 'GET')
      expect(fetchMock.mock.calls.at(-1)![1].headers['X-Client-Id']).toBeUndefined()
    } finally { stop() }
  })
  it.each([401,403])('stops reconnecting after %s even on foreground and online events', async code => {
    vi.useFakeTimers()
    vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
    const auth = vi.fn()
    const fetchMock = vi.fn().mockResolvedValue(json({error:'denied'},code))
    vi.stubGlobal('fetch',fetchMock)
    const stop = new Api(loadConnection()!).subscribe(vi.fn(),vi.fn(),auth)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(auth).toHaveBeenCalledTimes(1)
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(120000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally { stop() }
  })
  it('backs off network and 5xx failures with jitter and a 30s cap', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math,'random').mockReturnValue(0.5)
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockImplementation(async () => json({},503))
    vi.stubGlobal('fetch',fetchMock)
    const stop = new Api(loadConnection()!).subscribe(vi.fn(),vi.fn(),vi.fn())
    try {
      await vi.advanceTimersByTimeAsync(0)
      for (const [index, delay] of [1100,2200,4400,8800,17600,30000,30000].entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(fetchMock).toHaveBeenCalledTimes(index + 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(fetchMock).toHaveBeenCalledTimes(index + 2)
      }
    } finally { stop() }
  })
  it('waits offline, aborts an active stream on disconnect and resumes one connection in the foreground', async () => {
    vi.useFakeTimers()
    const online = vi.spyOn(navigator,'onLine','get').mockReturnValue(false)
    vi.spyOn(document,'visibilityState','get').mockReturnValue('visible')
    const cancel = vi.fn()
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(new ReadableStream({cancel}),{headers:{'content-type':'text/event-stream'}}))
    vi.stubGlobal('fetch',fetchMock)
    const stop = new Api(loadConnection()!).subscribe(vi.fn(),vi.fn(),vi.fn())
    try {
      await vi.advanceTimersByTimeAsync(30000)
      expect(fetchMock).not.toHaveBeenCalled()
      online.mockReturnValue(true)
      window.dispatchEvent(new Event('online'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      online.mockReturnValue(false)
      window.dispatchEvent(new Event('offline'))
      await vi.advanceTimersByTimeAsync(30000)
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      online.mockReturnValue(true)
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally { stop() }
  })
})
