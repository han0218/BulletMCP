import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { openDatabase } from '../src/database.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('initializes all five tables and enables foreign keys', () => {
  const db = openDatabase(':memory:')
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
  assert.deepEqual(tables.map(row => row.name), ['daily_focus', 'entries', 'habit_logs', 'habits', 'mcp_audit_logs'])
  assert.equal(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys, 1)
  assert.throws(() => db.prepare("INSERT INTO habit_logs (id, user_id, habit_id, date, updated_at) VALUES ('l', 'u', 'missing', '2026-01-01', 0)").run())
  db.close()
})

test('file database enables WAL', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bullet-db-'))
  try {
    const db = openDatabase(join(directory, 'test.sqlite'))
    assert.equal(db.prepare('PRAGMA journal_mode').get()!.journal_mode, 'wal')
    assert.equal(db.prepare('PRAGMA busy_timeout').get()!.timeout, 5000)
    assert.equal(db.prepare('PRAGMA synchronous').get()!.synchronous, 1)
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2)
    db.close()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('legacy database migrates in order and keeps a usable pre-upgrade snapshot', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bullet-db-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, "user's journal.sqlite")
  const legacy = new DatabaseSync(path)
  try {
    legacy.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
    legacy.exec("INSERT INTO entries (id, user_id, type, status, title, scope, scope_key, created_at, updated_at) VALUES ('a', 'alice', 'note', 'open', 'Keep me', 'year', '2025', 0, 0)")
    const insert = legacy.prepare('INSERT INTO mcp_audit_logs (id, idempotency_key, tool_name, payload_json, created_at) VALUES (?, ?, ?, ?, 0)')
    insert.run('first', 'key', 'create_entry', JSON.stringify({ request: '{}', result: { user_id: 'alice' } }))
    insert.run('unknown', 'other-key', 'log_habit', JSON.stringify({ request: '{}', result: { habit_id: 'missing' } }))
  } finally {
    legacy.close()
  }
  const migrated = openDatabase(path)
  try {
    assert.equal(migrated.prepare('PRAGMA user_version').get()!.user_version, 2)
    assert.equal(migrated.prepare("SELECT title FROM entries WHERE id = 'a'").get()!.title, 'Keep me')
    assert.equal(migrated.prepare("SELECT user_id FROM mcp_audit_logs WHERE id = 'first'").get()!.user_id, 'alice')
    assert.equal(migrated.prepare("SELECT user_id FROM mcp_audit_logs WHERE id = 'unknown'").get()!.user_id, null)
    migrated.exec(`INSERT INTO mcp_audit_logs (id, user_id, idempotency_key, tool_name, payload_json, created_at)
      VALUES ('second', 'bob', 'key', 'create_entry', '{}', 0)`)
  } finally {
    migrated.close()
  }
  const snapshots = () => readdirSync(directory).filter(name => name.includes('.pre-v2-'))
  assert.equal(snapshots().length, 1)
  const backup = new DatabaseSync(join(directory, snapshots()[0]), { readOnly: true })
  try {
    assert.equal(backup.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
    assert.equal(backup.prepare('PRAGMA user_version').get()!.user_version, 1)
    assert.equal(backup.prepare("SELECT title FROM entries WHERE id = 'a'").get()!.title, 'Keep me')
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM mcp_audit_logs').get()!.n, 2)
  } finally {
    backup.close()
  }
  openDatabase(path).close()
  assert.equal(snapshots().length, 1)
})

test('a failed incremental migration rolls back DDL and preserves the version', t => {
  const directory = mkdtempSync(join(tmpdir(), 'bullet-db-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'test.sqlite')
  const legacy = new DatabaseSync(path)
  legacy.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
  legacy.exec("PRAGMA user_version = 1; INSERT INTO mcp_audit_logs (id, tool_name, payload_json, created_at) VALUES ('a', 'old', 'invalid json', 0)")
  legacy.close()
  assert.throws(() => openDatabase(path), /malformed JSON/i)
  const unchanged = new DatabaseSync(path)
  try {
    assert.equal(unchanged.prepare('PRAGMA user_version').get()!.user_version, 1)
    assert.equal(unchanged.prepare('SELECT payload_json FROM mcp_audit_logs').get()!.payload_json, 'invalid json')
    assert.equal(unchanged.prepare("SELECT 1 FROM sqlite_master WHERE name = 'mcp_audit_logs_v1'").get(), undefined)
    assert.ok(readdirSync(directory).some(name => name.includes('.pre-v2-')))
  } finally {
    unchanged.close()
  }
})
