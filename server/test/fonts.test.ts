import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { createApp } from '../src/app.ts'
import { openDatabase } from '../src/database.ts'

test('serves sliced SIL OFL Chinese fonts with immutable cache, CORS, CORP and strict path checks', async t => {
  const db = openDatabase(':memory:')
  t.after(() => db.close())
  const app = createApp(db, { token: 'api', mcpToken: 'mcp', userId: 'u' })
  app.get('*', c => c.html('<html>SPA</html>'))

  // CSP permits font-src and style-src
  const spa = await app.request('/')
  const csp = spa.headers.get('content-security-policy') ?? ''
  assert.match(csp, /font-src 'self' data:/)
  assert.match(csp, /style-src 'self' 'unsafe-inline'/)

  // Preflight OPTIONS
  const opt = await app.request('/assets/fonts/chinese-fonts.css', { method: 'OPTIONS' })
  assert.equal(opt.status, 204)
  assert.equal(opt.headers.get('access-control-allow-origin'), '*')
  assert.equal(opt.headers.get('cross-origin-resource-policy'), 'cross-origin')

  // Stylesheet
  const cssRes = await app.request('/assets/fonts/chinese-fonts.css')
  assert.equal(cssRes.status, 200)
  assert.equal(cssRes.headers.get('content-type'), 'text/css; charset=utf-8')
  assert.equal(cssRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(cssRes.headers.get('access-control-allow-origin'), '*')
  assert.equal(cssRes.headers.get('cross-origin-resource-policy'), 'cross-origin')
  const cssText = await cssRes.text()
  assert.match(cssText, /font-family:\s*'Noto Serif SC'/)
  assert.match(cssText, /font-family:\s*'Noto Sans SC'/)
  assert.match(cssText, /font-weight:\s*400/)
  assert.match(cssText, /font-weight:\s*500/)
  assert.match(cssText, /font-display:\s*swap/)
  assert.match(cssText, /unicode-range:/)

  // Extract a slice URL from CSS and verify GET + HEAD + wOF2 signature
  const sliceMatch = cssText.match(/url\(\.\/(files\/noto-serif-sc-chinese-simplified-400-normal-\d+\.woff2)\)/)
  assert.ok(sliceMatch, 'expected at least one Noto Serif SC 400 woff2 slice in chinese-fonts.css')
  const slicePath = `/assets/fonts/${sliceMatch[1]}`

  const headRes = await app.request(slicePath, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('content-type'), 'font/woff2')
  assert.equal(headRes.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.equal(headRes.headers.get('access-control-allow-origin'), '*')
  assert.equal(headRes.headers.get('cross-origin-resource-policy'), 'cross-origin')

  const woffRes = await app.request(slicePath)
  assert.equal(woffRes.status, 200)
  const buf = new Uint8Array(await woffRes.arrayBuffer())
  assert.ok(buf.byteLength > 500, 'woff2 slice should be non-empty')
  assert.equal(String.fromCharCode(...buf.slice(0, 4)), 'wOF2')

  // License file
  const licRes = await app.request('/assets/fonts/LICENSE')
  assert.equal(licRes.status, 200)
  assert.match(await licRes.text(), /SIL OPEN FONT LICENSE Version 1\.1/)

  // Reject disallowed paths, nested paths & unknown files
  for (const badPath of [
    '/assets/fonts/files/..foo.woff2',
    '/assets/fonts/files/nested/foo.woff2',
    '/assets/fonts/files/nonexistent.woff2',
    '/assets/fonts/secret.txt',
  ]) {
    const res = await app.request(badPath)
    assert.equal(res.status, 404, `expected 404 for ${badPath}`)
  }
})
