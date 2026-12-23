import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { createApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

function sha256Hex(data: Uint8Array | Buffer | string) {
  return createHash('sha256').update(data).digest('hex')
}

test('app update endpoints enforce auth, return 503 when unconfigured, and handle empty state', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bullet-releases-'))
  const db = openDatabase(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 2)

  const unconfigured = createApp(db, {
    token: 'api-secret',
    userId: 'alice',
    releasesDir: dir,
  })

  // User API auth required for GET /api/app/update and /apk
  assert.equal((await unconfigured.request('/api/app/update')).status, 401)
  assert.equal((await unconfigured.request('/api/app/update/apk')).status, 401)

  const apiHeaders = { authorization: 'Bearer api-secret' }
  const initialUpdate = await unconfigured.request('/api/app/update', { headers: apiHeaders })
  assert.equal(initialUpdate.status, 200)
  assert.deepEqual(await initialUpdate.json(), { available: false })

  const missingApk = await unconfigured.request('/api/app/update/apk', { headers: apiHeaders })
  assert.equal(missingApk.status, 404)

  // POST /api/app/update/publish returns 503 when RELEASE_UPLOAD_TOKEN is not set
  const publishUnconfigured = await unconfigured.request('/api/app/update/publish', {
    method: 'POST',
    headers: {
      authorization: 'Bearer api-secret',
      'x-app-version': '1.4.0',
      'x-app-version-code': '7',
    },
    body: Buffer.from('fake-apk-bytes'),
  })
  assert.equal(publishUnconfigured.status, 503)

  // Even with API_AUTH_DISABLED=true, publish remains 503 when unconfigured
  const noApiAuth = createApp(db, {
    token: '',
    userId: 'alice',
    apiAuthDisabled: true,
    releasesDir: dir,
  })
  assert.equal((await noApiAuth.request('/api/app/update')).status, 200)
  assert.equal((await noApiAuth.request('/api/app/update/publish', {
    method: 'POST',
    headers: { 'x-app-version': '1.4.0', 'x-app-version-code': '7' },
    body: Buffer.from('fake-apk-bytes'),
  })).status, 503)
})

test('publish authenticates independently, writes atomically with SHA-256, streams APK, and retains latest 2 files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bullet-releases-'))
  const db = openDatabase(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const app = createApp(db, {
    token: 'user-api-token',
    userId: 'alice',
    releasesDir: dir,
    releaseUploadToken: 'ci-upload-token',
    maxApkBytes: 1024,
  })

  const apiHeaders = { authorization: 'Bearer user-api-token' }
  const uploadHeaders = (version: string, versionCode: number, notes?: string) => ({
    authorization: 'Bearer ci-upload-token',
    'content-type': 'application/vnd.android.package-archive',
    'x-app-version': version,
    'x-app-version-code': String(versionCode),
    ...(notes !== undefined ? { 'x-app-notes': notes } : {}),
  })

  // Wrong token or user API token must be rejected with 401
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: { ...uploadHeaders('1.4.0', 7), authorization: 'Bearer user-api-token' },
    body: Buffer.from('apk-v1'),
  })).status, 401)

  // Validation errors
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: { authorization: 'Bearer ci-upload-token', 'x-app-version-code': '7' },
    body: Buffer.from('apk-v1'),
  })).status, 400)
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: { authorization: 'Bearer ci-upload-token', 'x-app-version': '1.4.0', 'x-app-version-code': '0' },
    body: Buffer.from('apk-v1'),
  })).status, 400)
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: uploadHeaders('1.4.0', 7),
    body: Buffer.alloc(0),
  })).status, 400)

  // Oversized upload returns 413 and leaves no stray files
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: uploadHeaders('1.4.0', 7),
    body: Buffer.alloc(1025, 0x41),
  })).status, 413)
  assert.deepEqual(readdirSync(join(dir, 'beta')), [])

  // Publish release 1
  const payload1 = Buffer.from('PK\x03\x04release-1.4.0-apk-bytes')
  const pub1 = await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: uploadHeaders('1.4.0', 7, 'First in-app update'),
    body: payload1,
  })
  assert.equal(pub1.status, 201)
  const pub1Body = await pub1.json() as Record<string, unknown>
  assert.equal(pub1Body.available, true)
  assert.equal(pub1Body.version, '1.4.0')
  assert.equal(pub1Body.versionCode, 7)
  assert.equal(pub1Body.sha256, sha256Hex(payload1))
  assert.equal(pub1Body.size, payload1.byteLength)
  assert.equal(pub1Body.notes, 'First in-app update')
  assert.equal(typeof pub1Body.publishedAt, 'string')
  assert.equal('fileName' in pub1Body, false)

  // Check GET /api/app/update
  const check1 = await app.request('/api/app/update', { headers: apiHeaders })
  assert.equal(check1.status, 200)
  assert.deepEqual(await check1.json(), pub1Body)

  // Check GET /api/app/update/apk streams exact bytes & headers
  const dl1 = await app.request('/api/app/update/apk', { headers: apiHeaders })
  assert.equal(dl1.status, 200)
  assert.equal(dl1.headers.get('content-type'), 'application/vnd.android.package-archive')
  assert.equal(dl1.headers.get('content-length'), String(payload1.byteLength))
  assert.equal(dl1.headers.get('x-apk-sha256'), sha256Hex(payload1))
  const downloaded1 = Buffer.from(await dl1.arrayBuffer())
  assert.deepEqual(downloaded1, payload1)

  // Publish release 2 & release 3 -> only latest 2 APK files retained on disk, no .tmp left behind
  const payload2 = Buffer.from('PK\x03\x04release-1.4.1-apk-bytes')
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: uploadHeaders('1.4.1', 8, 'Bugfixes'),
    body: payload2,
  })).status, 201)

  const payload3 = Buffer.from('PK\x03\x04release-1.5.0-apk-bytes-longer')
  assert.equal((await app.request('/api/app/update/publish', {
    method: 'POST',
    headers: uploadHeaders('1.5.0', 9, 'Major update'),
    body: payload3,
  })).status, 201)

  const betaDir = join(dir, 'beta')
  const files = readdirSync(betaDir)
  const apkFiles = files.filter(name => name.endsWith('.apk'))
  const tmpFiles = files.filter(name => name.endsWith('.tmp'))
  assert.equal(apkFiles.length, 2)
  assert.equal(tmpFiles.length, 0)
  assert.ok(files.includes('latest.json'))

  const latestJson = JSON.parse(readFileSync(join(betaDir, 'latest.json'), 'utf8')) as { version: string, fileName: string }
  assert.equal(latestJson.version, '1.5.0')
  assert.ok(apkFiles.includes(latestJson.fileName))

  const dl3 = await app.request('/api/app/update/apk', { headers: apiHeaders })
  assert.equal(dl3.status, 200)
  assert.equal(dl3.headers.get('x-apk-sha256'), sha256Hex(payload3))
  assert.deepEqual(Buffer.from(await dl3.arrayBuffer()), payload3)

  // Download by ?sha256= resolves both latest and previous retained APK, and returns 409 for pruned/superseded digests
  const dlBySha3 = await app.request(`/api/app/update/apk?sha256=${sha256Hex(payload3)}`, { headers: apiHeaders })
  assert.equal(dlBySha3.status, 200)
  assert.equal(dlBySha3.headers.get('x-apk-sha256'), sha256Hex(payload3))
  assert.deepEqual(Buffer.from(await dlBySha3.arrayBuffer()), payload3)

  const dlBySha2 = await app.request(`/api/app/update/apk?sha256=${sha256Hex(payload2).toUpperCase()}`, { headers: apiHeaders })
  assert.equal(dlBySha2.status, 200)
  assert.equal(dlBySha2.headers.get('x-apk-sha256'), sha256Hex(payload2))
  assert.equal(dlBySha2.headers.get('content-disposition'), 'attachment; filename="bullet-1.4.1.apk"')
  assert.deepEqual(Buffer.from(await dlBySha2.arrayBuffer()), payload2)

  const dlPruned = await app.request(`/api/app/update/apk?sha256=${sha256Hex(payload1)}`, { headers: apiHeaders })
  assert.equal(dlPruned.status, 409)
  const dlPrunedBody = await dlPruned.json() as { error: string, current?: { version: string, sha256: string } }
  assert.match(dlPrunedBody.error, /check for updates again/i)
  assert.equal(dlPrunedBody.current?.version, '1.5.0')
  assert.equal(dlPrunedBody.current?.sha256, sha256Hex(payload3))

  const dlInvalidSha = await app.request('/api/app/update/apk?sha256=not-a-sha', { headers: apiHeaders })
  assert.equal(dlInvalidSha.status, 400)
})

test('publish catches async write stream IO errors cleanly without unhandled error crash and removes temp files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bullet-releases-io-'))
  const db = openDatabase(':memory:')
  const uncaught: Error[] = []
  const onUncaught = (err: Error) => { uncaught.push(err) }
  process.on('uncaughtException', onUncaught)
  t.after(() => {
    process.off('uncaughtException', onUncaught)
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let mode: 'mid-stream' | 'final-flush' | 'immediate' = 'mid-stream'
  const app = createApp(db, {
    token: 'user-api-token',
    userId: 'alice',
    releasesDir: dir,
    releaseUploadToken: 'ci-upload-token',
    releaseWriteStreamFactory: filePath => {
      // Simulate creating the temp file on disk before hitting an async IO error (e.g. ENOSPC).
      writeFileSync(filePath, Buffer.from('partial'))
      if (mode === 'immediate') {
        const stream = new Writable({
          write(_chunk, _enc, cb) {
            cb()
          },
        })
        queueMicrotask(() => {
          stream.destroy(Object.assign(new Error('EIO: disk failure'), { code: 'EIO' }))
        })
        return stream
      }
      if (mode === 'final-flush') {
        return new Writable({
          write(_chunk, _enc, cb) {
            cb()
          },
          final(cb) {
            setImmediate(() => {
              cb(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
            })
          },
        })
      }
      return new Writable({
        write(_chunk, _enc, cb) {
          // Succeed synchronously on the first chunk (like stream.write() returning true),
          // then emit an async disk-full error while the stream is still open.
          cb()
          setImmediate(() => {
            this.destroy(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }))
          })
        },
      })
    },
  })

  const headers = {
    authorization: 'Bearer ci-upload-token',
    'content-type': 'application/vnd.android.package-archive',
    'x-app-version': '1.4.0',
    'x-app-version-code': '7',
  }

  // Case 1: async error emitted after write() succeeded while next chunk is still arriving
  const multiChunkBody = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(Buffer.from('PK\x03\x04chunk-1'))
      await new Promise(resolve => setTimeout(resolve, 25))
      controller.enqueue(Buffer.from('chunk-2'))
      controller.close()
    },
  })
  const res1 = await app.request('/api/app/update/publish', {
    method: 'POST',
    headers,
    body: multiChunkBody,
    // @ts-expect-error duplex is required by Node fetch when streaming a ReadableStream body
    duplex: 'half',
  })
  assert.equal(res1.status, 500)
  assert.deepEqual(await res1.json(), { error: 'Internal server error' })
  assert.deepEqual(readdirSync(join(dir, 'beta')), [])

  // Case 2: async ENOSPC during final flush/close
  mode = 'final-flush'
  const res2 = await app.request('/api/app/update/publish', {
    method: 'POST',
    headers,
    body: Buffer.from('PK\x03\x04final-flush-error'),
  })
  assert.equal(res2.status, 500)
  assert.deepEqual(await res2.json(), { error: 'Internal server error' })
  assert.deepEqual(readdirSync(join(dir, 'beta')), [])

  // Case 3: immediate async error right after stream creation
  mode = 'immediate'
  const res3 = await app.request('/api/app/update/publish', {
    method: 'POST',
    headers,
    body: Buffer.from('PK\x03\x04immediate-io-error'),
  })
  assert.equal(res3.status, 500)
  assert.deepEqual(await res3.json(), { error: 'Internal server error' })
  assert.deepEqual(readdirSync(join(dir, 'beta')), [])
  assert.deepEqual(uncaught, [])
})

test('dual update channels isolate beta and stable storage, retain 2 APKs each, and preserve legacy root fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bullet-channels-'))
  const db = openDatabase(':memory:')
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Seed a legacy single-channel release directly in RELEASES_DIR root
  const legacyPayload = Buffer.from('PK\x03\x04legacy-root-apk')
  const legacyFile = 'bullet-1.4.4-11-legacy.apk'
  writeFileSync(join(dir, legacyFile), legacyPayload)
  writeFileSync(join(dir, 'latest.json'), JSON.stringify({
    version: '1.4.4',
    versionCode: 11,
    sha256: sha256Hex(legacyPayload),
    size: legacyPayload.byteLength,
    notes: 'Legacy root release',
    publishedAt: '2026-12-22T00:00:00.000Z',
    fileName: legacyFile,
  }))

  const app = createApp(db, {
    token: 'user-api-token',
    userId: 'owner',
    extraApiTokens: [{ userId: 'alice', token: 'alice-api-token-123456' }],
    releasesDir: dir,
    releaseUploadToken: 'ci-upload-token',
  })

  const apiHeaders = { authorization: 'Bearer user-api-token' }
  const aliceHeaders = { authorization: 'Bearer alice-api-token-123456' }
  const upload = (version: string, versionCode: number, payload: Buffer, channel?: string) =>
    app.request('/api/app/update/publish', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ci-upload-token',
        'content-type': 'application/vnd.android.package-archive',
        'x-app-version': version,
        'x-app-version-code': String(versionCode),
        ...(channel !== undefined ? { 'x-app-channel': channel } : {}),
      },
      body: new Uint8Array(payload),
    })

  // Invalid channel returns 400 across all 3 endpoints
  assert.equal((await app.request('/api/app/update?channel=alpha', { headers: apiHeaders })).status, 400)
  assert.equal((await app.request('/api/app/update/apk?channel=alpha', { headers: apiHeaders })).status, 400)
  assert.equal((await upload('1.5.0', 12, Buffer.from('bad'), 'alpha')).status, 400)

  // Before any beta publish, default and ?channel=beta read legacy root latest.json; stable does NOT
  const legacyCheck = await (await app.request('/api/app/update', { headers: apiHeaders })).json() as { version: string, sha256: string }
  assert.equal(legacyCheck.version, '1.4.4')
  assert.equal(legacyCheck.sha256, sha256Hex(legacyPayload))
  const legacyBetaCheck = await (await app.request('/api/app/update?channel=beta', { headers: aliceHeaders })).json() as { version: string }
  assert.equal(legacyBetaCheck.version, '1.4.4')
  const legacyDl = await app.request('/api/app/update/apk', { headers: apiHeaders })
  assert.equal(legacyDl.status, 200)
  assert.deepEqual(Buffer.from(await legacyDl.arrayBuffer()), legacyPayload)

  assert.deepEqual(await (await app.request('/api/app/update?channel=stable', { headers: apiHeaders })).json(), { available: false })
  assert.equal((await app.request('/api/app/update/apk?channel=stable', { headers: apiHeaders })).status, 404)

  // Publish to stable and beta independently
  const stableV1 = Buffer.from('PK\x03\x04stable-v1')
  const stableV2 = Buffer.from('PK\x03\x04stable-v2')
  const betaV1 = Buffer.from('PK\x03\x04beta-v1')
  const betaV2 = Buffer.from('PK\x03\x04beta-v2')
  const betaV3 = Buffer.from('PK\x03\x04beta-v3')

  assert.equal((await upload('1.5.0', 12, stableV1, 'stable')).status, 201)
  assert.equal((await upload('1.5.1', 13, stableV2, 'stable')).status, 201)
  assert.equal((await upload('1.6.0-beta.1', 14, betaV1)).status, 201)
  assert.equal((await upload('1.6.0-beta.2', 15, betaV2, 'beta')).status, 201)
  assert.equal((await upload('1.6.0-beta.3', 16, betaV3, 'beta')).status, 201)

  // Beta has 2 retained APKs (v2, v3); stable still has 2 retained APKs (v1, v2); legacy root file untouched
  assert.equal(readdirSync(join(dir, 'beta')).filter(f => f.endsWith('.apk')).length, 2)
  assert.equal(readdirSync(join(dir, 'stable')).filter(f => f.endsWith('.apk')).length, 2)
  assert.ok(readdirSync(dir).includes(legacyFile))

  // Queries return respective channel latest versions
  assert.equal(((await (await app.request('/api/app/update', { headers: apiHeaders })).json()) as { version: string }).version, '1.6.0-beta.3')
  assert.equal(((await (await app.request('/api/app/update?channel=beta', { headers: aliceHeaders })).json()) as { version: string }).version, '1.6.0-beta.3')
  assert.equal(((await (await app.request('/api/app/update?channel=stable', { headers: aliceHeaders })).json()) as { version: string }).version, '1.5.1')

  // Cross-channel SHA download rejected with 409
  const wrongChannel = await app.request(`/api/app/update/apk?channel=stable&sha256=${sha256Hex(betaV3)}`, { headers: apiHeaders })
  assert.equal(wrongChannel.status, 409)
  const wrongChannel2 = await app.request(`/api/app/update/apk?channel=beta&sha256=${sha256Hex(stableV2)}`, { headers: apiHeaders })
  assert.equal(wrongChannel2.status, 409)

  // Exact downloads succeed on matching channels
  const dlStable = await app.request(`/api/app/update/apk?channel=stable&sha256=${sha256Hex(stableV1)}`, { headers: aliceHeaders })
  assert.equal(dlStable.status, 200)
  assert.deepEqual(Buffer.from(await dlStable.arrayBuffer()), stableV1)

  const dlBeta = await app.request(`/api/app/update/apk?channel=beta&sha256=${sha256Hex(betaV3)}`, { headers: aliceHeaders })
  assert.equal(dlBeta.status, 200)
  assert.deepEqual(Buffer.from(await dlBeta.arrayBuffer()), betaV3)
})
