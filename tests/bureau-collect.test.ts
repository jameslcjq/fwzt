import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts, type LegacyAccountInput } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { createDesktopReportWriter, desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://collect-fixture.invalid'
const regionUid = 'collect-fixture'
const now = Date.parse('2026-11-15T00:00:00Z')
const base = '/api/collect'
const list = base + '/form-schools/list'
const path = base + '/000001/2026-10'
const report = { simplified_report: { total_income: 80, personnel_expense: 60.1, operating_expense: 30.25 } }
const json = { Origin: origin, 'Content-Type': 'application/json' }

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 5)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  const schoolSource = { system: 'fixture', table: 'schools', id: 'form' }
  for (const [uid, codes] of [['form', ['000011', '000001']], ['api', ['000002']], ['inactive', ['000003']], ['unknown', ['000004']]] as const) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: uid === 'form' ? [schoolSource] : [],
      identifiers: codes.map(value => ({ scheme: 'bureau_code', value })) })
  }
  db.exec("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'inactive'")
  const accounts: { name: string; grants: LegacyAccountInput['grants']; forced?: boolean }[] = [
    { name: 'admin', grants: [{ scope: 'region', role: 'bureau_admin' }] },
    { name: 'operator', grants: [{ scope: 'region', role: 'bureau_operator' }] },
    { name: 'platform', grants: [{ scope: 'platform', role: 'platform_admin' }] },
    { name: 'school', grants: [{ scope: 'school', schoolSource, role: 'school_admin' }] },
    { name: 'forced', grants: [{ scope: 'region', role: 'bureau_admin' }], forced: true },
  ]
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: accounts.map(({ name, grants, forced }) => ({
    source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: forced ?? false, grants,
  })) })
  const key = randomBytes(24).toString('hex')
  const bindings = [{ schoolUid: 'form', schoolCode: '000001', keyDigest: desktopReportDigest(key) }]
  const options = { db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now, bureauCollect: true,
    bureauPublicFormPreview: bindings, bureauSupervision: { schoolReportModes: [
      { schoolUid: 'form', mode: 'form' }, { schoolUid: 'api', mode: 'api' }, { schoolUid: 'inactive', mode: 'form' },
    ] } } as const
  async function headers(user: string, time = now) {
    const session = await startSession(db, user, password, time, 60000)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { app: createPlatformApp(options), options, db, headers, key, bindings }
}

test('collect routes and workspace access require a current region bureau administrator', async t => {
  const { app, options, db, headers } = setup(t)
  const admin = await headers('admin')
  assert.equal((await request(createPlatformApp({ ...options, bureauCollect: false }), 'GET', list, admin)).status, 404)
  assert.equal((await request(app, 'GET', list)).status, 401)
  assert.equal((await request(app, 'GET', list, await headers('admin', now - 60000))).status, 401)
  for (const user of ['operator', 'platform', 'school', 'forced']) {
    const denied = await headers(user)
    assert.equal((await request(app, 'GET', list, denied)).status, 403)
    assert.equal((await request(app, 'PUT', path, { ...json, ...denied }, JSON.stringify(report))).status, 403)
    assert.equal((await request(app, 'GET', '/api/platform/auth/workspace', denied)).body.bureauCollect, undefined)
  }
  const result = await request(app, 'GET', list, admin)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.deepEqual(result.body, [{ school_code: '000001', school_name: '虚构学校 form', report_mode: 'form' }])
  assert.equal((await request(app, 'GET', '/api/platform/auth/workspace', admin)).body.bureauCollect, true)
  assert.equal((await request(app, 'PUT', path, { ...admin, 'Content-Type': 'application/json' }, JSON.stringify(report))).status, 403)
  assert.equal((await request(app, 'PUT', path, { ...json, ...admin, Origin: 'https://foreign.invalid' }, JSON.stringify(report))).status, 403)
  assert.equal(db.prepare('SELECT count(*) FROM bureau_form_report_versions').pluck().get(), 0)
})

test('collect saves shared web form versions while protecting disabled, software and historical reports', async t => {
  const { app, headers, key, db, bindings } = setup(t)
  const admin = await headers('admin')
  const save = (url: string) => request(app, 'PUT', url, { ...json, ...admin }, JSON.stringify(report))
  assert.equal((await save(path.replace('-10', '-13'))).status, 400)
  assert.equal((await save(path.replace('000001', '000002'))).status, 400)
  for (const code of ['000003', '000004', '000009']) assert.equal((await save(path.replace('000001', code))).status, 404)

  const payload = { school_code: '000001', school_name: '虚构学校 form', month: '2026-11', period_status: 'closed',
    submitted_at: new Date(now).toISOString(), expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [] }
  const writer = createDesktopReportWriter(db, () => now)
  assert.equal(writer.write({ ...bindings[0], reportMode: 'api' }, payload).status, 'accepted')
  importBureauReports(db, { regionUid, rows: [{ ...payload, sourceId: 'historic-form', month: '2026-12',
    received_at: payload.submitted_at, report_source: 'form' }] }, 'collect-fixture-archive')
  assert.equal((await request(app, 'GET', path.replace('-10', '-11'), admin)).status, 409)
  assert.equal((await save(path.replace('-10', '-11'))).status, 409)
  assert.equal((await save(path.replace('-10', '-12'))).status, 409)
  assert.deepEqual((await request(app, 'GET', path, admin)).body, { exists: false, data: null })
  const saved = await save(path)
  assert.equal(saved.status, 200)
  assert.equal(saved.body.success, true)
  assert.equal(saved.body.report.income_expense.current.simplified_report.surplus, -10.35)
  const publicRead = await request(app, 'GET', '/api/public-form/000001/2026-10', { 'X-API-Key': key })
  assert.deepEqual(publicRead.body.data, saved.body.report)
  assert.equal((await save(path)).status, 200)
  assert.equal(db.prepare('SELECT count(*) FROM bureau_form_report_versions').pluck().get(), 1)
  assert.equal((await request(app, 'DELETE', path, { ...json, ...admin })).status, 404)
})

test('P1-16: /api/collect rejects bureau-disabled, trashed and unverified schools', async t => {
  const db = openPlatformDatabase(':memory:', 25)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(db, { uid: 'ok', name: '虚构正常校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000001' }] })
  registerSchool(db, { uid: 'off', name: '虚构停报校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000002' }] })
  registerSchool(db, { uid: 'trash', name: '虚构回收站校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000003' }] })
  registerSchool(db, { uid: 'unver', name: '虚构未核实校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000004' }] })
  db.prepare(`INSERT INTO bureau_school_registry (school_uid, report_mode, status, previous_status, deleted_at, key_digest, key_version, registered_at)
    VALUES ('ok', 'form', 'active', NULL, NULL, ?, 1, ?),
           ('off', 'form', 'disabled', NULL, NULL, ?, 1, ?),
           ('trash', 'form', 'deleted', 'active', ?, ?, 1, ?),
           ('unver', 'form', 'active', NULL, NULL, ?, 1, ?)`).run(
    desktopReportDigest('k-ok'), now,
    desktopReportDigest('k-off'), now,
    now, desktopReportDigest('k-trash'), now,
    desktopReportDigest('k-unver'), now,
  )
  db.prepare(`INSERT INTO school_provisioning (school_uid, verification, created_at) VALUES ('unver', 'unverified', ?)`).run(now)
  const pw = randomBytes(16).toString('hex')
  const sl = randomBytes(16).toString('hex')
  const ph = sl + ':' + pbkdf2Sync(pw, sl, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{ source: { system: 'fixture', table: 'users', id: 'a' }, loginName: 'admin', displayName: 'admin', passwordHash: ph, disabled: false, mustChangePassword: false, grants: [{ scope: 'region', role: 'bureau_admin' }] }] })
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60_000, now: () => now, bureauCollect: true, bureauSchools: true })
  const sess = await startSession(db, 'admin', pw, now, 60_000)
  const admin = { Cookie: '__Host-platform_session=' + sess!.token }

  const listed = await request(app, 'GET', list, admin)
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.map((s: { school_code: string }) => s.school_code), ['000001'])
  for (const code of ['000002', '000003', '000004']) {
    assert.equal((await request(app, 'GET', `${base}/${code}/2026-10`, admin)).status, 404)
    assert.equal((await request(app, 'PUT', `${base}/${code}/2026-10`, { ...json, ...admin }, JSON.stringify(report))).status, 404)
  }
})
