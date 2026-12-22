import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { DomainError } from './entries.ts'

export const MAX_APK_BYTES = 200 * 1024 * 1024
const MAX_RETAINED_APKS = 2
const LATEST_FILE = 'latest.json'
const VERSION_PATTERN = /^[0-9A-Za-z._+-]{1,64}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/

export type WriteStreamFactory = (path: string) => Writable

export type ReleaseInfo = {
  version: string
  versionCode: number
  sha256: string
  size: number
  notes: string
  publishedAt: string
}

type StoredRelease = ReleaseInfo & {
  fileName: string
}

type StoredManifest = StoredRelease & {
  retained?: StoredRelease[]
}

export type PublishMetadata = {
  version?: string
  versionCode?: string
  notes?: string
  notesEncoding?: string
  contentLength?: string
}

function safeFileName(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value !== basename(value) || !value.endsWith('.apk')) return null
  return value
}

function unlinkQuietly(path: string) {
  try {
    unlinkSync(path)
  } catch {
    // File may already be removed or never created.
  }
}

function waitClosed(stream: Writable): Promise<void> {
  return new Promise(resolve => {
    if (stream.closed) {
      resolve()
      return
    }
    const onClose = () => resolve()
    stream.once('close', onClose)
    if (!stream.destroyed) {
      stream.destroy()
    }
    const fd = (stream as { fd?: number | null }).fd
    if (fd === undefined || fd === null) {
      setImmediate(() => {
        stream.off('close', onClose)
        resolve()
      })
    }
  })
}

function parseStoredRelease(value: unknown): StoredRelease | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const fileName = safeFileName(record.fileName)
  if (
    !fileName
    || typeof record.version !== 'string'
    || !VERSION_PATTERN.test(record.version)
    || typeof record.versionCode !== 'number'
    || !Number.isInteger(record.versionCode)
    || record.versionCode <= 0
    || typeof record.sha256 !== 'string'
    || !SHA256_PATTERN.test(record.sha256)
    || typeof record.size !== 'number'
    || !Number.isInteger(record.size)
    || record.size <= 0
    || typeof record.notes !== 'string'
    || typeof record.publishedAt !== 'string'
  ) {
    return null
  }
  return {
    version: record.version,
    versionCode: record.versionCode,
    sha256: record.sha256,
    size: record.size,
    notes: record.notes,
    publishedAt: record.publishedAt,
    fileName,
  }
}

function toPublicRelease(stored: StoredRelease): ReleaseInfo {
  return {
    version: stored.version,
    versionCode: stored.versionCode,
    sha256: stored.sha256,
    size: stored.size,
    notes: stored.notes,
    publishedAt: stored.publishedAt,
  }
}

export class Releases {
  private readonly dir: string
  private readonly maxBytes: number
  private readonly writeStreamFactory: WriteStreamFactory
  private publishQueue: Promise<unknown> = Promise.resolve()

  constructor(
    dir: string,
    maxBytes = MAX_APK_BYTES,
    writeStreamFactory: WriteStreamFactory = path => createWriteStream(path, { flags: 'wx' }),
  ) {
    this.dir = dir
    this.maxBytes = maxBytes
    this.writeStreamFactory = writeStreamFactory
  }

  private resolveStoredFile(entry: StoredRelease): { stored: StoredRelease, apkPath: string, size: number } | null {
    const apkPath = join(this.dir, entry.fileName)
    try {
      const stats = statSync(apkPath)
      if (!stats.isFile() || stats.size <= 0) return null
      return {
        stored: {
          ...entry,
          size: stats.size,
        },
        apkPath,
        size: stats.size,
      }
    } catch {
      return null
    }
  }

  private readRetained(): { stored: StoredRelease, apkPath: string, size: number }[] {
    let raw: string
    try {
      raw = readFileSync(join(this.dir, LATEST_FILE), 'utf8')
    } catch {
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return []
    }
    const latest = parseStoredRelease(parsed)
    if (!latest) return []
    const resolvedLatest = this.resolveStoredFile(latest)
    if (!resolvedLatest) return []

    const results = [resolvedLatest]
    const seenFiles = new Set([latest.fileName])
    const record = parsed as Record<string, unknown>
    if (Array.isArray(record.retained)) {
      for (const item of record.retained) {
        const candidate = parseStoredRelease(item)
        if (!candidate || seenFiles.has(candidate.fileName)) continue
        seenFiles.add(candidate.fileName)
        const resolved = this.resolveStoredFile(candidate)
        if (resolved) results.push(resolved)
      }
    }
    return results
  }

  getLatest(): ReleaseInfo | null {
    const [latest] = this.readRetained()
    return latest ? toPublicRelease(latest.stored) : null
  }

  openApk(expectedSha256?: string): { info: ReleaseInfo, size: number, stream: ReadableStream<Uint8Array> } | null {
    const retained = this.readRetained()
    if (retained.length === 0) return null

    let target = retained[0]
    if (expectedSha256 !== undefined) {
      const normalized = expectedSha256.trim().toLowerCase()
      if (!SHA256_PATTERN.test(normalized)) {
        throw new DomainError(400, 'Invalid sha256 query parameter')
      }
      const matched = retained.find(item => item.stored.sha256 === normalized)
      if (!matched) {
        throw new DomainError(
          409,
          'Requested APK version is no longer available; please check for updates again',
          toPublicRelease(retained[0].stored),
        )
      }
      target = matched
    }

    const nodeStream = createReadStream(target.apkPath)
    const webStream = Readable.toWeb(nodeStream) as ReadableStream<Uint8Array>
    return {
      info: toPublicRelease(target.stored),
      size: target.size,
      stream: webStream,
    }
  }

  openLatestApk(): { info: ReleaseInfo, size: number, stream: ReadableStream<Uint8Array> } | null {
    return this.openApk()
  }

  publish(body: ReadableStream<Uint8Array> | null, meta: PublishMetadata): Promise<ReleaseInfo> {
    const version = (meta.version ?? '').trim()
    if (!VERSION_PATTERN.test(version)) {
      throw new DomainError(400, 'Valid X-App-Version header is required')
    }
    const rawCode = (meta.versionCode ?? '').trim()
    if (!/^\d+$/.test(rawCode)) {
      throw new DomainError(400, 'Valid X-App-Version-Code header is required')
    }
    const versionCode = Number(rawCode)
    if (!Number.isSafeInteger(versionCode) || versionCode <= 0 || versionCode > 2_147_483_647) {
      throw new DomainError(400, 'X-App-Version-Code must be a positive 32-bit integer')
    }
    let notes = (meta.notes ?? '').trim()
    if (meta.notesEncoding?.trim().toLowerCase() === 'uri' && notes) {
      try {
        notes = decodeURIComponent(notes).trim()
      } catch {
        throw new DomainError(400, 'Invalid URI-encoded X-App-Notes header')
      }
    }
    if (notes.length > 4000) {
      throw new DomainError(400, 'X-App-Notes is too long')
    }
    if (meta.contentLength !== undefined && meta.contentLength.trim() !== '') {
      const declared = Number(meta.contentLength)
      if (Number.isFinite(declared) && declared > this.maxBytes) {
        throw new DomainError(413, 'APK file too large')
      }
    }
    if (!body) {
      throw new DomainError(400, 'APK body is required')
    }

    const task = this.publishQueue.catch(() => undefined).then(() => this.writeRelease(body, { version, versionCode, notes }))
    this.publishQueue = task.catch(() => undefined)
    return task
  }

  private async writeRelease(
    body: ReadableStream<Uint8Array>,
    meta: { version: string, versionCode: number, notes: string },
  ): Promise<ReleaseInfo> {
    mkdirSync(this.dir, { recursive: true })
    const safeVersion = meta.version.replace(/[^0-9A-Za-z._-]/g, '_')
    const unique = `${Date.now()}-${randomUUID().slice(0, 8)}`
    const finalFileName = `bullet-${safeVersion}-${meta.versionCode}-${unique}.apk`
    const finalApkPath = join(this.dir, finalFileName)
    const tmpApkPath = join(this.dir, `.${finalFileName}.tmp`)
    const tmpMetaPath = join(this.dir, `.${LATEST_FILE}.${unique}.tmp`)
    const latestPath = join(this.dir, LATEST_FILE)

    const hash = createHash('sha256')
    const writer = this.writeStreamFactory(tmpApkPath)
    let writerError: Error | null = null
    writer.on('error', error => {
      if (!writerError) writerError = error
    })
    const reader = body.getReader()
    let size = 0

    try {
      if (writerError) throw writerError
      const maxBytes = this.maxBytes
      async function* readChunks() {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          size += value.byteLength
          if (size > maxBytes) {
            throw new DomainError(413, 'APK file too large')
          }
          hash.update(value)
          yield value
        }
      }

      await pipeline(readChunks(), writer)
      if (writerError) throw writerError
      if (size === 0) {
        throw new DomainError(400, 'APK body is required')
      }

      const stored: StoredRelease = {
        version: meta.version,
        versionCode: meta.versionCode,
        sha256: hash.digest('hex'),
        size,
        notes: meta.notes,
        publishedAt: new Date().toISOString(),
        fileName: finalFileName,
      }

      const previousRetained = this.readRetained().map(item => item.stored)
      const retained: StoredRelease[] = [stored]
      for (const prev of previousRetained) {
        if (retained.length >= MAX_RETAINED_APKS) break
        if (prev.fileName === stored.fileName || prev.sha256 === stored.sha256) continue
        retained.push(prev)
      }
      const manifest: StoredManifest = { ...stored, retained }

      renameSync(tmpApkPath, finalApkPath)
      writeFileSync(tmpMetaPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
      renameSync(tmpMetaPath, latestPath)
      this.pruneOldApks(new Set(retained.map(item => item.fileName)))
      return toPublicRelease(stored)
    } catch (error) {
      await waitClosed(writer)
      await reader.cancel().catch(() => undefined)
      unlinkQuietly(tmpApkPath)
      unlinkQuietly(tmpMetaPath)
      throw error
    }
  }

  private pruneOldApks(keepFileNames: Set<string>) {
    let entries: string[]
    try {
      entries = readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name.endsWith('.apk') && !keepFileNames.has(name)) {
        unlinkQuietly(join(this.dir, name))
      }
    }
  }
}
