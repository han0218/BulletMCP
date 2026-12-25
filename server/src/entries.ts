import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { scopeKeys, today, validDate, type Scope } from './time.ts'

export class DomainError extends Error {
  status: number
  current?: unknown
  constructor(status: number, message: string, current?: unknown) { super(message); this.status = status; this.current = current }
}

type Entry = Record<string, any>
const scopeFormat = {
  day: /^\d{4}-\d{2}-\d{2}$/,
  week: /^\d{4}-W\d{2}$/,
  month: /^\d{4}-\d{2}$/,
  year: /^\d{4}$/,
}
const editable = {
  title: z.string().trim().min(1).max(500),
  type: z.enum(['task', 'note', 'event']),
  content_md: z.string().max(200_000),
  status: z.enum(['open', 'completed', 'cancelled']),
  archived: z.union([z.literal(0), z.literal(1)]),
  deleted_at: z.number().int().positive().nullable(),
}
const newEntry = z.object({
  title: editable.title,
  type: editable.type,
  content_md: editable.content_md.optional(),
  parent_id: z.string().min(1).max(200).nullable().optional(),
  sort_order: z.number().optional(),
})
const updateEntry = z.object(editable).partial().extend({
  base_version: z.number().int().positive().optional(),
  restore_ids: z.array(z.string().min(1).max(200)).max(20).optional(),
  cascade: z.boolean().optional(),
  expected_deleted_at: z.number().int().positive().optional(),
})
const nonNegativeInt = z.number().int().min(0)
const positiveInt = z.number().int().positive()
const nullableParentId = z.string().min(1).max(200).nullable()
export type EntryTombstone = { id: string, scope: Scope, scope_key: string, deleted: true }
export type ForwardedTo = { id: string, scope: Scope, scope_key: string, status: string }

export class Entries {
  private db: DatabaseSync
  private zone: string
  constructor(db: DatabaseSync, zone = 'Asia/Shanghai') { this.db = db; this.zone = zone }

  private forwardMap(user: string): Map<string, Entry[]> {
    const rows = this.db.prepare(`
      SELECT id, scope, scope_key, status, migrated_from, deleted_at, created_at
      FROM entries
      WHERE user_id = ? AND migrated_from IS NOT NULL
      ORDER BY created_at DESC, rowid DESC
    `).all(user) as Entry[]
    const byFrom = new Map<string, Entry[]>()
    for (const row of rows) {
      const from = String(row.migrated_from)
      let bucket = byFrom.get(from)
      if (!bucket) {
        bucket = []
        byFrom.set(from, bucket)
      }
      bucket.push(row)
    }
    return byFrom
  }

  private resolveForwardedChain(startId: string, byFrom: Map<string, Entry[]>, seen = new Set<string>([startId])): Entry[] {
    const chain: Entry[] = []
    let currentId = startId
    while (true) {
      const nexts = byFrom.get(currentId)
      if (!nexts) break
      const next = nexts.find(candidate => !seen.has(String(candidate.id)))
      if (!next) break
      const nextId = String(next.id)
      seen.add(nextId)
      chain.push(next)
      if (next.deleted_at === null && next.status !== 'migrated' && next.status !== 'scheduled') {
        break
      }
      currentId = nextId
    }
    return chain
  }

  private resolveForwarded(startId: string, byFrom: Map<string, Entry[]>, seen = new Set<string>([startId])): ForwardedTo | undefined {
    const latest = this.resolveForwardedChain(startId, byFrom, seen).at(-1)
    if (!latest) return undefined
    return {
      id: String(latest.id),
      scope: latest.scope as Scope,
      scope_key: String(latest.scope_key),
      status: latest.deleted_at !== null ? 'deleted' : String(latest.status),
    }
  }

  private attachForwarded(user: string, rows: Entry[], existingMap?: Map<string, Entry[]>): Entry[] {
    if (!rows.some(row => row.status === 'migrated' || row.status === 'scheduled')) return rows
    const byFrom = existingMap ?? this.forwardMap(user)
    return rows.map(row => {
      if (row.status !== 'migrated' && row.status !== 'scheduled') return row
      const forwarded_to = this.resolveForwarded(String(row.id), byFrom)
      return forwarded_to ? { ...row, forwarded_to } : row
    })
  }

  get(user: string, id: string): Entry {
    const entry = this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user)
    if (!entry) throw new DomainError(404, 'Entry not found')
    return entry
  }

  getRaw(user: string, id: string): Entry | undefined {
    return this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ?').get(id, user)
  }

  children(user: string, id: string): Entry[] {
    const rows = this.db.prepare('SELECT * FROM entries WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL ORDER BY sort_order, created_at, id').all(user, id) as Entry[]
    return this.attachForwarded(user, rows)
  }

  getDetail(user: string, id: string) {
    const item = this.get(user, id)
    const seen = new Set([id])
    const history: (Entry | EntryTombstone)[] = []
    let previous = item.migrated_from
    while (previous && !seen.has(previous)) {
      const ancestor = this.getRaw(user, previous)
      if (!ancestor) break
      seen.add(previous)
      history.push(ancestor.deleted_at === null ? ancestor : {
        id: ancestor.id, scope: ancestor.scope, scope_key: ancestor.scope_key, deleted: true,
      })
      previous = ancestor.migrated_from
    }
    const rawChildren = this.db.prepare('SELECT * FROM entries WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL ORDER BY sort_order, created_at, id').all(user, id) as Entry[]
    const needsForward = item.status === 'migrated' || item.status === 'scheduled'
      || rawChildren.some(child => child.status === 'migrated' || child.status === 'scheduled')
    const byFrom = needsForward ? this.forwardMap(user) : undefined
    const children = byFrom ? this.attachForwarded(user, rawChildren, byFrom) : rawChildren
    const forwarded_to = byFrom && (item.status === 'migrated' || item.status === 'scheduled')
      ? this.resolveForwarded(id, byFrom)
      : undefined
    return {
      ...item,
      ...(forwarded_to ? { forwarded_to } : {}),
      children,
      history,
    }
  }

  private nextSortOrder(user: string, scope: Scope, key: string, parentId: string | null): number {
    const row = parentId === null
      ? this.db.prepare('SELECT MAX(sort_order) AS max_order FROM entries WHERE user_id = ? AND scope = ? AND scope_key = ? AND parent_id IS NULL AND archived = 0 AND deleted_at IS NULL').get(user, scope, key)
      : this.db.prepare('SELECT MAX(sort_order) AS max_order FROM entries WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL').get(user, parentId)
    return row?.max_order == null ? 0 : Number(row.max_order) + 1
  }

  create(user: string, input: Record<string, unknown>): Entry {
    const parsed = newEntry.safeParse(input)
    if (!parsed.success) throw new DomainError(400, 'Invalid entry')
    const { title, type, content_md = '', parent_id = null } = parsed.data
    const { scope, key } = this.validateScope(input.scope, input.scope_key)
    if (parent_id !== null) {
      const parent = this.get(user, parent_id)
      if (parent.archived !== 0) throw new DomainError(400, 'Parent is archived')
      if (parent.parent_id !== null) throw new DomainError(400, 'Cannot nest under a sub-entry')
      if (parent.scope !== scope || parent.scope_key !== key) throw new DomainError(400, 'Parent must share time scope')
    }
    const sort_order = parsed.data.sort_order ?? this.nextSortOrder(user, scope, key, parent_id)
    const id = randomUUID(), now = Date.now()
    const result = this.db.prepare(`
      INSERT INTO entries (id,user_id,type,status,title,content_md,scope,scope_key,parent_id,sort_order,created_at,updated_at)
      SELECT ?,?,?,'open',?,?,?,?,?,?,?,?
      WHERE ? IS NULL OR EXISTS (
        SELECT 1 FROM entries WHERE id = ? AND user_id = ? AND scope = ? AND scope_key = ?
          AND parent_id IS NULL AND archived = 0 AND deleted_at IS NULL
      )
    `).run(id, user, type, title, content_md, scope, key, parent_id, sort_order, now, now, parent_id, parent_id, user, scope, key)
    if (result.changes !== 1) throw new DomainError(409, 'Parent changed before the entry was added')
    return this.get(user, id)
  }

  validateScope(scope: unknown, key: unknown) {
    if (typeof scope !== 'string' || typeof key !== 'string' || !Object.hasOwn(scopeFormat, scope) || !scopeFormat[scope as Scope].test(key)) throw new DomainError(400, 'Invalid scope or scope_key')
    if (scope === 'day' && !validDate(key)) throw new DomainError(400, 'Invalid date')
    if (scope === 'month' && (Number(key.slice(5)) < 1 || Number(key.slice(5)) > 12)) throw new DomainError(400, 'Invalid month')
    if (scope === 'week') {
      const year = key.slice(0, 4), week = Number(key.slice(6))
      const last = Number(scopeKeys(`${year}-12-28`).week.slice(-2))
      if (week < 1 || week > last) throw new DomainError(400, 'Invalid ISO week')
    }
    return { scope: scope as Scope, key }
  }

  private checkRestoreNesting(user: string, row: Entry) {
    if (row.parent_id === null) return
    const parent = this.getRaw(user, String(row.parent_id))
    if (!parent || parent.parent_id !== null) {
      throw new DomainError(400, 'Cannot restore sub-entry under a nested parent')
    }
    const hasChild = this.db.prepare('SELECT 1 FROM entries WHERE user_id = ? AND parent_id = ? LIMIT 1').get(user, String(row.id))
    if (hasChild) {
      throw new DomainError(400, 'Cannot restore nested entry that has sub-entries')
    }
  }

  deleteEntry(user: string, id: string, cascade = false): Entry {
    if (typeof cascade !== 'boolean') throw new DomainError(400, 'Invalid cascade flag')
    if (!cascade) return this.update(user, id, { deleted_at: Date.now() })
    const now = Date.now()
    this.db.exec('SAVEPOINT delete_entry')
    try {
      const current = this.get(user, id)
      const cascadedIds: string[] = []
      let target: Entry | undefined
      if (current.status === 'migrated' || current.status === 'scheduled') {
        const latest = this.resolveForwarded(id, this.forwardMap(user))
        if (latest && latest.status !== 'deleted' && latest.id !== id) {
          const row = this.getRaw(user, latest.id)
          if (row && row.deleted_at === null) target = row
        }
      }
      const softDelete = this.db.prepare(`
        UPDATE entries SET deleted_at = ?, updated_at = ?, version = version + 1
        WHERE id = ? AND user_id = ? AND version = ? AND deleted_at IS NULL
      `)
      if (softDelete.run(now, now, id, user, current.version).changes !== 1) {
        throw new DomainError(409, 'Entry changed before it was deleted',
          this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user))
      }
      if (target) {
        if (softDelete.run(now, now, target.id, user, target.version).changes !== 1) {
          throw new DomainError(409, 'Linked entry changed before it was deleted')
        }
        cascadedIds.push(String(target.id))
      }
      this.db.exec('RELEASE delete_entry')
      return {
        ...current,
        deleted_at: now,
        updated_at: now,
        version: current.version + 1,
        cascaded_ids: cascadedIds,
      }
    } catch (error) {
      try { this.db.exec('ROLLBACK TO delete_entry; RELEASE delete_entry;') } catch { /* Preserve the original error. */ }
      throw error
    }
  }

  update(user: string, id: string, input: Record<string, unknown>): Entry {
    const parsed = updateEntry.safeParse(input)
    if (!parsed.success) throw new DomainError(400, 'Invalid entry update')
    const keys = (Object.keys(editable) as (keyof typeof editable)[]).filter(key => Object.hasOwn(input, key))
    if (!keys.length) throw new DomainError(400, 'No fields to update')
    const { base_version, restore_ids, cascade, expected_deleted_at, status, ...rest } = parsed.data
    const values = { ...rest, status }
    if (
      keys.some(key => values[key] === undefined)
      || (Object.hasOwn(input, 'base_version') && base_version === undefined)
      || (Object.hasOwn(input, 'restore_ids') && restore_ids === undefined)
      || (Object.hasOwn(input, 'cascade') && cascade === undefined)
      || (Object.hasOwn(input, 'expected_deleted_at') && expected_deleted_at === undefined)
    ) {
      throw new DomainError(400, 'Invalid entry update')
    }
    const undo = keys.length === 1 && keys[0] === 'deleted_at' && values.deleted_at === null
    if ((restore_ids !== undefined || cascade !== undefined || expected_deleted_at !== undefined) && !undo) {
      throw new DomainError(400, 'Invalid entry update')
    }
    const current = undo ? this.getRaw(user, id) : this.get(user, id)
    if (!current) throw new DomainError(404, 'Entry not found')
    if ((base_version === undefined && Object.hasOwn(input, 'content_md')) || (base_version !== undefined && base_version !== current.version)) {
      throw new DomainError(409, 'Read the latest entry before editing', current.deleted_at === null ? current : undefined)
    }
    if (status !== undefined && ['migrated', 'scheduled'].includes(current.status)) {
      throw new DomainError(400, 'Migration history cannot change status')
    }
    if (undo || values.archived === 0) {
      this.checkRestoreNesting(user, current)
    }
    const assignments = keys.map(key => `${key} = ?`).join(', ')
    const now = Date.now()
    const completedAt = status === undefined ? current.completed_at : status === 'completed' ? now : null
    if (undo) {
      const hasCascadeRestore = restore_ids !== undefined || cascade
      if (current.deleted_at === null) {
        return hasCascadeRestore ? { ...current, restored_ids: [] } : current
      }
      if (expected_deleted_at !== undefined && current.deleted_at !== expected_deleted_at) {
        throw new DomainError(409, 'Entry deletion batch changed before it was restored', current)
      }
      const batchDeletedAt = current.deleted_at
      if (hasCascadeRestore) {
        this.db.exec('SAVEPOINT restore_entry')
        try {
          const extraIds = new Set<string>(restore_ids ?? [])
          extraIds.delete(id)
          if (cascade && (current.status === 'migrated' || current.status === 'scheduled')) {
            const latest = this.resolveForwarded(id, this.forwardMap(user))
            if (latest && latest.id !== id) {
              const linked = this.getRaw(user, latest.id)
              if (linked && linked.deleted_at === batchDeletedAt) extraIds.add(String(linked.id))
            }
          }
          const changes = this.db.prepare(`
            UPDATE entries SET deleted_at = NULL, completed_at = ?, updated_at = ?, version = version + 1
            WHERE id = ? AND user_id = ? AND version = ? AND deleted_at = ?
          `).run(completedAt, now, id, user, base_version ?? current.version, batchDeletedAt).changes
          if (changes !== 1) throw new DomainError(409, 'Entry changed before it was saved',
            this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user))
          const restoreExtra = this.db.prepare(`
            UPDATE entries SET deleted_at = NULL, updated_at = ?, version = version + 1
            WHERE id = ? AND user_id = ? AND version = ? AND deleted_at = ?
          `)
          const restoredIds: string[] = []
          for (const extraId of extraIds) {
            const extra = this.getRaw(user, extraId)
            if (!extra || extra.deleted_at !== batchDeletedAt) continue
            this.checkRestoreNesting(user, extra)
            if (restoreExtra.run(now, extraId, user, extra.version, batchDeletedAt).changes !== 1) {
              throw new DomainError(409, 'Linked entry changed before it was restored')
            }
            restoredIds.push(extraId)
          }
          this.db.exec('RELEASE restore_entry')
          return { ...current, deleted_at: null, completed_at: completedAt, updated_at: now, version: current.version + 1, restored_ids: restoredIds }
        } catch (error) {
          try { this.db.exec('ROLLBACK TO restore_entry; RELEASE restore_entry;') } catch { /* Preserve the original error. */ }
          throw error
        }
      }
    }
    const changes = this.db.prepare(`
      UPDATE entries SET ${assignments}, completed_at = ?, updated_at = ?, version = version + 1
      WHERE id = ? AND user_id = ? AND version = ? AND (? = 1 OR deleted_at IS NULL)
    `).run(...keys.map(key => values[key]!), completedAt, now, id, user, base_version ?? current.version, Number(undo)).changes
    if (changes !== 1) throw new DomainError(409, 'Entry changed before it was saved',
      this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user))
    const updated = Object.fromEntries(keys.map(key => [key, values[key]]))
    return { ...current, ...updated, completed_at: completedAt, updated_at: now, version: current.version + 1 }
  }

  list(user: string, scope: Scope, key: string, children = false): Entry[] {
    this.validateScope(scope, key)
    const rows = this.db.prepare('SELECT * FROM entries WHERE user_id = ? AND parent_id IS NULL AND archived = 0 AND deleted_at IS NULL ORDER BY sort_order, created_at, id').all(user) as Entry[]
    const filtered = rows.filter(row => {
      if (row.scope === scope && row.scope_key === key) return true
      if (!children) return false
      if (scope === 'year') return row.scope === 'month' && row.scope_key.startsWith(`${key}-`)
      if (scope === 'month') return row.scope === 'day' && row.scope_key.startsWith(`${key}-`)
      if (scope === 'week') return row.scope === 'day' && scopeKeys(row.scope_key).week === key
      return false
    })
    return this.attachForwarded(user, filtered)
  }

  badges(user: string, keys: Record<Scope, string>) {
    return Object.fromEntries((['day', 'week', 'month', 'year'] as Scope[]).map(scope => [scope, this.db.prepare("SELECT COUNT(*) AS count FROM entries WHERE user_id = ? AND scope = ? AND scope_key = ? AND parent_id IS NULL AND type = 'task' AND status = 'open' AND archived = 0 AND deleted_at IS NULL").get(user, scope, keys[scope])!.count]))
  }

  move(user: string, id: string, targetScope: unknown, targetKey: unknown, order: unknown = 0) {
    return this.moveEntry(user, id, { scope: targetScope, scope_key: targetKey, sort_order: order }).item
  }

  moveEntry(user: string, id: string, input: Record<string, unknown>): { item: Entry; changed: boolean } {
    const hasParentId = Object.hasOwn(input, 'parent_id') && input.parent_id !== undefined
    let requestedParentId: string | null | undefined
    if (hasParentId) {
      const parsed = nullableParentId.safeParse(input.parent_id)
      if (!parsed.success) throw new DomainError(400, 'Invalid parent_id')
      requestedParentId = parsed.data
    }
    const hasScope = (Object.hasOwn(input, 'scope') && input.scope !== undefined)
      || (Object.hasOwn(input, 'scope_key') && input.scope_key !== undefined)
    const validatedScope = hasScope || !requestedParentId
      ? this.validateScope(input.scope, input.scope_key)
      : undefined
    const hasOrder = Object.hasOwn(input, 'sort_order') && input.sort_order !== undefined
    const hasTargetIndex = Object.hasOwn(input, 'target_index') && input.target_index !== undefined
    const hasPosition = Object.hasOwn(input, 'position') && input.position !== undefined
    const hasBaseVersion = Object.hasOwn(input, 'base_version') && input.base_version !== undefined
    let targetIndex: number | undefined
    if (hasTargetIndex) {
      const parsed = nonNegativeInt.safeParse(input.target_index)
      if (!parsed.success) throw new DomainError(400, 'Invalid target index')
      targetIndex = parsed.data
    }
    if (hasPosition) {
      const parsed = nonNegativeInt.safeParse(input.position)
      if (!parsed.success) throw new DomainError(400, 'Invalid position')
      if (targetIndex !== undefined && targetIndex !== parsed.data) throw new DomainError(400, 'Conflicting target index')
      targetIndex = parsed.data
    }
    if (hasOrder) {
      if (typeof input.sort_order !== 'number' || !Number.isFinite(input.sort_order)) throw new DomainError(400, 'Invalid sort order')
      if (targetIndex !== undefined) throw new DomainError(400, 'Specify either sort_order or target_index')
    }
    let baseVersion: number | undefined
    if (hasBaseVersion) {
      const parsed = positiveInt.safeParse(input.base_version)
      if (!parsed.success) throw new DomainError(400, 'Invalid base_version')
      baseVersion = parsed.data
    }
    const order = hasOrder ? (input.sort_order as number) : 0
    this.db.exec('SAVEPOINT move_entry')
    try {
      const entry = this.get(user, id)
      if (entry.archived !== 0) throw new DomainError(400, 'Archived entries cannot be moved')
      if (!hasParentId && entry.parent_id) throw new DomainError(400, 'Move the parent entry first')
      if (baseVersion !== undefined && baseVersion !== entry.version) {
        throw new DomainError(409, 'Entry changed before it was moved', entry)
      }
      const oldParentId: string | null = entry.parent_id ?? null
      const nextParentId: string | null = hasParentId ? (requestedParentId ?? null) : oldParentId
      let scope: Scope
      let key: string
      if (nextParentId !== null) {
        if (nextParentId === id) throw new DomainError(400, 'Entry cannot be nested under itself')
        const parent = this.get(user, nextParentId)
        if (parent.archived !== 0) throw new DomainError(400, 'Parent is archived')
        if (parent.parent_id !== null) throw new DomainError(400, 'Cannot nest under a sub-entry')
        const hasChild = this.db.prepare(
          'SELECT 1 FROM entries WHERE user_id = ? AND parent_id = ? LIMIT 1',
        ).get(user, id)
        if (hasChild) throw new DomainError(400, 'Entries with sub-entries cannot be nested')
        scope = parent.scope as Scope
        key = String(parent.scope_key)
      } else {
        scope = validatedScope!.scope
        key = validatedScope!.key
      }

      const now = Date.now()
      const sameScope = entry.scope === scope && entry.scope_key === key
      const sameParent = oldParentId === nextParentId
      const isActive = !['completed', 'cancelled', 'migrated', 'scheduled'].includes(entry.status)
      const currentEntry = () => this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user)
      const listActivePeers = (peerScope: Scope, peerKey: string) => this.db.prepare(`
        SELECT * FROM entries
        WHERE user_id = ? AND scope = ? AND scope_key = ?
          AND parent_id IS NULL AND archived = 0 AND deleted_at IS NULL
          AND status NOT IN ('completed', 'cancelled', 'migrated', 'scheduled')
        ORDER BY sort_order, created_at, id
      `).all(user, peerScope, peerKey) as Entry[]
      const listChildren = (parentId: string) => this.db.prepare(`
        SELECT * FROM entries
        WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL
        ORDER BY sort_order, created_at, id
      `).all(user, parentId) as Entry[]
      const updateOrder = this.db.prepare(`
        UPDATE entries SET sort_order = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND user_id = ? AND version = ? AND archived = 0 AND deleted_at IS NULL
      `)
      const updateRow = this.db.prepare(`
        UPDATE entries SET parent_id = ?, scope = ?, scope_key = ?, sort_order = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND user_id = ? AND version = ? AND archived = 0 AND deleted_at IS NULL
      `)
      const moveTree = (nextOrder: number) => this.db.prepare(`
        WITH RECURSIVE descendants(id) AS (
          SELECT id FROM entries WHERE id = ? AND user_id = ? AND version = ? AND archived = 0 AND deleted_at IS NULL
          UNION
          SELECT e.id FROM entries e JOIN descendants d ON e.parent_id = d.id
            WHERE e.user_id = ? AND e.archived = 0 AND e.deleted_at IS NULL
        )
        UPDATE entries SET scope = ?, scope_key = ?, sort_order = CASE WHEN id = ? THEN ? ELSE sort_order END,
          version = version + 1, updated_at = ? WHERE user_id = ? AND id IN descendants
      `).run(id, user, entry.version, user, scope, key, id, nextOrder, now, user)
      const normalizeRows = (rows: Entry[], skipId?: string) => {
        for (const [index, row] of rows.entries()) {
          if (row.id === skipId || row.sort_order === index) continue
          if (updateOrder.run(index, now, row.id, user, row.version).changes !== 1) {
            throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
          }
        }
      }

      if (nextParentId !== null) {
        const targetChildren = listChildren(nextParentId)
        if (sameParent) {
          const currentIndex = targetChildren.findIndex(row => row.id === id)
          if (currentIndex === -1) {
            this.db.exec('RELEASE move_entry')
            return { item: entry, changed: false }
          }
          if (targetIndex !== undefined) {
            const desiredIndex = Math.min(targetIndex, targetChildren.length - 1)
            if (desiredIndex === currentIndex && sameScope) {
              this.db.exec('RELEASE move_entry')
              return { item: entry, changed: false }
            }
            const remaining = targetChildren.filter(row => row.id !== id)
            const reordered = [...remaining.slice(0, desiredIndex), entry, ...remaining.slice(desiredIndex)]
            if (updateRow.run(nextParentId, scope, key, desiredIndex, now, id, user, entry.version).changes !== 1) {
              throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
            }
            normalizeRows(reordered, id)
          } else if (hasOrder) {
            if (updateRow.run(nextParentId, scope, key, order, now, id, user, entry.version).changes !== 1) {
              throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
            }
          } else if (!sameScope) {
            if (updateRow.run(nextParentId, scope, key, entry.sort_order, now, id, user, entry.version).changes !== 1) {
              throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
            }
          } else {
            this.db.exec('RELEASE move_entry')
            return { item: entry, changed: false }
          }
        } else {
          const desiredIndex = targetIndex !== undefined ? Math.min(targetIndex, targetChildren.length) : targetChildren.length
          const nextOrder = targetIndex === undefined && hasOrder ? order : desiredIndex
          if (updateRow.run(nextParentId, scope, key, nextOrder, now, id, user, entry.version).changes !== 1) {
            throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
          }
          if (targetIndex !== undefined || !hasOrder) {
            const reordered = [...targetChildren.slice(0, desiredIndex), entry, ...targetChildren.slice(desiredIndex)]
            normalizeRows(reordered, id)
          }
          if (oldParentId !== null) {
            normalizeRows(listChildren(oldParentId))
          } else {
            normalizeRows(listActivePeers(entry.scope as Scope, String(entry.scope_key)))
          }
        }
      } else if (oldParentId !== null) {
        const peers = isActive ? listActivePeers(scope, key) : []
        const desiredIndex = isActive
          ? (targetIndex !== undefined ? Math.min(targetIndex, peers.length) : peers.length)
          : 0
        const nextOrder = targetIndex === undefined && hasOrder ? order : desiredIndex
        if (updateRow.run(null, scope, key, nextOrder, now, id, user, entry.version).changes !== 1) {
          throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
        }
        if (isActive && (targetIndex !== undefined || !hasOrder)) {
          const reordered = [...peers.slice(0, desiredIndex), entry, ...peers.slice(desiredIndex)]
          normalizeRows(reordered, id)
        }
        normalizeRows(listChildren(oldParentId))
      } else if (targetIndex !== undefined) {
        if (sameScope) {
          if (!isActive) {
            this.db.exec('RELEASE move_entry')
            return { item: entry, changed: false }
          }
          const peers = listActivePeers(scope, key)
          const currentIndex = peers.findIndex(row => row.id === id)
          if (currentIndex === -1) {
            this.db.exec('RELEASE move_entry')
            return { item: entry, changed: false }
          }
          const desiredIndex = Math.min(targetIndex, peers.length - 1)
          if (desiredIndex === currentIndex) {
            this.db.exec('RELEASE move_entry')
            return { item: entry, changed: false }
          }
          const remaining = peers.filter(row => row.id !== id)
          const reordered = [...remaining.slice(0, desiredIndex), entry, ...remaining.slice(desiredIndex)]
          if (updateOrder.run(desiredIndex, now, id, user, entry.version).changes !== 1) {
            throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
          }
          normalizeRows(reordered, id)
        } else {
          const peers = isActive ? listActivePeers(scope, key) : []
          const desiredIndex = isActive ? Math.min(targetIndex, peers.length) : 0
          if (!moveTree(desiredIndex).changes) {
            throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
          }
          if (isActive) {
            const reordered = [...peers.slice(0, desiredIndex), entry, ...peers.slice(desiredIndex)]
            normalizeRows(reordered, id)
          }
        }
      } else if (hasOrder) {
        if (!moveTree(order).changes) {
          throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
        }
      } else if (sameScope) {
        this.db.exec('RELEASE move_entry')
        return { item: entry, changed: false }
      } else {
        const peers = isActive ? listActivePeers(scope, key) : []
        const desiredIndex = isActive ? peers.length : 0
        if (!moveTree(desiredIndex).changes) {
          throw new DomainError(409, 'Entry changed before it was moved', currentEntry())
        }
        if (isActive) {
          normalizeRows([...peers, entry], id)
        }
      }
      this.db.exec('RELEASE move_entry')
      return { item: this.get(user, id), changed: true }
    } catch (error) {
      try { this.db.exec('ROLLBACK TO move_entry; RELEASE move_entry;') } catch { /* Preserve the original error. */ }
      throw error
    }
  }

  migrate(user: string, id: string, targetScope: unknown, targetKey: unknown, reassign = false) {
    if (typeof reassign !== 'boolean') throw new DomainError(400, 'Invalid reassign flag')
    const source = this.get(user, id)
    const { scope, key } = this.validateScope(targetScope, targetKey)
    if (source.archived !== 0) throw new DomainError(400, 'Only open entries can be migrated')
    const isForwarded = source.status === 'migrated' || source.status === 'scheduled'
    if (source.status !== 'open' && !(reassign && isForwarded)) {
      throw new DomainError(400, 'Only open entries can be migrated')
    }
    if (source.status === 'open') {
      if (source.scope === scope && source.scope_key === key) throw new DomainError(400, 'Migration requires a different time scope')
      const now = Date.now()
      const nextSourceStatus = key > scopeKeys(today(this.zone))[scope] ? 'scheduled' : 'migrated'
      const destination = randomUUID()
      this.db.exec('SAVEPOINT migrate_entry')
      try {
        const markSource = this.db.prepare(`UPDATE entries SET status = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL`)
        if (markSource.run(nextSourceStatus, now, id, user, source.version).changes !== 1) throw new DomainError(409, 'Entry changed before it was migrated')
        const insert = this.db.prepare(`INSERT INTO entries (id,user_id,type,status,title,content_md,scope,scope_key,parent_id,sort_order,migrated_from,created_at,updated_at) VALUES (?,?,?,'open',?,?,?,?,?,?,?,?,?)`)
        insert.run(destination, user, source.type, source.title, source.content_md, scope, key, null, source.sort_order, id, now, now)
        const children = this.db.prepare("SELECT * FROM entries WHERE parent_id = ? AND user_id = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL").all(id, user) as Entry[]
        for (const child of children) {
          insert.run(randomUUID(), user, child.type, child.title, child.content_md, scope, key, destination, child.sort_order, child.id, now, now)
          if (markSource.run(nextSourceStatus, now, child.id, user, child.version).changes !== 1) throw new DomainError(409, 'Sub-entry changed before it was migrated')
        }
        this.db.exec('RELEASE migrate_entry')
      } catch (error) {
        try { this.db.exec('ROLLBACK TO migrate_entry; RELEASE migrate_entry;') } catch { /* Preserve the original error. */ }
        throw error
      }
      return this.get(user, destination)
    }

    const now = Date.now()
    const nextSourceStatus = key > scopeKeys(today(this.zone))[scope] ? 'scheduled' : 'migrated'
    let resultId: string
    this.db.exec('SAVEPOINT migrate_entry')
    try {
      const byFrom = this.forwardMap(user)
      const forwardChain = this.resolveForwardedChain(id, byFrom)
      const latestEntry = forwardChain.at(-1)
      const latestForward: ForwardedTo | undefined = latestEntry
        ? {
          id: String(latestEntry.id),
          scope: latestEntry.scope as Scope,
          scope_key: String(latestEntry.scope_key),
          status: latestEntry.deleted_at !== null ? 'deleted' : String(latestEntry.status),
        }
        : undefined
      if (latestForward && latestForward.status !== 'deleted' && latestForward.scope === scope && latestForward.scope_key === key) {
        throw new DomainError(400, 'Entry is already forwarded to that time scope')
      }
      const target = latestForward ? this.getRaw(user, latestForward.id) : undefined
      if (source.scope === scope && source.scope_key === key) {
        const hasNonDeletedTarget = !!target && target.deleted_at === null
        const removeRemoteTarget = hasNonDeletedTarget && target.status === 'open'
        const allChainHopIds = new Set<string>(forwardChain.map(hop => String(hop.id)))
        const nextType = hasNonDeletedTarget ? target.type : source.type
        const nextTitle = hasNonDeletedTarget ? target.title : source.title
        const nextContent = hasNonDeletedTarget ? target.content_md : source.content_md
        const restoreSource = this.db.prepare(`
          UPDATE entries
          SET type = ?, title = ?, content_md = ?, status = 'open', completed_at = NULL,
              version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ?
            AND status IN ('migrated', 'scheduled') AND archived = 0 AND deleted_at IS NULL
        `)
        if (restoreSource.run(nextType, nextTitle, nextContent, now, id, user, source.version).changes !== 1) {
          throw new DomainError(409, 'Entry changed before it was migrated')
        }

        const sourceChildren = source.parent_id === null
          ? this.db.prepare(`
            SELECT * FROM entries
            WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL
          `).all(user, id) as Entry[]
          : []
        const sourceChildById = new Map(sourceChildren.map(child => [String(child.id), child]))
        const claimedSourceChildIds = new Set<string>()
        let nextChildOrder = source.parent_id === null ? this.nextSortOrder(user, scope, key, id) : 0
        let nextTopOrder = source.parent_id !== null ? this.nextSortOrder(user, scope, key, null) : 0

        const findOriginChild = (child: Entry): Entry | undefined => {
          if (source.parent_id !== null) return undefined
          const seen = new Set<string>([String(child.id)])
          let cursor: string | null = child.migrated_from ? String(child.migrated_from) : null
          while (cursor && !seen.has(cursor)) {
            seen.add(cursor)
            const match = sourceChildById.get(cursor)
            if (match) return match
            const ancestor = this.getRaw(user, cursor)
            cursor = ancestor?.migrated_from ? String(ancestor.migrated_from) : null
          }
          return undefined
        }

        const insertChildCopy = this.db.prepare(`
          INSERT INTO entries (id,user_id,type,status,title,content_md,scope,scope_key,parent_id,sort_order,migrated_from,created_at,updated_at,completed_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,?)
        `)
        const restoreChild = this.db.prepare(`
          UPDATE entries
          SET type = ?, status = ?, title = ?, content_md = ?, completed_at = ?,
              version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND archived = 0 AND deleted_at IS NULL
        `)
        const reopenOriginChild = this.db.prepare(`
          UPDATE entries
          SET status = 'open', completed_at = NULL, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND status IN ('migrated', 'scheduled') AND archived = 0 AND deleted_at IS NULL
        `)
        const reparentChild = this.db.prepare(`
          UPDATE entries
          SET parent_id = ?, scope = ?, scope_key = ?, sort_order = ?, migrated_from = NULL,
              version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND archived = 0 AND deleted_at IS NULL
        `)
        const repointMigratedFrom = this.db.prepare(`
          UPDATE entries
          SET migrated_from = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ?
        `)
        const softDeleteChild = this.db.prepare(`
          UPDATE entries SET deleted_at = ?, migrated_from = NULL, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND deleted_at IS NULL
        `)
        const listHopChildren = (parentId: string) => this.db.prepare(`
          SELECT * FROM entries
          WHERE user_id = ? AND parent_id = ? AND deleted_at IS NULL
          ORDER BY sort_order, created_at, id
        `).all(user, parentId) as Entry[]
        const listLiveDependents = (entryId: string) => this.db.prepare(`
          SELECT id, version, parent_id FROM entries
          WHERE user_id = ? AND migrated_from = ? AND deleted_at IS NULL
        `).all(user, entryId) as { id: string; version: number; parent_id: string | null }[]
        const repointDependents = (fromId: string, toId: string | null) => {
          const dependents = this.db.prepare(
            'SELECT id, version FROM entries WHERE user_id = ? AND migrated_from = ?',
          ).all(user, fromId) as { id: string; version: number }[]
          for (const dep of dependents) {
            if (repointMigratedFrom.run(toId, now, dep.id, user, dep.version).changes !== 1) {
              throw new DomainError(409, 'Linked sub-entry changed before it was updated')
            }
          }
        }
        const attachOrPromoteLiveChild = (child: Entry) => {
          const destParentId = source.parent_id === null ? id : null
          const destOrder = source.parent_id === null ? nextChildOrder++ : nextTopOrder++
          if (reparentChild.run(destParentId, scope, key, destOrder, now, child.id, user, child.version).changes !== 1) {
            throw new DomainError(409, 'Forwarded sub-entry changed before it was moved')
          }
        }

        // 1. Reconcile the leaf target (live, archived, or already soft-deleted).
        if (hasNonDeletedTarget) {
          const targetChildren = listHopChildren(String(target.id))
          for (const tc of targetChildren) {
            const originChild = findOriginChild(tc)
            const isForwardedChild = tc.status === 'migrated' || tc.status === 'scheduled'
            if (tc.archived !== 0) {
              if (removeRemoteTarget) {
                const liveDeps = listLiveDependents(String(tc.id))
                const hasExternalDep = liveDeps.some(dep => dep.parent_id === null || !allChainHopIds.has(String(dep.parent_id)))
                if (originChild) {
                  if (
                    (!isForwardedChild || hasExternalDep)
                    && !claimedSourceChildIds.has(String(originChild.id))
                    && (originChild.status === 'migrated' || originChild.status === 'scheduled')
                  ) {
                    claimedSourceChildIds.add(String(originChild.id))
                    if (restoreChild.run(
                      tc.type, tc.status, tc.title, tc.content_md, tc.completed_at,
                      now, originChild.id, user, originChild.version,
                    ).changes !== 1) {
                      throw new DomainError(409, 'Sub-entry changed before it was restored')
                    }
                  }
                  repointDependents(String(tc.id), String(originChild.id))
                } else {
                  repointDependents(String(tc.id), null)
                }
                if (softDeleteChild.run(now, now, tc.id, user, tc.version).changes !== 1) {
                  throw new DomainError(409, 'Archived sub-entry changed before it was removed')
                }
              } else if (
                originChild
                && !claimedSourceChildIds.has(String(originChild.id))
                && (originChild.status === 'migrated' || originChild.status === 'scheduled')
              ) {
                if (!isForwardedChild) {
                  claimedSourceChildIds.add(String(originChild.id))
                  if (restoreChild.run(
                    tc.type, tc.status, tc.title, tc.content_md, tc.completed_at,
                    now, originChild.id, user, originChild.version,
                  ).changes !== 1) {
                    throw new DomainError(409, 'Sub-entry changed before it was restored')
                  }
                }
              }
              continue
            }
            if (
              originChild
              && !claimedSourceChildIds.has(String(originChild.id))
              && (originChild.status === 'migrated' || originChild.status === 'scheduled')
            ) {
              claimedSourceChildIds.add(String(originChild.id))
              if (restoreChild.run(
                tc.type, tc.status, tc.title, tc.content_md, tc.completed_at,
                now, originChild.id, user, originChild.version,
              ).changes !== 1) {
                throw new DomainError(409, 'Sub-entry changed before it was restored')
              }
              if (removeRemoteTarget) {
                if (isForwardedChild) {
                  repointDependents(String(tc.id), String(originChild.id))
                }
                if (softDeleteChild.run(now, now, tc.id, user, tc.version).changes !== 1) {
                  throw new DomainError(409, 'Forwarded sub-entry changed before it was removed')
                }
              }
            } else if (removeRemoteTarget) {
              attachOrPromoteLiveChild(tc)
            } else if (!isForwardedChild) {
              const destParentId = source.parent_id === null ? id : null
              const destOrder = source.parent_id === null ? nextChildOrder++ : nextTopOrder++
              insertChildCopy.run(
                randomUUID(), user, tc.type, tc.status, tc.title, tc.content_md,
                scope, key, destParentId, destOrder, now, now, tc.completed_at ?? null,
              )
            }
          }
          if (removeRemoteTarget) {
            const removeTarget = this.db.prepare(`
              UPDATE entries SET deleted_at = ?, migrated_from = NULL, version = version + 1, updated_at = ?
              WHERE id = ? AND user_id = ? AND version = ? AND status = 'open' AND deleted_at IS NULL
            `)
            if (removeTarget.run(now, now, target.id, user, target.version).changes !== 1) {
              throw new DomainError(409, 'Forwarded entry changed before it was removed')
            }
          }
        } else if (target && target.deleted_at !== null) {
          // Clean up any leftover non-deleted children trapped under the already soft-deleted target.
          const leftoverChildren = listHopChildren(String(target.id))
          for (const tc of leftoverChildren) {
            const originChild = findOriginChild(tc)
            const liveDeps = listLiveDependents(String(tc.id))
            const hasExternalDep = liveDeps.some(dep => dep.parent_id === null || !allChainHopIds.has(String(dep.parent_id)))
            if (hasExternalDep && originChild) {
              if (
                !claimedSourceChildIds.has(String(originChild.id))
                && (originChild.status === 'migrated' || originChild.status === 'scheduled')
              ) {
                claimedSourceChildIds.add(String(originChild.id))
                if (restoreChild.run(
                  tc.type, tc.status, tc.title, tc.content_md, tc.completed_at,
                  now, originChild.id, user, originChild.version,
                ).changes !== 1) {
                  throw new DomainError(409, 'Sub-entry changed before it was restored')
                }
              }
              repointDependents(String(tc.id), String(originChild.id))
            } else {
              repointDependents(String(tc.id), null)
            }
            if (softDeleteChild.run(now, now, tc.id, user, tc.version).changes !== 1) {
              throw new DomainError(409, 'Forwarded sub-entry changed before it was removed')
            }
          }
          if (repointMigratedFrom.run(null, now, target.id, user, target.version).changes !== 1) {
            throw new DomainError(409, 'Deleted forwarded entry changed before it was updated')
          }
        }

        // 2. Reconcile all intermediate hops (both live and archived) from latest to earliest before soft-deleting them.
        const intermediates = forwardChain.slice(0, -1).reverse()
        const removeIntermediate = this.db.prepare(`
          UPDATE entries SET deleted_at = ?, migrated_from = NULL, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND status IN ('migrated', 'scheduled') AND deleted_at IS NULL
        `)
        for (const hop of intermediates) {
          const hopChildren = listHopChildren(String(hop.id))
          for (const hc of hopChildren) {
            const originChild = findOriginChild(hc)
            const isForwardedChild = hc.status === 'migrated' || hc.status === 'scheduled'
            if (hc.archived !== 0) {
              const liveDeps = listLiveDependents(String(hc.id))
              const hasExternalDep = liveDeps.some(dep => dep.parent_id === null || !allChainHopIds.has(String(dep.parent_id)))
              if (originChild) {
                if (
                  (!isForwardedChild || hasExternalDep)
                  && !claimedSourceChildIds.has(String(originChild.id))
                  && (originChild.status === 'migrated' || originChild.status === 'scheduled')
                ) {
                  claimedSourceChildIds.add(String(originChild.id))
                  if (restoreChild.run(
                    hc.type, hc.status, hc.title, hc.content_md, hc.completed_at,
                    now, originChild.id, user, originChild.version,
                  ).changes !== 1) {
                    throw new DomainError(409, 'Sub-entry changed before it was restored')
                  }
                }
                repointDependents(String(hc.id), String(originChild.id))
              } else {
                repointDependents(String(hc.id), null)
              }
              if (softDeleteChild.run(now, now, hc.id, user, hc.version).changes !== 1) {
                throw new DomainError(409, 'Archived intermediate sub-entry changed before it was removed')
              }
              continue
            }
            if (!isForwardedChild) {
              if (
                originChild
                && !claimedSourceChildIds.has(String(originChild.id))
                && (originChild.status === 'migrated' || originChild.status === 'scheduled')
              ) {
                claimedSourceChildIds.add(String(originChild.id))
                if (restoreChild.run(
                  hc.type, hc.status, hc.title, hc.content_md, hc.completed_at,
                  now, originChild.id, user, originChild.version,
                ).changes !== 1) {
                  throw new DomainError(409, 'Sub-entry changed before it was restored')
                }
                repointDependents(String(hc.id), String(originChild.id))
                if (softDeleteChild.run(now, now, hc.id, user, hc.version).changes !== 1) {
                  throw new DomainError(409, 'Intermediate sub-entry changed before it was removed')
                }
              } else {
                attachOrPromoteLiveChild(hc)
              }
            } else {
              const liveDeps = listLiveDependents(String(hc.id))
              const hasExternalDep = liveDeps.some(dep => dep.parent_id === null || !allChainHopIds.has(String(dep.parent_id)))
              if (originChild) {
                if (
                  hasExternalDep
                  && !claimedSourceChildIds.has(String(originChild.id))
                  && (originChild.status === 'migrated' || originChild.status === 'scheduled')
                ) {
                  claimedSourceChildIds.add(String(originChild.id))
                  if (restoreChild.run(
                    hc.type, hc.status, hc.title, hc.content_md, hc.completed_at,
                    now, originChild.id, user, originChild.version,
                  ).changes !== 1) {
                    throw new DomainError(409, 'Sub-entry changed before it was restored')
                  }
                }
                repointDependents(String(hc.id), String(originChild.id))
                if (softDeleteChild.run(now, now, hc.id, user, hc.version).changes !== 1) {
                  throw new DomainError(409, 'Intermediate sub-entry changed before it was removed')
                }
              } else if (hasExternalDep) {
                attachOrPromoteLiveChild(hc)
              } else {
                repointDependents(String(hc.id), null)
                if (softDeleteChild.run(now, now, hc.id, user, hc.version).changes !== 1) {
                  throw new DomainError(409, 'Intermediate sub-entry changed before it was removed')
                }
              }
            }
          }
          const liveHop = this.getRaw(user, String(hop.id))
          if (!liveHop || liveHop.deleted_at !== null) continue
          if (liveHop.status !== 'migrated' && liveHop.status !== 'scheduled') continue
          if (removeIntermediate.run(now, now, liveHop.id, user, liveHop.version).changes !== 1) {
            throw new DomainError(409, 'Intermediate forwarded entry changed before it was removed')
          }
        }

        // 3. Reopen any remaining forwarded origin sub-entries whose forwarded target was removed/deleted.
        if (sourceChildren.length > 0) {
          const freshByFrom = this.forwardMap(user)
          for (const origChild of sourceChildren) {
            if (claimedSourceChildIds.has(String(origChild.id))) continue
            if (origChild.status !== 'migrated' && origChild.status !== 'scheduled') continue
            const leaf = this.resolveForwardedChain(String(origChild.id), freshByFrom).at(-1)
            if (!leaf) {
              if (reopenOriginChild.run(now, origChild.id, user, origChild.version).changes !== 1) {
                throw new DomainError(409, 'Sub-entry changed before it was restored')
              }
            }
          }
        }
        resultId = id
      } else {
        const updateSource = this.db.prepare(`
          UPDATE entries SET status = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND user_id = ? AND version = ? AND status IN ('migrated', 'scheduled') AND archived = 0 AND deleted_at IS NULL
        `)
        if (updateSource.run(nextSourceStatus, now, id, user, source.version).changes !== 1) {
          throw new DomainError(409, 'Entry changed before it was migrated')
        }
        if (target && target.deleted_at === null && target.archived === 0 && target.status === 'open') {
          const nextOrder = this.nextSortOrder(user, scope, key, null)
          const moveTarget = this.db.prepare(`
            UPDATE entries SET parent_id = NULL, scope = ?, scope_key = ?, sort_order = ?, version = version + 1, updated_at = ?
            WHERE id = ? AND user_id = ? AND version = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL
          `)
          if (moveTarget.run(scope, key, nextOrder, now, target.id, user, target.version).changes !== 1) {
            throw new DomainError(409, 'Forwarded entry changed before it was reassigned')
          }
          this.db.prepare(`
            WITH RECURSIVE descendants(id) AS (
              SELECT id FROM entries WHERE parent_id = ? AND user_id = ? AND archived = 0 AND deleted_at IS NULL
              UNION
              SELECT e.id FROM entries e JOIN descendants d ON e.parent_id = d.id
                WHERE e.user_id = ? AND e.archived = 0 AND e.deleted_at IS NULL
            )
            UPDATE entries SET scope = ?, scope_key = ?, version = version + 1, updated_at = ?
            WHERE user_id = ? AND id IN descendants
          `).run(target.id, user, user, scope, key, now, user)
          resultId = String(target.id)
        } else {
          const destination = randomUUID()
          const nextOrder = this.nextSortOrder(user, scope, key, null)
          const insert = this.db.prepare(`
            INSERT INTO entries (id,user_id,type,status,title,content_md,scope,scope_key,parent_id,sort_order,migrated_from,created_at,updated_at)
            VALUES (?,?,?,'open',?,?,?,?,?,?,?,?,?)
          `)
          insert.run(destination, user, source.type, source.title, source.content_md, scope, key, null, nextOrder, id, now, now)
          const openChildren = this.db.prepare("SELECT * FROM entries WHERE parent_id = ? AND user_id = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL").all(id, user) as Entry[]
          const markChild = this.db.prepare(`UPDATE entries SET status = ?, version = version + 1, updated_at = ?
            WHERE id = ? AND user_id = ? AND version = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL`)
          for (const child of openChildren) {
            insert.run(randomUUID(), user, child.type, child.title, child.content_md, scope, key, destination, child.sort_order, child.id, now, now)
            if (markChild.run(nextSourceStatus, now, child.id, user, child.version).changes !== 1) {
              throw new DomainError(409, 'Sub-entry changed before it was migrated')
            }
          }
          resultId = destination
        }
      }
      this.db.exec('RELEASE migrate_entry')
    } catch (error) {
      try { this.db.exec('ROLLBACK TO migrate_entry; RELEASE migrate_entry;') } catch { /* Preserve the original error. */ }
      throw error
    }
    return this.get(user, resultId)
  }
}
