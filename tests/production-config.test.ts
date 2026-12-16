import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { initializeRegion } from '../src/server/regions.js'
import { createBackupService } from '../src/server/backup.js'
import { openPlatformDatabase, recordedMigrationVersion } from '../src/server/database.js'
import { generateRegionKeyLine } from '../src/server/people/region-keys.js'
import { credentialNames, isCredentialModeAllowed, parseProductionConfig, readCredential, readProductionSecrets } from '../src/server/production-config.js'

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
  assert.throws(() => parseProductionConfig(withChange(value => { value.archiveImages = { enabled: true, accountId: 'bad', bucket: 'payroll-archive-media', imageBaseUrl: 'https://archive-img.yunbg.vip' } })), /accountId/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.archiveImages = { enabled: true, accountId: '2f8bad76f2644a19fa0b8ff6145c5d65', bucket: 'BAD_BUCKET', imageBaseUrl: 'https://archive-img.yunbg.vip' } })), /bucket/)
  assert.throws(() => parseProductionConfig(withChange(value => { value.archiveImages = { enabled: true, accountId: '2f8bad76f2644a19fa0b8ff6145c5d65', bucket: 'payroll-archive-media', imageBaseUrl: 'http://insecure.invalid' } })), /https:\/\//)
})

test('archiveImages credentials are required only when archiveImages.enabled is true', t => {
  const enabledCfg = parseProductionConfig(withChange(value => {
    value.fund = { enabled: false }
    value.travel = { enabled: false, integration: false }
    value.invoices = null
    value.archiveImages = {
      enabled: true,
      accountId: '2f8bad76f2644a19fa0b8ff6145c5d65',
      bucket: 'payroll-archive-media',
      imageBaseUrl: 'https://archive-img.yunbg.vip/',
    }
  }))
  assert.equal(enabledCfg.archiveImages?.enabled, true)
  assert.equal(enabledCfg.archiveImages?.imageBaseUrl, 'https://archive-img.yunbg.vip')
  const fullCreds = {
    [credentialNames.r2AccessKeyId]: 'fictional-key-id',
    [credentialNames.r2SecretAccessKey]: 'fictional-secret-key',
    [credentialNames.r2SigningSecret]: 'fictional-signing-secret',
  }
  const secrets = readProductionSecrets(enabledCfg, credentials(t, fullCreds))
  assert.equal(secrets.archiveImages?.accessKeyId, 'fictional-key-id')
  assert.equal(secrets.archiveImages?.secretAccessKey, 'fictional-secret-key')
  assert.equal(secrets.archiveImages?.signingSecret, 'fictional-signing-secret')
  const { [credentialNames.r2SigningSecret]: _omit, ...missingSigning } = fullCreds
  assert.throws(() => readProductionSecrets(enabledCfg, credentials(t, missingSigning)), /Missing credential: r2-signing-secret/)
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

test('LoadCredential POSIX ACL mode check allows systemd 0440 in root 0550 dir and rejects insecure modes', () => {
  const systemdDir = { uid: 0, mode: 0o040550 }
  const tmpDir = { uid: 0, mode: 0o041777 }
  const userDir = { uid: 999, mode: 0o040550 }
  // Ubuntu 24.04 systemd 255 LoadCredential= for non-root service user
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100440 }, { currentUid: 999, credentialsDir: systemdDir }), true)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100400 }, { currentUid: 999, credentialsDir: systemdDir }), true)
  // Reject world-readable, writable, executable, or wrong parent directory
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100444 }, { currentUid: 999, credentialsDir: systemdDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100640 }, { currentUid: 999, credentialsDir: systemdDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100450 }, { currentUid: 999, credentialsDir: systemdDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100440 }, { currentUid: 999, credentialsDir: tmpDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100440 }, { currentUid: 999, credentialsDir: userDir }), false)
  // Reject 0440 for explicit file, root process, or self-owned file
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100440 }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100440 }, { currentUid: 0, credentialsDir: systemdDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 999, mode: 0o100440 }, { currentUid: 999, credentialsDir: systemdDir }), false)
  assert.equal(isCredentialModeAllowed({ uid: 0, mode: 0o100400 }, { currentUid: 0 }), true)
})

test('main.ts refuses mismatched regionUid or region key BEFORE migrating an outdated database', t => {
  const root = mkdtempSync(join(tmpdir(), 'platform-main-precheck-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dbPath = join(root, 'data', 'platform.db')
  const backupDir = join(root, 'backups')
  const webDir = join(root, 'web')
  mkdirSync(join(root, 'data'), { recursive: true })
  mkdirSync(webDir, { recursive: true })

  const oldDb = openPlatformDatabase(dbPath, 34)
  initializeRegion(oldDb, { uid: 'real-region', name: '原地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  oldDb.prepare("INSERT INTO people_key_state (singleton, key_id, changed_at) VALUES (1, 'deadbeef', 1)").run()
  oldDb.close()

  const mainJs = join(process.cwd(), 'dist', 'src', 'server', 'main.js')
  const makeCfg = (regionUid: string) => {
    const p = join(root, `cfg-${regionUid}.json`)
    writeFileSync(p, JSON.stringify({
      regionUid, trustedOrigin: 'https://precheck.invalid', listen: { host: '127.0.0.1', port: 54_321 },
      database: dbPath, webDirectory: webDir, sessionTtlHours: 8,
      backup: { directory: backupDir, intervalHours: 24, retention: 2 },
      bureau: { archive: false, collect: false, schools: false, registryAuth: false },
      hr: true, travel: { enabled: false, integration: false }, fund: { enabled: false },
      invoices: null, licensing: { enforcement: false, claimKeys: {} },
    }))
    return p
  }

  // Case 1: wrong regionUid in config (with a key matching the wrong regionUid) must fail BEFORE upgrading v34 -> v35
  const wrongRegionCreds = credentials(t, { [credentialNames.regionKey]: generateRegionKeyLine('wrong-region') })
  const wrongRegionRun = spawnSync(process.execPath, [mainJs, '--config', makeCfg('wrong-region'), '--migrate'], {
    env: { ...process.env, CREDENTIALS_DIRECTORY: wrongRegionCreds }, encoding: 'utf8', timeout: 10_000,
  })
  assert.notEqual(wrongRegionRun.status, 0)
  assert.match(wrongRegionRun.stderr, /another region/)
  assert.equal(recordedMigrationVersion(dbPath), 34)
  assert.equal(existsSync(backupDir), false)

  // Case 2: right regionUid, wrong region key must also fail BEFORE upgrading v34 -> v35
  const wrongKeyCreds = credentials(t, { [credentialNames.regionKey]: generateRegionKeyLine('real-region') })
  const wrongKeyRun = spawnSync(process.execPath, [mainJs, '--config', makeCfg('real-region'), '--migrate'], {
    env: { ...process.env, CREDENTIALS_DIRECTORY: wrongKeyCreds }, encoding: 'utf8', timeout: 10_000,
  })
  assert.notEqual(wrongKeyRun.status, 0)
  assert.match(wrongKeyRun.stderr, /key id does not match/)
  assert.equal(recordedMigrationVersion(dbPath), 34)
  assert.equal(existsSync(backupDir), false)
})

test('backup service incrementally mirrors attachment directories alongside SQLite backups for full restore', t => {
  const root = mkdtempSync(join(tmpdir(), 'platform-backup-attachments-'))
  const dbPath = join(root, 'data', 'platform.db')
  const attDir = join(root, 'data', 'attachments')
  const invAttDir = join(root, 'data', 'invoice-attachments')
  const backupDir = join(root, 'backups')
  mkdirSync(join(attDir, 's1', 'ab'), { recursive: true })
  mkdirSync(join(invAttDir, 'web'), { recursive: true })
  writeFileSync(join(attDir, 's1', 'ab', 'abcdef1234'), Buffer.from('%PDF-1.4 sample-hr'))
  writeFileSync(join(attDir, 's1', 'ab', 'partial.tmp-999'), Buffer.from('ignore-me'))
  writeFileSync(join(invAttDir, 'web', 'att_001.pdf'), Buffer.from('%PDF-1.4 sample-inv'))

  const db = openPlatformDatabase(dbPath, 1)
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }) })
  let clock = Date.parse('2026-11-20T01:00:00Z')
  const svc = createBackupService(db, {
    directory: backupDir, intervalHours: 24, retention: 1, now: () => clock,
    attachmentDirs: [
      { name: 'attachments', directory: attDir },
      { name: 'invoice-attachments', directory: invAttDir },
    ],
  })

  svc.runNow('manual')
  const hrMirror = join(backupDir, 'files', 'attachments', 's1', 'ab', 'abcdef1234')
  const invMirror = join(backupDir, 'files', 'invoice-attachments', 'web', 'att_001.pdf')
  assert.equal(readFileSync(hrMirror, 'utf8'), '%PDF-1.4 sample-hr')
  assert.equal(readFileSync(invMirror, 'utf8'), '%PDF-1.4 sample-inv')
  assert.equal(existsSync(join(backupDir, 'files', 'attachments', 's1', 'ab', 'partial.tmp-999')), false)

  // Add a second attachment and run again with retention=1: old DB backup is pruned, both attachments remain mirrored
  clock += 60_000
  writeFileSync(join(attDir, 's1', 'ab', 'second5678'), Buffer.from('%PDF-1.4 second-hr'))
  svc.runNow('manual')
  const st = svc.status()
  assert.equal(st.file_count, 1)
  assert.deepEqual(
    st.attachment_mirrors?.map(m => [m.name, m.file_count]),
    [['attachments', 2], ['invoice-attachments', 1]],
  )
  assert.equal(readFileSync(join(backupDir, 'files', 'attachments', 's1', 'ab', 'second5678'), 'utf8'), '%PDF-1.4 second-hr')
})
