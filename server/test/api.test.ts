import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { openDatabase } from '../src/database.ts'
import { createApp } from '../src/app.ts'
import { today } from '../src/time.ts'

test('API authentication can be disabled without disabling MCP authentication', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db,{token:'',userId:'alice',mcpToken:'mcp-secret',apiAuthDisabled:true})
  assert.equal((await app.request('/api/context')).status,200)
  assert.equal((await app.request('/api/entries',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({type:'task',title:'No login',scope:'day',scope_key:'2025-01-01'})})).status,201)
  assert.equal((await app.request('/mcp',{method:'POST'})).status,401)
  db.close()
})

test('CORS permits explicitly configured origins and omits headers for other origins', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db, { token: 'secret', userId: 'alice', corsOrigins: ['http://localhost:5199'] })
  const response = await app.request('/api/entries', {
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:5199', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' },
  })
  assert.equal(response.status, 204)
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5199')
  assert.match(response.headers.get('vary') ?? '', /origin/i)
  assert.match(response.headers.get('access-control-allow-headers') ?? '', /authorization/i)
  const missing = await app.request('/api/missing', { headers: { origin: 'http://localhost:5199' } })
  assert.equal(missing.status, 404)
  assert.equal(missing.headers.get('access-control-allow-origin'), 'http://localhost:5199')
  const other = await app.request('/api/context', { headers: { origin: 'https://other.example', authorization: 'Bearer secret' } })
  assert.equal(other.status, 200)
  assert.equal(other.headers.get('access-control-allow-origin'), null)
  const defaults = createApp(db, { token: 'secret', userId: 'alice' })
  const unconfigured = await defaults.request('/api/context', { headers: { origin: 'http://localhost:5199', authorization: 'Bearer secret' } })
  assert.equal(unconfigured.headers.get('access-control-allow-origin'), null)
  db.close()
})

test('entry aggregation, badges, ownership, conflicts, move and migration', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db, { token: 'secret', userId: 'alice' })
  const call = (path: string, method = 'GET', body?: object, token = 'secret') => app.request(path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
  assert.equal((await call('/api/entries?scope=day&scope_key=2025-01-01','GET',undefined,'wrong')).status,401)
  assert.match(((await (await call('/api/context')).json()) as {today:string}).today, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal((await call('/api/entries?scope=week&scope_key=2021-W53')).status,400)
  const make = async (data: object) => (await (await call('/api/entries','POST',data)).json()) as any
  const base = { type:'task', title:'Task', scope:'day', scope_key:'2024-12-30' }
  const parent = await make(base)
  const child = await make({ ...base, title:'open', parent_id:parent.id })
  const finished = await make({ ...base, title:'done', parent_id:parent.id })
  await call(`/api/entries/${finished.id}`,'PATCH',{status:'completed'})
  await make({ ...base, title:'week', scope:'week', scope_key:'2025-W01' })
  await make({ ...base, title:'month', scope:'month', scope_key:'2024-12' })
  await make({ ...base, title:'year', scope:'year', scope_key:'2024' })
  const list = async (scope: string, key: string, children = false) => await (await call(`/api/entries?scope=${scope}&scope_key=${key}&include_children=${children}`)).json() as any[]
  assert.equal((await list('week','2025-W01')).length,1)
  assert.equal((await list('week','2025-W01',true)).length,2)
  assert.equal((await list('month','2024-12',true)).length,2)
  assert.equal((await list('year','2024',true)).length,2)
  assert.equal((await list('day','2024-12-30',true)).length,1)
  const badges = await (await call('/api/badges?day=2024-12-30&week=2025-W01&month=2024-12&year=2024')).json() as any
  assert.deepEqual(badges,{day:1,week:1,month:1,year:1})
  assert.equal((await call(`/api/entries/${parent.id}`,'PATCH',{content_md:'lost'})).status,409)
  assert.equal((await call(`/api/entries/${parent.id}`,'PATCH',{content_md:'ok',base_version:1})).status,200)
  assert.equal((await call(`/api/entries/${parent.id}`,'PATCH',{content_md:'stale',base_version:1})).status,409)
  assert.equal((await call(`/api/entries/${parent.id}/move`,'POST',{scope:'day',scope_key:'2025-01-01'})).status,200)
  assert.equal((db.prepare('SELECT scope_key FROM entries WHERE id = ?').get(child.id) as any).scope_key,'2025-01-01')
  const migrated = await (await call(`/api/entries/${parent.id}/migrate`,'POST',{scope:'year',scope_key:'9999'})).json() as any
  assert.equal((db.prepare('SELECT status FROM entries WHERE id = ?').get(parent.id) as any).status,'scheduled')
  const copied = db.prepare('SELECT migrated_from FROM entries WHERE parent_id = ?').all(migrated.id)
  assert.equal(copied.length,1)
  assert.equal(copied[0].migrated_from,child.id)
  assert.equal(db.prepare('SELECT status FROM entries WHERE id = ?').get(child.id)!.status, 'scheduled')
  assert.equal(db.prepare('SELECT status FROM entries WHERE id = ?').get(finished.id)!.status, 'completed')
  assert.equal((await call(`/api/entries/${child.id}`,'PATCH',{status:'open'})).status,400)
  const historical = await (await call(`/api/entries/${migrated.id}/migrate`,'POST',{scope:'year',scope_key:'2000'})).json() as any
  assert.equal((db.prepare('SELECT status FROM entries WHERE id = ?').get(migrated.id) as any).status,'migrated')
  assert.equal(historical.migrated_from,migrated.id)
  const other = createApp(db,{token:'other',userId:'bob'})
  assert.equal((await other.request(`/api/entries/${parent.id}`,{headers:{authorization:'Bearer other'}})).status,404)
  assert.equal((await other.request(`/api/entries/${parent.id}`,{method:'PATCH',headers:{authorization:'Bearer other','content-type':'application/json'},body:JSON.stringify({title:'stolen'})})).status,404)
  const otherList = await other.request('/api/entries?scope=year&scope_key=2024&include_children=true',{headers:{authorization:'Bearer other'}})
  assert.equal(((await otherList.json()) as any[]).length,0)
  db.close()
})

test('habit schedule and heatmap', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db,{token:'s',userId:'u',timeZone:'Asia/Shanghai'})
  const req = (path: string, method = 'GET', body?: object) => app.request(path,{method,headers:{authorization:'Bearer s','content-type':'application/json'},body:body && JSON.stringify(body)})
  const habit = await (await req('/api/habits','POST',{name:'walk',repeat_days:[1],daily_goal:2})).json() as any
  assert.equal(((await (await req('/api/habits?date=2024-12-30')).json()) as any[]).length,1)
  assert.equal(((await (await req('/api/habits?date=2024-12-31')).json()) as any[]).length,0)
  assert.equal((await req(`/api/habits/${habit.id}/logs/2024-12-30`,'PUT',{count:2})).status,200)
  const heatmap = await (await req(`/api/habits/${habit.id}/heatmap?days=3660`)).json() as any
  assert.equal(heatmap.logs[0].count,2)
  const current = today('Asia/Shanghai')
  const allDays = await (await req('/api/habits','POST',{name:'daily',repeat_days:[1,2,3,4,5,6,7],daily_goal:1})).json() as any
  await req(`/api/habits/${allDays.id}/logs/${current}`,'PUT',{count:1})
  const currentHeatmap = await (await req(`/api/habits/${allDays.id}/heatmap?days=7`)).json() as any
  assert.equal(currentHeatmap.streak,1)
  const other = createApp(db,{token:'other',userId:'other'})
  assert.equal((await other.request(`/api/habits/${habit.id}/heatmap`,{headers:{authorization:'Bearer other'}})).status,404)
  const path = `/api/habits/${habit.id}`
  assert.equal((await req(path,'PATCH',{archived:1})).status,200)
  assert.equal((await (await req('/api/habits?date=2024-12-30')).json() as any[]).length,1)
  const managed = await (await req('/api/habits?includePaused=1')).json() as any[]
  assert.equal(managed.find(item => item.id === habit.id).archived,1)
  assert.equal((await req(path+'/logs/2024-12-30','PUT',{count:0})).status,409)
  assert.equal((await req(path,'PATCH',{archived:0})).status,200)
  const resumed = await (await req('/api/habits?date=2024-12-30')).json() as any[]
  assert.equal(resumed.find(item => item.id === habit.id).count,2)
  assert.equal((await app.request(path,{method:'DELETE'})).status,401)
  assert.equal((await other.request(path,{method:'DELETE',headers:{authorization:'Bearer other'}})).status,404)
  assert.equal((await req('/api/habits/invalid','DELETE')).status,400)
  assert.equal((await req(path,'PATCH',{name:'run',daily_goal:3,repeat_days:[2],color:'#123456'})).status,200)
  assert.equal((await req(path,'DELETE')).status,204)
  assert.equal((await req(path,'DELETE')).status,404)
  assert.equal(db.prepare('SELECT habit_id FROM habit_logs WHERE habit_id = ?').get(habit.id),undefined)
  assert.equal(db.prepare('SELECT habit_id FROM habit_logs').get()?.habit_id,allDays.id)
  db.close()
})

test('SSE broadcasts a successful write to an authenticated listener', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db,{token:'secret',userId:'u'})
  const controller = new AbortController()
  const stream = await app.request('/api/events',{headers:{authorization:'Bearer secret'},signal:controller.signal})
  assert.equal(stream.status,200)
  const reader = stream.body!.getReader()
  const ready = await reader.read()
  assert.match(new TextDecoder().decode(ready.value), /: connected/ )
  assert.equal(stream.headers.get('cache-control'), 'no-cache, no-transform')
  assert.equal(stream.headers.get('x-accel-buffering'), 'no')
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/)
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/)
  const changed = reader.read()
  const response = await app.request('/api/focus/2025-01-01',{method:'PUT',headers:{authorization:'Bearer secret','content-type':'application/json'},body:JSON.stringify({content:'focus'})})
  assert.equal(response.status,200)
  const event = await changed
  assert.match(new TextDecoder().decode(event.value), /daily_focus/)
  controller.abort()
  await reader.cancel().catch(() => {})
  const fetchStream = await app.request('/api/events?transport=fetch',{headers:{authorization:'Bearer secret'}})
  assert.match(fetchStream.headers.get('content-type') ?? '', /^text\/plain/)
  const fetchReader = fetchStream.body!.getReader()
  assert.match(new TextDecoder().decode((await fetchReader.read()).value), /: connected/)
  await fetchReader.cancel()
  db.close()
})

test('SSE attributes origin for single-client writes and drops origin when coalesced across different clients or MCP', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db, { token: 'secret', userId: 'u' })
  const decoder = new TextDecoder()
  const parseData = (chunk: Uint8Array) => {
    const text = decoder.decode(chunk)
    const dataLine = text.split('\n').find(line => line.startsWith('data:'))
    return dataLine ? JSON.parse(dataLine.slice(5)) as Record<string, unknown> : null
  }

  // 1. Open stream; highWaterMark=2 is immediately full with ': connected' + 'event: ready' (backpressured until read)
  const res = await app.request('/api/events', { headers: { authorization: 'Bearer secret' } })
  assert.equal(res.status, 200)
  const reader = res.body!.getReader()

  // Two writes from the SAME client while backpressured coalesce into ONE frame preserving origin
  for (const title of ['A1', 'A2']) {
    const created = await app.request('/api/entries', {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json', 'x-client-id': 'client_a' },
      body: JSON.stringify({ type: 'task', title, scope: 'day', scope_key: '2026-12-11' }),
    })
    assert.equal(created.status, 201)
  }

  assert.match(decoder.decode((await reader.read()).value), /: connected/)
  const readyPayload = parseData((await reader.read()).value!)
  assert.deepEqual(readyPayload, { origin: true })
  const sameClientPayload = parseData((await reader.read()).value!)
  assert.deepEqual(sameClientPayload, { resource: 'entries', origin: 'client_a' })

  // 2. Fill highWaterMark=2 again on a fresh stream, then coalesce client_a + client_b -> origin MUST be dropped!
  await reader.cancel()
  const res2 = await app.request('/api/events', { headers: { authorization: 'Bearer secret' } })
  const reader2 = res2.body!.getReader()
  await app.request('/api/entries', {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json', 'x-client-id': 'client_a' },
    body: JSON.stringify({ type: 'task', title: 'From A', scope: 'day', scope_key: '2026-12-11' }),
  })
  await app.request('/api/entries', {
    method: 'POST',
    headers: { authorization: 'Bearer secret', 'content-type': 'application/json', 'x-client-id': 'client_b' },
    body: JSON.stringify({ type: 'task', title: 'From B', scope: 'day', scope_key: '2026-12-11' }),
  })
  await reader2.read() // : connected
  await reader2.read() // event: ready
  const mixedPayload = parseData((await reader2.read()).value!)
  assert.deepEqual(mixedPayload, { resource: 'entries' })

  await reader2.cancel()
  db.close()
})
