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

test('entry move supports atomic in-list reorder, optimistic locking, no-op and cross-day positioning', async t => {
  const { app, create, request } = journal(t)
  const day1 = '2025-01-01'
  const day2 = '2025-01-02'
  const a = await create({ title: 'A', scope_key: day1 })
  const b = await create({ title: 'B', scope_key: day1 })
  const c = await create({ title: 'C', scope_key: day1 })
  const done = await create({ title: 'Done', scope_key: day1 })
  assert.equal((await request(`/api/entries/${done.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const child = await create({ title: 'Sub of C', scope_key: day1, parent_id: c.id })

  const activeTitles = async (key: string) => {
    const rows = await (await request(`/api/entries?scope=day&scope_key=${key}`)).json() as { id: string; title: string; status: string }[]
    return rows.filter(row => !['completed', 'cancelled'].includes(row.status)).map(row => row.title)
  }

  const controller = new AbortController()
  const stream = await app.request('/api/events', { headers: { authorization: 'Bearer api' }, signal: controller.signal })
  const reader = stream.body!.getReader()
  await reader.read() // : connected
  await reader.read() // event: ready
  const nextEvent = reader.read()

  // Bottom -> top with base_version
  const toTop = await request(`/api/entries/${c.id}/move`, 'POST', { scope: 'day', scope_key: day1, target_index: 0, base_version: c.version })
  assert.equal(toTop.status, 200)
  const movedC = await toTop.json() as { version: number; sort_order: number }
  assert.equal(movedC.version, c.version + 1)
  assert.equal(movedC.sort_order, 0)
  assert.deepEqual(await activeTitles(day1), ['C', 'A', 'B'])
  assert.match(new TextDecoder().decode((await nextEvent).value), /entries/)
  controller.abort()
  await reader.cancel().catch(() => {})

  // Middle -> bottom using position alias
  const latestA = await (await request(`/api/entries/${a.id}`)).json() as { version: number }
  const toBottom = await request(`/api/entries/${a.id}/move`, 'POST', { scope: 'day', scope_key: day1, position: 2, base_version: latestA.version })
  assert.equal(toBottom.status, 200)
  assert.deepEqual(await activeTitles(day1), ['C', 'B', 'A'])

  // Same position is a graceful no-op (no error, no version bump)
  const beforeNoOp = await (await request(`/api/entries/${b.id}`)).json() as { version: number }
  const sameSpot = await request(`/api/entries/${b.id}/move`, 'POST', { scope: 'day', scope_key: day1, target_index: 1, base_version: beforeNoOp.version })
  assert.equal(sameSpot.status, 200)
  assert.equal((await sameSpot.json() as { version: number }).version, beforeNoOp.version)
  assert.deepEqual(await activeTitles(day1), ['C', 'B', 'A'])

  // Clamped bottom on already-last item is also a no-op
  const beforeLast = await (await request(`/api/entries/${a.id}`)).json() as { version: number }
  const clampedNoOp = await request(`/api/entries/${a.id}/move`, 'POST', { scope: 'day', scope_key: day1, target_index: 99, base_version: beforeLast.version })
  assert.equal(clampedNoOp.status, 200)
  assert.equal((await clampedNoOp.json() as { version: number }).version, beforeLast.version)

  // Stale base_version returns 409 with current entry and preserves order
  const stale = await request(`/api/entries/${c.id}/move`, 'POST', { scope: 'day', scope_key: day1, target_index: 2, base_version: 1 })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json() as { current: { version: number } }).current.version, movedC.version)
  assert.deepEqual(await activeTitles(day1), ['C', 'B', 'A'])

  // Invalid inputs return 400
  for (const invalid of [
    { target_index: -1 },
    { target_index: 1.5 },
    { position: null },
    { target_index: 0, position: 1 },
    { target_index: 0, sort_order: 1 },
    { base_version: 0, target_index: 0 },
  ]) {
    assert.equal((await request(`/api/entries/${c.id}/move`, 'POST', { scope: 'day', scope_key: day1, ...invalid })).status, 400)
  }

  // Newly created entry appends to the bottom after reorder
  await create({ title: 'D', scope_key: day1 })
  assert.deepEqual(await activeTitles(day1), ['C', 'B', 'A', 'D'])

  // Cross-day move with target_index preserves sub-entry propagation and positions cleanly
  await create({ title: 'X', scope_key: day2 })
  await create({ title: 'Y', scope_key: day2 })
  const cross = await request(`/api/entries/${c.id}/move`, 'POST', { scope: 'day', scope_key: day2, target_index: 1, base_version: movedC.version })
  assert.equal(cross.status, 200)
  assert.deepEqual(await activeTitles(day1), ['B', 'A', 'D'])
  assert.deepEqual(await activeTitles(day2), ['X', 'C', 'Y'])
  assert.equal((await (await request(`/api/entries/${child.id}`)).json() as { scope_key: string }).scope_key, day2)
})

test('entry move supports 2-level nesting, child reorder, reparent, promote and depth limits', async t => {
  const { create, request } = journal(t)
  const day1 = '2025-01-01'
  const day2 = '2025-01-02'
  const p1 = await create({ title: 'P1', scope_key: day1 })
  const p2 = await create({ title: 'P2', scope_key: day1 })
  const t1 = await create({ title: 'T1', scope_key: day1 })
  const otherDay = await create({ title: 'OtherDay', scope_key: day2 })

  const getBadges = async () => await (await request(`/api/badges?day=${day1}&week=2025-W01&month=2025-01&year=2025`)).json() as { day: number }
  const getDetail = async (id: string) => await (await request(`/api/entries/${id}`)).json() as {
    id: string; version: number; parent_id: string | null; scope_key: string; sort_order: number
    children: { id: string; title: string; sort_order: number; version: number }[]
  }
  const topTitles = async (key: string) => (await (await request(`/api/entries?scope=day&scope_key=${key}`)).json() as { title: string }[]).map(item => item.title)

  assert.equal((await getBadges()).day, 3)

  // 1. Nest top-level T1 into P1 (badge count drops from 3 to 2)
  const nestT1 = await request(`/api/entries/${t1.id}/move`, 'POST', { parent_id: p1.id, base_version: t1.version })
  assert.equal(nestT1.status, 200)
  const nestedT1 = await nestT1.json() as { parent_id: string; scope_key: string; sort_order: number; version: number }
  assert.equal(nestedT1.parent_id, p1.id)
  assert.equal(nestedT1.scope_key, day1)
  assert.equal(nestedT1.sort_order, 0)
  assert.equal(nestedT1.version, t1.version + 1)
  assert.equal((await getBadges()).day, 2)

  // Nest cross-day item into P1 -> inherits P1's scope_key and appends to end
  const nestOther = await request(`/api/entries/${otherDay.id}/move`, 'POST', { parent_id: p1.id, base_version: otherDay.version })
  assert.equal(nestOther.status, 200)
  const nestedOther = await nestOther.json() as { parent_id: string; scope_key: string; sort_order: number }
  assert.equal(nestedOther.parent_id, p1.id)
  assert.equal(nestedOther.scope_key, day1)
  assert.equal(nestedOther.sort_order, 1)
  assert.deepEqual((await getDetail(p1.id)).children.map(c => c.title), ['T1', 'OtherDay'])

  // 2. Strictly forbid self-nesting & 3rd-level nesting
  assert.equal((await request(`/api/entries/${p1.id}/move`, 'POST', { parent_id: p1.id })).status, 400)
  assert.equal((await request(`/api/entries/${p1.id}/move`, 'POST', { parent_id: p2.id })).status, 400)
  assert.equal((await request(`/api/entries/${p2.id}/move`, 'POST', { parent_id: t1.id })).status, 400)
  assert.equal((await request(`/api/entries/${p2.id}/move`, 'POST', { parent_id: '' })).status, 400)

  // 3. Reorder sub-entries inside P1
  const t3 = await create({ title: 'T3', scope_key: day1, parent_id: p1.id })
  assert.deepEqual((await getDetail(p1.id)).children.map(c => c.title), ['T1', 'OtherDay', 'T3'])
  const reorderChild = await request(`/api/entries/${t3.id}/move`, 'POST', {
    scope: 'day', scope_key: day1, parent_id: p1.id, target_index: 0, base_version: t3.version,
  })
  assert.equal(reorderChild.status, 200)
  const p1AfterReorder = await getDetail(p1.id)
  assert.deepEqual(p1AfterReorder.children.map(c => c.title), ['T3', 'T1', 'OtherDay'])
  assert.deepEqual(p1AfterReorder.children.map(c => c.sort_order), [0, 1, 2])

  // No-op child reorder returns 200 without version bump; stale version returns 409
  const latestT3 = p1AfterReorder.children[0]
  const childNoOp = await request(`/api/entries/${t3.id}/move`, 'POST', { parent_id: p1.id, target_index: 0, base_version: latestT3.version })
  assert.equal(childNoOp.status, 200)
  assert.equal((await childNoOp.json() as { version: number }).version, latestT3.version)
  assert.equal((await request(`/api/entries/${t3.id}/move`, 'POST', { parent_id: p1.id, target_index: 2, base_version: 1 })).status, 409)

  // 4. Reparent T1 from P1 into P2 -> both parents keep clean sort_order
  const latestT1 = (await getDetail(p1.id)).children[1]
  const reparent = await request(`/api/entries/${t1.id}/move`, 'POST', { parent_id: p2.id, base_version: latestT1.version })
  assert.equal(reparent.status, 200)
  assert.deepEqual((await getDetail(p1.id)).children.map(c => [c.title, c.sort_order]), [['T3', 0], ['OtherDay', 1]])
  assert.deepEqual((await getDetail(p2.id)).children.map(c => [c.title, c.sort_order]), [['T1', 0]])

  // 5. Promote T1 out of P2 back to top-level at index 0 -> badge count returns to 3
  const latestT1InP2 = (await getDetail(p2.id)).children[0]
  const promote = await request(`/api/entries/${t1.id}/move`, 'POST', {
    scope: 'day', scope_key: day1, parent_id: null, target_index: 0, base_version: latestT1InP2.version,
  })
  assert.equal(promote.status, 200)
  assert.equal((await promote.json() as { parent_id: string | null }).parent_id, null)
  assert.deepEqual(await topTitles(day1), ['T1', 'P1', 'P2'])
  assert.deepEqual((await getDetail(p2.id)).children, [])
  assert.equal((await getBadges()).day, 3)
})

test('2-level nesting is enforced across create, archived/deleted children, restore and cross-pool default order', async t => {
  const { db, create, request } = journal(t)
  const day1 = '2025-01-01'
  const day2 = '2025-01-02'
  const parent = await create({ title: 'Parent', scope_key: day1 })
  const other = await create({ title: 'Other', scope_key: day1 })
  const child = await create({ title: 'Child', scope_key: day1, parent_id: parent.id })

  // 1. POST /api/entries rejects creating a 3rd-level entry under a sub-entry
  assert.equal((await request('/api/entries', 'POST', { title: 'Grandchild', type: 'task', scope: 'day', scope_key: day1, parent_id: child.id })).status, 400)

  // 2. Parent with archived child cannot be nested under another parent
  assert.equal((await request(`/api/entries/${child.id}`, 'PATCH', { archived: 1 })).status, 200)
  assert.equal((await request(`/api/entries/${parent.id}/move`, 'POST', { parent_id: other.id })).status, 400)

  // 3. Parent with soft-deleted child cannot be nested under another parent
  assert.equal((await request(`/api/entries/${child.id}`, 'PATCH', { archived: 0 })).status, 200)
  assert.equal((await request(`/api/entries/${child.id}`, 'DELETE')).status, 200)
  assert.equal((await request(`/api/entries/${parent.id}/move`, 'POST', { parent_id: other.id })).status, 400)

  // 4. Restore (Undo) and unarchive reject if parent is itself nested (defense in depth for legacy rows)
  const archivedChild = await create({ title: 'ArchivedChild', scope_key: day1, parent_id: parent.id })
  assert.equal((await request(`/api/entries/${archivedChild.id}`, 'PATCH', { archived: 1 })).status, 200)
  db.prepare('UPDATE entries SET parent_id = ? WHERE id = ?').run(other.id, parent.id)
  assert.equal((await request(`/api/entries/${child.id}`, 'PATCH', { deleted_at: null })).status, 400)
  assert.equal((await request(`/api/entries/${archivedChild.id}`, 'PATCH', { archived: 0 })).status, 400)

  // 5. Cross-pool / capsule move without target_index or sort_order appends to end consistently
  const x = await create({ title: 'X', scope_key: day2 })
  const y = await create({ title: 'Y', scope_key: day2 })
  const z = await create({ title: 'Z', scope_key: day1 })
  const movedZ = await request(`/api/entries/${z.id}/move`, 'POST', { scope: 'day', scope_key: day2, base_version: z.version })
  assert.equal(movedZ.status, 200)
  const zAfter = await movedZ.json() as { sort_order: number; version: number }
  assert.equal(zAfter.sort_order, 2)
  const day2Rows = await (await request(`/api/entries?scope=day&scope_key=${day2}`)).json() as { id: string; sort_order: number }[]
  assert.deepEqual(day2Rows.map(r => [r.id, r.sort_order]), [[x.id, 0], [y.id, 1], [z.id, 2]])
  // Same-scope move without target_index/sort_order is a no-op
  const noopZ = await request(`/api/entries/${z.id}/move`, 'POST', { scope: 'day', scope_key: day2, base_version: zAfter.version })
  assert.equal(noopZ.status, 200)
  assert.equal((await noopZ.json() as { version: number }).version, zAfter.version)
})
