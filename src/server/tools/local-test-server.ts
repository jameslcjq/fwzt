import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { latestMigrationVersion, openPlatformDatabase } from '../database.js'
import { createPlatformApp } from '../http/app.js'
import { loadRegionKeys } from '../people/region-keys.js'

// Serves a LOCAL TEST database built by ops/build-local-test-db.cjs (copies of the legacy data) so every page can be tried
// with real-shaped data. Local only: it listens on 127.0.0.1, signs in with the existing accounts' own passwords, and uses
// throw-away secrets generated for this run. Never point it at a production database.
//
//   node dist/src/server/tools/local-test-server.js --folder <folder> [--port 8443] [--cert f --key f]
// Without --cert/--key it speaks plain HTTP on the loopback address and rewrites the Origin header to the canonical HTTPS
// origin, so the write checks behave as behind TLS (use http://localhost:<port> in the browser).
const { values } = parseArgs({ options: { folder: { type: 'string' }, port: { type: 'string', default: '8443' }, cert: { type: 'string' }, key: { type: 'string' } } })
const port = Number(values.port)
if (!values.folder || !Number.isInteger(port) || port < 1024 || port > 65_535 || Boolean(values.cert) !== Boolean(values.key)) {
  throw new Error('Usage: local-test-server --folder <folder> [--port <1024-65535>] [--cert <file> --key <file>]')
}
const folder = resolve(values.folder)
const regionUid = 'localtest'
const origin = new URL(`https://127.0.0.1:${port}`).origin
const db = openPlatformDatabase(join(folder, 'platform.db'), latestMigrationVersion)
const identityKeys = loadRegionKeys({ regionUid, file: join(folder, 'region.key') })
const secret = (label: string) => label + '-' + Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('')
// 学校与备份管理 and 教育局报表 are on, so the local test administrator can try school management and the bureau pages.
const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 8 * 3_600_000, webDirectory: resolve('dist/web'), bureauArchive: true, bureauSchools: true, hr: true, identityKeys, travel: true, attachmentDir: join(folder, 'platform-attachments'),
  travelIntegrationToken: secret('local-travel'), fund: { apiToken: secret('local-fund') },
  invoices: { db: new Database(join(folder, 'invoice.db')) as never, sessionSecret: secret('local-invoice-session'), desktopToken: secret('local-invoice-desktop'),
    webBridgeSecret: secret('local-invoice-bridge'), attachmentDir: join(folder, 'attachments') } })
const server = values.cert && values.key
  ? createHttpsServer({ cert: readFileSync(values.cert), key: readFileSync(values.key) }, app)
  : createHttpServer((request, response) => { if (request.headers.origin) request.headers.origin = origin; app(request, response) })
server.on('error', error => { console.error('Unable to start:', error.message); process.exitCode = 1 })
server.on('close', () => db.close())
process.once('SIGINT', () => server.close())
server.listen(port, '127.0.0.1', () => console.log(`Local test server (real-shaped data, local only): ${values.cert ? origin : `http://localhost:${port}`}`))
