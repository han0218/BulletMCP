import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

test('security headers, API 404s and malformed or oversized JSON responses', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const app = createApp(db, { token: 'api', mcpToken: 'mcp', userId: 'u' })
  app.get('*', c => c.html('<html>SPA</html>'))
  const health = await app.request('/healthz')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true })
  const spa = await app.request('/journal')
  assert.equal(spa.status, 200)
  assert.equal(spa.headers.get('x-frame-options'), 'DENY')
  assert.equal(spa.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(spa.headers.get('referrer-policy'), 'no-referrer')
  assert.match(spa.headers.get('content-security-policy') ?? '', /script-src 'self';.*frame-ancestors 'none'/)
  for (const method of ['GET', 'POST', 'OPTIONS']) {
    const missing = await app.request('/api/missing', { method })
    assert.equal(missing.status, 404)
    assert.deepEqual(await missing.json(), { error: 'Not found' })
  }
  assert.equal((await app.request('/api')).status, 404)
  const headers = { authorization: 'Bearer api', 'content-type': 'application/json' }
  for (const body of ['{', '', 'null', '[]', 'false']) {
    const response = await app.request('/api/entries', { method: 'POST', headers, body })
    assert.equal(response.status, 400)
    assert.equal(typeof (await response.json() as { error: unknown }).error, 'string')
  }
  const mcpHeaders = { ...headers, authorization: 'Bearer mcp', accept: 'application/json, text/event-stream' }
  const malformedMcp = await app.request('/mcp', { method: 'POST', headers: mcpHeaders, body: '{' })
  assert.equal(malformedMcp.status, 400)
  assert.equal((await malformedMcp.json() as { error: { code: number } }).error.code, -32700)
  const oversized = ' '.repeat(1024 * 1024 + 1)
  const fixed = await app.request('/mcp', {
    method: 'POST', headers: { ...mcpHeaders, 'content-length': String(oversized.length) }, body: oversized,
  })
  assert.equal(fixed.status, 413)
  const streamed = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(512 * 1024))
      controller.enqueue(new Uint8Array(512 * 1024 + 1))
      controller.close()
    },
  })
  const chunked = await app.request('/api/entries', {
    method: 'POST', headers, body: streamed, duplex: 'half',
  } as RequestInit)
  assert.equal(chunked.status, 413)
  assert.deepEqual(await chunked.json(), { error: 'Request body too large' })
})

test('rate limiting tracks IPs, repeated authentication failures and request volume', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const app = createApp(db, { token: 'api', mcpToken: 'mcp', userId: 'u' })
  for (let i = 0; i < 10; i++) {
    assert.equal((await app.request('/api/context', {
      headers: { 'X-Real-IP': `192.0.2.${i + 1}`, 'X-Forwarded-For': `192.0.2.${i + 1}` },
    })).status, 401)
  }
  const blocked = await app.request('/api/context', { headers: { authorization: 'Bearer api' } })
  assert.equal(blocked.status, 429)
  assert.ok(Number(blocked.headers.get('retry-after')) > 0)
  assert.equal((await app.request('/mcp', { method: 'POST' })).status, 401)
  assert.equal((await app.request('/healthz')).status, 200)
  const proxied = createApp(db, { token: 'api', userId: 'u', trustProxy: true })
  const auth = { authorization: 'Bearer api', 'X-Real-IP': '192.0.2.1' }
  for (let i = 0; i < 600; i++) {
    assert.equal((await proxied.request('/api/context', { headers: auth })).status, 200)
  }
  assert.equal((await proxied.request('/api/context', { headers: auth })).status, 429)
  assert.equal((await proxied.request('/api/context', { headers: { ...auth, 'X-Real-IP': '192.0.2.2' } })).status, 200)
})

test('closes backpressured zombie SSE streams after 3 consecutive stalled heartbeats while keeping active readers open', async t => {
  const db = openDatabase(':memory:')
  const app = createApp(db, {
    token: 'api-zombie-test-token',
    userId: 'u',
    eventStreamHeartbeatMs: 25,
  })
  t.after(() => { app.closeEventStreams(); db.close() })
  const headers = { authorization: 'Bearer api-zombie-test-token' }

  // Open 1 active stream that drains frames + 4 stalled zombie streams that never read (filling all 5 per-user slots)
  const activeRes = await app.request('/api/events', { headers })
  assert.equal(activeRes.status, 200)
  const activeReader = activeRes.body!.getReader()
  let activeClosed = false
  const drainActive = (async () => {
    try {
      while (true) {
        const chunk = await activeReader.read()
        if (chunk.done) { activeClosed = true; break }
      }
    } catch {
      activeClosed = true
    }
  })()

  const zombieStreams: ReadableStream<Uint8Array>[] = []
  for (let i = 0; i < 4; i++) {
    const res = await app.request('/api/events', { headers })
    assert.equal(res.status, 200)
    zombieStreams.push(res.body!)
  }
  // 6th stream is immediately rejected with 429 Too many event streams
  const rejected = await app.request('/api/events', { headers })
  assert.equal(rejected.status, 429)
  assert.deepEqual(await rejected.json(), { error: 'Too many event streams' })

  // Wait for >= 3 stalled heartbeat ticks (~130ms > 3 * 25ms) so zombie slots are reclaimed
  await new Promise(resolve => setTimeout(resolve, 160))

  // Active reader must still be alive, while zombie slots are freed so 4 new streams can open immediately
  assert.equal(activeClosed, false)
  const replacements: ReadableStream<Uint8Array>[] = []
  for (let i = 0; i < 4; i++) {
    const res = await app.request('/api/events', { headers })
    assert.equal(res.status, 200)
    replacements.push(res.body!)
  }
  assert.equal((await app.request('/api/events', { headers })).status, 429)

  // Clean up
  await activeReader.cancel()
  await drainActive
  await Promise.all([...zombieStreams, ...replacements].map(stream => stream.cancel().catch(() => {})))
})

test('event stream slots are bounded per user and globally, and released on disconnect and shutdown', async t => {
  const db = openDatabase(':memory:')
  const aliceToken = 'alice-api-token-123456'
  const bobToken = 'bob-api-token-98765432'
  const app = createApp(db, {
    token: 'api-primary-token-001',
    userId: 'u',
    extraApiTokens: [
      { userId: 'alice', token: aliceToken },
      { userId: 'bob', token: bobToken },
    ],
  })
  t.after(() => { app.closeEventStreams(); db.close() })
  const ownerHeaders = { authorization: 'Bearer api-primary-token-001' }
  const aliceHeaders = { authorization: `Bearer ${aliceToken}` }
  const bobHeaders = { authorization: `Bearer ${bobToken}` }
  for (let i = 0; i < 16; i++) {
    assert.equal((await app.request('/api/events', { method: 'HEAD', headers: ownerHeaders })).status, 200)
  }

  const streams = []
  for (let i = 0; i < 5; i++) {
    const response = await app.request('/api/events', { headers: ownerHeaders })
    assert.equal(response.status, 200)
    streams.push(response.body!)
  }
  // Per-user cap reached for owner, but other users remain unblocked
  assert.equal((await app.request('/api/events', { headers: ownerHeaders })).status, 429)
  for (const headers of [aliceHeaders, bobHeaders]) {
    for (let i = 0; i < 5; i++) {
      const response = await app.request('/api/events', { headers })
      assert.equal(response.status, 200)
      streams.push(response.body!)
    }
    assert.equal((await app.request('/api/events', { headers })).status, 429)
  }
  // Global cap (15) reached; freeing one bob slot allows a replacement for bob
  await streams.pop()!.cancel()
  assert.equal((await app.request('/api/events', { headers: ownerHeaders })).status, 429)
  const replacement = await app.request('/api/events?transport=fetch', { headers: bobHeaders })
  assert.equal(replacement.status, 200)
  app.closeEventStreams()
  await Promise.all([...streams, replacement.body!].map(async body => {
    const reader = body.getReader()
    assert.equal((await reader.read()).done, false)
    assert.equal((await reader.read()).done, false)
    assert.equal((await reader.read()).done, true)
  }))
  assert.equal((await app.request('/api/events', { headers: ownerHeaders })).status, 503)
})
