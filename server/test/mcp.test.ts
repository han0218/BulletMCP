import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { openDatabase } from '../src/database.ts'
import { createApp } from '../src/app.ts'
import { serve } from '@hono/node-server'
import type { AddressInfo } from 'node:net'

test('MCP tools enforce authentication, replay, versioning and emit changes', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db,{ token:'api',mcpToken:'mcp',mcpReadOnly:false,userId:'u' })
  let id = 0
  const rpc = async (method:string, params:object, token='mcp') => {
    const response = await app.request('/mcp',{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})})
    if (response.status !== 200) return {status:response.status}
    return await response.json() as any
  }
  const call = async (name:string,args:object) => {
    const response = await rpc('tools/call',{name,arguments:args})
    assert.ok(response.result,JSON.stringify(response))
    const tool = response.result
    return tool.isError ? { error:tool.content[0].text } : JSON.parse(tool.content[0].text)
  }
  assert.equal((await rpc('tools/list',{},'wrong')).status,401)
  const listedTools = (await rpc('tools/list',{})).result.tools as Array<{
    name: string
    description?: string
    inputSchema?: { properties?: Record<string, { description?: string }> }
  }>
  assert.equal(listedTools.length,12)
  assert.deepEqual(
    listedTools.map(tool => tool.name),
    [
      'list_entries',
      'get_entry_detail',
      'get_daily_focus',
      'list_habits',
      'get_habit_heatmap',
      'create_entry',
      'update_entry',
      'set_entry_status',
      'move_entry',
      'migrate_entry',
      'set_daily_focus',
      'log_habit',
    ],
  )
  for (const tool of listedTools) {
    assert.equal(typeof tool.description, 'string', `Tool ${tool.name} must define a string description`)
    assert.ok(tool.description!.trim().length > 0, `Tool ${tool.name} description must not be empty`)
    const props = tool.inputSchema?.properties ?? {}
    for (const [paramName, schema] of Object.entries(props)) {
      assert.equal(typeof schema.description, 'string', `Tool ${tool.name} parameter ${paramName} must define a string description`)
      assert.ok(schema.description!.trim().length > 0, `Tool ${tool.name} parameter ${paramName} description must not be empty`)
    }
  }
  const stream = await app.request('/api/events',{headers:{authorization:'Bearer api'}})
  const reader = stream.body!.getReader()
  await reader.read()
  await reader.read()
  const event = reader.read()
  const input = {title:'test',type:'task',scope:'day',scope_key:'2024-12-30',idempotency_key:'create'}
  const item = await call('create_entry',input)
  assert.match(new TextDecoder().decode((await event).value),/entries/)
  assert.deepEqual(await call('create_entry',input),item)
  // Legacy audit records stored the request in the original key order.
  const record = JSON.parse(String(db.prepare("SELECT payload_json FROM mcp_audit_logs WHERE idempotency_key = 'create'").get()!.payload_json))
  const original = Object.fromEntries(Object.entries(JSON.parse(record.request)).reverse())
  db.prepare("UPDATE mcp_audit_logs SET payload_json = ? WHERE idempotency_key = 'create'")
    .run(JSON.stringify({ ...record, request: JSON.stringify(original) }))
  assert.deepEqual(await call('create_entry',{ ...original, idempotency_key: 'create' }),item)
  assert.match((await call('create_entry',{...input,title:'other'})).error,/different input/)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entries').get()!.n,1)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM mcp_audit_logs').get()!.n,1)
  assert.ok((await call('update_entry',{id:item.id,content_md:'new'})).error)
  assert.ok((await call('update_entry',{id:item.id,content_md:'new',base_version:0})).error)
  const updated = await call('update_entry',{id:item.id,content_md:'new',base_version:1,idempotency_key:'edit'})
  assert.equal(updated.content_md,'new')
  assert.deepEqual(await call('update_entry',{id:item.id,content_md:'new',base_version:1,idempotency_key:'edit'}),updated)
  assert.ok(db.prepare('SELECT before_snapshot FROM mcp_audit_logs WHERE idempotency_key = ?').get('edit')!.before_snapshot)
  assert.equal((await call('get_entry_detail',{id:item.id})).id,item.id)
  await call('set_entry_status',{id:item.id,status:'completed'})
  await call('set_entry_status',{id:item.id,status:'open'})
  await call('move_entry',{id:item.id,target_scope:'day',target_scope_key:'2024-12-31'})
  const migrated = await call('migrate_entry',{id:item.id,target_scope:'year',target_scope_key:'9999'})
  assert.equal(migrated.migrated_from,item.id)
  const migrating = await call('create_entry',{title:'migrate again',type:'task',scope:'year',scope_key:'2000'})
  const migrationArgs = {id:migrating.id,target_scope:'year',target_scope_key:'9999',idempotency_key:'migration'}
  const firstMigration = await call('migrate_entry',migrationArgs)
  assert.deepEqual(await call('migrate_entry',migrationArgs),firstMigration)
  await call('set_daily_focus',{date:'2024-12-31',content:'focus'})
  assert.match((await call('set_daily_focus',{date:'2024-12-31',content:'conflict',base_version:0})).error,/latest focus/)
  assert.match((await call('get_daily_focus',{date:'2024-02-30'})).error,/Invalid date/)
  assert.equal((await call('get_daily_focus',{date:'2024-12-31'})).content,'focus')
  const habit = await (await app.request('/api/habits',{method:'POST',headers:{authorization:'Bearer api','content-type':'application/json'},body:JSON.stringify({name:'h',repeat_days:[1,2,3,4,5,6,7],daily_goal:1})})).json() as any
  await call('log_habit',{habit_id:habit.id,date:'2024-12-31',count:1})
  assert.equal((await call('list_habits',{date:'2024-12-31'})).items[0].count,1)
  assert.equal((await call('get_habit_heatmap',{habit_id:habit.id,days:3660})).logs[0].count,1)
  await call('create_entry',{title:'month',type:'task',scope:'month',scope_key:'2024-12'})
  assert.equal((await call('list_entries',{scope:'year',scope_key:'2024',include_children:true})).items.length,1)
  assert.equal((await call('list_entries',{scope:'week',scope_key:'2025-W01',include_children:true})).items.length,1)
  assert.equal((await call('list_entries',{scope:'month',scope_key:'2024-12',include_children:true})).items.length,2)
  const page = await call('list_entries',{scope:'month',scope_key:'2024-12',include_children:true,limit:1})
  assert.equal(page.items.length,1)
  assert.equal(page.next_cursor,1)
  assert.equal((await call('list_entries',{scope:'month',scope_key:'2024-12',include_children:true,limit:1,cursor:1})).items.length,1)
  // MCP enforces 2-level nesting on create_entry and set_entry_status restore/unarchive
  const mcpParent = await call('create_entry',{title:'MCP Parent',type:'task',scope:'day',scope_key:'2025-02-01'})
  const mcpOther = await call('create_entry',{title:'MCP Other',type:'task',scope:'day',scope_key:'2025-02-01'})
  const mcpChild = await call('create_entry',{title:'MCP Child',type:'task',scope:'day',scope_key:'2025-02-01',parent_id:mcpParent.id})
  assert.match((await call('create_entry',{title:'MCP Grandchild',type:'task',scope:'day',scope_key:'2025-02-01',parent_id:mcpChild.id})).error,/sub-entry/)
  await call('set_entry_status',{id:mcpChild.id,deleted:true})
  const mcpArchivedChild = await call('create_entry',{title:'MCP Archived Child',type:'task',scope:'day',scope_key:'2025-02-01',parent_id:mcpParent.id})
  await call('set_entry_status',{id:mcpArchivedChild.id,archived:true})
  db.prepare('UPDATE entries SET parent_id = ? WHERE id = ?').run(mcpOther.id, mcpParent.id)
  assert.match((await call('set_entry_status',{id:mcpChild.id,deleted:false})).error,/nested parent/)
  assert.match((await call('set_entry_status',{id:mcpArchivedChild.id,archived:false})).error,/nested parent/)
  const readonly = createApp(db,{token:'api',mcpToken:'mcp',mcpReadOnly:true,userId:'u'})
  const denied = await readonly.request('/mcp',{method:'POST',headers:{authorization:'Bearer mcp','content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_daily_focus',arguments:{date:'2024-12-31',content:'changed'}}})})
  assert.equal(((await denied.json()) as any).result.isError,true)
  const otherUser = createApp(db,{token:'api',mcpToken:'other',mcpReadOnly:false,userId:'bob'})
  const otherWrite = await otherUser.request('/mcp',{
    method:'POST',headers:{authorization:'Bearer other','content-type':'application/json',accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'create_entry',arguments:input}}),
  })
  const otherItem = JSON.parse((await otherWrite.json() as any).result.content[0].text)
  assert.equal(otherItem.user_id,'bob')
  assert.notEqual(otherItem.id,item.id)
  const aliceCount = db.prepare("SELECT COUNT(*) AS n FROM entries WHERE user_id = 'u'")
  const beforeRollback = aliceCount.get()!.n
  db.exec(`CREATE TRIGGER audit_rollback BEFORE INSERT ON mcp_audit_logs
    BEGIN SELECT RAISE(ROLLBACK, 'original audit failure'); END`)
  assert.match((await call('create_entry',{...input,idempotency_key:'fail'})).error,/original audit failure/)
  assert.equal(aliceCount.get()!.n,beforeRollback)
  await reader.cancel().catch(()=>{})
  db.close()
})

test('MCP initializes over a real HTTP listener', async () => {
  const db = openDatabase(':memory:')
  const app = createApp(db,{token:'api',mcpToken:'mcp',userId:'u'})
  const listener = serve({fetch:app.fetch,hostname:'127.0.0.1',port:0})
  await new Promise<void>(resolve => listener.once('listening',resolve))
  try {
    const port = (listener.address() as AddressInfo).port
    const response = await fetch(`http://127.0.0.1:${port}/mcp`,{method:'POST',headers:{authorization:'Bearer mcp','content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'test',version:'1'}}})})
    assert.equal(response.status,200)
    assert.equal(((await response.json()) as any).result.serverInfo.name,'bulletmcp')
  } finally { await new Promise<void>(resolve => listener.close(() => resolve())); db.close() }
})
