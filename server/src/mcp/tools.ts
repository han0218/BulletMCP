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
const pagination = {
  limit: z.number().int().min(1).max(200).default(50).describe('Max items per page (1-200, default 50).'),
  cursor: z.number().int().min(0).default(0).describe('Zero-based offset for pagination (default 0); pass next_cursor from the previous response.'),
}
const key = {
  idempotency_key: z.string().min(1).max(200).optional().describe('Unique key (1-200 chars) to prevent duplicate writes; reuse the exact same key and arguments only when retrying an uncertain request.'),
}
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
  const register = (name: string, description: string, schema: z.ZodRawShape, fn: Handler, resource?: string, before?: Handler) => {
    server.registerTool(name, { description, inputSchema: schema }, async (args) => {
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
  register(
    'list_entries',
    'List unarchived, undeleted top-level entries for a time scope (day: YYYY-MM-DD, week: YYYY-Www, month: YYYY-MM, year: YYYY). Prefer day or week queries (or set a small limit) when checking recent schedules or duplicates; avoid month with include_children=true on busy logs to prevent oversized responses.',
    {
      scope: scope.describe('Time scope level: day, week, month, or year.'),
      scope_key: z.string().describe('Scope key matching scope: YYYY-MM-DD (day), YYYY-Www (week), YYYY-MM (month), or YYYY (year).'),
      status: z.string().optional().describe('Optional exact status filter: open, completed, cancelled, migrated, or scheduled.'),
      include_subentries: z.boolean().default(false).describe('Attach direct active sub-entries in each entry\'s children array (default false).'),
      include_children: z.boolean().default(false).describe('Expand child time scopes (year->month, month->day, week->day; default false). Avoid on busy months without a small limit.'),
      ...pagination,
    },
    a => {
      let rows = entries.list(user,a.scope,a.scope_key,a.include_children).filter(row => !a.status || row.status === a.status)
      if (a.include_subentries) rows = rows.map(row => ({ ...row, children: entries.children(user, row.id) }))
      return page(rows,a)
    },
  )
  register(
    'get_entry_detail',
    'Read full details of an undeleted entry, including markdown body (content_md), current version (pass as base_version to update_entry), direct active children, and migration history.',
    { id: z.string().describe('Entry ID.') },
    a => entries.getDetail(user,a.id),
  )
  register(
    'get_daily_focus',
    'Read the daily focus record (content and version) for a date (YYYY-MM-DD), or null if none exists yet. Read before calling set_daily_focus to obtain base_version.',
    { date: z.string().describe('Calendar date in YYYY-MM-DD format.') },
    a => focus.get(user,a.date),
  )
  register(
    'list_habits',
    'List active (unarchived) habits with pagination. When date (YYYY-MM-DD) is provided, returns only habits scheduled on that ISO weekday with that day\'s count (0 if unlogged); paused habits are excluded.',
    {
      date: z.string().optional().describe('Optional date (YYYY-MM-DD) to filter to habits scheduled on that weekday and include that day\'s logged count.'),
      ...pagination,
    },
    a => page(habits.list(user,a.date),a),
  )
  register(
    'get_habit_heatmap',
    'Get daily check-in logs and current scheduled-day streak for a habit up to today in the server timezone.',
    {
      habit_id: z.string().describe('Habit ID.'),
      days: z.number().int().min(1).max(3660).optional().describe('Lookback window in days (1-3660, default 365).'),
    },
    a => habits.heatmap(user,a.habit_id,a.days),
  )
  const previousEntry = (a:Params) => entries.get(user,a.id)
  register(
    'create_entry',
    'Create a new open entry (task, note, or event) in a required scope and scope_key. Supports optional 2-level nesting via parent_id (parent must be an active top-level entry in the same scope and scope_key). Pass a unique idempotency_key to prevent duplicate creation on retry.',
    {
      title: z.string().min(1).describe('Non-empty entry title (1-500 chars after trimming).'),
      type: z.enum(['task','note','event']).describe('Entry type: task, note, or event.'),
      scope: scope.describe('Required time scope level: day, week, month, or year.'),
      scope_key: z.string().describe('Required scope key matching scope: YYYY-MM-DD, YYYY-Www, YYYY-MM, or YYYY.'),
      content_md: z.string().optional().describe('Optional markdown body (up to 200000 chars).'),
      parent_id: z.string().optional().describe('Optional active top-level parent entry ID in the exact same scope and scope_key (max 2 nesting levels).'),
      ...key,
    },
    a => entries.create(user,a),
    'entries',
  )
  register(
    'update_entry',
    'Update only the provided fields (title, type, and/or content_md) on an undeleted entry and increment its version. Pass the latest version from get_entry_detail as base_version for optimistic locking (required when updating content_md).',
    {
      id: z.string().describe('Entry ID.'),
      title: z.string().optional().describe('New entry title, if updating.'),
      type: z.enum(['task','note','event']).optional().describe('New entry type (task, note, or event), if updating.'),
      content_md: z.string().optional().describe('New markdown body; requires base_version matching the latest version from get_entry_detail.'),
      base_version: z.number().int().optional().describe('Latest entry version from get_entry_detail for optimistic locking (positive integer; required when updating content_md).'),
      ...key,
    },
    a => entries.update(user,a.id,a),
    'entries',
    previousEntry,
  )
  register(
    'set_entry_status',
    'Update an entry\'s status (open, completed, cancelled), archived flag, or soft-delete state (deleted). Migrated/scheduled entries cannot change status. Restoring a soft-deleted entry (deleted=false) must NOT include status or archived.',
    {
      id: z.string().describe('Entry ID.'),
      status: z.enum(['open','completed','cancelled']).optional().describe('New status (forbidden on migrated/scheduled entries and cannot be combined with deleted=false).'),
      archived: z.boolean().optional().describe('Archive (true) or unarchive (false); cannot be combined with deleted=false.'),
      deleted: z.boolean().optional().describe('Soft-delete (true) or restore (false). When restoring with deleted=false, omit status and archived.'),
      ...key,
    },
    a => {
      const update:Params = {}
      if (a.status !== undefined) update.status = a.status
      if (a.archived !== undefined) update.archived = Number(a.archived)
      if (a.deleted !== undefined) update.deleted_at = a.deleted ? Date.now() : null
      return entries.update(user,a.id,update)
    },
    'entries',
    a => a.deleted === false && a.status === undefined && a.archived === undefined
      ? entries.getRaw(user, a.id) : previousEntry(a),
  )
  register(
    'move_entry',
    'Relocate an unarchived, undeleted top-level entry (and its active sub-entries) in place to another scope/scope_key or sort_order without leaving origin history. Cannot move archived entries or sub-entries directly; use migrate_entry to carry forward open entries with history.',
    {
      id: z.string().describe('Top-level entry ID (sub-entries cannot be moved directly).'),
      target_scope: scope.describe('Destination time scope level: day, week, month, or year.'),
      target_scope_key: z.string().describe('Destination scope key matching target_scope: YYYY-MM-DD, YYYY-Www, YYYY-MM, or YYYY.'),
      sort_order: z.number().optional().describe('Optional finite sort order in the target list (default 0).'),
      ...key,
    },
    a => entries.move(user,a.id,a.target_scope,a.target_scope_key,a.sort_order),
    'entries',
    previousEntry,
  )
  register(
    'migrate_entry',
    'Migrate an unarchived, undeleted open entry to a different date/scope while preserving origin history (instead of deleting and recreating). Marks the source as scheduled (future target) or migrated (current/past target), creates a linked open copy with open sub-entries at the destination, and returns the new entry.',
    {
      id: z.string().describe('Open, unarchived entry ID to migrate.'),
      target_scope: scope.describe('Destination time scope level: day, week, month, or year.'),
      target_scope_key: z.string().describe('Destination scope key (must differ from the entry\'s current scope and scope_key).'),
      ...key,
    },
    a => entries.migrate(user,a.id,a.target_scope,a.target_scope_key),
    'entries',
    previousEntry,
  )
  register(
    'set_daily_focus',
    'Create or update the daily focus text for a date (YYYY-MM-DD). Read get_daily_focus first and pass base_version=0 when creating or the current version when updating to prevent overwriting concurrent edits.',
    {
      date: z.string().describe('Calendar date in YYYY-MM-DD format.'),
      content: z.string().describe('Daily focus text (up to 50000 chars).'),
      base_version: z.number().int().min(0).optional().describe('Optimistic lock version: 0 for create-only, positive integer to match current version, or omit for unconditional upsert.'),
      ...key,
    },
    a => focus.set(user,a.date,a.content,a.base_version),
    'daily_focus',
    a => focus.get(user,a.date),
  )
  register(
    'log_habit',
    'Set a habit\'s total check-in count for a date (YYYY-MM-DD). Overwrites that day\'s total count rather than incrementing; to add to an existing count, read list_habits(date) first. Fails on paused/archived habits.',
    {
      habit_id: z.string().describe('Active (unarchived) habit ID.'),
      date: z.string().describe('Calendar date in YYYY-MM-DD format.'),
      count: z.number().int().min(0).describe('Total check-in count for the date (0-10000); overwrites the day\'s total, does not increment.'),
      ...key,
    },
    a => habits.log(user,a.habit_id,a.date,a.count),
    'habit_logs',
    a => { habits.get(user,a.habit_id); return db.prepare('SELECT * FROM habit_logs WHERE user_id = ? AND habit_id = ? AND date = ?').get(user,a.habit_id,a.date) ?? null },
  )
  return server
}
