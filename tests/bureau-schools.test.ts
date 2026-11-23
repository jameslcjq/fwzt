import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { importAccounts, type LegacyAccountInput } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { createBackupService } from '../src/server/backup.js'
import { createDesktopReportWriter, desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { openPlatformDatabase, type PlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { request } from './support/http-fixture.js'

const origin = 'https://schools-fixture.invalid'
const regionUid = 'schools-fixture'
const now = Date.parse('2026-11-15T00:00:00Z')
const base = '/api/platform/bureau/schools'
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const newSchool = { school_code: '700001', school_name: '虚构新学校', contact_name: '虚构联系人', report_mode: 'api' }

async function prepare(t: TestContext, filename = ':memory:', extra: Record<string, unknown> = {}) {
  const db = openPlatformDatabase(filename, 6)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  const accounts: { name: string; grants: LegacyAccountInput['grants']; forced?: boolean }[] = [
    { name: 'admin', grants: [{ scope: 'region', role: 'bureau_admin' }] },
    { name: 'operator', grants: [{ scope: 'region', role: 'bureau_operator' }] },
    { name: 'forced', grants: [{ scope: 'region', role: 'bureau_admin' }], forced: true },
    { name: 'platform', grants: [{ scope: 'platform', role: 'platform_admin' }] },
  ]
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: accounts.map(({ name, grants, forced }) => ({
    source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: forced ?? false, grants,
  })) })
  async function headers(user: string) {
    const session = await startSession(db, user, password, now, 60000)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now, bureauSchools: true, ...extra })
  return { db, app, admin: await headers('admin'), operator: await headers('operator'), forced: await headers('forced'), platform: await headers('platform') }
}

const registryRow = (db: PlatformDatabase, code: string) => db.prepare<[string], Record<string, unknown>>(`
  SELECT r.* FROM bureau_school_registry r JOIN org_school_identifiers i ON i.school_uid = r.school_uid
  WHERE i.scheme = 'bureau_code' AND i.value = ?`).get(code)

test('school management is limited to region bureau administrators and writes need the trusted origin', async t => {
  const { app, admin, operator, forced } = await prepare(t)
  assert.equal((await request(app, 'GET', base)).status, 401)
  assert.equal((await request(app, 'GET', base, operator)).status, 403)
  assert.equal((await request(app, 'GET', base, forced)).status, 403)
  assert.equal((await request(app, 'GET', base, admin)).status, 200)
  assert.equal((await request(app, 'POST', base, { ...admin, ...json, Origin: 'https://other.invalid' }, body(newSchool))).status, 403)
  assert.equal((await request(app, 'POST', base, { ...operator, ...json }, body(newSchool))).status, 403)
  assert.equal((await request(app, 'POST', base, { ...admin, Origin: origin, 'Content-Type': 'text/plain' }, 'x')).status, 415)
  assert.equal((await request(app, 'POST', base, { ...admin, ...json }, '{')).status, 400)
  assert.equal((await request(app, 'GET', base, admin)).body.length, 0)
  const disabled = createPlatformApp({ db: (await prepare(t)).db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now })
  assert.equal((await request(disabled, 'GET', base, admin)).status, 404)
})

test('creating a school stores only the key digest and shows the key once', async t => {
  const { app, admin, db } = await prepare(t)
  const created = await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))
  assert.equal(created.status, 201)
  assert.match(created.body.api_key, /^[0-9a-f]{48}$/)
  assert.equal(created.body.status, 'active')
  assert.equal(registryRow(db, '700001')?.key_digest, desktopReportDigest(created.body.api_key))
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM bureau_school_registry').all()).includes(created.body.api_key), false)
  const listed = await request(app, 'GET', base, admin)
  assert.deepEqual(listed.body.map((school: { school_code: string }) => school.school_code), ['700001'])
  assert.equal('api_key' in listed.body[0], false)
  assert.equal(listed.body[0].latest_report, null)
  assert.equal((await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))).body.error, 'code_exists')
  for (const bad of [{}, { ...newSchool, report_mode: 'x' }, { ...newSchool, school_code: ' ' }, { ...newSchool, school_name: 'x'.repeat(101) }]) {
    assert.equal((await request(app, 'POST', base, { ...admin, ...json }, body(bad))).status, 400)
  }
  const audit = db.prepare<[], { action: string; actor_account_uid: string }>('SELECT action, actor_account_uid FROM bureau_school_audit').all()
  assert.deepEqual(audit.map(row => row.action), ['create'])
  assert.throws(() => db.prepare("UPDATE bureau_school_audit SET action = 'purge'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM bureau_school_audit').run(), /immutable/)
})

test('updates, disabling and the report-mode lock follow the legacy rules', async t => {
  const { app, admin, db } = await prepare(t)
  await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))
  const one = base + '/700001'
  const renamed = await request(app, 'PUT', one, { ...admin, ...json }, body({ school_name: '虚构改名学校', contact_phone: '000' }))
  assert.equal(renamed.body.school_name, '虚构改名学校')
  assert.equal(renamed.body.contact_phone, '000')
  assert.equal(renamed.body.contact_name, '虚构联系人')
  assert.equal(db.prepare<[], { name: string }>("SELECT name FROM org_schools WHERE status = 'active'").get()?.name, '虚构改名学校')
  assert.equal((await request(app, 'PUT', one, { ...admin, ...json }, body({ status: 'deleted' }))).status, 400)
  assert.equal((await request(app, 'PUT', base + '/missing', { ...admin, ...json }, body({}))).status, 404)

  assert.equal((await request(app, 'PUT', one, { ...admin, ...json }, body({ report_mode: 'form' }))).body.report_mode, 'form')
  assert.equal((await request(app, 'PUT', one, { ...admin, ...json }, body({ report_mode: 'api' }))).body.report_mode, 'api')
  assert.equal((await request(app, 'DELETE', one, { ...admin, Origin: origin })).status, 200)
  assert.equal(registryRow(db, '700001')?.status, 'disabled')
  assert.equal(db.prepare<[], { status: string }>('SELECT status FROM org_schools').get()?.status, 'inactive')
  assert.equal((await request(app, 'PUT', one, { ...admin, ...json }, body({ status: 'active' }))).body.status, 'active')
  assert.equal(db.prepare<[], { status: string }>('SELECT status FROM org_schools').get()?.status, 'active')

  const writer = createDesktopReportWriter(db, () => now)
  const binding = { schoolUid: String(registryRow(db, '700001')?.school_uid), schoolCode: '700001', keyDigest: 'a'.repeat(64), reportMode: 'api' as const }
  const payload = { school_code: '700001', school_name: 'x', month: '2026-10', period_status: 'closed', submitted_at: new Date(now).toISOString(),
    expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [] }
  assert.equal(writer.write(binding, payload).status, 'accepted')
  const locked = await request(app, 'PUT', one, { ...admin, ...json }, body({ report_mode: 'form' }))
  assert.deepEqual([locked.status, locked.body.error], [409, 'report_mode_locked'])
  assert.equal((await request(app, 'PUT', one, { ...admin, ...json }, body({ report_mode: 'api', school_name: '再改名' }))).status, 200)
  const latest = (await request(app, 'GET', base, admin)).body[0].latest_report
  assert.equal(latest.month, '2026-10')
  assert.deepEqual(db.prepare<[], { action: string }>('SELECT action FROM bureau_school_audit ORDER BY audit_id').all().map(row => row.action),
    ['create', 'update', 'update', 'update', 'disable', 'enable', 'update'])
})

test('resetting the key replaces the digest and the old key stops matching', async t => {
  const { app, admin, db } = await prepare(t)
  const first = (await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))).body.api_key
  const reset = await request(app, 'POST', base + '/700001/reset-key', { ...admin, Origin: origin })
  assert.equal(reset.status, 200)
  assert.notEqual(reset.body.api_key, first)
  const row = registryRow(db, '700001')
  assert.equal(row?.key_digest, desktopReportDigest(reset.body.api_key))
  assert.notEqual(row?.key_digest, desktopReportDigest(first))
  assert.equal(row?.key_version, 2)
  assert.equal((await request(app, 'POST', base + '/missing/reset-key', { ...admin, Origin: origin })).status, 404)
})

test('trash, restore and purge keep archived reports and require the school code to purge', async t => {
  const { app, admin, db } = await prepare(t)
  await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))
  const one = base + '/700001'
  const post = (path: string) => request(app, 'POST', path, { ...admin, Origin: origin })
  await request(app, 'PUT', one, { ...admin, ...json }, body({ status: 'disabled' }))
  assert.equal((await post(one + '/trash')).status, 200)
  assert.equal((await post(one + '/trash')).status, 404)
  assert.deepEqual((await request(app, 'GET', base, admin)).body, [])
  const trashed = (await request(app, 'GET', base + '/trash', admin)).body
  assert.deepEqual([trashed[0].status, trashed[0].previous_status], ['deleted', 'disabled'])
  assert.equal(typeof trashed[0].deleted_at, 'string')
  assert.equal((await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))).body.error, 'in_trash')
  assert.equal((await post(one + '/restore')).status, 200)
  assert.equal(registryRow(db, '700001')?.status, 'disabled')
  assert.equal(registryRow(db, '700001')?.deleted_at, null)
  assert.equal((await request(app, 'DELETE', one + '/purge', { ...admin, ...json }, body({ confirm_school_code: '700001' }))).status, 404)

  const writer = createDesktopReportWriter(db, () => now)
  await request(app, 'PUT', one, { ...admin, ...json }, body({ status: 'active' }))
  const schoolUid = String(registryRow(db, '700001')?.school_uid)
  writer.write({ schoolUid, schoolCode: '700001', keyDigest: 'b'.repeat(64), reportMode: 'api' }, { school_code: '700001', school_name: 'x', month: '2026-10',
    period_status: 'closed', submitted_at: new Date(now).toISOString(), expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [] })
  await post(one + '/trash')
  const purge = (confirm: unknown) => request(app, 'DELETE', one + '/purge', { ...admin, ...json }, body({ confirm_school_code: confirm }))
  assert.equal((await purge('700002')).status, 400)
  assert.equal(registryRow(db, '700001')?.status, 'deleted')
  const purged = await purge('700001')
  assert.deepEqual([purged.status, purged.body.retained_reports], [200, 1])
  assert.equal(registryRow(db, '700001'), undefined)
  assert.equal(db.prepare<[string], { n: number }>('SELECT count(*) AS n FROM bureau_desktop_report_versions WHERE school_uid = ?').get(schoolUid)?.n, 1)
  assert.equal(db.prepare<[], { status: string }>('SELECT status FROM org_schools').get()?.status, 'inactive')
  assert.equal(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM bureau_school_audit WHERE action = 'purge'").get()?.n, 1)

  assert.equal((await request(app, 'POST', base, { ...admin, ...json }, body({ ...newSchool, school_name: '另一所' }))).body.error, 'name_mismatch')
  const again = await request(app, 'POST', base, { ...admin, ...json }, body({ ...newSchool, school_name: '虚构新学校' }))
  assert.equal(again.status, 201)
  assert.equal(registryRow(db, '700001')?.school_uid, schoolUid)
})

test('backups use VACUUM INTO, include rows still in the WAL, prune old copies and hide server paths', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'platform-backup-test-'))
  const dbFile = join(directory, 'live', 'platform.sqlite')
  const backupDirectory = join(directory, 'copies')
  mkdirSync(join(directory, 'live'))
  const { app, admin, operator, platform, db } = await prepare(t, dbFile)
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }) })
  const service = createBackupService(db, { directory: backupDirectory, intervalHours: 24, retention: 2, now: () => Date.now() })
  const withBackup = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now, bureauSchools: true, bureauBackup: service })

  assert.equal((await request(withBackup, 'GET', '/api/platform/bureau/backups/status', operator)).status, 403)
  assert.equal((await request(withBackup, 'GET', '/api/platform/bureau/backups/status', admin)).status, 403)
  assert.equal((await request(withBackup, 'GET', '/api/platform/bureau/backups/status')).status, 401)
  assert.equal((await request(withBackup, 'POST', '/api/platform/bureau/backups/run', platform)).status, 403)
  const empty = await request(withBackup, 'GET', '/api/platform/bureau/backups/status', platform)
  assert.deepEqual([empty.body.file_count, empty.body.last_backup_at, empty.body.running], [0, null, false])

  await request(app, 'POST', base, { ...admin, ...json }, body(newSchool))
  assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
  const ran = await request(withBackup, 'POST', '/api/platform/bureau/backups/run', { ...platform, Origin: origin })
  assert.equal(ran.status, 200)
  assert.match(ran.body.backup.name, /^platform-backup-.*-manual\.sqlite$/)
  assert.equal(JSON.stringify(ran.body).includes(directory), false)
  const copy = new Database(join(backupDirectory, ran.body.backup.name), { readonly: true })
  assert.equal(copy.prepare<[], { n: number }>('SELECT count(*) AS n FROM bureau_school_registry').get()?.n, 1)
  assert.equal(copy.pragma('integrity_check', { simple: true }), 'ok')
  copy.close()

  for (let n = 0; n < 3; n += 1) service.runNow('manual')
  assert.equal(readdirSync(backupDirectory).length, 2)
  assert.equal(service.status().file_count, 2)
  assert.equal(service.runIfDue('scheduled'), null)
  assert.ok(existsSync(dbFile))
  assert.throws(() => createBackupService(db, { directory: join(directory, 'live'), intervalHours: 24, retention: 2, now: () => now }), /live database/)
  assert.throws(() => createBackupService(db, { directory: backupDirectory, intervalHours: 0, retention: 2, now: () => now }), /Invalid/)

  // Extra database (invoice.db) is backed up via VACUUM INTO and pruned with the same retention.
  const invoiceFile = join(directory, 'live', 'invoice.sqlite')
  const invoiceDb = new Database(invoiceFile)
  try {
    invoiceDb.exec('CREATE TABLE fpgl_units (id TEXT PRIMARY KEY); INSERT INTO fpgl_units VALUES (\'u1\');')
    const withExtra = createBackupService(db, { directory: backupDirectory, intervalHours: 24, retention: 2, now: () => Date.now(), extraDatabases: [{ name: 'invoice', db: invoiceDb as never }] })
    for (let n = 0; n < 3; n += 1) withExtra.runNow('manual')
    assert.equal(withExtra.extraFiles('invoice').length, 2)
  } finally {
    invoiceDb.close()
  }
})

test('the workspace advertises school management only to bureau administrators and backups only to platform administrators', async t => {
  const { db, admin, operator, platform } = await prepare(t)
  const directory = mkdtempSync(join(tmpdir(), 'platform-flag-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const backup = createBackupService(db, { directory, intervalHours: 24, retention: 1, now: () => now })
  const options = { db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now }
  const on = createPlatformApp({ ...options, bureauSchools: true, bureauBackup: backup })
  const adminView = (await request(on, 'GET', '/api/platform/auth/workspace', admin)).body
  assert.deepEqual([adminView.bureauSchools, adminView.bureauBackup], [true, undefined])
  const platformView = (await request(on, 'GET', '/api/platform/auth/workspace', platform)).body
  assert.deepEqual([platformView.bureauSchools, platformView.bureauBackup, platformView.accountAdmin], [undefined, true, true])
  const operatorView = (await request(on, 'GET', '/api/platform/auth/workspace', operator)).body
  assert.deepEqual([operatorView.bureauSchools, operatorView.bureauBackup], [undefined, undefined])
  const off = (await request(createPlatformApp(options), 'GET', '/api/platform/auth/workspace', admin)).body
  assert.deepEqual([off.bureauSchools, off.bureauBackup], [undefined, undefined])
  assert.equal((await request(createPlatformApp({ ...options, bureauBackup: backup }), 'GET', '/api/platform/bureau/schools', admin)).status, 404)
})

test('P2-7, P2-15 & P2-22(1): backup cleans up partial failure & reports extra_databases, contacts clear to null, rename syncs fund/invoice, and multi-bureau_code alias works', async t => {
  // 1. P2-7: partial backup failure removes primary file so runIfDue retries immediately, and status() lists extra_databases
  const directory = mkdtempSync(join(tmpdir(), 'platform-backup-p2-'))
  const dbFile = join(directory, 'live', 'platform.sqlite')
  const backupDirectory = join(directory, 'copies')
  mkdirSync(join(directory, 'live'))
  const db = openPlatformDatabase(dbFile, 27)
  const invoiceDb = new Database(':memory:')
  t.after(() => { if (db.open) db.close(); if (invoiceDb.open) invoiceDb.close(); rmSync(directory, { recursive: true, force: true }) })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{ source: { system: 'fixture', table: 'users', id: 'admin' }, loginName: 'admin', displayName: 'admin', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'region', role: 'bureau_admin' }] }] })
  const adminSess = await startSession(db, 'admin', password, now, 60000)
  const admin = { Cookie: '__Host-platform_session=' + adminSess!.token }

  const app = createPlatformApp({
    db,
    trustedOrigin: origin,
    sessionTtlMs: 60000,
    now: () => now,
    bureauSchools: true,
    bureauRegistryAuth: true,
    invoices: { db: invoiceDb as never, sessionSecret: 's'.repeat(40), desktopToken: 'd'.repeat(32), webBridgeSecret: 'w'.repeat(40), attachmentDir: join(directory, 'att') },
  })
  invoiceDb.prepare("INSERT INTO fpgl_units (id, code, name, status, created_at, updated_at) VALUES ('unt_700001', '700001', '虚构新学校', 'active', '2026-11-15', '2026-11-15')").run()

  const failingExtra = new Database(':memory:')
  failingExtra.close() // closed handle forces VACUUM INTO failure
  const failingBackup = createBackupService(db, { directory: backupDirectory, intervalHours: 24, retention: 2, now: () => now, extraDatabases: [{ name: 'invoice', db: failingExtra as never }] })
  assert.throws(() => failingBackup.runNow('manual'))
  assert.equal(readdirSync(backupDirectory).length, 0, 'primary backup file cleaned up when extra DB fails')

  const okBackup = createBackupService(db, { directory: backupDirectory, intervalHours: 24, retention: 2, now: () => now, extraDatabases: [{ name: 'invoice', db: invoiceDb as never }] })
  assert.ok(okBackup.runIfDue('scheduled'))
  const status = okBackup.status()
  assert.equal(status.extra_databases?.find(item => item.name === 'invoice')?.file_count, 1)

  // 2. P2-15 & P2-22(1): contact clearing to null, rename syncing fund_schools & fpgl_units, and multi-bureau_code desktop/public auth
  const created = await request(app, 'POST', base, { ...admin, ...json }, body({ school_code: '700001', school_name: '虚构新学校', finance_code: '700001', contact_name: '虚构甲', contact_phone: '13800000000', report_mode: 'api' }))
  assert.equal(created.status, 201)
  const apiKey = created.body.api_key as string
  const schoolUid = db.prepare<[], string>("SELECT school_uid FROM org_school_identifiers WHERE scheme = 'bureau_code' AND value = '700001'").pluck().get()!
  db.prepare("INSERT INTO fund_schools (uid, year, unit_name, fill_code, school_uid, stage, is_center, active, collect_enabled, collect_scope, created_at) VALUES ('fs-700001', 2025, '虚构新学校', 'fc-700001', ?, '小学', 0, 1, 1, 'full', '2026-11-15')").run(schoolUid)
  // Add a second active bureau_code alias for the same school
  db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'bureau_code', '700001-ALIAS')").run(schoolUid)

  // Clear contact_name & contact_phone with "" and null, and rename school
  const updated = await request(app, 'PUT', base + '/700001', { ...admin, ...json }, body({ school_name: '虚构改名校', contact_name: '', contact_phone: null }))
  assert.equal(updated.status, 200)
  assert.deepEqual(db.prepare<[string], { name: string; contact_name: string | null; contact_phone: string | null }>('SELECT s.name, r.contact_name, r.contact_phone FROM org_schools s JOIN bureau_school_registry r ON r.school_uid = s.school_uid WHERE s.school_uid = ?').get(schoolUid), { name: '虚构改名校', contact_name: null, contact_phone: null })
  assert.equal(db.prepare<[string], string>('SELECT unit_name FROM fund_schools WHERE school_uid = ?').pluck().get(schoolUid), '虚构改名校')
  assert.equal(invoiceDb.prepare<[], string>("SELECT name FROM fpgl_units WHERE code = '700001'").pluck().get(), '虚构改名校')

  // Desktop report using secondary bureau_code alias succeeds (not 403)
  const reportRes = await request(app, 'POST', '/api/school-report', { 'X-API-Key': apiKey, 'Content-Type': 'application/json' }, body({
    school_code: '700001-ALIAS', school_name: '虚构改名校', month: '2026-10', period_status: 'closed',
    submitted_at: new Date(now).toISOString(), expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [],
  }))
  assert.equal(reportRes.status, 200, JSON.stringify(reportRes.body))
  // Second school in form mode verifies public form using secondary bureau_code alias succeeds (not 403)
  const formSchool = await request(app, 'POST', base, { ...admin, ...json }, body({ school_code: '700002', school_name: '虚构填报校', report_mode: 'form' }))
  assert.equal(formSchool.status, 201)
  const formUid = db.prepare<[], string>("SELECT school_uid FROM org_school_identifiers WHERE scheme = 'bureau_code' AND value = '700002'").pluck().get()!
  db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'bureau_code', '700002-ALIAS')").run(formUid)
  const pubRes = await request(app, 'GET', '/api/public-form/700002-ALIAS/2026-09', { 'X-API-Key': formSchool.body.api_key as string })
  assert.equal(pubRes.status, 200, JSON.stringify(pubRes.body))
})
