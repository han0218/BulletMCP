import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createApp, parseExtraTokens, validatePrimaryTokens } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

const primaryApiToken = 'primary-api-token-0001'
const primaryMcpToken = 'primary-mcp-token-0001'
const releaseToken = 'release-upload-token-01'
const aliceApiToken = 'alice-api-token-123456'
const bobApiToken = 'bob-api-token-98765432'
const aliceMcpToken = 'alice-mcp-token-123456'
const bobMcpToken = 'bob-mcp-token-98765432'

function apiHeaders(token: string) {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
  }
}

type SseConsumer = {
  readUntil: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<string>
  expectSilence: (waitMs?: number) => Promise<void>
  close: () => Promise<void>
}

function createSseConsumer(body: ReadableStream<Uint8Array>): SseConsumer {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const queued: string[] = []
  const state: { waiter: ((value: string | null) => void) | null } = { waiter: null }
  let closed = false

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const text = decoder.decode(value, { stream: true })
        if (!text) continue
        if (state.waiter) {
          const resolve = state.waiter
          state.waiter = null
          resolve(text)
        } else {
          queued.push(text)
        }
      }
    } finally {
      closed = true
      if (state.waiter) {
        const resolve = state.waiter
        state.waiter = null
        resolve(null)
      }
    }
  })()

  const nextChunk = (timeoutMs: number): Promise<string | null> => {
    if (queued.length > 0) return Promise.resolve(queued.shift()!)
    if (closed) return Promise.resolve(null)
    return new Promise<string | null>(resolve => {
      const timer = setTimeout(() => {
        if (state.waiter === onChunk) state.waiter = null
        resolve(null)
      }, timeoutMs)
      timer.unref()
      const onChunk = (value: string | null) => {
        clearTimeout(timer)
        resolve(value)
      }
      state.waiter = onChunk
    })
  }

  return {
    async readUntil(predicate, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate(buffer)) {
          const matched = buffer
          buffer = ''
          return matched
        }
        const chunk = await nextChunk(Math.max(1, deadline - Date.now()))
        if (chunk === null) break
        buffer += chunk
        if (predicate(buffer)) {
          const matched = buffer
          buffer = ''
          return matched
        }
      }
      throw new Error(`Expected SSE frame not received; got: ${JSON.stringify(buffer)}`)
    },
    async expectSilence(waitMs = 120) {
      if (buffer) {
        const leaked = buffer
        buffer = ''
        assert.fail(`Unexpected buffered SSE event received: ${JSON.stringify(leaked)}`)
      }
      const chunk = await nextChunk(waitMs)
      if (chunk !== null) {
        assert.fail(`Unexpected cross-user SSE event received: ${JSON.stringify(chunk)}`)
      }
    },
    async close() {
      await reader.cancel().catch(() => undefined)
      await pump.catch(() => undefined)
    },
  }
}

test('token validation rejects whitespace across primary and extra tokens and enforces cross-pool uniqueness', () => {
  // Primary tokens reject leading, trailing, and internal whitespace
  for (const bad of [' primary-api-token', 'primary-api-token ', 'primary api-token', 'primary\tapi-token']) {
    assert.throws(() => validatePrimaryTokens([['API_TOKEN', bad]]), /API_TOKEN must not contain whitespace/)
    assert.throws(() => validatePrimaryTokens([['MCP_TOKEN', bad]]), /MCP_TOKEN must not contain whitespace/)
    assert.throws(() => validatePrimaryTokens([['RELEASE_UPLOAD_TOKEN', bad]]), /RELEASE_UPLOAD_TOKEN must not contain whitespace/)
  }

  // Primary tokens must also be distinct from each other
  assert.throws(() => validatePrimaryTokens([
    ['API_TOKEN', primaryApiToken],
    ['MCP_TOKEN', primaryApiToken],
  ]), /Duplicate token/)
  assert.throws(() => validatePrimaryTokens([
    ['MCP_TOKEN', primaryMcpToken],
    ['RELEASE_UPLOAD_TOKEN', primaryMcpToken],
  ]), /Duplicate token/)

  // Extra tokens reject leading, trailing, and internal whitespace (no silent trimming)
  for (const [label, fn] of [
    ['EXTRA_API_TOKENS', (raw: string) => parseExtraTokens(raw, 'owner', primaryApiToken, [primaryMcpToken, releaseToken], 'EXTRA_API_TOKENS')],
    ['EXTRA_MCP_TOKENS', (raw: string) => parseExtraTokens(raw, 'owner', primaryMcpToken, [primaryApiToken, releaseToken], 'EXTRA_MCP_TOKENS')],
  ] as const) {
    assert.throws(() => fn(`alice: ${aliceMcpToken}`), new RegExp(`${label} token for "alice" must not contain whitespace`))
    assert.throws(() => fn(`alice:${aliceMcpToken} `), new RegExp(`${label} token for "alice" must not contain whitespace`))
    assert.throws(() => fn(`alice:alice-mcp token-12345`), new RegExp(`${label} token for "alice" must not contain whitespace`))
    assert.throws(() => fn(`alice:${aliceMcpToken} , bob:${bobMcpToken}`), new RegExp(`${label} token for "alice" must not contain whitespace`))
    assert.throws(() => fn(`alice :${aliceMcpToken}`), new RegExp(`Invalid ${label} user_id`))
  }

  // Same extra user_id IS allowed in both pools when tokens are distinct
  const extraApi = parseExtraTokens(`alice:${aliceApiToken}, bob:${bobApiToken}`, 'owner', primaryApiToken, [primaryMcpToken, releaseToken], 'EXTRA_API_TOKENS')
  const extraMcp = parseExtraTokens(`alice:${aliceMcpToken}, bob:${bobMcpToken}`, 'owner', primaryMcpToken, [primaryApiToken, releaseToken, ...extraApi.map(e => e.token)], 'EXTRA_MCP_TOKENS')
  assert.equal(extraApi.length, 2)
  assert.equal(extraMcp.length, 2)

  // EXTRA_MCP_TOKENS rejects conflict with primary USER_ID, duplicates, short tokens, and cross-pool token reuse
  assert.throws(() => parseExtraTokens(`owner:${aliceMcpToken}`, 'owner', primaryMcpToken, [], 'EXTRA_MCP_TOKENS'), /conflicts with primary USER_ID/)
  assert.throws(() => parseExtraTokens(`alice:${aliceMcpToken},alice:${bobMcpToken}`, 'owner', primaryMcpToken, [], 'EXTRA_MCP_TOKENS'), /Duplicate EXTRA_MCP_TOKENS user_id/)
  assert.throws(() => parseExtraTokens('alice:short-mcp-12345', 'owner', primaryMcpToken, [], 'EXTRA_MCP_TOKENS'), /at least 16 characters/)

  const db = openDatabase(':memory:')
  try {
    // Primary whitespace rejected directly in createApp
    assert.throws(() => createApp(db, {
      token: ` ${primaryApiToken}`,
      mcpToken: primaryMcpToken,
      userId: 'owner',
    }), /API_TOKEN must not contain whitespace/)
    assert.throws(() => createApp(db, {
      token: primaryApiToken,
      mcpToken: `${primaryMcpToken} `,
      userId: 'owner',
    }), /MCP_TOKEN must not contain whitespace/)

    // Cross-pool reuse rejected in createApp (EXTRA_API_TOKENS <-> EXTRA_MCP_TOKENS, EXTRA_MCP_TOKENS <-> API_TOKEN/MCP_TOKEN/RELEASE_UPLOAD_TOKEN)
    for (const duplicate of [primaryApiToken, primaryMcpToken, releaseToken, aliceApiToken]) {
      assert.throws(() => createApp(db, {
        token: primaryApiToken,
        mcpToken: primaryMcpToken,
        releaseUploadToken: releaseToken,
        userId: 'owner',
        extraApiTokens: [{ userId: 'alice', token: aliceApiToken }],
        extraMcpTokens: [{ userId: 'alice', token: duplicate }],
      }), /Duplicate token/)
    }
  } finally {
    db.close()
  }
})

test('EXTRA_API_TOKENS and EXTRA_MCP_TOKENS enforce strict surface auth boundaries', async t => {
  const db = openDatabase(':memory:')
  const app = createApp(db, {
    token: primaryApiToken,
    mcpToken: primaryMcpToken,
    releaseUploadToken: releaseToken,
    userId: 'owner',
    mcpReadOnly: false,
    trustProxy: true,
    extraApiTokens: [
      { userId: 'alice', token: aliceApiToken },
      { userId: 'bob', token: bobApiToken },
    ],
    extraMcpTokens: [
      { userId: 'alice', token: aliceMcpToken },
      { userId: 'bob', token: bobMcpToken },
    ],
  })
  t.after(() => {
    app.closeEventStreams()
    db.close()
  })

  let ipCounter = 1
  const nextIp = () => ({ 'X-Real-IP': `198.51.100.${ipCounter++}` })

  // API keys (primary and extra) cannot access /mcp or /api/app/update/publish
  for (const token of [primaryApiToken, aliceApiToken, bobApiToken]) {
    const mcpRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        ...nextIp(),
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(mcpRes.status, 401)

    const pub = await app.request('/api/app/update/publish', {
      method: 'POST',
      headers: {
        ...nextIp(),
        authorization: `Bearer ${token}`,
        'x-app-version': '1.5.0',
        'x-app-version-code': '10',
      },
      body: new Uint8Array(Buffer.from('fake-apk')),
    })
    assert.equal(pub.status, 401)
  }

  // MCP keys (primary and extra) cannot access REST API, SSE, app updates, or publish
  for (const token of [primaryMcpToken, aliceMcpToken, bobMcpToken]) {
    for (const path of ['/api/entries?scope=day&scope_key=2026-12-23', '/api/events', '/api/app/update', '/api/app/update/apk']) {
      const res = await app.request(path, { headers: { ...nextIp(), authorization: `Bearer ${token}` } })
      assert.equal(res.status, 401, `Expected 401 for ${path}`)
    }
    const pub = await app.request('/api/app/update/publish', {
      method: 'POST',
      headers: {
        ...nextIp(),
        authorization: `Bearer ${token}`,
        'x-app-version': '1.5.0',
        'x-app-version-code': '10',
      },
      body: new Uint8Array(Buffer.from('fake-apk')),
    })
    assert.equal(pub.status, 401)
  }
})

test('EXTRA_MCP_TOKENS strictly isolates data, idempotency keys, audit logs, and SSE notifications', async t => {
  const db = openDatabase(':memory:')
  const app = createApp(db, {
    token: primaryApiToken,
    mcpToken: primaryMcpToken,
    releaseUploadToken: releaseToken,
    userId: 'owner',
    mcpReadOnly: false,
    timeZone: 'UTC',
    extraApiTokens: [
      { userId: 'alice', token: aliceApiToken },
      { userId: 'bob', token: bobApiToken },
    ],
    extraMcpTokens: [
      { userId: 'alice', token: aliceMcpToken },
      { userId: 'bob', token: bobMcpToken },
    ],
  })
  t.after(() => {
    app.closeEventStreams()
    db.close()
  })
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2)

  let nextId = 0
  const mcpRpc = async (token: string, method: string, params: object) => {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method, params }),
    })
    return { status: res.status, body: await res.json() as any }
  }
  const mcpCall = async (token: string, name: string, args: object) => {
    const res = await mcpRpc(token, 'tools/call', { name, arguments: args })
    assert.equal(res.status, 200)
    const tool = res.body.result
    assert.ok(tool, JSON.stringify(res.body))
    return {
      isError: Boolean(tool.isError),
      data: tool.isError ? tool.content[0].text : JSON.parse(tool.content[0].text),
    }
  }
  const apiReq = async (path: string, token: string, method = 'GET', body?: unknown) => app.request(path, {
    method,
    headers: apiHeaders(token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

  // All 3 MCP users see all 12 tools
  for (const token of [primaryMcpToken, aliceMcpToken, bobMcpToken]) {
    const listed = await mcpRpc(token, 'tools/list', {})
    assert.equal(listed.status, 200)
    assert.equal(listed.body.result.tools.length, 12)
  }

  // Open SSE streams for owner, alice, and bob
  const openStream = async (token: string) => {
    const res = await app.request('/api/events', { headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    const consumer = createSseConsumer(res.body!)
    await consumer.readUntil(text => text.includes('event: ready'))
    return consumer
  }
  const ownerStream = await openStream(primaryApiToken)
  const aliceStream = await openStream(aliceApiToken)
  const bobStream = await openStream(bobApiToken)

  const date = '2026-12-23'
  const nextDate = '2026-12-24'

  // Owner & Alice create entries and habits via MCP / REST
  const ownerCreated = await mcpCall(primaryMcpToken, 'create_entry', {
    title: 'Owner MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })
  assert.equal(ownerCreated.isError, false)
  assert.equal(ownerCreated.data.user_id, 'owner')
  await ownerStream.readUntil(text => text.includes('"resource":"entries"'))
  await aliceStream.expectSilence()
  await bobStream.expectSilence()

  const aliceCreated = await mcpCall(aliceMcpToken, 'create_entry', {
    title: 'Alice MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })
  assert.equal(aliceCreated.isError, false)
  assert.equal(aliceCreated.data.user_id, 'alice')
  assert.notEqual(aliceCreated.data.id, ownerCreated.data.id)
  await aliceStream.readUntil(text => text.includes('"resource":"entries"'))
  await ownerStream.expectSilence()
  await bobStream.expectSilence()

  // Bob reuses the EXACT SAME idempotency_key without colliding with owner or alice
  const bobCreated = await mcpCall(bobMcpToken, 'create_entry', {
    title: 'Bob MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })
  assert.equal(bobCreated.isError, false)
  assert.equal(bobCreated.data.user_id, 'bob')
  assert.notEqual(bobCreated.data.id, aliceCreated.data.id)
  assert.match(await bobStream.readUntil(text => text.includes('"resource":"entries"')), /"resource":"entries"/)
  await ownerStream.expectSilence()
  await aliceStream.expectSilence()

  // Replaying shared-idem-key returns each user's own recorded result and emits zero SSE
  assert.deepEqual((await mcpCall(primaryMcpToken, 'create_entry', {
    title: 'Owner MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })).data, ownerCreated.data)
  assert.deepEqual((await mcpCall(aliceMcpToken, 'create_entry', {
    title: 'Alice MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })).data, aliceCreated.data)
  assert.deepEqual((await mcpCall(bobMcpToken, 'create_entry', {
    title: 'Bob MCP task', type: 'task', scope: 'day', scope_key: date, idempotency_key: 'shared-idem-key',
  })).data, bobCreated.data)
  await ownerStream.expectSilence()
  await aliceStream.expectSilence()
  await bobStream.expectSilence()

  // Audit logs record exact user_id ownership
  const auditRows = db.prepare(
    'SELECT user_id, idempotency_key FROM mcp_audit_logs WHERE idempotency_key = ? ORDER BY user_id',
  ).all('shared-idem-key') as { user_id: string, idempotency_key: string }[]
  assert.deepEqual(
    auditRows.map(r => r.user_id),
    ['alice', 'bob', 'owner'],
  )

  // List isolation via MCP
  for (const [token, expectedTitle] of [
    [primaryMcpToken, 'Owner MCP task'],
    [aliceMcpToken, 'Alice MCP task'],
    [bobMcpToken, 'Bob MCP task'],
  ] as const) {
    const res = await mcpCall(token, 'list_entries', { scope: 'day', scope_key: date })
    assert.equal(res.isError, false)
    assert.deepEqual(res.data.items.map((i: { title: string }) => i.title), [expectedTitle])
  }

  // Create Alice & Owner habits for cross-user MCP habit attacks
  const ownerHabit = await (await apiReq('/api/habits', primaryApiToken, 'POST', {
    name: 'Owner habit', repeat_days: [1, 2, 3, 4, 5, 6, 7], daily_goal: 1,
  })).json() as { id: string }
  await ownerStream.readUntil(text => text.includes('"resource":"habits"'))
  const aliceHabit = await (await apiReq('/api/habits', aliceApiToken, 'POST', {
    name: 'Alice habit', repeat_days: [1, 2, 3, 4, 5, 6, 7], daily_goal: 1,
  })).json() as { id: string }
  await aliceStream.readUntil(text => text.includes('"resource":"habits"'))

  // 2. Cross-user MCP IDOR attack matrix: Bob attacks both Owner and Alice IDs
  const auditCountBefore = (db.prepare('SELECT COUNT(*) AS n FROM mcp_audit_logs').get() as { n: number }).n
  for (const [victimEntryId, victimHabitId] of [
    [ownerCreated.data.id, ownerHabit.id],
    [aliceCreated.data.id, aliceHabit.id],
  ] as const) {
    const attacks: Array<[string, object]> = [
      ['get_entry_detail', { id: victimEntryId }],
      ['update_entry', { id: victimEntryId, title: 'Hacked', content_md: 'pwn', base_version: 1 }],
      ['set_entry_status', { id: victimEntryId, status: 'completed' }],
      ['set_entry_status', { id: victimEntryId, deleted: true }],
      ['move_entry', { id: victimEntryId, target_scope: 'day', target_scope_key: nextDate }],
      ['migrate_entry', { id: victimEntryId, target_scope: 'day', target_scope_key: nextDate }],
      ['create_entry', { title: 'Cross parent', type: 'task', scope: 'day', scope_key: date, parent_id: victimEntryId }],
      ['get_habit_heatmap', { habit_id: victimHabitId, days: 7 }],
      ['log_habit', { habit_id: victimHabitId, date, count: 1 }],
    ]
    for (const [toolName, args] of attacks) {
      const attack = await mcpCall(bobMcpToken, toolName, args)
      assert.equal(attack.isError, true, `Expected ${toolName} to reject cross-user access`)
      assert.match(String(attack.data), /not found/i)
    }
  }
  const auditCountAfter = (db.prepare('SELECT COUNT(*) AS n FROM mcp_audit_logs').get() as { n: number }).n
  assert.equal(auditCountAfter, auditCountBefore)
  await ownerStream.expectSilence()
  await aliceStream.expectSilence()
  await bobStream.expectSilence()

  // Victim entries & habits remain completely untouched
  for (const [entryId, expectedTitle] of [
    [ownerCreated.data.id, 'Owner MCP task'],
    [aliceCreated.data.id, 'Alice MCP task'],
  ] as const) {
    const row = db.prepare('SELECT title, status, scope_key, deleted_at, version FROM entries WHERE id = ?').get(entryId) as {
      title: string, status: string, scope_key: string, deleted_at: number | null, version: number
    }
    assert.deepEqual({ ...row }, {
      title: expectedTitle,
      status: 'open',
      scope_key: date,
      deleted_at: null,
      version: 1,
    })
  }
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM habit_logs WHERE habit_id IN (?, ?)').get(ownerHabit.id, aliceHabit.id) as { n: number }).n, 0)

  // Daily focus isolation via MCP
  const bobFocus = await mcpCall(bobMcpToken, 'set_daily_focus', { date, content: 'Bob MCP focus' })
  assert.equal(bobFocus.isError, false)
  assert.match(await bobStream.readUntil(text => text.includes('"resource":"daily_focus"')), /"resource":"daily_focus"/)
  await ownerStream.expectSilence()
  await aliceStream.expectSilence()
  assert.equal((await mcpCall(primaryMcpToken, 'get_daily_focus', { date })).data, null)
  assert.equal((await mcpCall(aliceMcpToken, 'get_daily_focus', { date })).data, null)

  await Promise.all([ownerStream.close(), aliceStream.close(), bobStream.close()])
})

test('per-user stream quota is shared across SSE and MCP GET streams without blocking other users', async t => {
  const db = openDatabase(':memory:')
  const app = createApp(db, {
    token: primaryApiToken,
    mcpToken: primaryMcpToken,
    userId: 'owner',
    extraApiTokens: [
      { userId: 'alice', token: aliceApiToken },
      { userId: 'bob', token: bobApiToken },
    ],
    extraMcpTokens: [
      { userId: 'alice', token: aliceMcpToken },
      { userId: 'bob', token: bobMcpToken },
    ],
  })
  t.after(() => {
    app.closeEventStreams()
    db.close()
  })

  const aliceStreams: ReadableStream<Uint8Array>[] = []
  for (let i = 0; i < 5; i++) {
    const res = await app.request('/api/events', { headers: { authorization: `Bearer ${aliceApiToken}` } })
    assert.equal(res.status, 200)
    aliceStreams.push(res.body!)
  }

  // Alice's 6th stream is rejected on both /api/events and GET /mcp
  assert.equal((await app.request('/api/events', { headers: { authorization: `Bearer ${aliceApiToken}` } })).status, 429)
  assert.equal((await app.request('/mcp', {
    method: 'GET',
    headers: { authorization: `Bearer ${aliceMcpToken}`, accept: 'text/event-stream' },
  })).status, 429)

  // Bob and Owner are completely unaffected by Alice exhausting her quota
  const bobRes = await app.request('/api/events', { headers: { authorization: `Bearer ${bobApiToken}` } })
  assert.equal(bobRes.status, 200)
  const ownerRes = await app.request('/api/events', { headers: { authorization: `Bearer ${primaryApiToken}` } })
  assert.equal(ownerRes.status, 200)

  await Promise.all([...aliceStreams, bobRes.body!, ownerRes.body!].map(s => s.cancel()))
})
