import { closeSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const migrations: ((db: DatabaseSync) => void)[] = [
  db => {
    const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entries'").get()
    if (!legacy) db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  },
  db => {
    db.exec(`
      ALTER TABLE mcp_audit_logs RENAME TO mcp_audit_logs_v1;
      CREATE TABLE mcp_audit_logs (
        id TEXT PRIMARY KEY,
        user_id TEXT, -- Unattributable legacy records remain available for audit only.
        idempotency_key TEXT,
        tool_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        before_snapshot TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (user_id, idempotency_key)
      );
      INSERT INTO mcp_audit_logs
        SELECT l.id,
          COALESCE(json_extract(l.payload_json, '$.result.user_id'),
                   json_extract(l.before_snapshot, '$.user_id'),
                   (SELECT h.user_id FROM habits h
                    WHERE h.id = json_extract(l.payload_json, '$.result.habit_id'))),
          l.idempotency_key, l.tool_name, l.payload_json, l.before_snapshot, l.created_at
        FROM mcp_audit_logs_v1 l;
      DROP TABLE mcp_audit_logs_v1;
    `)
  },
]

function schemaVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()!.user_version)
}

function snapshot(path: string, target: number) {
  const destination = `${path}.pre-v${target}-${randomUUID()}.sqlite`
  const source = new DatabaseSync(path, { readOnly: true })
  let created = false
  try {
    const fd = openSync(destination, 'wx', 0o600)
    created = true
    closeSync(fd)
    source.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
    source.prepare('VACUUM INTO ?').run(destination)
  } catch (error) {
    if (created) {
      try { unlinkSync(destination) } catch { /* Preserve the snapshot error. */ }
    }
    throw error
  } finally {
    source.close()
  }
}

function migrateDatabase(db: DatabaseSync, path: string) {
  while (schemaVersion(db) !== migrations.length) {
    db.exec('BEGIN IMMEDIATE')
    try {
      // Read again under the write lock in case another process upgraded the database.
      const current = schemaVersion(db)
      if (current < 0 || current > migrations.length) throw new Error(`Unsupported database schema version: ${current}`)
      if (current < migrations.length) {
        const target = current + 1
        // VACUUM requires its own connection. The write lock keeps the snapshot and upgrade aligned.
        if (current > 0 && path !== ':memory:' && path !== '') snapshot(path, target)
        migrations[current](db)
        db.exec(`PRAGMA user_version = ${target}`)
      }
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* Preserve the migration error. */ }
      throw error
    }
  }
}

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;')
    migrateDatabase(db, path)
    return db
  } catch (error) {
    try { db.close() } catch { /* Preserve the startup error. */ }
    throw error
  }
}
