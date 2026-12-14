import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

function journal(t: TestContext) {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const app = createApp(db, { token: 'api', mcpToken: 'mcp', userId: 'u' })
  const request = (path: string, method = 'GET', body?: object) => app.request(path, {
    method, headers: { authorization: 'Bearer api', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const entry = { title: 'Entry', type: 'task', scope: 'day', scope_key: '2025-01-01' }
  const create = async (data: object = {}) => {
    const response = await request('/api/entries', 'POST', { ...entry, ...data })
    assert.equal(response.status, 201)
    return await response.json() as { id: string; version: number }
  }
  return { db, app, entry, request, create }
}

test('inactive entries cannot be moved or used as parents and single-field Undo still works', async t => {
  const { entry, request, create } = journal(t)
  const parent = await create()
  const parentPath = `/api/entries/${parent.id}`
  const child = await create({ parent_id: parent.id })
  const archived = await create({ parent_id: parent.id })
  const deleted = await create({ parent_id: parent.id })
  const target = { scope: 'day', scope_key: '2025-01-02' }
  assert.equal((await request(`/api/entries/${archived.id}`, 'PATCH', { archived: 1 })).status, 200)
  assert.equal((await request(`/api/entries/${deleted.id}`, 'DELETE')).status, 200)
  const detail = await (await request(parentPath)).json() as { children: { id: string }[] }
  assert.deepEqual(detail.children.map(item => item.id), [child.id])
  const list = await (await request('/api/entries?scope=day&scope_key=2025-01-01&include_subentries=true')).json() as (typeof detail)[]
  assert.deepEqual(list[0].children.map(item => item.id), [child.id])
  assert.equal((await request(`${parentPath}/migrate`, 'POST', entry)).status, 400)
  assert.equal((await request(`${parentPath}/move`, 'POST', target)).status, 200)
  assert.equal((await (await request(`/api/entries/${archived.id}`)).json() as { scope_key: string }).scope_key, entry.scope_key)
  assert.equal((await request(parentPath, 'PATCH', { archived: 1 })).status, 200)
  assert.equal((await request('/api/entries', 'POST', { ...entry, ...target, parent_id: parent.id })).status, 400)
  assert.equal((await request(`${parentPath}/move`, 'POST', entry)).status, 400)
  assert.equal((await request(parentPath, 'DELETE')).status, 200)
  assert.equal((await request(parentPath)).status, 404)
  assert.equal((await request('/api/entries', 'POST', { ...entry, ...target, parent_id: parent.id })).status, 404)
  assert.equal((await request(`${parentPath}/move`, 'POST', entry)).status, 404)
  assert.equal((await request(parentPath, 'PATCH', { deleted_at: null, title: 'Mixed write' })).status, 404)
  assert.equal((await request(parentPath, 'PATCH', { deleted_at: null })).status, 200)
  assert.equal((await request(parentPath)).status, 200)
})

test('REST and MCP share history with redacted tombstones and stop at missing ancestors', async t => {
  const { db, app, create, request } = journal(t)
  const first = await create({ title: 'First' })
  const migrate = async (id: string, key: string) => {
    const response = await request(`/api/entries/${id}/migrate`, 'POST', { scope: 'day', scope_key: key })
    assert.equal(response.status, 201)
    return await response.json() as { id: string }
  }
  const deleted = await migrate(first.id, '2025-01-02')
  const current = await migrate(deleted.id, '2025-01-03')
  assert.equal((await request(`/api/entries/${deleted.id}`, 'PATCH', { title: 'Private' })).status, 200)
  assert.equal((await request(`/api/entries/${deleted.id}`, 'DELETE')).status, 200)
  const rest = await (await request(`/api/entries/${current.id}`)).json() as { history: { id: string }[] }
  assert.equal(rest.history[1].id, first.id)
  assert.deepEqual(rest.history[0], { id: deleted.id, scope: 'day', scope_key: '2025-01-02', deleted: true })
  assert.ok(!JSON.stringify(rest).includes('Private'))
  const rpc = await app.request('/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer mcp', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_entry_detail', arguments: { id: current.id } } }),
  })
  const response = await rpc.json() as { result: { content: { text: string }[] } }
  assert.deepEqual(JSON.parse(response.result.content[0].text), rest)
  db.exec('PRAGMA foreign_keys = OFF')
  db.prepare('UPDATE entries SET migrated_from = ? WHERE id = ?').run('missing', deleted.id)
  const truncated = await (await request(`/api/entries/${current.id}`)).json() as typeof rest
  assert.deepEqual(truncated.history, [rest.history[0]])
})

test('strict entry and habit validation rejects falsy and wrongly typed values', async t => {
  const { entry, create, request } = journal(t)
  const item = await create({ title: ' Trimmed ' })
  const path = `/api/entries/${item.id}`
  assert.equal((await (await request(path)).json() as { title: string }).title, 'Trimmed')
  for (const body of [{ type: '' }, { status: null }, { title: ' ' }, { title: 'x'.repeat(501) }, { archived: '1' },
    { deleted_at: false }, { deleted_at: 0 }, { content_md: null }, { content_md: 'a'.repeat(200_001) }, { base_version: null, title: 'x' }]) {
    assert.equal((await request(path, 'PATCH', body)).status, 400, Object.keys(body).join())
  }
  assert.equal((await request('/api/entries?scope=constructor&scope_key=2025')).status, 400)
  assert.equal((await request('/api/entries', 'POST', { ...entry, parent_id: 0 })).status, 400)
  assert.equal((await request(`${path}/move`, 'POST', { ...entry, sort_order: null })).status, 400)
  const habit = { name: 'Walk', repeat_days: [1], daily_goal: 1 }
  const added = await request('/api/habits', 'POST', { ...habit, color: '#AbCdEF' })
  assert.equal(added.status, 201)
  const { id } = await added.json() as { id: string }
  for (const invalid of [{ repeat_days: false }, { repeat_days: [1, 1] }, { repeat_days: [0] }, { repeat_days: [] }, { repeat_days: null },
    { color: 'red' }, { color: '' }, { color: '#123456\n' }, { icon: null }, { icon: 'x'.repeat(33) }, { daily_goal: 0 }, { daily_goal: 10_001 }, { daily_goal: '1' }]) {
    assert.equal((await request('/api/habits', 'POST', { ...habit, ...invalid })).status, 400)
    assert.equal((await request(`/api/habits/${id}`, 'PATCH', invalid)).status, 400)
  }
  for (const count of [-1, 1.5, 10_001, '0', null]) {
    assert.equal((await request(`/api/habits/${id}/logs/2025-01-01`, 'PUT', { count })).status, 400)
  }
  assert.equal((await request(`/api/habits/${id}/logs/2025-01-01`, 'PUT', { count: 0 })).status, 200)
})

test('entry updates detect stale versions and handle a missed SQL CAS', async t => {
  const { db, create, request } = journal(t)
  const item = await create()
  const path = `/api/entries/${item.id}`
  assert.equal((await request(path, 'PATCH', { title: 'First edit', base_version: 1 })).status, 200)
  const stale = await request(path, 'PATCH', { title: 'Stale', base_version: 1 })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json() as { current: { title: string } }).current.title, 'First edit')
  db.exec(`CREATE TRIGGER ignore_entry_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(IGNORE); END`)
  const missed = await request(path, 'PATCH', { title: 'Missed', base_version: 2 })
  assert.equal(missed.status, 409)
  assert.equal((await missed.json() as { current: { version: number } }).current.version, 2)
})

test('focus validates dates and atomically handles optional versions', async t => {
  const { request } = journal(t)
  const path = '/api/focus/2024-02-29'
  assert.equal((await request('/api/focus/2025-02-29')).status, 400)
  assert.equal((await request('/api/focus/2025-02-29', 'PUT', { content: 'bad date' })).status, 400)
  assert.equal((await request(path, 'PUT', { content: 'a'.repeat(50_001) })).status, 400)
  assert.equal((await request(path, 'PUT', { content: 'bad version', base_version: null })).status, 400)
  assert.equal((await request(path, 'PUT', { content: 'stale but missing', base_version: 1 })).status, 409)
  assert.equal((await request(path, 'PUT', { content: 'create', base_version: 0 })).status, 200)
  assert.equal((await request(path, 'PUT', { content: 'safe edit', base_version: 1 })).status, 200)
  for (const base_version of [0, 1]) {
    const stale = await request(path, 'PUT', { content: 'stale', base_version })
    assert.equal(stale.status, 409)
    assert.equal((await stale.json() as { current: { version: number } }).current.version, 2)
  }
  const legacy = await request(path, 'PUT', { content: '' })
  assert.equal(legacy.status, 200)
  assert.equal((await legacy.json() as { version: number }).version, 3)
})
