import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { createApp } from './app.ts'
import { openDatabase } from './database.ts'

const path = process.env.DATABASE_PATH ?? './data/journal.sqlite'
const token = process.env.API_TOKEN ?? ''
const apiAuthDisabled = process.env.API_AUTH_DISABLED === 'true'
const userId = process.env.USER_ID
const mcpToken = process.env.MCP_TOKEN
if (process.env.NODE_ENV === 'production' && apiAuthDisabled) throw new Error('API_AUTH_DISABLED=true is forbidden in production')
if ((!token && !apiAuthDisabled) || !userId || !mcpToken) throw new Error('API_TOKEN (unless API_AUTH_DISABLED=true), MCP_TOKEN and USER_ID must be configured')
mkdirSync(dirname(path), { recursive: true })
const db = openDatabase(path)
const app = createApp(db, {
  token, userId, apiAuthDisabled, timeZone: process.env.USER_TIMEZONE, mcpToken,
  mcpReadOnly: process.env.MCP_READ_ONLY !== 'false',
  corsOrigins: process.env.CORS_ORIGINS?.split(',').map(origin => origin.trim()).filter(Boolean),
  trustProxy: process.env.TRUST_PROXY === 'true',
  releasesDir: process.env.RELEASES_DIR ?? '/data/releases',
  releaseUploadToken: process.env.RELEASE_UPLOAD_TOKEN ?? '',
})
app.get('*', serveStatic({ root: './public' }))
app.get('*', serveStatic({ path: './public/index.html' }))

let stopping = false
const listener = serve({
  fetch: (request, env) => stopping
    ? new Response('Server shutting down', { status: 503, headers: { Connection: 'close' } })
    : app.fetch(request, env),
  port: Number(process.env.PORT ?? 3000),
}, info => console.log(`Listening on port ${info.port}`))

function shutdown() {
  if (stopping) return
  stopping = true
  const deadline = setTimeout(() => {
    if ('closeAllConnections' in listener) listener.closeAllConnections()
  }, 8_000)
  deadline.unref()
  listener.close(error => {
    clearTimeout(deadline)
    try {
      db.close()
    } catch (closeError) {
      console.error(closeError)
      process.exitCode = 1
    }
    if (error) {
      console.error(error)
      process.exitCode = 1
    }
  })
  app.closeEventStreams()
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
