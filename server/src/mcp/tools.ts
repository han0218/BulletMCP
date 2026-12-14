import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { Entries } from '../entries.ts'
import { Focus } from '../focus.ts'
import { Habits } from '../habits.ts'

type Params = Record<string, any>
type Handler = (args: Params) => unknown
const scope = z.enum(['day','week','month','year'])
const pagination = { limit: z.number().int().min(1).max(200).default(50), cursor: z.number().int().min(0).default(0) }
const key = { idempotency_key: z.string().min(1).max(200).optional() }
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value ?? null) }] })

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

export function createMcpServer(db: DatabaseSync, user: string, zone: string, readOnly: boolean, notify: (resource: string) => void) {
  const server = new McpServer({ name:'bulletmcp', version:'1.0.0' })
  const entries = new Entries(db, zone), focus = new Focus(db), habits = new Habits(db, zone)
  const register = (name: string, schema: z.ZodRawShape, fn: Handler, resource?: string, before?: Handler) => {
    server.registerTool(name, { inputSchema: schema }, async (args) => {
      try {
        if (!resource) return result(fn(args))
        if (readOnly) throw new Error('MCP is read only')
        const input = { ...args } as Params
        const idempotencyKey = input.idempotency_key
        delete input.idempotency_key
        const request = canonicalJson(input)
        db.exec('BEGIN IMMEDIATE')
        let value: unknown
        let replay = false
        try {
          const previous = idempotencyKey ? db.prepare('SELECT * FROM mcp_audit_logs WHERE user_id = ? AND idempotency_key = ?').get(user, idempotencyKey) : undefined
          if (previous) {
            const recorded = JSON.parse(String(previous.payload_json))
            if (previous.tool_name !== name || canonicalJson(JSON.parse(recorded.request)) !== request) throw new Error('Idempotency key already used with different input')
            value = recorded.result
            replay = true
          } else {
            const snapshot = before ? before(input) : null
            value = fn(input)
            db.prepare('INSERT INTO mcp_audit_logs (id,user_id,idempotency_key,tool_name,payload_json,before_snapshot,created_at) VALUES (?,?,?,?,?,?,?)')
              .run(randomUUID(),user,idempotencyKey ?? null,name,JSON.stringify({ request, result:value ?? null }),snapshot == null ? null : JSON.stringify(snapshot),Date.now())
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* SQLite may already have rolled back. */ }
          throw error
        }
        if (!replay) notify(resource)
        return result(value)
      } catch (error) { return { content:[{ type:'text' as const, text:error instanceof Error ? error.message : 'Operation failed' }], isError:true } }
    })
  }
  const page = (items: any[], p: Params) => ({ items: items.slice(p.cursor,p.cursor+p.limit), next_cursor: p.cursor+p.limit < items.length ? p.cursor+p.limit : null })
  register('list_entries',{ scope, scope_key:z.string(),status:z.string().optional(),include_subentries:z.boolean().default(false),include_children:z.boolean().default(false),...pagination }, a => {
    let rows = entries.list(user,a.scope,a.scope_key,a.include_children).filter(row => !a.status || row.status === a.status)
    if (a.include_subentries) rows = rows.map(row => ({ ...row, children: entries.children(user, row.id) }))
    return page(rows,a)
  })
  register('get_entry_detail',{id:z.string()}, a => entries.getDetail(user,a.id))
  register('get_daily_focus',{date:z.string()}, a => focus.get(user,a.date))
  register('list_habits',{date:z.string().optional(),...pagination},a => page(habits.list(user,a.date),a))
  register('get_habit_heatmap',{habit_id:z.string(),days:z.number().int().min(1).max(3660).optional()},a => habits.heatmap(user,a.habit_id,a.days))
  const previousEntry = (a:Params) => entries.get(user,a.id)
  register('create_entry',{title:z.string().min(1),type:z.enum(['task','note','event']),scope,scope_key:z.string(),content_md:z.string().optional(),parent_id:z.string().optional(),...key},a => entries.create(user,a),'entries')
  register('update_entry',{id:z.string(),title:z.string().optional(),type:z.enum(['task','note','event']).optional(),content_md:z.string().optional(),base_version:z.number().int().optional(),...key},a => entries.update(user,a.id,a),'entries',previousEntry)
  register('set_entry_status',{id:z.string(),status:z.enum(['open','completed','cancelled']).optional(),archived:z.boolean().optional(),deleted:z.boolean().optional(),...key},a => {
    const update:Params = {}
    if (a.status !== undefined) update.status = a.status
    if (a.archived !== undefined) update.archived = Number(a.archived)
    if (a.deleted !== undefined) update.deleted_at = a.deleted ? Date.now() : null
    return entries.update(user,a.id,update)
  },'entries',a => a.deleted === false && a.status === undefined && a.archived === undefined
    ? entries.getRaw(user, a.id) : previousEntry(a))
  register('move_entry',{id:z.string(),target_scope:scope,target_scope_key:z.string(),sort_order:z.number().optional(),...key},a => entries.move(user,a.id,a.target_scope,a.target_scope_key,a.sort_order),'entries',previousEntry)
  register('migrate_entry',{id:z.string(),target_scope:scope,target_scope_key:z.string(),...key},a => entries.migrate(user,a.id,a.target_scope,a.target_scope_key),'entries',previousEntry)
  register('set_daily_focus',{date:z.string(),content:z.string(),base_version:z.number().int().min(0).optional(),...key},
    a => focus.set(user,a.date,a.content,a.base_version),'daily_focus',a => focus.get(user,a.date))
  register('log_habit',{habit_id:z.string(),date:z.string(),count:z.number().int().min(0),...key},a => habits.log(user,a.habit_id,a.date,a.count),'habit_logs',a => { habits.get(user,a.habit_id); return db.prepare('SELECT * FROM habit_logs WHERE user_id = ? AND habit_id = ? AND date = ?').get(user,a.habit_id,a.date) ?? null })
  return server
}
