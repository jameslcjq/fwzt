import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { createDesktopReportWriter, desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { readBureauFinancialOverview } from '../src/server/bureau/financial-overview.js'
import { readBureauMonthlyStatus } from '../src/server/bureau/monthly-status.js'
import { createBureauArchiveReader } from '../src/server/bureau/report-archive.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { readBureauSupervision } from '../src/server/bureau/supervision-overview.js'
import { configureBureauSupervision } from '../src/server/bureau/supervision-rules.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const base = '/api/public-form'
const path = base + '/000001/2026-10'
const time = Date.parse('2026-11-15T00:00:00Z')
const regionUid = 'public-form-fixture'
const input = { total_income: 100.125, personnel_expense: 65.136, operating_expense: 50 }
const json = { 'Content-Type': 'application/json' }

function configureFixture(t: TestContext, db = openPlatformDatabase(':memory:', 4)) {
  t.after(() => { if (db.open) db.close() })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  const keys = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')]
  const bindings = ['000001', '000002'].map((schoolCode, index) => {
    const schoolUid = 'form-school-' + index
    registerSchool(db, { uid: schoolUid, name: '虚构学校 ' + index,
      identifiers: [{ scheme: 'bureau_code', value: schoolCode }], sources: [] })
    return { schoolUid, schoolCode, keyDigest: desktopReportDigest(keys[index]) }
  })
  const options = { db, trustedOrigin: 'https://public-form-fixture.invalid', sessionTtlMs: 60000, now: () => time,
    webDirectory: resolve('dist/web'), bureauPublicFormPreview: bindings }
  return { options, db, bindings, headers: { ...json, 'X-API-Key': keys[0] } }
}

function setup(t: TestContext) {
  const fixture = configureFixture(t)
  return { ...fixture, app: createPlatformApp(fixture.options) }
}

test('the public form preview keeps the old page address and isolates requests by school', async t => {
  const { app, options, headers, db, bindings } = setup(t)
  const off = createPlatformApp({ ...options, bureauPublicFormPreview: undefined })
  assert.equal((await request(off, 'GET', '/form/000001')).status, 404)
  assert.equal((await request(off, 'GET', path, headers)).status, 404)
  const page = await request(app, 'GET', '/form/000001')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  const school = await request(app, 'GET', base + '/school/000001')
  assert.deepEqual(school.body, { school_code: '000001', school_name: '虚构学校 0', collection_type: 'simplified_report' })
  assert.equal((await request(app, 'GET', base + '/school/000009')).status, 404)
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path.replace('000001', '000002'), headers)).status, 403)
  assert.equal((await request(app, 'PUT', path.replace('000001', '000002'), headers, JSON.stringify({ simplified_report: input }))).status, 403)
  assert.throws(() => createPlatformApp({ ...options, bureauDesktopReportBindings: [{ ...bindings[0], reportMode: 'api' }] }), /overlap/i)
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'form-school-0'").run()
  assert.equal((await request(app, 'GET', base + '/school/000001')).status, 404)
  assert.equal((await request(app, 'GET', path, headers)).status, 401)
})

test('the public form saves and reloads cent amounts in its preview instance', async t => {
  const { app, options, db, headers } = setup(t)
  assert.deepEqual((await request(app, 'GET', path, headers)).body, { exists: false, data: null })
  const send = (body: string, url = path) => request(app, 'PUT', url, headers, body)
  assert.equal((await send('{')).status, 400)
  assert.equal((await send(JSON.stringify({ simplified_report: input }), path.replace('-10', '-13'))).status, 400)
  assert.equal((await send(JSON.stringify({ simplified_report: input }), path + '%0A')).status, 400)
  assert.equal((await send(JSON.stringify({ simplified_report: { ...input, operating_expense: -1 } }))).status, 400)
  assert.equal((await send(JSON.stringify({ simplified_report: { ...input, operating_expense: 1e90 } }))).status, 400)
  assert.deepEqual((await send(JSON.stringify({ private_school: input }))).body, { success: true })
  const read = await request(app, 'GET', path, headers)
  assert.equal(read.headers.get('cache-control'), 'no-store')
  assert.equal(read.body.data.school_code, '000001')
  assert.equal(read.body.data.period_status, 'closed')
  assert.equal(read.body.data.report_source, 'form')
  assert.deepEqual(read.body.data.income_expense.current.simplified_report, {
    total_income: 100.13, personnel_expense: 65.14, operating_expense: 50, total_expense: 115.14, surplus: -15.01,
  })
  assert.deepEqual((await request(createPlatformApp(options), 'GET', path, headers)).body, { exists: false, data: null })
  assert.equal(db.prepare('SELECT count(*) FROM bureau_report_imports').pluck().get(), 0)
  assert.equal(db.prepare('SELECT count(*) FROM bureau_desktop_report_versions').pluck().get(), 0)
})

test('the preview rejects desktop months and protects the four-section archived form', async t => {
  const { app, db, bindings, headers } = setup(t)
  const payload = { school_code: '000001', school_name: '虚构学校 0', month: '2026-11', period_status: 'closed',
    submitted_at: new Date(time).toISOString(), expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [] }
  const writer = createDesktopReportWriter(db, () => time)
  for (const month of ['2026-09', '2026-10']) {
    assert.equal(writer.write({ ...bindings[0], reportMode: 'api' }, { ...payload, month }).status, 'accepted')
  }
  const archive = { ...payload, received_at: payload.submitted_at }
  importBureauReports(db, { regionUid, rows: [{ ...archive, sourceId: 'desktop-archive', report_source: 'api' },
    { ...archive, sourceId: 'form-archive', report_source: 'form', month: '2026-12' },
    { ...archive, sourceId: 'form-over-desktop', report_source: 'form', month: '2026-09' }] }, 'fixture-batch')
  const body = JSON.stringify({ simplified_report: input })
  for (const month of ['2026-09', '2026-10', '2026-11']) {
    const url = base + '/000001/' + month
    assert.equal((await request(app, 'GET', url, headers)).status, 409)
    assert.equal((await request(app, 'PUT', url, headers, body)).status, 409)
  }
  const historical = base + '/000001/2026-12'
  assert.equal((await request(app, 'GET', historical, headers)).body.data.report_source, 'form')
  assert.equal((await request(app, 'PUT', historical, headers, body)).status, 409)
})

test('005 saves immutable versions across a WAL reopen and counts only the current form in statistics', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'bureau-form-005-'))
  const filename = join(folder, 'fixture.sqlite')
  const backup = join(folder, 'pre-005.sqlite')
  const upgradedBackup = join(folder, 'after-005.sqlite')
  const { db: original, options, headers, bindings } = configureFixture(t, openPlatformDatabase(filename, 4))
  const versions: Database.Database[] = []
  t.after(() => {
    for (const connection of versions) if (connection.open) connection.close()
    for (const name of readdirSync(folder)) rmSync(join(folder, name))
    rmdirSync(folder)
  })

  const timeText = new Date(time).toISOString()
  assert.throws(() => createPlatformApp(options), /005/)
  const old = { sourceId: 'old-form', school_code: '000001', school_name: '虚构旧校名', month: '2026-10', period_status: 'closed',
    report_source: 'form', submitted_at: timeText, received_at: timeText, expense_detail: {}, meal_fee: {}, balance_sheet: [],
    income_expense: { current: { simplified_report: { total_income: 50, personnel_expense: 10, operating_expense: 5 } } } }
  importBureauReports(original, { regionUid, rows: [old] }, '004-fixture')
  const [originalReport] = createBureauArchiveReader(original).list(old.month, null).reports
  await original.backup(backup)
  original.close()

  const upgraded = openPlatformDatabase(filename, 5)
  versions.push(upgraded)
  const app = createPlatformApp({ ...options, db: upgraded })
  const submit = (total_income: number) => request(app, 'PUT', path, headers,
    JSON.stringify({ simplified_report: { ...input, total_income } }))
  assert.equal((await submit(200)).status, 200)
  for (const response of await Promise.all([submit(250), submit(250)])) assert.equal(response.status, 200)
  assert.deepEqual(upgraded.prepare('SELECT revision FROM bureau_form_report_versions ORDER BY revision').pluck().all(), [1, 2])
  assert.throws(() => upgraded.exec('UPDATE bureau_form_report_versions SET revision = 4'), /immutable/)
  assert.throws(() => upgraded.exec('DELETE FROM bureau_form_report_versions'), /immutable/)
  assert.throws(() => upgraded.exec('INSERT OR REPLACE INTO bureau_form_report_versions SELECT * FROM bureau_form_report_versions'), /immutable/)
  await upgraded.backup(upgradedBackup)
  upgraded.close()

  const reopened = openPlatformDatabase(filename, 5)
  versions.push(reopened)
  const readback = await request(createPlatformApp({ ...options, db: reopened }), 'GET', path, headers)
  assert.equal(readback.body.data.income_expense.current.simplified_report.total_income, 250)
  const current = createBureauArchiveReader(reopened, 'current')
  const [report] = current.list(old.month, null).reports
  assert.equal(current.list(old.month, null).reports.length, 1)
  assert.equal(report.source, 'form')
  assert.equal('revision' in report && report.revision, 2)
  assert.equal(current.read(report.uid)?.receivedAt, timeText)
  assert.equal(createBureauArchiveReader(reopened).list(old.month, null).reports[0].uid, originalReport.uid)
  assert.equal(readBureauMonthlyStatus(reopened, old.month, 'current').summary.closedSchools, 1)
  assert.equal(readBureauFinancialOverview(reopened, old.month, 'current').surplus.other.income, 250)
  const supervision = readBureauSupervision(reopened, [old.month], 'current', configureBureauSupervision(), time)
  assert.equal(supervision.trend[0].archivedSchools, 1)
  assert.deepEqual(supervision.expenseComposition.map(row => row.amount), [65.14, 50])
  assert.equal(supervision.recentSubmissions[0].reportUid, report.uid)

  const saved = new Database(upgradedBackup, { readonly: true, fileMustExist: true })
  const restored = new Database(backup, { readonly: true, fileMustExist: true })
  versions.push(saved, restored)
  assert.equal(saved.pragma('quick_check', { simple: true }), 'ok')
  assert.deepEqual(saved.pragma('foreign_key_check'), [])
  assert.equal(saved.prepare('SELECT count(*) FROM bureau_form_report_versions').pluck().get(), 2)
  assert.equal(restored.pragma('quick_check', { simple: true }), 'ok')
  assert.equal(restored.prepare('SELECT max(version) FROM migration_schema_migrations').pluck().get(), 4)
  assert.equal(createBureauArchiveReader(restored).list(old.month, null).reports[0].uid, originalReport.uid)

  const anotherMonth = '2026-11'
  const web = createPlatformApp({ ...options, db: reopened })
  assert.equal((await request(web, 'PUT', path.replace('2026-10', anotherMonth), headers,
    JSON.stringify({ simplified_report: input }))).status, 200)
  const desktop = createPlatformApp({ ...options, db: reopened, bureauPublicFormPreview: undefined,
    bureauDesktopReportBindings: [{ ...bindings[0], reportMode: 'api' }] })
  assert.equal((await request(desktop, 'POST', '/api/school-report', headers,
    JSON.stringify({ ...old, month: anotherMonth }))).status, 409)
  assert.equal(reopened.prepare('SELECT count(*) FROM bureau_desktop_report_versions').pluck().get(), 0)
})
