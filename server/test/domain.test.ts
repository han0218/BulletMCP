import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { createApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'
import { scopeKeys, today } from '../src/time.ts'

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

test('forwarded_to tracks latest non-deleted target across chains, completion, deletion and cycles without schema change', async t => {
  const { db, create, request } = journal(t)
  assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 2)

  const a = await create({ title: 'Follow up', scope: 'day', scope_key: '2025-01-01' })
  const b = await (await request(`/api/entries/${a.id}/migrate`, 'POST', { scope: 'day', scope_key: '2025-01-05' })).json() as { id: string }
  const c = await (await request(`/api/entries/${b.id}/migrate`, 'POST', { scope: 'week', scope_key: '2025-W02' })).json() as { id: string }

  // List and detail on origin A and intermediate B both trace to C (open)
  const listDay1 = await (await request('/api/entries?scope=day&scope_key=2025-01-01')).json() as any[]
  assert.deepEqual(listDay1[0].forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'open' })
  const detailA = await (await request(`/api/entries/${a.id}`)).json() as any
  assert.deepEqual(detailA.forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'open' })
  // Open entry C does not include forwarded_to
  const detailC = await (await request(`/api/entries/${c.id}`)).json() as any
  assert.equal(detailC.forwarded_to, undefined)

  // Completing C on the new date immediately reflects on A's forwarded_to without changing A.status
  assert.equal((await request(`/api/entries/${c.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const listAfterDone = await (await request('/api/entries?scope=day&scope_key=2025-01-01')).json() as any[]
  assert.equal(listAfterDone[0].status, 'migrated')
  assert.deepEqual(listAfterDone[0].forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'completed' })

  // Soft-deleting intermediate B does not break A -> C tracking
  assert.equal((await request(`/api/entries/${b.id}`, 'DELETE')).status, 200)
  const detailAfterDeleteB = await (await request(`/api/entries/${a.id}`)).json() as any
  assert.deepEqual(detailAfterDeleteB.forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'completed' })

  // Soft-deleting leaf C reports forwarded_to.status = 'deleted' on both list and detail
  assert.equal((await request(`/api/entries/${c.id}`, 'DELETE')).status, 200)
  const detailAfterDeleteC = await (await request(`/api/entries/${a.id}`)).json() as any
  assert.deepEqual(detailAfterDeleteC.forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'deleted' })
  const listAfterDeleteC = await (await request('/api/entries?scope=day&scope_key=2025-01-01')).json() as any[]
  assert.deepEqual(listAfterDeleteC[0].forwarded_to, { id: c.id, scope: 'week', scope_key: '2025-W02', status: 'deleted' })

  // Cycle protection: A -> X -> A does not loop infinitely
  const x = await create({ title: 'Cycle root', scope: 'day', scope_key: '2025-02-01' })
  const y = await (await request(`/api/entries/${x.id}/migrate`, 'POST', { scope: 'day', scope_key: '2025-02-02' })).json() as { id: string }
  db.prepare('UPDATE entries SET migrated_from = ? WHERE id = ?').run(y.id, x.id)
  const cycleDetail = await (await request(`/api/entries/${x.id}`)).json() as any
  assert.deepEqual(cycleDetail.forwarded_to, { id: y.id, scope: 'day', scope_key: '2025-02-02', status: 'open' })
})

test('cascade delete from origin atomically soft-deletes multi-hop target, supports Undo restore, and guards cycles', async t => {
  const { db, app, create, request } = journal(t)
  assert.equal(Number(db.prepare('PRAGMA user_version').get()!.user_version), 2)

  // Multi-hop chain: A (day 1) -> B (day 2) -> C (day 3, open)
  const a = await create({ title: 'Chain task', scope: 'day', scope_key: '2026-03-01' })
  const b = await (await request(`/api/entries/${a.id}/migrate`, 'POST', { scope: 'day', scope_key: '2026-03-02' })).json() as { id: string }
  const c = await (await request(`/api/entries/${b.id}/migrate`, 'POST', { scope: 'day', scope_key: '2026-03-03' })).json() as { id: string }

  // Invalid cascade query flag rejected with 400
  assert.equal((await request(`/api/entries/${a.id}?cascade=maybe`, 'DELETE')).status, 400)
  // Mixing restore_ids with non-undo field rejected with 400
  assert.equal((await request(`/api/entries/${a.id}`, 'PATCH', { title: 'Bad', restore_ids: [c.id] })).status, 400)

  // Subscribe to SSE to verify cascade delete emits entries change
  const controller = new AbortController()
  const stream = await app.request('/api/events', { headers: { authorization: 'Bearer api' }, signal: controller.signal })
  const reader = stream.body!.getReader()
  await reader.read()
  await reader.read()
  const nextEvent = reader.read()

  // Cascade delete from origin A atomically soft-deletes both A and latest target C
  const delRes = await request(`/api/entries/${a.id}?cascade=true`, 'DELETE')
  assert.equal(delRes.status, 200)
  const deleted = await delRes.json() as { deleted_at: number; cascaded_ids: string[] }
  assert.deepEqual(deleted.cascaded_ids, [c.id])
  assert.match(new TextDecoder().decode((await nextEvent).value), /entries/)
  controller.abort()
  await reader.cancel().catch(() => {})

  assert.equal((await request(`/api/entries/${a.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${c.id}`)).status, 404)
  assert.deepEqual(await (await request('/api/entries?scope=day&scope_key=2026-03-03')).json(), [])
  // Same deleted_at timestamp on both rows
  const rawC = db.prepare('SELECT deleted_at FROM entries WHERE id = ?').get(c.id) as { deleted_at: number }
  assert.equal(rawC.deleted_at, deleted.deleted_at)

  // Unrelated deleted entry with a different deleted_at must NOT be restored by restore_ids
  const unrelated = await create({ title: 'Unrelated', scope: 'day', scope_key: '2026-03-05' })
  assert.equal((await request(`/api/entries/${unrelated.id}`, 'DELETE')).status, 200)
  // Ensure distinct timestamp for unrelated deletion
  db.prepare('UPDATE entries SET deleted_at = ? WHERE id = ?').run(deleted.deleted_at - 1000, unrelated.id)

  // Mismatched expected_deleted_at returns 409
  assert.equal((await request(`/api/entries/${a.id}`, 'PATCH', {
    deleted_at: null, restore_ids: [c.id], expected_deleted_at: deleted.deleted_at - 1,
  })).status, 409)

  // Undo with restore_ids + expected_deleted_at restores A and C (same batch), ignoring unrelated entry
  const undoRes = await request(`/api/entries/${a.id}`, 'PATCH', {
    deleted_at: null, restore_ids: [...deleted.cascaded_ids, unrelated.id], expected_deleted_at: deleted.deleted_at,
  })
  assert.equal(undoRes.status, 200)
  const restored = await undoRes.json() as { deleted_at: null; version: number; restored_ids: string[] }
  assert.equal(restored.deleted_at, null)
  assert.deepEqual(restored.restored_ids, [c.id])
  const detailA = await (await request(`/api/entries/${a.id}`)).json() as any
  assert.deepEqual(detailA.forwarded_to, { id: c.id, scope: 'day', scope_key: '2026-03-03', status: 'open' })
  const detailC = await (await request(`/api/entries/${c.id}`)).json() as { version: number }
  assert.equal((await request(`/api/entries/${unrelated.id}`)).status, 404)

  // Repeated Undo on already-restored entries is strictly idempotent (no writes, no version bumps)
  const repeatUndo = await request(`/api/entries/${a.id}`, 'PATCH', {
    deleted_at: null, restore_ids: deleted.cascaded_ids, expected_deleted_at: deleted.deleted_at,
  })
  assert.equal(repeatUndo.status, 200)
  const repeatPayload = await repeatUndo.json() as { version: number; restored_ids: string[] }
  assert.equal(repeatPayload.version, restored.version)
  assert.deepEqual(repeatPayload.restored_ids, [])
  assert.equal((await (await request(`/api/entries/${c.id}`)).json() as { version: number }).version, detailC.version)
  const plainRepeatUndo = await request(`/api/entries/${a.id}`, 'PATCH', { deleted_at: null })
  assert.equal(plainRepeatUndo.status, 200)
  assert.equal((await plainRepeatUndo.json() as { version: number }).version, restored.version)

  // Cascade delete again and Undo with cascade: true also restores both
  assert.equal((await request(`/api/entries/${a.id}?cascade=true`, 'DELETE')).status, 200)
  assert.equal((await request(`/api/entries/${c.id}`)).status, 404)
  const cascadeUndo = await request(`/api/entries/${a.id}`, 'PATCH', { deleted_at: null, cascade: true })
  assert.equal(cascadeUndo.status, 200)
  assert.equal((await request(`/api/entries/${a.id}`)).status, 200)
  assert.equal((await request(`/api/entries/${c.id}`)).status, 200)

  // Cycle protection during cascade delete (X -> Y -> X) terminates cleanly
  const x = await create({ title: 'Cycle A', scope: 'day', scope_key: '2026-04-01' })
  const y = await (await request(`/api/entries/${x.id}/migrate`, 'POST', { scope: 'day', scope_key: '2026-04-02' })).json() as { id: string }
  db.prepare('UPDATE entries SET migrated_from = ? WHERE id = ?').run(y.id, x.id)
  const cycleDel = await request(`/api/entries/${x.id}?cascade=true`, 'DELETE')
  assert.equal(cycleDel.status, 200)
  assert.deepEqual((await cycleDel.json() as { cascaded_ids: string[] }).cascaded_ids, [y.id])
  assert.equal((await request(`/api/entries/${x.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${y.id}`)).status, 404)
})

test('migrate with reassign moves open target in-place without duplicates, creates new copy if target completed/deleted, and broadcasts SSE', async t => {
  const { db, app, create, request } = journal(t)
  const origin = await create({ title: 'Ship release', scope: 'day', scope_key: '2027-01-01' })
  const openSub = await create({ title: 'Open sub', scope: 'day', scope_key: '2027-01-01', parent_id: origin.id })
  const firstTarget = await (await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-01-05' })).json() as { id: string; version: number }
  const firstTargetDetail = await (await request(`/api/entries/${firstTarget.id}`)).json() as { children: { id: string; scope_key: string }[] }
  assert.equal(firstTargetDetail.children.length, 1)
  const migratedSubId = firstTargetDetail.children[0].id
  assert.notEqual(migratedSubId, openSub.id)

  // Without reassign=true, migrating a migrated/scheduled entry still returns 400
  assert.equal((await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-01-10' })).status, 400)
  // Invalid reassign flag type returns 400
  assert.equal((await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-01-10', reassign: 'yes' })).status, 400)
  // Reassigning to exact same pointed scope+key returns 400
  assert.equal((await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-01-05', reassign: true })).status, 400)

  // Subscribe to SSE to verify reassign broadcasts entries event
  const controller = new AbortController()
  const stream = await app.request('/api/events', { headers: { authorization: 'Bearer api' }, signal: controller.signal })
  const reader = stream.body!.getReader()
  await reader.read() // : connected
  await reader.read() // event: ready
  const nextEvent = reader.read()

  const originBefore = await (await request(`/api/entries/${origin.id}`)).json() as { version: number; status: string }
  const countBefore = Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE parent_id IS NULL').get()!.n)

  // 1. Reassign open target to a future week pool -> moves in-place (no 3rd entry), origin status uses unified future/past rule ('scheduled')
  const reassignedPoolRes = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'week', scope_key: '2027-W03', reassign: true,
  })
  assert.equal(reassignedPoolRes.status, 201)
  const reassignedPool = await reassignedPoolRes.json() as { id: string; scope: string; scope_key: string; version: number }
  assert.equal(reassignedPool.id, firstTarget.id)
  assert.equal(reassignedPool.scope, 'week')
  assert.equal(reassignedPool.scope_key, '2027-W03')
  assert.equal(reassignedPool.version, firstTarget.version + 1)
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE parent_id IS NULL').get()!.n), countBefore)
  assert.match(new TextDecoder().decode((await nextEvent).value), /entries/)
  controller.abort()
  await reader.cancel().catch(() => {})

  // Open sub-entry of target moved together
  const movedSub = await (await request(`/api/entries/${migratedSubId}`)).json() as { scope: string; scope_key: string }
  assert.equal(movedSub.scope, 'week')
  assert.equal(movedSub.scope_key, '2027-W03')

  const originAfterPool = await (await request(`/api/entries/${origin.id}`)).json() as { version: number; status: string; forwarded_to: any }
  assert.equal(originAfterPool.status, 'scheduled')
  assert.equal(originAfterPool.version, originBefore.version + 1)
  assert.deepEqual(originAfterPool.forwarded_to, { id: firstTarget.id, scope: 'week', scope_key: '2027-W03', status: 'open' })

  // Reassign open target to a past day -> origin status becomes 'migrated' under unified rule
  const reassignedPastRes = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'day', scope_key: '2020-01-12', reassign: true,
  })
  assert.equal(reassignedPastRes.status, 201)
  assert.equal((await reassignedPastRes.json() as { id: string }).id, firstTarget.id)
  const originAfterDay = await (await request(`/api/entries/${origin.id}`)).json() as { version: number; status: string; forwarded_to: any }
  assert.equal(originAfterDay.status, 'migrated')
  assert.equal(originAfterDay.version, originAfterPool.version + 1)
  assert.deepEqual(originAfterDay.forwarded_to, { id: firstTarget.id, scope: 'day', scope_key: '2020-01-12', status: 'open' })

  // 2. Complete the target, then reassign from origin -> creates a brand-new open task linked to origin.id
  assert.equal((await request(`/api/entries/${firstTarget.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const afterCompleteRes = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'day', scope_key: '2027-01-20', reassign: true,
  })
  assert.equal(afterCompleteRes.status, 201)
  const brandNew = await afterCompleteRes.json() as { id: string; status: string; migrated_from: string; scope: string; scope_key: string }
  assert.notEqual(brandNew.id, firstTarget.id)
  assert.equal(brandNew.status, 'open')
  assert.equal(brandNew.migrated_from, origin.id)
  assert.equal(brandNew.scope, 'day')
  assert.equal(brandNew.scope_key, '2027-01-20')

  // Original's forwarded_to now points to the newly created open entry and version incremented
  const originFinal = await (await request(`/api/entries/${origin.id}`)).json() as { version: number; forwarded_to: any }
  assert.equal(originFinal.version, originAfterDay.version + 1)
  assert.deepEqual(originFinal.forwarded_to, { id: brandNew.id, scope: 'day', scope_key: '2027-01-20', status: 'open' })

  // 3. Soft-delete the latest target, then reassign (even to the same scope_key) -> creates another new open task
  assert.equal((await request(`/api/entries/${brandNew.id}`, 'DELETE')).status, 200)
  const originDeletedTarget = await (await request(`/api/entries/${origin.id}`)).json() as { forwarded_to: any }
  assert.deepEqual(originDeletedTarget.forwarded_to, { id: brandNew.id, scope: 'day', scope_key: '2027-01-20', status: 'deleted' })
  const afterDeleteRes = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'day', scope_key: '2027-01-20', reassign: true,
  })
  assert.equal(afterDeleteRes.status, 201)
  const afterDelete = await afterDeleteRes.json() as { id: string; status: string; migrated_from: string; scope: string; scope_key: string }
  assert.notEqual(afterDelete.id, brandNew.id)
  assert.equal(afterDelete.status, 'open')
  assert.equal(afterDelete.migrated_from, origin.id)
  assert.equal(afterDelete.scope, 'day')
  assert.equal(afterDelete.scope_key, '2027-01-20')
})

test('reassign applies unified past/current/future status rule across all scopes and moves completed/cancelled/migrated sub-entries together', async t => {
  const { create, request } = journal(t)
  const currentKeys = scopeKeys(today('Asia/Shanghai'))
  const origin = await create({ title: 'Status matrix', scope: 'day', scope_key: '2019-06-01' })
  const initialTarget = await (await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2019-06-02' })).json() as { id: string }

  const cases: { scope: 'day' | 'week' | 'month' | 'year'; key: string; expected: 'migrated' | 'scheduled' }[] = [
    // Past
    { scope: 'day', key: '2020-01-10', expected: 'migrated' },
    { scope: 'week', key: '2020-W02', expected: 'migrated' },
    { scope: 'month', key: '2020-02', expected: 'migrated' },
    { scope: 'year', key: '2020', expected: 'migrated' },
    // Current period
    { scope: 'day', key: currentKeys.day, expected: 'migrated' },
    { scope: 'week', key: currentKeys.week, expected: 'migrated' },
    { scope: 'month', key: currentKeys.month, expected: 'migrated' },
    { scope: 'year', key: currentKeys.year, expected: 'migrated' },
    // Future
    { scope: 'day', key: '9999-01-10', expected: 'scheduled' },
    { scope: 'week', key: '9999-W02', expected: 'scheduled' },
    { scope: 'month', key: '9999-02', expected: 'scheduled' },
    { scope: 'year', key: '9999', expected: 'scheduled' },
  ]
  for (const item of cases) {
    const res = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
      scope: item.scope, scope_key: item.key, reassign: true,
    })
    assert.equal(res.status, 201, `${item.scope}:${item.key}`)
    assert.equal((await res.json() as { id: string }).id, initialTarget.id)
    const detail = await (await request(`/api/entries/${origin.id}`)).json() as { status: string }
    assert.equal(detail.status, item.expected, `${item.scope}:${item.key}`)
  }

  // In-place reassign moves ALL non-deleted sub-entries (open, completed, cancelled, migrated) and bumps their versions
  const parentOrigin = await create({ title: 'Parent with mixed subs', scope: 'day', scope_key: '2027-03-01' })
  const targetParent = await (await request(`/api/entries/${parentOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-02' })).json() as { id: string }
  const subOpen = await create({ title: 'Sub open', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })
  const subDone = await create({ title: 'Sub done', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })
  const subCancel = await create({ title: 'Sub cancel', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })
  const subMigrated = await create({ title: 'Sub migrated', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })
  const subArchived = await create({ title: 'Sub archived', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })
  const subDeleted = await create({ title: 'Sub deleted', scope: 'day', scope_key: '2027-03-02', parent_id: targetParent.id })

  const doneAfter = await (await request(`/api/entries/${subDone.id}`, 'PATCH', { status: 'completed' })).json() as { version: number }
  const cancelAfter = await (await request(`/api/entries/${subCancel.id}`, 'PATCH', { status: 'cancelled' })).json() as { version: number }
  assert.equal((await request(`/api/entries/${subMigrated.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-10' })).status, 201)
  const migratedSubBefore = await (await request(`/api/entries/${subMigrated.id}`)).json() as { version: number }
  assert.equal((await request(`/api/entries/${subArchived.id}`, 'PATCH', { archived: 1 })).status, 200)
  assert.equal((await request(`/api/entries/${subDeleted.id}`, 'DELETE')).status, 200)

  const reassignRes = await request(`/api/entries/${parentOrigin.id}/migrate`, 'POST', {
    scope: 'month', scope_key: '2027-04', reassign: true,
  })
  assert.equal(reassignRes.status, 201)
  assert.equal((await reassignRes.json() as { id: string }).id, targetParent.id)

  for (const [subId, prevVersion] of [
    [subOpen.id, subOpen.version],
    [subDone.id, doneAfter.version],
    [subCancel.id, cancelAfter.version],
    [subMigrated.id, migratedSubBefore.version],
  ] as const) {
    const subDetail = await (await request(`/api/entries/${subId}`)).json() as { scope: string; scope_key: string; version: number }
    assert.equal(subDetail.scope, 'month')
    assert.equal(subDetail.scope_key, '2027-04')
    assert.equal(subDetail.version, prevVersion + 1)
  }
  // Archived sub-entry remains untouched (matching moveTree behavior)
  const archivedRow = await (await request(`/api/entries/${subArchived.id}`)).json() as { scope_key: string }
  assert.equal(archivedRow.scope_key, '2027-03-02')
  // Soft-deleted sub-entry remains soft-deleted
  assert.equal((await request(`/api/entries/${subDeleted.id}`)).status, 404)
})

test('migrate with reassign back to origin undoes migration, pulls back target edits and sub-entries without duplicates, and broadcasts SSE', async t => {
  const { db, app, create, request } = journal(t)
  const originDay = '2026-12-24'
  const futureDay = '2026-12-31'

  const origin = await create({ title: 'Original task', content_md: 'v1', scope: 'day', scope_key: originDay })
  const childOpen = await create({ title: 'Sub open', content_md: 'sub v1', scope: 'day', scope_key: originDay, parent_id: origin.id })
  const childDone = await create({ title: 'Sub done', scope: 'day', scope_key: originDay, parent_id: origin.id })
  assert.equal((await request(`/api/entries/${childDone.id}`, 'PATCH', { status: 'completed' })).status, 200)

  // Move forward from Dec 24 -> Dec 31
  const target = await (await request(`/api/entries/${origin.id}/migrate`, 'POST', { scope: 'day', scope_key: futureDay })).json() as { id: string; version: number }
  const targetDetail = await (await request(`/api/entries/${target.id}`)).json() as { version: number; children: { id: string; version: number }[] }
  assert.equal(targetDetail.children.length, 1)
  const copiedSub = targetDetail.children[0]

  // Edit target, edit its migrated sub-entry (including status), and add a new sub-entry on Dec 31
  assert.equal((await request(`/api/entries/${target.id}`, 'PATCH', {
    title: 'Edited on Dec 31', content_md: 'Updated note body', type: 'note', base_version: targetDetail.version,
  })).status, 200)
  assert.equal((await request(`/api/entries/${copiedSub.id}`, 'PATCH', {
    title: 'Edited sub on Dec 31', content_md: 'sub v2', status: 'completed', base_version: copiedSub.version,
  })).status, 200)
  const addedSub = await create({ title: 'Added on Dec 31', scope: 'day', scope_key: futureDay, parent_id: target.id })

  // Subscribe to SSE to confirm return-to-origin broadcasts entries change
  const controller = new AbortController()
  const stream = await app.request('/api/events', { headers: { authorization: 'Bearer api' }, signal: controller.signal })
  const reader = stream.body!.getReader()
  await reader.read()
  await reader.read()
  const nextEvent = reader.read()

  const originBefore = await (await request(`/api/entries/${origin.id}`)).json() as { version: number; status: string }
  assert.equal(originBefore.status, 'scheduled')

  // Move back to origin (Dec 24) with reassign: true -> undoes migration in-place
  const backRes = await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'day', scope_key: originDay, reassign: true,
  })
  assert.equal(backRes.status, 201)
  const restored = await backRes.json() as {
    id: string; status: string; title: string; content_md: string; type: string
    scope: string; scope_key: string; version: number; forwarded_to?: unknown
  }
  assert.equal(restored.id, origin.id)
  assert.equal(restored.status, 'open')
  assert.equal(restored.title, 'Edited on Dec 31')
  assert.equal(restored.content_md, 'Updated note body')
  assert.equal(restored.type, 'note')
  assert.equal(restored.scope, 'day')
  assert.equal(restored.scope_key, originDay)
  assert.equal(restored.version, originBefore.version + 1)
  assert.equal(restored.forwarded_to, undefined)
  assert.match(new TextDecoder().decode((await nextEvent).value), /entries/)
  controller.abort()
  await reader.cancel().catch(() => {})

  // Remote Dec 31 copy is removed (no duplicates)
  assert.equal((await request(`/api/entries/${target.id}`)).status, 404)
  assert.deepEqual(await (await request(`/api/entries?scope=day&scope_key=${futureDay}`)).json(), [])

  // Dec 24 contains exactly one active entry with all reconciled sub-entries
  const day24List = await (await request(`/api/entries?scope=day&scope_key=${originDay}`)).json() as { id: string; status: string }[]
  assert.deepEqual(day24List.map(row => [row.id, row.status]), [[origin.id, 'open']])
  const restoredDetail = await (await request(`/api/entries/${origin.id}`)).json() as {
    children: { id: string; title: string; content_md: string; status: string; scope_key: string }[]
  }
  const byId = new Map(restoredDetail.children.map(child => [child.id, child]))
  assert.equal(restoredDetail.children.length, 3)
  assert.equal(byId.get(childOpen.id)?.title, 'Edited sub on Dec 31')
  assert.equal(byId.get(childOpen.id)?.content_md, 'sub v2')
  assert.equal(byId.get(childOpen.id)?.status, 'completed')
  assert.equal(byId.get(childDone.id)?.status, 'completed')
  assert.equal(byId.get(addedSub.id)?.title, 'Added on Dec 31')
  assert.equal(byId.get(addedSub.id)?.scope_key, originDay)
  assert.equal((await request(`/api/entries/${copiedSub.id}`)).status, 404)

  // Moving the restored entry forward again later works cleanly with fresh forwarded_to
  const movedAgain = await (await request(`/api/entries/${origin.id}/migrate`, 'POST', {
    scope: 'day', scope_key: '2027-01-05',
  })).json() as { id: string }
  const originAfterAgain = await (await request(`/api/entries/${origin.id}`)).json() as { forwarded_to: any }
  assert.deepEqual(originAfterAgain.forwarded_to, { id: movedAgain.id, scope: 'day', scope_key: '2027-01-05', status: 'open' })

  // Multi-hop chain (A -> B -> C): returning A to origin removes active leaf C AND intermediate placeholder B, and restores A with C's edits
  const hopA = await create({ title: 'Hop A', scope: 'day', scope_key: '2027-02-01' })
  const hopB = await (await request(`/api/entries/${hopA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-05' })).json() as { id: string }
  const hopC = await (await request(`/api/entries/${hopB.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-10' })).json() as { id: string; version: number }
  assert.equal((await request(`/api/entries/${hopC.id}`, 'PATCH', { title: 'Hop C edited', base_version: hopC.version })).status, 200)
  const hopBack = await request(`/api/entries/${hopA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-01', reassign: true })
  assert.equal(hopBack.status, 201)
  const hopRestored = await hopBack.json() as { id: string; status: string; title: string }
  assert.equal(hopRestored.id, hopA.id)
  assert.equal(hopRestored.status, 'open')
  assert.equal(hopRestored.title, 'Hop C edited')
  assert.equal((await request(`/api/entries/${hopC.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${hopB.id}`)).status, 404)
  assert.deepEqual(await (await request('/api/entries?scope=day&scope_key=2027-02-05')).json(), [])
  assert.deepEqual(await (await request('/api/entries?scope=day&scope_key=2027-02-10')).json(), [])

  // Multi-hop chain (X -> Y -> Z): returning intermediate Y to its own date keeps ancestor X pointing to live Y (no broken pointer to deleted Z)
  const midX = await create({ title: 'Mid X', scope: 'day', scope_key: '2027-02-15' })
  const midY = await (await request(`/api/entries/${midX.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-18' })).json() as { id: string }
  const midZ = await (await request(`/api/entries/${midY.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-22' })).json() as { id: string; version: number }
  assert.equal((await request(`/api/entries/${midZ.id}`, 'PATCH', { title: 'Mid Z edited', base_version: midZ.version })).status, 200)
  const midYBack = await request(`/api/entries/${midY.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-18', reassign: true })
  assert.equal(midYBack.status, 201)
  assert.equal((await midYBack.json() as { id: string; status: string; title: string }).title, 'Mid Z edited')
  assert.equal((await request(`/api/entries/${midZ.id}`)).status, 404)
  const midXDetail = await (await request(`/api/entries/${midX.id}`)).json() as { status: string; forwarded_to: any }
  assert.equal(midXDetail.status, 'scheduled')
  assert.deepEqual(midXDetail.forwarded_to, { id: midY.id, scope: 'day', scope_key: '2027-02-18', status: 'open' })
  // Subsequently returning X to its origin cleanly pulls Y's latest content and removes Y
  const midXBack = await request(`/api/entries/${midX.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-02-15', reassign: true })
  assert.equal(midXBack.status, 201)
  assert.equal((await midXBack.json() as { id: string; status: string; title: string }).title, 'Mid Z edited')
  assert.equal((await request(`/api/entries/${midY.id}`)).status, 404)
  assert.deepEqual(await (await request('/api/entries?scope=day&scope_key=2027-02-18')).json(), [])

  // Returning to origin when target was completed/cancelled reconciles edited and added sub-entries while keeping historical target subtree intact
  for (const terminalStatus of ['completed', 'cancelled'] as const) {
    const baseDay = terminalStatus === 'completed' ? '2027-03-10' : '2027-03-12'
    const remoteDay = terminalStatus === 'completed' ? '2027-03-15' : '2027-03-17'
    const termOrigin = await create({ title: `Root ${terminalStatus}`, content_md: 'root v1', scope: 'day', scope_key: baseDay })
    const termOrigChild = await create({ title: 'Child old', content_md: 'child v1', scope: 'day', scope_key: baseDay, parent_id: termOrigin.id })
    const termTarget = await (await request(`/api/entries/${termOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: remoteDay })).json() as { id: string }
    const termTargetDetail = await (await request(`/api/entries/${termTarget.id}`)).json() as { version: number; children: { id: string; version: number }[] }
    const termCopiedChild = termTargetDetail.children[0]
    assert.equal((await request(`/api/entries/${termTarget.id}`, 'PATCH', {
      title: `Root edited ${terminalStatus}`, content_md: 'root v2', type: 'note', base_version: termTargetDetail.version,
    })).status, 200)
    assert.equal((await request(`/api/entries/${termCopiedChild.id}`, 'PATCH', {
      title: 'Child edited', content_md: 'child v2', status: 'completed', base_version: termCopiedChild.version,
    })).status, 200)
    const termAddedChild = await create({ title: 'Child added', content_md: 'added body', scope: 'day', scope_key: remoteDay, parent_id: termTarget.id })
    assert.equal((await request(`/api/entries/${termTarget.id}`, 'PATCH', { status: terminalStatus })).status, 200)

    const reopenRes = await request(`/api/entries/${termOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: baseDay, reassign: true })
    assert.equal(reopenRes.status, 201)
    const reopened = await reopenRes.json() as { id: string; status: string; title: string; content_md: string; type: string }
    assert.equal(reopened.id, termOrigin.id)
    assert.equal(reopened.status, 'open')
    assert.equal(reopened.title, `Root edited ${terminalStatus}`)
    assert.equal(reopened.content_md, 'root v2')
    assert.equal(reopened.type, 'note')

    const reopenedDetail = await (await request(`/api/entries/${termOrigin.id}`)).json() as {
      children: { id: string; title: string; content_md: string; status: string; scope_key: string }[]
    }
    assert.equal(reopenedDetail.children.length, 2)
    const restoredChild = reopenedDetail.children.find(c => c.id === termOrigChild.id)!
    assert.equal(restoredChild.title, 'Child edited')
    assert.equal(restoredChild.content_md, 'child v2')
    assert.equal(restoredChild.status, 'completed')
    const copiedNewChild = reopenedDetail.children.find(c => c.id !== termOrigChild.id)!
    assert.equal(copiedNewChild.title, 'Child added')
    assert.equal(copiedNewChild.content_md, 'added body')
    assert.equal(copiedNewChild.scope_key, baseDay)
    assert.notEqual(copiedNewChild.id, termAddedChild.id)

    // Historical completed/cancelled target and its subtree remain completely intact
    const remoteAfter = await (await request(`/api/entries/${termTarget.id}`)).json() as { status: string; children: { id: string; title: string }[] }
    assert.equal(remoteAfter.status, terminalStatus)
    assert.deepEqual(remoteAfter.children.map(c => c.id), [termCopiedChild.id, termAddedChild.id])
    assert.equal(((await (await request(`/api/entries?scope=day&scope_key=${baseDay}`)).json()) as any[]).length, 1)
  }

  // Returning to origin when target was deleted restores origin directly without duplicate
  const delOrigin = await create({ title: 'Deleted target flow', scope: 'day', scope_key: '2027-03-20' })
  const delTarget = await (await request(`/api/entries/${delOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-25' })).json() as { id: string }
  assert.equal((await request(`/api/entries/${delTarget.id}`, 'DELETE')).status, 200)
  const restoreFromDel = await request(`/api/entries/${delOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-20', reassign: true })
  assert.equal(restoreFromDel.status, 201)
  assert.equal((await restoreFromDel.json() as { id: string; status: string }).status, 'open')
  assert.equal(((await (await request('/api/entries?scope=day&scope_key=2027-03-20')).json()) as any[]).length, 1)

  // Repointing a further-migrated sub-entry increments the dependent entry's version inside the transaction
  const repointRoot = await create({ title: 'Repoint root', scope: 'day', scope_key: '2027-03-26' })
  const repointOrigChild = await create({ title: 'Repoint child', scope: 'day', scope_key: '2027-03-26', parent_id: repointRoot.id })
  const repointTarget = await (await request(`/api/entries/${repointRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-28' })).json() as { id: string }
  const repointTargetChild = ((await (await request(`/api/entries/${repointTarget.id}`)).json()) as { children: { id: string }[] }).children[0]
  const repointDep = await (await request(`/api/entries/${repointTargetChild.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-30' })).json() as { id: string; version: number }
  assert.equal((await request(`/api/entries/${repointRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-03-26', reassign: true })).status, 201)
  const depAfter = await (await request(`/api/entries/${repointDep.id}`)).json() as { version: number; migrated_from: string }
  assert.equal(depAfter.migrated_from, repointOrigChild.id)
  assert.equal(depAfter.version, repointDep.version + 1)

  // Returning a forwarded sub-entry to origin promotes any children added to its top-level copy (preserving 2-level nesting)
  const parentRow = await create({ title: 'Parent host', scope: 'day', scope_key: '2027-04-01' })
  const subOrigin = await create({ title: 'Sub origin', scope: 'day', scope_key: '2027-04-01', parent_id: parentRow.id })
  const subTarget = await (await request(`/api/entries/${subOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-04-05' })).json() as { id: string }
  const grandChild = await create({ title: 'Nested under moved sub', scope: 'day', scope_key: '2027-04-05', parent_id: subTarget.id })
  const subBack = await request(`/api/entries/${subOrigin.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-04-01', reassign: true })
  assert.equal(subBack.status, 201)
  const promotedGrand = await (await request(`/api/entries/${grandChild.id}`)).json() as { parent_id: string | null; scope_key: string }
  assert.equal(promotedGrand.parent_id, null)
  assert.equal(promotedGrand.scope_key, '2027-04-01')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries WHERE parent_id = ? AND deleted_at IS NULL').get(subOrigin.id)!.n, 0)
})

test('return-to-origin reconciles intermediate sub-entries, deleted targets, and independently forwarded children while upholding all DB invariants', async t => {
  const { db, create, request } = journal(t)

  const assertGraphInvariants = (label: string) => {
    const orphans = db.prepare(`
      SELECT c.id, c.parent_id FROM entries c
      JOIN entries p ON c.parent_id = p.id
      WHERE c.deleted_at IS NULL AND p.deleted_at IS NOT NULL
    `).all()
    assert.deepEqual(orphans, [], `${label}: live children must not point to soft-deleted parents`)

    const danglingMigratedFrom = db.prepare(`
      SELECT c.id, c.migrated_from FROM entries c
      JOIN entries src ON c.migrated_from = src.id
      WHERE c.deleted_at IS NULL AND src.deleted_at IS NOT NULL
    `).all()
    assert.deepEqual(danglingMigratedFrom, [], `${label}: live entries must not have migrated_from pointing to deleted entries`)

    const liveForwarded = db.prepare(`
      SELECT id, archived FROM entries WHERE deleted_at IS NULL AND status IN ('migrated', 'scheduled')
    `).all() as { id: string; archived: number }[]
    for (const row of liveForwarded) {
      const hasOutbound = db.prepare('SELECT 1 FROM entries WHERE migrated_from = ? LIMIT 1').get(row.id)
      assert.ok(hasOutbound, `${label}: non-deleted forwarded entry ${row.id} must not be a dead placeholder`)
      if (row.archived === 0) {
        // Walk forward chain to leaf: an active visible forwarded entry must not terminate at an archived copy
        let cursor = row.id
        const seen = new Set([cursor])
        let leaf: { id: string; status: string; archived: number; deleted_at: number | null; parent_id: string | null } | undefined
        while (true) {
          const next = db.prepare(`
            SELECT id, status, archived, deleted_at, parent_id FROM entries
            WHERE migrated_from = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
          `).get(cursor) as typeof leaf
          if (!next || seen.has(next.id)) break
          seen.add(next.id)
          leaf = next
          if (next.deleted_at === null && next.status !== 'migrated' && next.status !== 'scheduled') break
          cursor = next.id
        }
        assert.ok(leaf, `${label}: active forwarded entry ${row.id} must resolve to a leaf`)
        if (leaf.deleted_at === null) {
          assert.equal(leaf.archived, 0, `${label}: active forwarded entry ${row.id} must not terminate at archived row ${leaf.id}`)
          if (leaf.parent_id) {
            const parent = db.prepare('SELECT archived, deleted_at FROM entries WHERE id = ?').get(leaf.parent_id) as { archived: number; deleted_at: number | null }
            assert.equal(parent.deleted_at, null, `${label}: leaf ${leaf.id} parent must not be deleted`)
            assert.equal(parent.archived, 0, `${label}: leaf ${leaf.id} parent must not be archived`)
          }
        }
      }
    }
  }

  // 1. Multi-hop A -> B -> C with:
  //    (a) intermediate-only completed child on B ("Done only on B")
  //    (b) open child created on B and copied to C ("Open on B") -> no dangling migrated_from
  //    (c) origin child copied to B and independently migrated to D -> repointed to origin child with version bump
  //    (d) new child created on B and independently migrated to E -> reparented onto A keeping live link to E
  const a = await create({ title: 'Multi root', scope: 'day', scope_key: '2027-05-01' })
  const aOrigChild = await create({ title: 'A orig child', scope: 'day', scope_key: '2027-05-01', parent_id: a.id })
  const b = await (await request(`/api/entries/${a.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-05-05' })).json() as { id: string }
  const bOrigChild = ((await (await request(`/api/entries/${b.id}`)).json()) as { children: { id: string }[] }).children[0]
  const doneOnlyOnB = await create({ title: 'Done only on B', scope: 'day', scope_key: '2027-05-05', parent_id: b.id })
  assert.equal((await request(`/api/entries/${doneOnlyOnB.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const openOnB = await create({ title: 'Open on B', scope: 'day', scope_key: '2027-05-05', parent_id: b.id })
  const d = await (await request(`/api/entries/${bOrigChild.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-05-20' })).json() as { id: string; version: number }
  const bNewFwd = await create({ title: 'B new forwarded', scope: 'day', scope_key: '2027-05-05', parent_id: b.id })
  const e = await (await request(`/api/entries/${bNewFwd.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-05-22' })).json() as { id: string }
  const c = await (await request(`/api/entries/${b.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-05-10' })).json() as { id: string }
  const openOnC = ((await (await request(`/api/entries/${c.id}`)).json()) as { children: { id: string }[] }).children[0]
  assert.ok(openOnC)

  assert.equal((await request(`/api/entries/${a.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-05-01', reassign: true })).status, 201)
  assertGraphInvariants('multi-hop intermediate subtree')

  const aDetail = await (await request(`/api/entries/${a.id}`)).json() as {
    status: string
    children: { id: string; title: string; status: string; scope_key: string; migrated_from: string | null; forwarded_to?: any }[]
  }
  assert.equal(aDetail.status, 'open')
  const aChildrenByTitle = new Map(aDetail.children.map(child => [child.title, child]))
  assert.equal(aChildrenByTitle.get('Done only on B')?.status, 'completed')
  assert.equal(aChildrenByTitle.get('Done only on B')?.scope_key, '2027-05-01')
  assert.equal(aChildrenByTitle.get('Done only on B')?.migrated_from, null)
  assert.equal(aChildrenByTitle.get('Open on B')?.status, 'open')
  assert.equal(aChildrenByTitle.get('Open on B')?.migrated_from, null)
  assert.equal(aChildrenByTitle.get('A orig child')?.id, aOrigChild.id)
  assert.deepEqual(aChildrenByTitle.get('A orig child')?.forwarded_to, { id: d.id, scope: 'day', scope_key: '2027-05-20', status: 'open' })
  assert.deepEqual(aChildrenByTitle.get('B new forwarded')?.forwarded_to, { id: e.id, scope: 'day', scope_key: '2027-05-22', status: 'open' })
  const dAfter = await (await request(`/api/entries/${d.id}`)).json() as { migrated_from: string; version: number }
  assert.equal(dAfter.migrated_from, aOrigChild.id)
  assert.equal(dAfter.version, d.version + 1)
  assert.equal((await request(`/api/entries/${openOnB.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${b.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${c.id}`)).status, 404)

  // 2. Deleted remote target with open, completed, added, and independently-forwarded sub-entries
  const delRoot = await create({ title: 'Del root', scope: 'day', scope_key: '2027-06-01' })
  const delOrigOpen = await create({ title: 'Origin open child', scope: 'day', scope_key: '2027-06-01', parent_id: delRoot.id })
  const delOrigExt = await create({ title: 'Origin ext child', scope: 'day', scope_key: '2027-06-01', parent_id: delRoot.id })
  const delOrigDone = await create({ title: 'Origin done child', scope: 'day', scope_key: '2027-06-01', parent_id: delRoot.id })
  assert.equal((await request(`/api/entries/${delOrigDone.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const delTarget = await (await request(`/api/entries/${delRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-06-05' })).json() as { id: string }
  const delTargetChildren = ((await (await request(`/api/entries/${delTarget.id}`)).json()) as { children: { id: string; title: string }[] }).children
  const delTargetExt = delTargetChildren.find(child => child.title === 'Origin ext child')!
  const extTarget = await (await request(`/api/entries/${delTargetExt.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-06-20' })).json() as { id: string; version: number }
  const delTargetAdded = await create({ title: 'Added before delete', scope: 'day', scope_key: '2027-06-05', parent_id: delTarget.id })
  const delTargetDone = await create({ title: 'Done before delete', scope: 'day', scope_key: '2027-06-05', parent_id: delTarget.id })
  assert.equal((await request(`/api/entries/${delTargetDone.id}`, 'PATCH', { status: 'completed' })).status, 200)
  assert.equal((await request(`/api/entries/${delTarget.id}`, 'DELETE')).status, 200)

  assert.equal((await request(`/api/entries/${delRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-06-01', reassign: true })).status, 201)
  assertGraphInvariants('deleted remote target')

  const delRestored = await (await request(`/api/entries/${delRoot.id}`)).json() as {
    status: string
    children: { id: string; status: string; forwarded_to?: any }[]
  }
  assert.equal(delRestored.status, 'open')
  const delChildrenById = new Map(delRestored.children.map(child => [child.id, child]))
  assert.equal(delChildrenById.get(delOrigOpen.id)?.status, 'open')
  assert.equal(delChildrenById.get(delOrigOpen.id)?.forwarded_to, undefined)
  assert.equal(delChildrenById.get(delOrigDone.id)?.status, 'completed')
  assert.equal(delChildrenById.get(delOrigExt.id)?.status, 'scheduled')
  assert.deepEqual(delChildrenById.get(delOrigExt.id)?.forwarded_to, { id: extTarget.id, scope: 'day', scope_key: '2027-06-20', status: 'open' })
  const extAfter = await (await request(`/api/entries/${extTarget.id}`)).json() as { migrated_from: string; version: number }
  assert.equal(extAfter.migrated_from, delOrigExt.id)
  assert.equal(extAfter.version, extTarget.version + 1)
  assert.equal((await request(`/api/entries/${delTargetAdded.id}`)).status, 404)
  assert.equal((await request(`/api/entries/${delTargetDone.id}`)).status, 404)

  // 3. Completed/cancelled target with a newly added child that was independently migrated -> no dead scheduled placeholder copied onto restored origin
  for (const terminalStatus of ['completed', 'cancelled'] as const) {
    const dayOrigin = terminalStatus === 'completed' ? '2027-07-01' : '2027-07-02'
    const dayRemote = terminalStatus === 'completed' ? '2027-07-05' : '2027-07-06'
    const dayLater = terminalStatus === 'completed' ? '2027-07-15' : '2027-07-16'
    const root = await create({ title: `Hist ${terminalStatus}`, scope: 'day', scope_key: dayOrigin })
    const remote = await (await request(`/api/entries/${root.id}/migrate`, 'POST', { scope: 'day', scope_key: dayRemote })).json() as { id: string }
    const normalAdded = await create({ title: 'Normal added', scope: 'day', scope_key: dayRemote, parent_id: remote.id })
    const fwdAdded = await create({ title: 'Forwarded added', scope: 'day', scope_key: dayRemote, parent_id: remote.id })
    const laterCopy = await (await request(`/api/entries/${fwdAdded.id}/migrate`, 'POST', { scope: 'day', scope_key: dayLater })).json() as { id: string }
    assert.equal((await request(`/api/entries/${remote.id}`, 'PATCH', { status: terminalStatus })).status, 200)

    assert.equal((await request(`/api/entries/${root.id}/migrate`, 'POST', { scope: 'day', scope_key: dayOrigin, reassign: true })).status, 201)
    assertGraphInvariants(`historical ${terminalStatus} target with forwarded child`)

    const restoredRoot = await (await request(`/api/entries/${root.id}`)).json() as {
      status: string
      children: { id: string; title: string; status: string }[]
    }
    assert.equal(restoredRoot.status, 'open')
    assert.deepEqual(restoredRoot.children.map(child => [child.title, child.status]), [['Normal added', 'open']])

    // Historical target keeps its own children intact, and the independently migrated copy still points to live fwdAdded
    const remoteAfter = await (await request(`/api/entries/${remote.id}`)).json() as {
      status: string
      children: { id: string; title: string; status: string; forwarded_to?: any }[]
    }
    assert.equal(remoteAfter.status, terminalStatus)
    assert.deepEqual(remoteAfter.children.map(child => child.id), [normalAdded.id, fwdAdded.id])
    assert.deepEqual(remoteAfter.children[1].forwarded_to, { id: laterCopy.id, scope: 'day', scope_key: dayLater, status: 'open' })
    const laterAfter = await (await request(`/api/entries/${laterCopy.id}`)).json() as { migrated_from: string }
    assert.equal(laterAfter.migrated_from, fwdAdded.id)
  }

  // 4. Archived open target with open, completed, independently-forwarded, and archived children:
  //    returning origin removes the archived open target so unarchiving it fails (404) and never creates duplicate open copies
  const archRoot = await create({ title: 'Arch root', scope: 'day', scope_key: '2027-08-01' })
  const archOrigOpen = await create({ title: 'Arch orig open', scope: 'day', scope_key: '2027-08-01', parent_id: archRoot.id })
  const archOrigExt = await create({ title: 'Arch orig ext', scope: 'day', scope_key: '2027-08-01', parent_id: archRoot.id })
  const archOrigSubArch = await create({ title: 'Arch orig sub', scope: 'day', scope_key: '2027-08-01', parent_id: archRoot.id })
  const archTarget = await (await request(`/api/entries/${archRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-08-05' })).json() as { id: string; version: number }
  const archTargetChildren = ((await (await request(`/api/entries/${archTarget.id}`)).json()) as { children: { id: string; title: string; version: number }[] }).children
  const archCopyOpen = archTargetChildren.find(child => child.title === 'Arch orig open')!
  const archCopyExt = archTargetChildren.find(child => child.title === 'Arch orig ext')!
  const archCopySubArch = archTargetChildren.find(child => child.title === 'Arch orig sub')!
  assert.equal((await request(`/api/entries/${archCopyOpen.id}`, 'PATCH', { title: 'Edited before archive', base_version: archCopyOpen.version })).status, 200)
  const archDoneOnB = await create({ title: 'Completed on archived B', scope: 'day', scope_key: '2027-08-05', parent_id: archTarget.id })
  assert.equal((await request(`/api/entries/${archDoneOnB.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const archExtLeaf = await (await request(`/api/entries/${archCopyExt.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-08-20' })).json() as { id: string; version: number }
  assert.equal((await request(`/api/entries/${archCopySubArch.id}`, 'PATCH', { archived: 1 })).status, 200)
  const archAddedHidden = await create({ title: 'Archived added on B', scope: 'day', scope_key: '2027-08-05', parent_id: archTarget.id })
  assert.equal((await request(`/api/entries/${archAddedHidden.id}`, 'PATCH', { archived: 1 })).status, 200)
  assert.equal((await request(`/api/entries/${archTarget.id}`, 'PATCH', { title: 'Arch target edited', archived: 1, base_version: archTarget.version })).status, 200)

  assert.equal((await request(`/api/entries/${archRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-08-01', reassign: true })).status, 201)
  assertGraphInvariants('archived open target')

  // Unarchiving the old archived target must fail (soft-deleted) so duplicate open tasks can never appear
  assert.equal((await request(`/api/entries/${archTarget.id}`, 'PATCH', { archived: 0 })).status, 404)
  const openCountForArchLineage = db.prepare(`
    SELECT COUNT(*) AS n FROM entries WHERE id IN (?, ?) AND status = 'open' AND deleted_at IS NULL
  `).get(archRoot.id, archTarget.id) as { n: number }
  assert.equal(openCountForArchLineage.n, 1)

  const archRestored = await (await request(`/api/entries/${archRoot.id}`)).json() as {
    status: string; title: string
    children: { id: string; title: string; status: string; scope_key: string; migrated_from: string | null; forwarded_to?: any }[]
  }
  assert.equal(archRestored.status, 'open')
  assert.equal(archRestored.title, 'Arch target edited')
  const archRestoredById = new Map(archRestored.children.map(child => [child.id, child]))
  assert.equal(archRestoredById.get(archOrigOpen.id)?.status, 'open')
  assert.equal(archRestoredById.get(archOrigOpen.id)?.title, 'Edited before archive')
  assert.equal(archRestoredById.get(archDoneOnB.id)?.status, 'completed')
  assert.equal(archRestoredById.get(archDoneOnB.id)?.scope_key, '2027-08-01')
  assert.equal(archRestoredById.get(archDoneOnB.id)?.migrated_from, null)
  assert.equal(archRestoredById.get(archOrigSubArch.id)?.status, 'open')
  assert.deepEqual(archRestoredById.get(archOrigExt.id)?.forwarded_to, { id: archExtLeaf.id, scope: 'day', scope_key: '2027-08-20', status: 'open' })
  assert.equal(((await (await request(`/api/entries/${archExtLeaf.id}`)).json()) as { migrated_from: string }).migrated_from, archOrigExt.id)
  assert.equal((await request(`/api/entries/${archAddedHidden.id}`)).status, 404)

  // 5. Archived completed target: returning origin restores origin + children while keeping completed target;
  //    unarchiving the completed target later leaves only one open task (origin)
  const archDoneRoot = await create({ title: 'Arch completed root', scope: 'day', scope_key: '2027-08-10' })
  const archDoneOrigChild = await create({ title: 'Arch done orig child', scope: 'day', scope_key: '2027-08-10', parent_id: archDoneRoot.id })
  const archDoneTarget = await (await request(`/api/entries/${archDoneRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-08-12' })).json() as { id: string }
  assert.equal((await request(`/api/entries/${archDoneTarget.id}`, 'PATCH', { status: 'completed', archived: 1 })).status, 200)
  assert.equal((await request(`/api/entries/${archDoneRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-08-10', reassign: true })).status, 201)
  assertGraphInvariants('archived completed target')
  assert.equal((await request(`/api/entries/${archDoneTarget.id}`, 'PATCH', { archived: 0 })).status, 200)
  const openCountAfterUnarchiveCompleted = db.prepare(`
    SELECT COUNT(*) AS n FROM entries WHERE id IN (?, ?) AND status = 'open' AND deleted_at IS NULL AND archived = 0
  `).get(archDoneRoot.id, archDoneTarget.id) as { n: number }
  assert.equal(openCountAfterUnarchiveCompleted.n, 1)
  const archDoneRestored = await (await request(`/api/entries/${archDoneRoot.id}`)).json() as { children: { id: string; status: string }[] }
  assert.equal(archDoneRestored.children.find(child => child.id === archDoneOrigChild.id)?.status, 'open')

  // 6. Archived intermediate hop (A -> B [archived=1] -> C [open]) with archived and non-archived children on B
  const midArchA = await create({ title: 'Mid arch A', scope: 'day', scope_key: '2027-09-01' })
  const midArchOrigChild = await create({ title: 'Mid arch orig child', scope: 'day', scope_key: '2027-09-01', parent_id: midArchA.id })
  const midArchB = await (await request(`/api/entries/${midArchA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-05' })).json() as { id: string }
  const midArchBDone = await create({ title: 'Mid arch B done', scope: 'day', scope_key: '2027-09-05', parent_id: midArchB.id })
  assert.equal((await request(`/api/entries/${midArchBDone.id}`, 'PATCH', { status: 'completed' })).status, 200)
  const midArchBHidden = await create({ title: 'Mid arch B hidden', scope: 'day', scope_key: '2027-09-05', parent_id: midArchB.id })
  assert.equal((await request(`/api/entries/${midArchBHidden.id}`, 'PATCH', { archived: 1 })).status, 200)
  const midArchC = await (await request(`/api/entries/${midArchB.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-10' })).json() as { id: string }
  assert.equal((await request(`/api/entries/${midArchB.id}`, 'PATCH', { archived: 1 })).status, 200)

  assert.equal((await request(`/api/entries/${midArchA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-01', reassign: true })).status, 201)
  assertGraphInvariants('archived intermediate hop')

  // Archived intermediate B and its archived child are soft-deleted (unarchive returns 404); B's completed child is preserved on A
  assert.equal((await request(`/api/entries/${midArchB.id}`, 'PATCH', { archived: 0 })).status, 404)
  assert.equal((await request(`/api/entries/${midArchBHidden.id}`, 'PATCH', { archived: 0 })).status, 404)
  assert.equal((await request(`/api/entries/${midArchC.id}`)).status, 404)
  const midArchARestored = await (await request(`/api/entries/${midArchA.id}`)).json() as {
    status: string
    children: { id: string; title: string; status: string; scope_key: string; migrated_from: string | null }[]
  }
  assert.equal(midArchARestored.status, 'open')
  assert.equal(midArchARestored.children.find(child => child.id === midArchOrigChild.id)?.status, 'open')
  assert.equal(midArchARestored.children.find(child => child.id === midArchBDone.id)?.status, 'completed')
  assert.equal(midArchARestored.children.find(child => child.id === midArchBDone.id)?.scope_key, '2027-09-01')
  assert.equal(midArchARestored.children.find(child => child.id === midArchBDone.id)?.migrated_from, null)

  // 7. Archived original sub-entry on a live open target: edits (title, content_md, status, completed_at) made before archiving must be preserved on return-to-origin
  const subArchRoot = await create({ title: 'Live B root', scope: 'day', scope_key: '2027-09-12' })
  const subArchOrig = await create({ title: 'Old child', content_md: 'old body', scope: 'day', scope_key: '2027-09-12', parent_id: subArchRoot.id })
  const subArchB = await (await request(`/api/entries/${subArchRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-15' })).json() as { id: string }
  const subArchBCopy = ((await (await request(`/api/entries/${subArchB.id}`)).json()) as { children: { id: string; version: number }[] }).children[0]
  const editedCopyRes = await request(`/api/entries/${subArchBCopy.id}`, 'PATCH', {
    title: 'Edited child',
    content_md: 'edited body',
    status: 'completed',
    type: 'note',
    base_version: subArchBCopy.version,
  })
  assert.equal(editedCopyRes.status, 200)
  const editedCopy = await editedCopyRes.json() as { version: number; completed_at: number | null }
  assert.equal(typeof editedCopy.completed_at, 'number')
  assert.equal((await request(`/api/entries/${subArchBCopy.id}`, 'PATCH', { archived: 1, base_version: editedCopy.version })).status, 200)

  assert.equal((await request(`/api/entries/${subArchRoot.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-12', reassign: true })).status, 201)
  assertGraphInvariants('archived original sub-entry on live target')

  const subArchRestored = await (await request(`/api/entries/${subArchRoot.id}`)).json() as {
    status: string
    children: { id: string; title: string; content_md: string; type: string; status: string; completed_at: number | null }[]
  }
  assert.equal(subArchRestored.status, 'open')
  const restoredEditedChild = subArchRestored.children.find(child => child.id === subArchOrig.id)!
  assert.equal(restoredEditedChild.title, 'Edited child')
  assert.equal(restoredEditedChild.content_md, 'edited body')
  assert.equal(restoredEditedChild.type, 'note')
  assert.equal(restoredEditedChild.status, 'completed')
  assert.equal(restoredEditedChild.completed_at, editedCopy.completed_at)
  assert.equal((await request(`/api/entries/${subArchBCopy.id}`, 'PATCH', { archived: 0 })).status, 404)

  // 8. Archived intermediate sub-entries:
  //    (a) edited & completed on intermediate B then archived (not copied to C) -> preserved on A
  //    (b) edited on intermediate B, copied to C and edited further on C, then B's copy archived -> newer leaf C wins, old B must not overwrite C
  const midEditA = await create({ title: 'Mid edit A', scope: 'day', scope_key: '2027-09-20' })
  const midEditOrigOnlyB = await create({ title: 'Orig only B', content_md: 'orig b body', scope: 'day', scope_key: '2027-09-20', parent_id: midEditA.id })
  const midEditOrigToC = await create({ title: 'Orig to C', content_md: 'orig c body', scope: 'day', scope_key: '2027-09-20', parent_id: midEditA.id })
  const midEditB = await (await request(`/api/entries/${midEditA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-22' })).json() as { id: string }
  const midEditBChildren = ((await (await request(`/api/entries/${midEditB.id}`)).json()) as { children: { id: string; title: string; version: number }[] }).children
  const midEditBOnlyB = midEditBChildren.find(child => child.title === 'Orig only B')!
  const midEditBToC = midEditBChildren.find(child => child.title === 'Orig to C')!

  // Edit & complete only-B child on B, then archive it BEFORE B -> C
  const bOnlyBUpdated = await (await request(`/api/entries/${midEditBOnlyB.id}`, 'PATCH', {
    title: 'Edited on B then archived',
    content_md: 'b archived body',
    status: 'completed',
    base_version: midEditBOnlyB.version,
  })).json() as { version: number; completed_at: number | null }
  assert.equal(typeof bOnlyBUpdated.completed_at, 'number')
  assert.equal((await request(`/api/entries/${midEditBOnlyB.id}`, 'PATCH', { archived: 1, base_version: bOnlyBUpdated.version })).status, 200)

  // Edit to-C child on B, migrate B -> C, edit newer copy on C, then archive B's older copy
  const bToCUpdated = await (await request(`/api/entries/${midEditBToC.id}`, 'PATCH', {
    title: 'Stale B title',
    content_md: 'stale b body',
    base_version: midEditBToC.version,
  })).json() as { version: number }
  const midEditC = await (await request(`/api/entries/${midEditB.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-25' })).json() as { id: string }
  const midEditCCopy = ((await (await request(`/api/entries/${midEditC.id}`)).json()) as { children: { id: string; version: number }[] }).children[0]
  assert.equal((await request(`/api/entries/${midEditCCopy.id}`, 'PATCH', {
    title: 'Newer C title',
    content_md: 'newer c body',
    base_version: midEditCCopy.version,
  })).status, 200)
  // Archive intermediate B's forwarded copy (note: version bumped during B -> C migration)
  const bToCLatest = await (await request(`/api/entries/${midEditBToC.id}`)).json() as { version: number }
  assert.equal((await request(`/api/entries/${midEditBToC.id}`, 'PATCH', { archived: 1, base_version: bToCLatest.version })).status, 200)
  assert.equal(bToCUpdated.version < bToCLatest.version, true)

  assert.equal((await request(`/api/entries/${midEditA.id}/migrate`, 'POST', { scope: 'day', scope_key: '2027-09-20', reassign: true })).status, 201)
  assertGraphInvariants('archived intermediate sub-entries edit preservation and leaf precedence')

  const midEditRestored = await (await request(`/api/entries/${midEditA.id}`)).json() as {
    status: string
    children: { id: string; title: string; content_md: string; status: string; completed_at: number | null }[]
  }
  assert.equal(midEditRestored.status, 'open')
  const restoredOnlyB = midEditRestored.children.find(child => child.id === midEditOrigOnlyB.id)!
  assert.equal(restoredOnlyB.title, 'Edited on B then archived')
  assert.equal(restoredOnlyB.content_md, 'b archived body')
  assert.equal(restoredOnlyB.status, 'completed')
  assert.equal(restoredOnlyB.completed_at, bOnlyBUpdated.completed_at)
  const restoredToC = midEditRestored.children.find(child => child.id === midEditOrigToC.id)!
  assert.equal(restoredToC.title, 'Newer C title')
  assert.equal(restoredToC.content_md, 'newer c body')
  assert.equal(restoredToC.status, 'open')
})
