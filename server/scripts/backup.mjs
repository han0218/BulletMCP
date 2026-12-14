import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const sourcePath = resolve(process.env.DATABASE_PATH ?? './data/journal.sqlite')
const backupDir = resolve(process.env.BACKUP_DIR ?? './backups')
const retentionDays = Number(process.env.BACKUP_RETENTION_DAYS ?? 14)
const generatedBackup = /^journal-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)-[\da-f-]{36}\.sqlite$/
const timestamp = date => date.toISOString().replaceAll(':', '-')

function backup() {
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 36_500) {
    throw new Error('BACKUP_RETENTION_DAYS must be an integer between 1 and 36500')
  }
  const now = new Date()
  const destination = join(backupDir, `journal-${timestamp(now)}-${randomUUID()}.sqlite`)
  const temporary = `${destination}.partial`
  const source = new DatabaseSync(sourcePath, { readOnly: true })
  let temporaryCreated = false
  try {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    const fd = openSync(temporary, 'wx', 0o600)
    temporaryCreated = true
    closeSync(fd)
    source.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;')
    source.prepare('VACUUM INTO ?').run(temporary)

    const copy = new DatabaseSync(temporary, { readOnly: true })
    try {
      const result = copy.prepare('PRAGMA integrity_check').all()
      if (result.length !== 1 || result[0].integrity_check !== 'ok') throw new Error('Backup failed integrity_check')
    } finally {
      copy.close()
    }
    renameSync(temporary, destination)
    temporaryCreated = false
  } finally {
    try {
      if (temporaryCreated) unlinkSync(temporary)
    } finally {
      source.close()
    }
  }

  console.log(`Verified backup: ${destination}`)
  const cutoff = timestamp(new Date(now.getTime() - retentionDays * 86_400_000))
  for (const entry of readdirSync(backupDir, { withFileTypes: true })) {
    const match = generatedBackup.exec(entry.name)
    if (entry.isFile() && match && match[1] < cutoff) {
      try {
        unlinkSync(join(backupDir, entry.name))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
  }
}

try {
  backup()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
