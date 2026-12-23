import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createApp, parseExtraApiTokens } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

const primaryToken = 'primary-api-token-0001'
const mcpToken = 'primary-mcp-token-0001'
const releaseToken = 'release-upload-token-01'
const aliceToken = 'alice-api-token-123456'
const bobToken = 'bob-api-token-98765432'

function authHeaders(token: string) {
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

test('EXTRA_API_TOKENS startup validation enforces format, uniqueness, and minimum length', () => {
  assert.deepEqual(parseExtraApiTokens(undefined, 'owner', primaryToken), [])
  assert.deepEqual(parseExtraApiTokens('   ', 'owner', primaryToken), [])

  assert.deepEqual(
    parseExtraApiTokens(`alice:${aliceToken}, bob:part1:part2-1234567890`, 'owner', primaryToken),
    [
      { userId: 'alice', token: aliceToken },
      { userId: 'bob', token: 'part1:part2-1234567890' },
    ],
  )

  // Invalid user_id characters / lengths
  assert.throws(() => parseExtraApiTokens(`alice smith:${aliceToken}`, 'owner', primaryToken), /Invalid EXTRA_API_TOKENS user_id/)
  assert.throws(() => parseExtraApiTokens(`alice.dev:${aliceToken}`, 'owner', primaryToken), /Invalid EXTRA_API_TOKENS user_id/)
  assert.throws(() => parseExtraApiTokens(`../alice:${aliceToken}`, 'owner', primaryToken), /Invalid EXTRA_API_TOKENS user_id/)
  assert.throws(() => parseExtraApiTokens(`${'a'.repeat(65)}:${aliceToken}`, 'owner', primaryToken), /Invalid EXTRA_API_TOKENS user_id/)

  // Conflicts with primary USER_ID
  assert.throws(() => parseExtraApiTokens(`owner:${aliceToken}`, 'owner', primaryToken), /conflicts with primary USER_ID/)

  // Duplicate user_id
  assert.throws(() => parseExtraApiTokens(`alice:${aliceToken},alice:${bobToken}`, 'owner', primaryToken), /Duplicate EXTRA_API_TOKENS user_id/)

  // Token length < 16
  assert.throws(() => parseExtraApiTokens('alice:short-token-123', 'owner', primaryToken), /at least 16 characters/)

  // Duplicate tokens (across extras, primary API token, MCP token, release upload token)
  assert.throws(() => parseExtraApiTokens(`alice:${aliceToken},bob:${aliceToken}`, 'owner', primaryToken), /Duplicate token/)
  assert.throws(() => parseExtraApiTokens(`alice:${primaryToken}`, 'owner', primaryToken), /Duplicate token/)
  assert.throws(() => parseExtraApiTokens(`alice:${mcpToken}`, 'owner', primaryToken, [mcpToken]), /Duplicate token/)
  assert.throws(() => parseExtraApiTokens(`alice:${releaseToken}`, 'owner', primaryToken, [mcpToken, releaseToken]), /Duplicate token/)

  // Malformed syntax
  assert.throws(() => parseExtraApiTokens('alice-only', 'owner', primaryToken), /expected user_id:token/)
  assert.throws(() => parseExtraApiTokens(`:${aliceToken}`, 'owner', primaryToken), /expected user_id:token/)
  assert.throws(() => parseExtraApiTokens('alice:', 'owner', primaryToken), /expected user_id:token/)
  assert.throws(() => parseExtraApiTokens(`alice:${aliceToken},`, 'owner', primaryToken), /empty item/)

  // createApp enforces the same validation even when called directly
  const db = openDatabase(':memory:')
  try {
    assert.throws(() => createApp(db, {
      token: primaryToken,
      userId: 'owner',
      mcpToken,
      releaseUploadToken: releaseToken,
      extraApiTokens: [{ userId: 'alice', token: mcpToken }],
    }), /Duplicate token/)
    assert.throws(() => createApp(db, {
      token: primaryToken,
      userId: 'owner',
      extraApiTokens: [{ userId: 'alice', token: 'too-short' }],
    }), /at least 16 characters/)
  } finally {
    db.close()
  }
})

test('multi-user API tokens isolate entries, habits, focus, badges, MCP, and block cross-user IDOR', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2)

  const app = createApp(db, {
    token: primaryToken,
    userId: 'owner',
    mcpToken,
    mcpReadOnly: false,
    releaseUploadToken: releaseToken,
    timeZone: 'UTC',
    extraApiTokens: [
      { userId: 'alice', token: aliceToken },
      { userId: 'bob', token: bobToken },
    ],
  })

  const req = async (path: string, token: string, method = 'GET', body?: unknown) => app.request(path, {
    method,
    headers: authHeaders(token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })

  // Extra users cannot access /mcp or /api/app/update/publish
  for (const extraToken of [aliceToken, bobToken]) {
    const mcpRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${extraToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    assert.equal(mcpRes.status, 401)

    const pubRes = await app.request('/api/app/update/publish', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${extraToken}`,
        'x-app-version': '1.5.0',
        'x-app-version-code': '10',
      },
      body: Buffer.from('fake-apk'),
    })
    assert.equal(pubRes.status, 401)
  }

  // Invalid token returns 401
  assert.equal((await req('/api/context', 'unknown-token-123456')).status, 401)

  const date = '2026-12-23'
  const nextDate = '2026-12-24'

  // Owner, Alice, and Bob create isolated entries on the same day
  const ownerEntry = await (await req('/api/entries', primaryToken, 'POST', {
    title: 'Owner private task', type: 'task', scope: 'day', scope_key: date,
  })).json() as { id: string, user_id: string, version: number }
  assert.equal(ownerEntry.user_id, 'owner')

  const aliceEntry = await (await req('/api/entries', aliceToken, 'POST', {
    title: 'Alice task', type: 'task', scope: 'day', scope_key: date,
  })).json() as { id: string, user_id: string, version: number }
  assert.equal(aliceEntry.user_id, 'alice')

  const aliceSub = await (await req('/api/entries', aliceToken, 'POST', {
    title: 'Alice sub-task', type: 'task', scope: 'day', scope_key: date, parent_id: aliceEntry.id,
  })).json() as { id: string, user_id: string }
  assert.equal(aliceSub.user_id, 'alice')

  const bobEntry = await (await req('/api/entries', bobToken, 'POST', {
    title: 'Bob task', type: 'task', scope: 'day', scope_key: date,
  })).json() as { id: string, user_id: string, version: number }
  assert.equal(bobEntry.user_id, 'bob')

  // List & badges are strictly isolated per user
  for (const [token, expectedTitle] of [
    [primaryToken, 'Owner private task'],
    [aliceToken, 'Alice task'],
    [bobToken, 'Bob task'],
  ] as const) {
    const items = await (await req(`/api/entries?scope=day&scope_key=${date}`, token)).json() as { title: string }[]
    assert.deepEqual(items.map(i => i.title), [expectedTitle])
    const badges = await (await req(`/api/badges?day=${date}`, token)).json() as { day: number }
    assert.equal(badges.day, 1)
  }

  // MCP sees only primary owner's data
  const mcpList = await app.request('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mcpToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'list_entries', arguments: { scope: 'day', scope_key: date } },
    }),
  })
  assert.equal(mcpList.status, 200)
  const mcpPayload = await mcpList.json() as { result: { content: { text: string }[] } }
  const mcpParsed = JSON.parse(mcpPayload.result.content[0].text) as { items: { title: string }[] }
  assert.deepEqual(mcpParsed.items.map(i => i.title), ['Owner private task'])

  // Cross-user IDOR attempts on entries MUST fail with 404 and leave victim data intact
  assert.equal((await req(`/api/entries/${ownerEntry.id}`, aliceToken)).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}`, bobToken)).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}`, bobToken, 'PATCH', { title: 'Hacked' })).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}`, bobToken, 'DELETE')).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}?cascade=true`, bobToken, 'DELETE')).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}/move`, bobToken, 'POST', { scope: 'day', scope_key: nextDate })).status, 404)
  assert.equal((await req(`/api/entries/${aliceEntry.id}/migrate`, bobToken, 'POST', { scope: 'day', scope_key: nextDate })).status, 404)
  assert.equal((await req('/api/entries', bobToken, 'POST', {
    title: 'Cross parent attach', type: 'task', scope: 'day', scope_key: date, parent_id: aliceEntry.id,
  })).status, 404)
  assert.equal((await req(`/api/entries/${bobEntry.id}/move`, bobToken, 'POST', {
    parent_id: aliceEntry.id,
  })).status, 404)

  // Verify restore_ids cannot restore another user's deleted entry even with matching deleted_at
  const sharedDeletedAt = Date.now()
  db.prepare('UPDATE entries SET deleted_at = ? WHERE id IN (?, ?)').run(sharedDeletedAt, aliceEntry.id, bobEntry.id)
  const bobRestore = await req(`/api/entries/${bobEntry.id}`, bobToken, 'PATCH', {
    deleted_at: null,
    restore_ids: [aliceEntry.id],
    expected_deleted_at: sharedDeletedAt,
  })
  assert.equal(bobRestore.status, 200)
  const bobRestoreBody = await bobRestore.json() as { restored_ids: string[] }
  assert.deepEqual(bobRestoreBody.restored_ids, [])
  const aliceAfterAttack = db.prepare('SELECT deleted_at, title FROM entries WHERE id = ?').get(aliceEntry.id) as { deleted_at: number | null, title: string }
  assert.equal(aliceAfterAttack.deleted_at, sharedDeletedAt)
  assert.equal(aliceAfterAttack.title, 'Alice task')

  // Daily focus isolation on the same date
  assert.equal((await req(`/api/focus/${date}`, primaryToken, 'PUT', { content: 'Owner focus' })).status, 200)
  assert.equal((await req(`/api/focus/${date}`, aliceToken, 'PUT', { content: 'Alice focus' })).status, 200)
  assert.equal((await req(`/api/focus/${date}`, bobToken)).status, 200)
  assert.equal(await (await req(`/api/focus/${date}`, bobToken)).json(), null)
  assert.equal((await (await req(`/api/focus/${date}`, primaryToken)).json() as { content: string }).content, 'Owner focus')
  assert.equal((await (await req(`/api/focus/${date}`, aliceToken)).json() as { content: string }).content, 'Alice focus')

  // Habits & habit_logs isolation + cross-user IDOR rejection
  const aliceHabit = await (await req('/api/habits', aliceToken, 'POST', {
    name: 'Alice Read', repeat_days: [1, 2, 3, 4, 5, 6, 7], daily_goal: 1,
  })).json() as { id: string }
  const bobHabit = await (await req('/api/habits', bobToken, 'POST', {
    name: 'Bob Run', repeat_days: [1, 2, 3, 4, 5, 6, 7], daily_goal: 1,
  })).json() as { id: string }

  assert.equal((await req(`/api/habits/${aliceHabit.id}`, bobToken, 'PATCH', { name: 'Hacked' })).status, 404)
  assert.equal((await req(`/api/habits/${aliceHabit.id}`, bobToken, 'DELETE')).status, 404)
  assert.equal((await req(`/api/habits/${aliceHabit.id}/logs/${date}`, bobToken, 'PUT', { count: 1 })).status, 404)
  assert.equal((await req(`/api/habits/${aliceHabit.id}/heatmap?days=7`, bobToken)).status, 404)

  const aliceHabits = await (await req(`/api/habits?date=${date}`, aliceToken)).json() as { id: string }[]
  const bobHabits = await (await req(`/api/habits?date=${date}`, bobToken)).json() as { id: string }[]
  assert.deepEqual(aliceHabits.map(h => h.id), [aliceHabit.id])
  assert.deepEqual(bobHabits.map(h => h.id), [bobHabit.id])

  // Migrate keeps forwarded_to strictly inside each user
  const bobMigrated = await req(`/api/entries/${bobEntry.id}/migrate`, bobToken, 'POST', { scope: 'day', scope_key: nextDate })
  assert.equal(bobMigrated.status, 201)
  const bobOrigDetail = await (await req(`/api/entries/${bobEntry.id}`, bobToken)).json() as { forwarded_to?: { id: string } }
  assert.ok(bobOrigDetail.forwarded_to?.id)
  assert.equal((await req(`/api/entries/${bobOrigDetail.forwarded_to!.id}`, aliceToken)).status, 404)
})

test('SSE events are strictly isolated per user with zero cross-talk', async t => {
  const db = openDatabase(':memory:')
  const app = createApp(db, {
    token: primaryToken,
    userId: 'owner',
    mcpToken,
    mcpReadOnly: false,
    timeZone: 'UTC',
    extraApiTokens: [
      { userId: 'alice', token: aliceToken },
      { userId: 'bob', token: bobToken },
    ],
  })
  t.after(() => {
    app.closeEventStreams()
    db.close()
  })

  const openStream = async (token: string) => {
    const res = await app.request('/api/events', { headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    const consumer = createSseConsumer(res.body!)
    await consumer.readUntil(text => text.includes('event: ready'))
    return consumer
  }

  const ownerStream = await openStream(primaryToken)
  const aliceStream = await openStream(aliceToken)
  const bobStream = await openStream(bobToken)

  // Alice creates an entry -> only Alice receives event: change
  const aliceCreate = await app.request('/api/entries', {
    method: 'POST',
    headers: authHeaders(aliceToken),
    body: JSON.stringify({ title: 'Alice SSE', type: 'note', scope: 'day', scope_key: '2026-12-23' }),
  })
  assert.equal(aliceCreate.status, 201)
  const aliceFrame = await aliceStream.readUntil(text => text.includes('event: change'))
  assert.match(aliceFrame, /"resource":"entries"/)
  await ownerStream.expectSilence()
  await bobStream.expectSilence()

  // MCP mutation (always primary owner) -> only Owner receives event: change
  const mcpCreate = await app.request('/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${mcpToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'create_entry',
        arguments: { title: 'Owner via MCP', type: 'task', scope: 'day', scope_key: '2026-12-23' },
      },
    }),
  })
  assert.equal(mcpCreate.status, 200)
  const ownerFrame = await ownerStream.readUntil(text => text.includes('event: change'))
  assert.match(ownerFrame, /"resource":"entries"/)
  await aliceStream.expectSilence()
  await bobStream.expectSilence()

  // Bob updates focus -> only Bob receives daily_focus event
  const bobFocus = await app.request('/api/focus/2026-12-23', {
    method: 'PUT',
    headers: authHeaders(bobToken),
    body: JSON.stringify({ content: 'Bob focus SSE' }),
  })
  assert.equal(bobFocus.status, 200)
  const bobFrame = await bobStream.readUntil(text => text.includes('event: change'))
  assert.match(bobFrame, /"resource":"daily_focus"/)
  await ownerStream.expectSilence()
  await aliceStream.expectSilence()

  await Promise.all([ownerStream.close(), aliceStream.close(), bobStream.close()])
})
