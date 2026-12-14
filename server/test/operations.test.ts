import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase } from '../src/database.ts'

const entrypoint = new URL('../src/index.js', import.meta.url)
const backup = fileURLToPath(new URL('../../scripts/backup.mjs', import.meta.url))

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'bullet-ops-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = {
    ...process.env, NODE_ENV: 'production', API_AUTH_DISABLED: 'false', USER_ID: 'test',
    API_TOKEN: 'api', MCP_TOKEN: 'mcp', DATABASE_PATH: join(cwd, 'journal.sqlite'), PORT: '0',
  }
  return { cwd, env }
}

test('production rejects disabled auth before creating a database', t => {
  const { cwd, env } = fixture(t)
  const child = spawnSync(process.execPath, [fileURLToPath(entrypoint)], {
    cwd, env: { ...env, API_AUTH_DISABLED: 'true' }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /API_AUTH_DISABLED=true is forbidden in production/)
  assert.equal(existsSync(env.DATABASE_PATH), false)
})

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`${signal} drains the HTTP listener and closes active SSE streams`, { timeout: 15_000 }, async t => {
    const { cwd, env } = fixture(t)
    // Windows child.kill() terminates the process. Use IPC to exercise the installed JS handler there.
    const windows = process.platform === 'win32'
    const args = windows ? ['--input-type=module', '-e',
      `await import(${JSON.stringify(entrypoint.href)}); process.on('message', signal => {
        process.emit(signal); process.disconnect()
      })`,
    ] : [fileURLToPath(entrypoint)]
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe', ...(windows ? ['ipc' as const] : [])] })
    const exited = once(child, 'exit')
    assert.ok(child.stderr && child.stdout)
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk })
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await exited
      }
    })
    const lines = createInterface({ input: child.stdout })
    const ready = await Promise.race([once(lines, 'line').then(([line]) => String(line)), exited.then(() => '')])
    lines.close()
    const port = /Listening on port (\d+)/.exec(ready)?.[1]
    assert.ok(port, stderr)
    const base = `http://127.0.0.1:${port}`
    const health = await fetch(`${base}/healthz`)
    assert.deepEqual(await health.json(), { ok: true })
    const stream = await fetch(`${base}/api/events?transport=fetch`, { headers: { authorization: 'Bearer api' } })
    assert.equal(stream.status, 200)
    const reader = stream.body!.getReader()
    const initial = await reader.read()
    assert.match(new TextDecoder().decode(initial.value), /connected/)
    const mcp = await fetch(`${base}/mcp`, { headers: { authorization: 'Bearer mcp', accept: 'text/event-stream' } })
    assert.equal(mcp.status, 200)
    if (windows) child.send!(signal)
    else child.kill(signal)
    while (!(await reader.read()).done) { /* Drain the ready frame and confirm EOF. */ }
    await mcp.text()
    const [code, exitedBy] = await exited
    assert.equal(code, 0, stderr)
    assert.equal(exitedBy, null)
    assert.equal(existsSync(`${env.DATABASE_PATH}-wal`), false)
    await assert.rejects(fetch(`${base}/healthz`))
  })
}

test('online backup includes committed WAL data, checks integrity and rotates only its own files', t => {
  const { cwd, env } = fixture(t)
  const backupDir = join(cwd, 'backups')
  mkdirSync(backupDir)
  const expired = 'journal-2000-01-01T00-00-00.000Z-01234567-89ab-cdef-0123-456789abcdef.sqlite'
  const unrelated = 'manual.sqlite'
  writeFileSync(join(backupDir, expired), '')
  writeFileSync(join(backupDir, unrelated), 'keep')
  const source = openDatabase(env.DATABASE_PATH)
  try {
    source.exec(`
      PRAGMA wal_autocheckpoint = 0;
      INSERT INTO daily_focus (user_id, date, content, updated_at) VALUES ('test', '2025-01-01', 'committed', 0);
      BEGIN IMMEDIATE;
      UPDATE daily_focus SET content = 'uncommitted';
    `)
    const result = spawnSync(process.execPath, [backup], {
      cwd, env: { ...env, BACKUP_DIR: backupDir, BACKUP_RETENTION_DAYS: '14' }, encoding: 'utf8', timeout: 10_000,
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Verified backup/)
    const files = readdirSync(backupDir)
    assert.ok(files.includes(unrelated))
    assert.ok(!files.includes(expired))
    assert.equal(files.length, 2)
    const copy = new DatabaseSync(join(backupDir, files.find(name => name !== unrelated)!), { readOnly: true })
    try {
      assert.equal(copy.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok')
      assert.equal(copy.prepare('SELECT content FROM daily_focus').get()!.content, 'committed')
    } finally {
      copy.close()
    }
  } finally {
    source.close()
  }
  const missingSource = join(cwd, 'missing.sqlite')
  writeFileSync(join(backupDir, expired), '')
  const failed = spawnSync(process.execPath, [backup], {
    cwd, env: { ...env, DATABASE_PATH: missingSource, BACKUP_DIR: backupDir }, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(failed.status, 1)
  assert.equal(existsSync(missingSource), false)
  assert.ok(existsSync(join(backupDir, expired)))
})
