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
const updateEntry = z.object(editable).partial().extend({ base_version: z.number().int().positive().optional() })
const nonNegativeInt = z.number().int().min(0)
const positiveInt = z.number().int().positive()
const nullableParentId = z.string().min(1).max(200).nullable()
export type EntryTombstone = { id: string, scope: Scope, scope_key: string, deleted: true }

export class Entries {
  private db: DatabaseSync
  private zone: string
  constructor(db: DatabaseSync, zone = 'Asia/Shanghai') { this.db = db; this.zone = zone }

  get(user: string, id: string): Entry {
    const entry = this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user)
    if (!entry) throw new DomainError(404, 'Entry not found')
    return entry
  }

  getRaw(user: string, id: string): Entry | undefined {
    return this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ?').get(id, user)
  }

  children(user: string, id: string): Entry[] {
    return this.db.prepare('SELECT * FROM entries WHERE user_id = ? AND parent_id = ? AND archived = 0 AND deleted_at IS NULL ORDER BY sort_order, created_at, id').all(user, id)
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
    return { ...item, children: this.children(user, id), history }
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

  update(user: string, id: string, input: Record<string, unknown>): Entry {
    const parsed = updateEntry.safeParse(input)
    if (!parsed.success) throw new DomainError(400, 'Invalid entry update')
    const keys = (Object.keys(editable) as (keyof typeof editable)[]).filter(key => Object.hasOwn(input, key))
    if (!keys.length) throw new DomainError(400, 'No fields to update')
    const { base_version, status, ...rest } = parsed.data
    const values = { ...rest, status }
    if (keys.some(key => values[key] === undefined) || (Object.hasOwn(input, 'base_version') && base_version === undefined)) {
      throw new DomainError(400, 'Invalid entry update')
    }
    const undo = keys.length === 1 && keys[0] === 'deleted_at' && values.deleted_at === null
    const current = undo ? this.getRaw(user, id) : this.get(user, id)
    if (!current) throw new DomainError(404, 'Entry not found')
    if ((base_version === undefined && Object.hasOwn(input, 'content_md')) || (base_version !== undefined && base_version !== current.version)) {
      throw new DomainError(409, 'Read the latest entry before editing', current.deleted_at === null ? current : undefined)
    }
    if (status !== undefined && ['migrated', 'scheduled'].includes(current.status)) {
      throw new DomainError(400, 'Migration history cannot change status')
    }
    if ((undo || values.archived === 0) && current.parent_id !== null) {
      const parent = this.getRaw(user, current.parent_id)
      if (!parent || parent.parent_id !== null) {
        throw new DomainError(400, 'Cannot restore sub-entry under a nested parent')
      }
      const hasChild = this.db.prepare('SELECT 1 FROM entries WHERE user_id = ? AND parent_id = ? LIMIT 1').get(user, id)
      if (hasChild) {
        throw new DomainError(400, 'Cannot restore nested entry that has sub-entries')
      }
    }
    const assignments = keys.map(key => `${key} = ?`).join(', ')
    const now = Date.now()
    const completedAt = status === undefined ? current.completed_at : status === 'completed' ? now : null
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
    return rows.filter(row => {
      if (row.scope === scope && row.scope_key === key) return true
      if (!children) return false
      if (scope === 'year') return row.scope === 'month' && row.scope_key.startsWith(`${key}-`)
      if (scope === 'month') return row.scope === 'day' && row.scope_key.startsWith(`${key}-`)
      if (scope === 'week') return row.scope === 'day' && scopeKeys(row.scope_key).week === key
      return false
    })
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
      const isActive = !['completed', 'cancelled'].includes(entry.status)
      const currentEntry = () => this.db.prepare('SELECT * FROM entries WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, user)
      const listActivePeers = (peerScope: Scope, peerKey: string) => this.db.prepare(`
        SELECT * FROM entries
        WHERE user_id = ? AND scope = ? AND scope_key = ?
          AND parent_id IS NULL AND archived = 0 AND deleted_at IS NULL
          AND status NOT IN ('completed', 'cancelled')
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
          version = version + 1, updated_at = ? WHERE id IN descendants
      `).run(id, user, entry.version, user, scope, key, id, nextOrder, now)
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

  migrate(user: string, id: string, targetScope: unknown, targetKey: unknown) {
    const source = this.get(user, id)
    const { scope, key } = this.validateScope(targetScope, targetKey)
    if (source.status !== 'open' || source.archived !== 0) throw new DomainError(400, 'Only open entries can be migrated')
    if (source.scope === scope && source.scope_key === key) throw new DomainError(400, 'Migration requires a different time scope')
    const now = Date.now(), destination = randomUUID()
    const status = key > scopeKeys(today(this.zone))[scope] ? 'scheduled' : 'migrated'
    this.db.exec('SAVEPOINT migrate_entry')
    try {
      const markSource = this.db.prepare(`UPDATE entries SET status = ?, version = version + 1, updated_at = ?
        WHERE id = ? AND user_id = ? AND version = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL`)
      if (markSource.run(status, now, id, user, source.version).changes !== 1) throw new DomainError(409, 'Entry changed before it was migrated')
      const insert = this.db.prepare(`INSERT INTO entries (id,user_id,type,status,title,content_md,scope,scope_key,parent_id,sort_order,migrated_from,created_at,updated_at) VALUES (?,?,?,'open',?,?,?,?,?,?,?,?,?)`)
      insert.run(destination, user, source.type, source.title, source.content_md, scope, key, null, source.sort_order, id, now, now)
      const children = this.db.prepare("SELECT * FROM entries WHERE parent_id = ? AND user_id = ? AND status = 'open' AND archived = 0 AND deleted_at IS NULL").all(id, user) as Entry[]
      for (const child of children) {
        insert.run(randomUUID(), user, child.type, child.title, child.content_md, scope, key, destination, child.sort_order, child.id, now, now)
        if (markSource.run(status, now, child.id, user, child.version).changes !== 1) throw new DomainError(409, 'Sub-entry changed before it was migrated')
      }
      this.db.exec('RELEASE migrate_entry')
    } catch (error) {
      try { this.db.exec('ROLLBACK TO migrate_entry; RELEASE migrate_entry;') } catch { /* Preserve the original error. */ }
      throw error
    }
    return this.get(user, destination)
  }
}
