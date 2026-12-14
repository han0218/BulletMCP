import type { DatabaseSync } from 'node:sqlite'
import { DomainError } from './entries.ts'
import { validDate } from './time.ts'

export class Focus {
  private db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }
  get(user: string, date: string) {
    if (!validDate(date)) throw new DomainError(400, 'Invalid date')
    return this.db.prepare('SELECT * FROM daily_focus WHERE user_id = ? AND date = ?').get(user,date) ?? null
  }
  set(user: string, date: string, content: unknown, baseVersion?: unknown) {
    if (!validDate(date) || typeof content !== 'string' || content.length > 50_000) throw new DomainError(400,'Invalid focus')
    if (baseVersion !== undefined && (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0)) {
      throw new DomainError(400, 'Invalid focus version')
    }
    const now = Date.now()
    const result = baseVersion !== undefined && baseVersion > 0
      ? this.db.prepare(`
        UPDATE daily_focus SET content = ?, updated_at = ?, version = version + 1
        WHERE user_id = ? AND date = ? AND version = ? RETURNING *
      `).get(content, now, user, date, baseVersion)
      : this.db.prepare(`
        INSERT INTO daily_focus (user_id, date, content, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id, date) DO UPDATE SET content = excluded.content,
          updated_at = excluded.updated_at, version = daily_focus.version + 1 WHERE ? IS NULL
        RETURNING *
      `).get(user, date, content, now, baseVersion ?? null)
    if (!result) throw new DomainError(409, 'Read the latest focus before editing', this.get(user, date))
    return result
  }
}
