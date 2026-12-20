export type Scope = 'day' | 'week' | 'month' | 'year'
export type EntryType = 'task' | 'note' | 'event'
export type EntryStatus = 'open' | 'completed' | 'cancelled' | 'migrated' | 'scheduled'
export type ForwardedStatus = EntryStatus | 'deleted'

export interface ForwardedTo {
  id: string
  scope: Scope
  scope_key: string
  status: ForwardedStatus
}

export interface Entry {
  id: string
  user_id: string
  type: EntryType
  status: EntryStatus
  title: string
  content_md: string
  scope: Scope
  scope_key: string
  parent_id: string | null
  sort_order: number
  migrated_from: string | null
  archived: number
  deleted_at: number | null
  version: number
  created_at: number
  updated_at: number
  completed_at: number | null
  children?: Entry[]
  forwarded_to?: ForwardedTo
}

export interface Habit {
  id: string
  user_id: string
  name: string
  icon: string
  color: string
  repeat_days: string
  daily_goal: number
  count?: number
  archived: number
  sort_order: number
  version: number
  created_at: number
  updated_at: number
}

export interface DailyFocus { user_id: string; date: string; content: string; version: number; updated_at: number }
export interface HabitLog { id: string; user_id: string; habit_id: string; date: string; count: number; updated_at: number }
export interface Heatmap { logs: Pick<HabitLog, 'date' | 'count'>[]; streak: number }
export interface McpAuditLog { id: string; idempotency_key: string | null; tool_name: string; payload_json: string; before_snapshot: string | null; created_at: number }
export interface Connection { url: string; token: string }
