import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { openPlatformDatabase } from '../src/server/database.js'
import { generateRegionKeyLine } from '../src/server/people/region-keys.js'
import { credentialNames, parseProductionConfig, readCredential, readProductionSecrets } from '../src/server/production-config.js'

// D-60: the production configuration holds no secrets and rejects typos; secrets are single-line credential files.
const example = readFileSync(join(process.cwd(), 'ops', 'platform.example.json'), 'utf8')
const withChange = (change: (value: Record<string, unknown>) => void) => {
  const value = JSON.parse(example) as Record<string, unknown>
  change(value)
  return JSON.stringify(value)
}

function credentials(t: TestContext, files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'platform-credentials-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(directory, name), value)
    chmodSync(join(directory, name), 0o400)
  }
  return directory
}

test('the shipped example configuration parses and contains no secret values', () => {
  const config = parseProductionConfig(example)
  assert.equal(config.listen.host, '127.0.0.1')
  assert.equal(config.invoices?.enabled, true)
  assert.equal(config.bureau.deadline, null)
  assert.equal(/token|secret|password/i.test(Object.values(JSON.parse(example)).filter(value => typeof value === 'string').join(' ')), false)
})

test('typos, public listen addresses, relative paths and inconsistent switches are refused', () => {
  assert.throws(() => parseProductionConfig('{'), /not valid JSON/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.hrr = true })), /unknown keys: hrr/)
  assert.throws(() => parseProductionConfig(withChange(value => { (value.bureau as Record<string, unknown>).archiv = true })), /bureau has unknown keys: archiv/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.listen = { host: '0.0.0.0', port: 8460 } })), /loopback/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.database = 'platform.db' })), /absolute path/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.travel = { enabled: false, integration: true } })), /travel.integration needs travel.enabled/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.hr = 'yes' })), /hr must be true or false/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.licensing = { claimKeys: { k1: 'not a key' } } })), /PEM public key/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.backup = { directory: '/var/lib/platform', intervalHours: 24, retention: 14 } })), /must not be the database directory/)
})

test('only the secrets of enabled features are read, and each of them must exist as one line', t => {
  const config = parseProductionConfig(example)
  const all = {
    [credentialNames.travelIntegrationToken]: 'fictional-travel-token-0123456789\n', [credentialNames.fundApiToken]: 'fictional-fund-token-0123456789',
    [credentialNames.invoiceSessionSecret]: 'fictional-session', [credentialNames.invoiceDesktopToken]: 'fictional-desktop', [credentialNames.invoiceWebBridgeSecret]: 'fictional-bridge',
  }
  const secrets = readProductionSecrets(config, credentials(t, all))
  assert.equal(secrets.travelIntegrationToken, 'fictional-travel-token-0123456789')
  assert.equal(secrets.fundSchoolTokenSecret, undefined)
  assert.equal(secrets.invoice?.wechatAppSecret, undefined)
  const { [credentialNames.fundApiToken]: _omitted, ...withoutFund } = all
  assert.throws(() => readProductionSecrets(config, credentials(t, withoutFund)), /Missing credential: fund-api-token/)
  const fundOff = parseProductionConfig(withChange(value => { value.fund = { enabled: false } }))
  assert.equal(readProductionSecrets(fundOff, credentials(t, withoutFund)).fundApiToken, undefined)
  assert.throws(() => readCredential(credentials(t, { two: 'a\nb' }), 'two', true), /one non-empty line/)
  assert.throws(() => readCredential(credentials(t, { empty: '' }), 'empty', true), /one non-empty line/)
  if (process.platform !== 'win32') {
    const directory = credentials(t, { open: 'value' })
    chmodSync(join(directory, 'open'), 0o644)
    assert.throws(() => readCredential(directory, 'open', true), /readable by group or others/)
  }
})

test('P3-1: main.ts enforces --migrate on fresh/outdated DBs, writes pre-migration VACUUM INTO backups, and opens invoice.db in WAL mode', async t => {
  const root = mkdtempSync(join(tmpdir(), 'platform-main-entry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const regionUid = 'fictional-main'
  const dbPath = join(root, 'data', 'platform.db')
  const invDbPath = join(root, 'data', 'invoice.db')
  const backupDir = join(root, 'backups')
  const webDir = join(root, 'web')
  const attDir = join(root, 'attachments')
  const invAttDir = join(root, 'invoice-attachments')
  mkdirSync(join(root, 'data'), { recursive: true })
  mkdirSync(webDir, { recursive: true })
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>ok</title>')

  const credDir = credentials(t, {
    [credentialNames.regionKey]: generateRegionKeyLine(regionUid),
    [credentialNames.invoiceSessionSecret]: 's'.repeat(40),
    [credentialNames.invoiceDesktopToken]: 'd'.repeat(32),
    [credentialNames.invoiceWebBridgeSecret]: 'w'.repeat(40),
  })
  const port = 45_000 + Math.floor(Math.random() * 15_000)
  const cfgPath = join(root, 'platform.json')
  writeFileSync(cfgPath, JSON.stringify({
    regionUid,
    trustedOrigin: 'https://main-fixture.invalid',
    listen: { host: '127.0.0.1', port },
    database: dbPath,
    webDirectory: webDir,
    attachmentDir: attDir,
    sessionTtlHours: 8,
    backup: { directory: backupDir, intervalHours: 24, retention: 2 },
    bureau: { archive: false, collect: false, schools: false, registryAuth: false },
    hr: true,
    travel: { enabled: false, integration: false },
    fund: { enabled: false },
    invoices: { enabled: true, database: invDbPath, attachmentDir: invAttDir, verifyOnCapture: false },
    licensing: { enforcement: false, claimKeys: {} },
  }))

  const mainJs = join(process.cwd(), 'dist', 'src', 'server', 'main.js')
  const env = { ...process.env, CREDENTIALS_DIRECTORY: credDir }

  // 1. Fresh DB without --migrate fails fast
  const noMigrate = spawnSync(process.execPath, [mainJs, '--config', cfgPath], { env, encoding: 'utf8', timeout: 10_000 })
  assert.notEqual(noMigrate.status, 0)
  assert.match(noMigrate.stderr, /--migrate/)

  // 2. Seed an outdated DB (migration 34) + invoice.db, confirm refusal without --migrate, then upgrade with --migrate
  const oldDb = openPlatformDatabase(dbPath, 34)
  oldDb.close()
  const oldInv = new Database(invDbPath)
  oldInv.exec('CREATE TABLE _fixture_probe (id INTEGER PRIMARY KEY); INSERT INTO _fixture_probe VALUES (1);')
  oldInv.close()

  const outdatedNoMigrate = spawnSync(process.execPath, [mainJs, '--config', cfgPath], { env, encoding: 'utf8', timeout: 10_000 })
  assert.notEqual(outdatedNoMigrate.status, 0)
  assert.match(outdatedNoMigrate.stderr, /--migrate/)

  // 3. Start with --migrate: creates backupDir automatically, writes pre-migration backups for both DBs, upgrades, opens invoice.db in WAL, and starts listening
  const child = spawn(process.execPath, [mainJs, '--config', cfgPath, '--migrate'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => { if (!child.killed) child.kill() })
  let stdout = ''
  let stderr = ''
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('main.js did not listen in time: ' + stdout + ' / ' + stderr)), 10_000)
    child.stdout.on('data', chunk => {
      stdout += String(chunk)
      if (stdout.includes(`listening on 127.0.0.1:${port}`)) {
        clearTimeout(timer)
        resolve()
      }
    })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`main.js exited early (${code}): ${stderr}`))
    })
  })
  await new Promise<void>(resolve => {
    child.once('exit', () => resolve())
    child.kill()
  })

  assert.ok(existsSync(backupDir), 'backup directory created before migration')
  const backups = readdirSync(backupDir)
  assert.ok(backups.some(f => f.startsWith('pre-migration-34-to-') && !f.includes('-invoice-')), 'main DB pre-migration backup written')
  assert.ok(backups.some(f => f.startsWith('pre-migration-invoice-34-to-')), 'invoice DB pre-migration backup written')

  const checkInv = new Database(invDbPath, { readonly: true })
  try {
    assert.equal(checkInv.pragma('journal_mode', { simple: true }), 'wal')
  } finally {
    checkInv.close()
  }
})
