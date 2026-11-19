import assert from 'node:assert/strict'
import { createHash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts, type LegacyAccountInput } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const base = '/api/platform/bureau/archive'
const now = 1_700_000_000_000
const trustedOrigin = 'https://archive-fixture.invalid'
const regionUid = 'archive-fixture'
const password = 'fictional-archive-check'
const schoolSource = { system: 'fixture', table: 'school', id: '1' }
const report = {
  sourceId: '011', school_code: '000001', school_name: '虚构原校名', month: '2026-10', report_source: 'api',
  period_status: 'closed', submitted_at: '2026-11-01T00:00:00Z', received_at: '2026-11-01T00:10:00Z',
  expense_detail: { current: { rows: [{ label: '示例支出', amount: '007.50' }] } },
  income_expense: {}, meal_fee: {}, balance_sheet: [],
}

function setup(t: TestContext, fileBacked = false, version: 3 | 4 | 6 = 3) {
  const root = fileBacked ? mkdtempSync(join(tmpdir(), 'bureau-month-status-')) : null
  const db = openPlatformDatabase(root ? join(root, 'fixture.db') : ':memory:', version)
  t.after(() => {
    db.close()
    if (root) {
      for (const name of readdirSync(root)) rmSync(join(root, name))
      rmdirSync(root)
    }
  })
  if (root) db.pragma('wal_autocheckpoint = 0')
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(db, { uid: 'one', name: '虚构现校名', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000001' }] })
  registerSchool(db, { uid: 'two', name: '虚构待核实学校', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000002' }] })
  registerSchool(db, { uid: 'active', name: '虚构在用学校', sources: [schoolSource], identifiers: [] })
  db.prepare("UPDATE org_schools SET status = 'unverified' WHERE school_uid = 'two'").run()
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'one'").run()
  importBureauReports(db, { regionUid, rows: [
    report, { ...report, sourceId: '012', school_code: '000002', school_name: '虚构待核实学校' },
    { ...report, sourceId: '013', month: '2026-09', report_source: 'form' },
  ] }, 'fixtures')
  const salt = '0123456789abcdef0123456789abcdef'
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts: { name: string; grants: LegacyAccountInput['grants']; mustChangePassword?: boolean }[] = [
    { name: 'operator', grants: [{ scope: 'region', role: 'bureau_operator' }] },
    { name: 'admin', grants: [{ scope: 'region', role: 'bureau_admin' }] },
    { name: 'fund', grants: [{ scope: 'region', role: 'fund_admin' }] },
    { name: 'platform', grants: [{ scope: 'platform', role: 'platform_admin' }] },
    { name: 'school', grants: [{ scope: 'school', schoolSource, role: 'school_admin' }] },
    { name: 'forced', grants: [{ scope: 'region', role: 'bureau_admin' }], mustChangePassword: true },
  ]
  importAccounts(db, { regionUid, rows: accounts.map(row => ({
    loginName: row.name, displayName: row.name, passwordHash, disabled: false,
    source: { system: 'fixture', table: 'users', id: row.name },
    grants: row.grants, mustChangePassword: row.mustChangePassword ?? false,
  })) })
  let time = now
  const makeApp = (bureauArchive: boolean) => createPlatformApp({
    db, trustedOrigin, sessionTtlMs: 60000, now: () => time, bureauArchive,
  })
  async function headers(name: string, issuedAt = now) {
    const session = await startSession(db, name, password, issuedAt, 60_000)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app: makeApp(true), makeApp, headers, expire: () => { time += 60_001 } }
}

test('archive requires explicit enablement and migration 003', async t => {
  const db = openPlatformDatabase(':memory:', 2)
  t.after(() => db.close())
  assert.throws(() => createPlatformApp({ db, trustedOrigin, sessionTtlMs: 60000, bureauArchive: true }), /003/)
  const fixture = setup(t)
  const headers = await fixture.headers('operator')
  const disabled = fixture.makeApp(false)
  const workspace = '/api/platform/auth/workspace'
  assert.equal((await request(disabled, 'GET', base, headers)).status, 404)
  assert.equal((await request(disabled, 'GET', workspace, headers)).body.bureauArchive, undefined)
  assert.equal((await request(fixture.app, 'GET', workspace, headers)).body.bureauArchive, true)
  assert.equal((await request(fixture.app, 'GET', workspace, await fixture.headers('platform'))).body.bureauArchive, undefined)
})

test('list and detail both require active bureau grants and a valid session', async t => {
  const { app, db, headers, expire } = setup(t)
  const id = db.prepare("SELECT report_uid FROM bureau_report_imports WHERE source_id = '011'").pluck().get()
  for (const path of [base, base + '/' + id]) {
    assert.equal((await request(app, 'GET', path)).status, 401)
    for (const name of ['fund', 'platform', 'school', 'forced']) {
      const denied = await request(app, 'GET', path, await headers(name))
      assert.equal(denied.status, 403)
      assert.equal(denied.headers.get('cache-control'), 'no-store')
    }
  }
  assert.equal((await request(app, 'GET', base, await headers('admin'))).status, 200)
  const active = await headers('operator')
  assert.equal((await request(app, 'GET', base + '/' + id, active)).status, 200)
  db.prepare("DELETE FROM auth_memberships WHERE role = 'bureau_operator'").run()
  assert.equal((await request(app, 'GET', base + '/' + id, active)).status, 403)
  expire()
  assert.equal((await request(app, 'GET', base, active)).status, 401)
})

test('archive returns original values, excludes unverified schools and leaves legacy routes untouched', async t => {
  const { app, db, headers } = setup(t)
  const cookie = await headers('operator')
  const list = await request(app, 'GET', base + '?month=2026-10', cookie)
  assert.equal(list.status, 200)
  assert.equal(list.headers.get('cache-control'), 'no-store')
  assert.equal(list.body.reports.length, 1)
  const item = list.body.reports[0]
  assert.equal(item.schoolCode, '000001')
  assert.equal(item.schoolName, '虚构原校名')
  assert.equal(item.month, '2026-10')
  assert.equal(item.source, 'api')
  assert.equal(item.original, undefined)
  const detail = await request(app, 'GET', base + '/' + item.uid, cookie)
  assert.equal(detail.status, 200)
  assert.equal(detail.headers.get('cache-control'), 'no-store')
  const { sourceId: _sourceId, ...original } = report
  assert.deepEqual(detail.body.original, original)
  assert.equal(detail.body.sourceHash, undefined)
  const hidden = db.prepare("SELECT report_uid FROM bureau_report_imports WHERE source_id = '012'").pluck().get()
  assert.equal((await request(app, 'GET', base + '/' + hidden, cookie)).status, 404)
  assert.equal((await request(app, 'POST', '/api/school-report', cookie)).status, 404)
})

test('archive pagination is stable and invalid month or cursor inputs fail explicitly', async t => {
  const { app, db, headers } = setup(t)
  for (let index = 10; index < 61; index++) {
    const code = String(index).padStart(6, '0')
    registerSchool(db, { uid: 'fixture-' + code, name: '虚构学校' + code,
      identifiers: [{ scheme: 'bureau_code', value: code }], sources: [] })
    importBureauReports(db, { regionUid, rows: [{ ...report, sourceId: 'many-' + code, school_code: code }] }, 'many')
  }
  const cookie = await headers('operator')
  const path = base + '?month=2026-10'
  const first = await request(app, 'GET', path, cookie)
  assert.equal(first.body.reports.length, 50)
  assert.equal(typeof first.body.nextCursor, 'string')
  const second = await request(app, 'GET', path + '&after=' + encodeURIComponent(first.body.nextCursor), cookie)
  assert.equal(second.status, 200)
  assert.equal(second.body.reports.length, 2)
  assert.equal(second.body.nextCursor, null)
  assert.equal(new Set([...first.body.reports, ...second.body.reports].map(row => row.uid)).size, 52)
  for (const query of ['month=2026-13', 'month=2026-10&month=2026-09', 'after=invalid',
    'month=2026-09&after=' + encodeURIComponent(first.body.nextCursor)]) {
    assert.equal((await request(app, 'GET', base + '?' + query, cookie)).status, 400)
  }
})

test('monthly status reconciles the current mapped roster with the selected month and its archive records', async t => {
  const { app, db, headers } = setup(t, true)
  function school(uid: string, code: string, extraCodes: string[] = []) {
    registerSchool(db, { uid, name: '虚构学校' + uid, sources: [],
      identifiers: [code, ...extraCodes].map(value => ({ scheme: 'bureau_code', value })) })
  }
  school('closed', '000003', ['alias-three'])
  school('open', '000004')
  school('missing', '000005')
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'closed-report', school_code: '000003', period_status: ' CLoSeD\u00a0' },
    { ...report, sourceId: 'open-report', school_code: '000004', period_status: 'open' },
    { ...report, sourceId: 'prior-report', school_code: '000005', month: '2026-09' },
  ] }, 'monthly-status')
  const cookie = await headers('operator')
  const response = await request(app, 'GET', base + '/monthly-status?month=2026-10', cookie)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(response.body.summary, {
    totalSchools: 3, archivedSchools: 2, submittedSchools: 1, closedSchools: 1,
    missingArchiveSchools: 1, archiveRate: 66.7, closeRate: 33.3,
  })
  assert.deepEqual(response.body.schools.map(({ schoolUid, status, schoolCodes }: {
    schoolUid: string; status: string; schoolCodes: string[]
  }) => [schoolUid, status, schoolCodes]), [
    ['closed', 'closed', ['000003', 'alias-three']], ['open', 'submitted', ['000004']], ['missing', 'none', ['000005']],
  ])
  assert.equal(response.body.schools[2].reportUid, null)
  const detail = await request(app, 'GET', base + '/' + response.body.schools[0].reportUid, cookie)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.schoolCode, '000003')
  assert.equal(detail.body.periodStatus, ' CLoSeD\u00a0')
})

test('monthly status handles an empty mapped roster and independently checks permissions and period inputs', async t => {
  const { app, headers } = setup(t)
  const path = base + '/monthly-status'
  assert.equal((await request(app, 'GET', path + '?month=2026-10')).status, 401)
  assert.equal((await request(app, 'GET', path + '?month=2026-10', await headers('school'))).status, 403)
  const admin = await headers('admin')
  const response = await request(app, 'GET', path + '?month=2026-10', admin)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.summary, {
    totalSchools: 0, archivedSchools: 0, submittedSchools: 0, closedSchools: 0,
    missingArchiveSchools: 0, archiveRate: 0, closeRate: 0,
  })
  assert.deepEqual(response.body.schools, [])
  for (const suffix of ['', '?month=2026-13', '?month=2026-09&month=2026-10']) {
    assert.equal((await request(app, 'GET', path + suffix, admin)).status, 400)
  }
})

test('the bureau matrix spans years and agrees with single-month statistics without doubling aliases', async t => {
  const { app, db, headers } = setup(t, true)
  for (const [uid, codes] of [['alpha', ['000003', 'alias-a']], ['beta', ['000004']]] as const) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: [],
      identifiers: codes.map(value => ({ scheme: 'bureau_code', value })) })
  }
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'december', school_code: 'alias-a', month: '2026-12' },
    { ...report, sourceId: 'january', school_code: '000003', month: '2027-01', period_status: 'open' },
    { ...report, sourceId: 'excluded', school_code: '000002', month: '2026-12' },
  ] }, 'matrix')
  const cookie = await headers('operator')
  const filter = base + '/status-matrix?month=2027-01&months=3'
  const result = await request(app, 'GET', filter, cookie)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'no-store')
  assert.equal(result.body.selectedMonth, '2027-01')
  assert.deepEqual(result.body.months, ['2026-11', '2026-12', '2027-01'])
  assert.deepEqual(result.body.schools.map((school: { schoolUid: string }) => school.schoolUid), ['alpha', 'beta'])
  assert.deepEqual(result.body.schools[0].schoolCodes, ['000003', 'alias-a'])
  for (const [idx, month] of result.body.months.entries()) {
    const monthly = await request(app, 'GET', base + '/monthly-status?month=' + month, cookie)
    assert.equal(monthly.status, 200)
    assert.deepEqual(result.body.stats[idx], { month, ...monthly.body.summary })
    for (const [schoolIndex, school] of monthly.body.schools.entries()) {
      assert.deepEqual(result.body.schools[schoolIndex].statusHistory[idx], {
        month, status: school.status, reportUid: school.reportUid,
      })
    }
  }
  assert.equal((await request(app, 'GET', base + '/' + result.body.schools[0].statusHistory[1].reportUid, cookie)).status, 200)
})

test('the bureau matrix checks archive session, scope and month range and counts an empty roster', async t => {
  const { app, makeApp, headers } = setup(t)
  const path = base + '/status-matrix?month=2026-10'
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path, await headers('school'))).status, 403)
  const admin = await headers('admin')
  assert.equal((await request(makeApp(false), 'GET', path, admin)).status, 404)
  assert.equal((await request(app, 'GET', path + '&view=current', admin)).status, 404)
  const empty = await request(app, 'GET', path, admin)
  assert.equal(empty.status, 200)
  assert.equal(empty.body.months.length, 12)
  assert.deepEqual(empty.body.schools, [])
  assert.ok(empty.body.stats.every((row: { totalSchools: number; archiveRate: number }) => row.totalSchools === 0 && row.archiveRate === 0))
  for (const suffix of ['&months=0', '&months=25', '&months=1.5', '&months=2&months=3', '&month=2026-11']) {
    assert.equal((await request(app, 'GET', path + suffix, admin)).status, 400)
  }
  assert.equal((await request(app, 'GET', base + '/status-matrix?month=0000-01&months=2', admin)).status, 400)
})

async function workbookFrom(response: Awaited<ReturnType<typeof request>>, filename: string) {
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="' + filename + '"')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.ok(Buffer.isBuffer(response.body))
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(response.body).buffer)
  return workbook
}

test('school report exports reopen as legacy-format XLSX with numeric amounts and text codes', async t => {
  const { app, db, headers } = setup(t, true)
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'xlsx-normal', month: '2026-08',
      expense_detail: { current: { rows: [{ key: 'grain', label: '食材', amount: '1,007.50' }] }, cumulative: { grain: { amount: '2015.00' } } },
      income_expense: { current: { closing: { student: '-1.25' } } },
      meal_fee: { current: { payments_vendor: '22.65' }, cumulative: { payments_vendor: '53.75' } },
      balance_sheet: [{ account_code: '000031', account_name: '虚构科目', closing_credit: '-12.34' }] },
    { ...report, sourceId: 'xlsx-form', month: '2026-07', report_source: 'form',
      income_expense: { current: { private_school: { total_income: '500.50', total_expense: '700.00', surplus: '-199.50' } } } },
  ] }, 'xls-reports')
  const cookie = await headers('operator')
  const ordinaryPage = await request(app, 'GET', base + '?month=2026-08', cookie)
  const path = base + '/' + ordinaryPage.body.reports[0].uid + '/export'
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path, await headers('school'))).status, 403)
  assert.equal((await request(app, 'GET', path + '?view=current', cookie)).status, 404)
  assert.equal((await request(app, 'GET', base + '/not-a-uid/export', cookie)).status, 404)
  const hiddenUid = db.prepare("SELECT report_uid FROM bureau_report_imports WHERE school_uid = 'two'").pluck().get()
  assert.equal((await request(app, 'GET', base + '/' + hiddenUid + '/export', cookie)).status, 404)
  const ordinary = await workbookFrom(await request(app, 'GET', path, cookie), '000001-2026-08.xlsx')
  assert.deepEqual(ordinary.worksheets.map(sheet => sheet.name), ['食堂支出明细表', '食堂收支情况表', '伙食费收支情况表', '科目余额表'])
  assert.equal(ordinary.worksheets[0].getCell('B2').value, 1007.5)
  assert.equal(ordinary.worksheets[0].getCell('F2').value, 2015)
  assert.equal(ordinary.worksheets[1].getCell('C11').value, -1.25)
  assert.equal(ordinary.worksheets[2].getCell('B5').value, 22.65)
  assert.equal(ordinary.worksheets[2].getCell('C5').value, 53.75)
  assert.equal(ordinary.worksheets[3].getCell('A2').value, '000031')
  assert.equal(ordinary.worksheets[3].getCell('H2').value, -12.34)

  const formPage = await request(app, 'GET', base + '?month=2026-07', cookie)
  const form = await workbookFrom(await request(app, 'GET', base + '/' + formPage.body.reports[0].uid + '/export', cookie), '000001-2026-07.xlsx')
  assert.deepEqual(form.worksheets.map(sheet => sheet.name), ['单独填报汇总'])
  assert.equal(form.worksheets[0].getCell('B2').value, 500.5)
  assert.equal(form.worksheets[0].getCell('B6').value, -199.5)
})

test('unreported XLSX follows the selected matrix once per mapped school and preserves readable empty headers', async t => {
  const { app, db, headers } = setup(t, true)
  for (const [uid, codes] of [['alpha', ['000003', 'alias-a']], ['beta', ['000004']]] as const) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: [], identifiers: codes.map(value => ({ scheme: 'bureau_code', value })) })
  }
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'xlsx-december', school_code: 'alias-a', month: '2026-12', received_at: '2027-01-02T08:00:00Z' },
    { ...report, sourceId: 'xlsx-february', school_code: '000004', month: '2027-02', received_at: '2027-03-02T08:00:00Z' },
    { ...report, sourceId: 'xlsx-march-one', school_code: '000003', month: '2027-03', received_at: '2027-04-02T08:00:00Z' },
    { ...report, sourceId: 'xlsx-march-two', school_code: '000004', month: '2027-03', received_at: '2027-04-02T07:00:00Z' },
  ] }, 'xls-matrix')
  const cookie = await headers('operator')
  const path = base + '/status-matrix/unreported-export?month=2027-02&months=3'
  assert.equal((await request(app, 'GET', path, await headers('school'))).status, 403)
  assert.equal((await request(app, 'GET', path + '&months=24', cookie)).status, 400)
  const book = await workbookFrom(await request(app, 'GET', path, cookie), 'unreported-schools-2027-02.xlsx')
  const sheet = book.worksheets[0]
  assert.deepEqual(sheet.getRow(1).values, [, '月份', '学校编码', '学校名称', '上报方式', '当前状态', '连续未上报月数', '联系人', '联系电话', '最近上报月份', '最近上报时间'])
  assert.equal(sheet.rowCount, 2)
  assert.equal(sheet.getCell('B2').value, '000003、alias-a')
  assert.equal(sheet.getCell('D2').text, '')
  assert.equal(sheet.getCell('E2').value, '未见归档')
  assert.equal(sheet.getCell('F2').value, 2)
  assert.equal(sheet.getCell('I2').value, '2027-03')
  assert.equal(sheet.getCell('J2').value, '2027-04-02T08:00:00Z')
  const empty = await workbookFrom(await request(app, 'GET', base + '/status-matrix/unreported-export?month=2027-03', cookie), 'unreported-schools-2027-03.xlsx')
  assert.equal(empty.worksheets[0].rowCount, 1)
  assert.equal(empty.worksheets[0].getCell('B1').value, '学校编码')
})

test('financial overview sums the selected month and mapped roster using legacy subtotals and account hierarchy', async t => {
  const { app, db, headers } = setup(t, true)
  for (const [uid, code] of [['alpha', '000003'], ['beta', '000004']]) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: [], identifiers: [{ scheme: 'bureau_code', value: code }] })
  }
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'alpha-finance', school_code: '000003',
      expense_detail: { current: { rows: [{ key: 'grain', amount: '1,000.20' }, { key: 'repair', amount: '200.30' }] },
        cumulative: { rows: [{ key: 'grain', amount: '90000' }] } },
      meal_fee: { current: { opening_balance: '10', collections: '500', payments_school: '300.01', refunds: 25, closing_balance: '184.99' } },
      income_expense: { current: { income: { student: '1200' }, expense: { student: '1100' }, closing: { teacher: '-7.25' } } },
      balance_sheet: [{ account_code: '203', closing_credit: 100 }, { account_code: '20301', closing_credit: 60 },
        { account_code: '110', closing_debit: 0 }, { account_code: '11001', closing_debit: 20 }, { account_code: '20601', closing_credit: '11.10' }] },
    { ...report, sourceId: 'beta-finance', school_code: '000004', report_source: 'form',
      expense_detail: { rows: [{ key: 'vegetable', amount: '10.54' }, { key: 'repair', amount: '-0.05' }] },
      meal_fee: { collections: 100, refunds: 5 }, income_expense: { income: { student: 100 }, closing: { student: 30 } },
      balance_sheet: [{ account_code: '20305', closing_credit: 2 }, { account_code: '11004', closing_debit: '3.25' }] },
  ] }, 'finance')
  const path = base + '/financial-overview?month=2026-10'
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path, await headers('fund'))).status, 403)
  const cookie = await headers('operator')
  const overview = await request(app, 'GET', path, cookie)
  assert.equal(overview.status, 200)
  assert.deepEqual(overview.body, {
    month: '2026-10', reportCount: 2,
    expenses: { totalExpense: 1210.99, foodExpense: 1010.74, nonFoodExpense: 200.25 },
    mealFees: { openingBalance: 10, collections: 600, paymentsSchool: 300.01, refunds: 30, closingBalance: 184.99, refundRate: 5 },
    surplus: { student: { income: 1300, expense: 1100, closing: 30 }, teacher: { income: 0, expense: 0, closing: -7.25 },
      other: { income: 0, expense: 0, closing: 0 } },
    balances: { payables: 102, receivables: 3.25, escrowBalance: 11.1 },
  })
  const empty = await request(app, 'GET', base + '/financial-overview?month=2027-01', cookie)
  assert.equal(empty.status, 200)
  assert.equal(empty.body.reportCount, 0)
  assert.equal(empty.body.mealFees.refundRate, 0)
  assert.equal((await request(app, 'GET', path + '&month=2026-11', cookie)).status, 400)
})

test('supervision computes legacy alerts and trends from available reports across years', async t => {
  const { app, db, headers } = setup(t, true)
  for (const [uid, codes] of [['alpha', ['000003', 'alias-a']], ['beta', ['000004']], ['gamma', ['000005']], ['delta', ['000006']]] as const) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: [], identifiers: codes.map(value => ({ scheme: 'bureau_code', value })) })
  }
  const months = ['2026-11', '2026-12', '2027-01']
  const rows = months.flatMap((month, index) => [
    { ...report, month, school_code: index === 1 ? 'alias-a' : '000003', sourceId: 'supervision-alpha-' + month,
      meal_fee: { current: { collections: index === 2 ? '50' : '100', refunds: index === 2 ? '7.50' : '0',
        closing_balance: index === 2 ? '-1.25' : '0' } },
      income_expense: { current: { closing: { student: index === 2 ? '-2.50' : '0' } } },
      balance_sheet: [{ account_code: '203', closing_credit: '10' }, { account_code: '20301', closing_credit: '8' },
        { account_code: '110', closing_debit: '0' }, { account_code: '11001', closing_debit: '9' }] },
    { ...report, month, school_code: '000004', sourceId: 'supervision-beta-' + month,
      meal_fee: { collections: index === 2 ? '130' : '100' },
      balance_sheet: [{ account_code: '11001', closing_debit: '3.75' }] },
  ])
  importBureauReports(db, { regionUid, rows: [...rows,
    { ...report, month: '2026-12', school_code: '000005', sourceId: 'supervision-gamma', meal_fee: { collections: 200 } },
    { ...report, month: '2026-12', school_code: '000006', sourceId: 'supervision-delta-before', meal_fee: { collections: 75 },
      expense_detail: { rows: [{ key: 'grain', amount: 'invalid-historical-expense' }] } },
    { ...report, month: '2027-01', school_code: '000006', sourceId: 'supervision-delta-current', meal_fee: {} },
    { ...report, month: '2027-01', school_code: '000002', sourceId: 'supervision-excluded', meal_fee: { closing_balance: -55 } },
  ] }, 'supervision')
  const path = base + '/supervision?month=2027-01&months=3'
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path, await headers('school'))).status, 403)
  const cookie = await headers('operator')
  const result = await request(app, 'GET', path, cookie)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.months, months)
  const matrix = await request(app, 'GET', base + '/status-matrix?month=2027-01&months=3', cookie)
  assert.deepEqual(result.body.trend, matrix.body.stats.map((entry: object, index: number) => ({ ...entry,
    collections: [200, 475, 180][index], refunds: [0, 0, 7.5][index], closingBalance: [0, 0, -1.25][index],
  })))
  const alerts: { schoolUid: string; type: string; level: string; value: number | null; reportUid: string | null }[] = result.body.alerts
  assert.deepEqual(alerts.map(alert => [alert.schoolUid, alert.type, alert.level, alert.value]).sort(), [
    ['alpha', 'collection_fluctuation', 'critical', -50], ['alpha', 'negative_meal_fee_balance', 'critical', -1.25],
    ['alpha', 'negative_student_balance', 'critical', -2.5], ['alpha', 'payable_persistence', 'attention', 10],
    ['alpha', 'refund_ratio_high', 'warning', 15], ['beta', 'collection_fluctuation', 'attention', 30],
    ['beta', 'receivable_persistence', 'attention', 3.75], ['gamma', 'missing_report', 'critical', null],
  ].sort())
  assert.equal(alerts.find(alert => alert.schoolUid === 'gamma')?.reportUid, null)
  const alphaUid = alerts.find(alert => alert.schoolUid === 'alpha')?.reportUid
  assert.ok(alphaUid)
  assert.equal((await request(app, 'GET', base + '/' + alphaUid, cookie)).status, 200)
})

test('supervision validates ranges and handles a configured view with no mapped schools', async t => {
  const { app, headers } = setup(t)
  const cookie = await headers('operator')
  const path = base + '/supervision?month=2026-10'
  const empty = await request(app, 'GET', path, cookie)
  assert.equal(empty.status, 200)
  assert.equal(empty.headers.get('cache-control'), 'no-store')
  assert.deepEqual(empty.body.months, ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'])
  assert.deepEqual(empty.body.alerts, [])
  assert.equal(empty.body.deadline, null)
  assert.equal(empty.body.risk, null)
  assert.equal(empty.body.foodExpense.rate, null)
  assert.ok(empty.body.trend.every((row: { totalSchools: number; collections: number }) => row.totalSchools === 0 && row.collections === 0))
  assert.equal((await request(app, 'GET', path + '&months=0', cookie)).status, 400)
  assert.equal((await request(app, 'GET', path + '&view=current', cookie)).status, 404)
})

test('full supervision uses registered school modes and looks up the due period outside the trend window', async t => {
  const { db, headers } = setup(t, true, 4)
  for (const [uid, code] of [['alpha', '000003'], ['beta', '000004'], ['gamma', '000005']]) {
    registerSchool(db, { uid, name: '虚构学校 ' + uid, sources: [], identifiers: [{ scheme: 'bureau_code', value: code }] })
  }
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'oversight-registered-api', school_code: '000003', month: '2026-09', report_source: 'form',
      submitted_at: '2026-10-02T00:00:00Z', expense_detail: { rows: [{ key: 'grain', label: '粮食', amount: 600 }, { key: 'service', label: '服务', amount: 400 }] },
      balance_sheet: [{ account_code: '203', account_name: '应付款', closing_credit: 90 }, { account_code: '20301', account_name: '明细', closing_credit: 30 }] },
    { ...report, sourceId: 'oversight-registered-form', school_code: '000004', month: '2026-09', report_source: 'api',
      submitted_at: '2026-10-03T00:00:00Z', expense_detail: { rows: [{ key: 'grain', label: '粮食', amount: 10 }, { key: 'repair', label: '维修', amount: 990 }] },
      meal_fee: { closing_balance: -2 }, balance_sheet: [{ account_code: '203', account_name: '应付款', closing_credit: 10 }] },
    { ...report, sourceId: 'oversight-already-reported', school_code: '000003', month: '2026-10' },
  ] }, 'oversight-config')
  let clock = Date.parse('2026-11-15T15:59:59.000Z')
  const bureauSupervision = {
    schoolReportModes: [{ schoolUid: 'alpha', mode: 'api' }, { schoolUid: 'beta', mode: 'form' }, { schoolUid: 'gamma', mode: 'api' }],
    deadline: { dayOfMonth: 15, timeZone: 'Asia/Shanghai' },
  } as const
  const options = { db, trustedOrigin, sessionTtlMs: 60000, now: () => clock, bureauArchive: true, bureauSupervision }
  const app = createPlatformApp(options)
  const cookie = await headers('operator', clock)
  const path = base + '/supervision?view=current&month=2026-09&months=2'
  const beforeDeadline = await request(app, 'GET', path, cookie)
  assert.equal(beforeDeadline.status, 200)
  assert.deepEqual(beforeDeadline.body.deadline, { requiredMonth: '2026-10', deadlineDate: '2026-11-15', daysOverdue: 0, overdueSchools: 0 })

  clock += 1000
  const result = await request(app, 'GET', path, cookie)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.deadline, { requiredMonth: '2026-10', deadlineDate: '2026-11-15', daysOverdue: 1, overdueSchools: 2 })
  assert.deepEqual(result.body.foodExpense, { rate: 60, eligibleSchools: 1, unknownModeSchools: 0 })
  assert.deepEqual(result.body.alerts.filter((alert: { type: string }) => alert.type === 'food_rate_low')
    .map((alert: { schoolUid: string; value: number }) => [alert.schoolUid, alert.value]), [['alpha', 60]])
  assert.deepEqual(result.body.alerts.filter((alert: { type: string }) => alert.type === 'overdue_report')
    .map((alert: { schoolUid: string; month: string; reportUid: string | null }) => [alert.schoolUid, alert.month, alert.reportUid]).sort(),
    [['beta', '2026-10', null], ['gamma', '2026-10', null]])
  assert.deepEqual(result.body.risk.distribution, { critical: 1, warning: 1, attention: 1, normal: 0 })
  assert.deepEqual(result.body.risk.schools.map((school: { schoolUid: string; score: number; level: string }) => [school.schoolUid, school.score, school.level]),
    [['gamma', 10, 'critical'], ['beta', 6, 'warning'], ['alpha', 3, 'attention']])
  assert.deepEqual(result.body.expenseComposition, [
    { key: 'repair', label: '维修', amount: 990, share: 49.5 },
    { key: 'grain', label: '粮食', amount: 610, share: 30.5 },
    { key: 'service', label: '服务', amount: 400, share: 20 },
  ])
  assert.deepEqual(result.body.balanceRanking, [
    { accountCode: '203', accountName: '应付款', amount: 100 }, { accountCode: '20301', accountName: '明细', amount: 30 },
  ])
  assert.deepEqual(result.body.recentSubmissions.map((item: { schoolUid: string }) => item.schoolUid), ['beta', 'alpha'])

  const partial = createPlatformApp({ ...options, bureauSupervision: { ...bureauSupervision, schoolReportModes: bureauSupervision.schoolReportModes.slice(0, 1) } })
  const incomplete = await request(partial, 'GET', path, cookie)
  assert.equal(incomplete.status, 200)
  assert.equal(incomplete.body.foodExpense.rate, null)
  assert.equal(incomplete.body.foodExpense.unknownModeSchools, 2)
  assert.equal(incomplete.body.risk, null)
  const list = await workbookFrom(await request(app, 'GET', base + '/status-matrix/unreported-export?view=current&month=2026-10&months=2', cookie), 'unreported-schools-2026-10.xlsx')
  const sheet = list.worksheets[0]
  assert.equal(sheet.getCell('D2').value, '单独填报')
  assert.equal(sheet.getCell('D3').value, '软件上报')
})

test('the current view uses latest desktop content and archive fallback consistently across list, detail and statistics', async t => {
  const { app, db, headers } = setup(t, true, 4)
  db.prepare("UPDATE org_schools SET status = 'active' WHERE school_uid = 'one'").run()
  registerSchool(db, { uid: 'new-report-school', name: '虚构首次上报学校', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000003' }] })
  const key = 'fictional-current-view-test'
  const secondKey = 'fictional-current-second-school'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const writerApp = createPlatformApp({ db, trustedOrigin, sessionTtlMs: 60000, bureauArchive: true,
    bureauDesktopReportBindings: [
      { schoolUid: 'one', schoolCode: '000001', keyDigest: digest(key), reportMode: 'api' },
      { schoolUid: 'new-report-school', schoolCode: '000003', keyDigest: digest(secondKey), reportMode: 'api' },
    ],
  })
  const cookie = await headers('operator')
  const archiveBefore = await request(app, 'GET', base + '?month=2026-10', cookie)
  assert.equal(archiveBefore.body.currentReportsAvailable, true)
  const originalUid = archiveBefore.body.reports[0].uid
  assert.equal(archiveBefore.body.reports[0].periodStatus, 'closed')
  for (const period_status of ['closed', 'open']) {
    const sent = await request(writerApp, 'POST', '/api/school-report', {
      'Content-Type': 'application/json', 'X-API-Key': key,
    }, JSON.stringify({ ...report, period_status, expense_detail: { amount: '003.75' },
      meal_fee: { current: { payments_vendor: '3.75', closing_balance: period_status === 'open' ? '-2.10' : '2.10' } } }))
    assert.equal(sent.status, 200)
  }
  const newSchoolSent = await request(writerApp, 'POST', '/api/school-report', {
    'Content-Type': 'application/json', 'X-API-Key': secondKey,
  }, JSON.stringify({ ...report, school_code: '000003', period_status: 'open' }))
  assert.equal(newSchoolSent.status, 200)
  const current = await request(app, 'GET', base + '?view=current&month=2026-10', cookie)
  assert.equal(current.status, 200)
  assert.equal(current.body.reports.length, 2)
  const latest = current.body.reports.find((item: { schoolCode: string }) => item.schoolCode === '000001')
  assert.equal(latest.revision, 2)
  assert.equal(latest.periodStatus, 'open')
  assert.notEqual(latest.uid, originalUid)
  const detail = await request(app, 'GET', base + '/' + latest.uid + '?view=current', cookie)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.original.expense_detail.amount, '003.75')
  assert.equal(detail.body.original.received_at, detail.body.receivedAt)
  const historic = await request(app, 'GET', base + '/' + originalUid, cookie)
  assert.equal(historic.body.original.period_status, 'closed')
  assert.equal((await request(app, 'GET', base + '/' + originalUid + '?view=current', cookie)).status, 404)
  const latestBook = await workbookFrom(await request(app, 'GET', base + '/' + latest.uid + '/export?view=current', cookie), '000001-2026-10.xlsx')
  assert.equal(latestBook.worksheets[2].getCell('B5').value, 3.75)
  assert.equal((await request(app, 'GET', base + '/' + originalUid + '/export?view=current', cookie)).status, 404)
  const previous = await request(app, 'GET', base + '?view=current&month=2026-09', cookie)
  assert.equal(previous.body.reports[0].source, 'form')
  assert.equal(previous.body.reports[0].revision, undefined)
  const status = await request(app, 'GET', base + '/monthly-status?view=current&month=2026-10', cookie)
  assert.equal(status.status, 200)
  assert.equal(status.body.summary.totalSchools, 2)
  assert.equal(status.body.summary.archivedSchools, 2)
  assert.equal(status.body.summary.closedSchools, 0)
  assert.equal(status.body.schools[0].reportUid, latest.uid)
  const originalStatus = await request(app, 'GET', base + '/monthly-status?month=2026-10', cookie)
  assert.equal(originalStatus.body.summary.archivedSchools, 1)
  assert.equal(originalStatus.body.summary.closedSchools, 1)
  assert.equal((await request(app, 'GET', base + '?view=current', await headers('platform'))).status, 403)

  const desktopBeforeImport = await request(writerApp, 'POST', '/api/school-report', {
    'Content-Type': 'application/json', 'X-API-Key': secondKey,
  }, JSON.stringify({ ...report, school_code: '000003', month: '2026-09', period_status: 'open' }))
  assert.equal(desktopBeforeImport.status, 200)
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'form-after-desktop', school_code: '000003', month: '2026-09', report_source: 'form' },
  ] }, 'coexistence-fixture')
  const protectedForm = await request(app, 'GET', base + '?view=current&month=2026-09', cookie)
  assert.equal(protectedForm.body.reports.length, 2)
  assert.ok(protectedForm.body.reports.every((item: { source: string }) => item.source === 'form'))
  const protectedStatus = await request(app, 'GET', base + '/monthly-status?view=current&month=2026-09', cookie)
  assert.equal(protectedStatus.body.summary.closedSchools, 2)
  const matrix = await request(app, 'GET', base + '/status-matrix?view=current&month=2026-10&months=2', cookie)
  assert.equal(matrix.status, 200)
  assert.deepEqual(matrix.body.stats, [{ month: '2026-09', ...protectedStatus.body.summary }, { month: '2026-10', ...status.body.summary }])
  assert.equal(matrix.body.schools[0].statusHistory[1].reportUid, latest.uid)
  const currentFinances = await request(app, 'GET', base + '/financial-overview?view=current&month=2026-10', cookie)
  const originalFinances = await request(app, 'GET', base + '/financial-overview?month=2026-10', cookie)
  assert.equal(currentFinances.status, 200)
  assert.equal(originalFinances.status, 200)
  assert.equal(currentFinances.body.reportCount, 2)
  assert.equal(originalFinances.body.reportCount, 1)
  const oversight = await request(app, 'GET', base + '/supervision?view=current&month=2026-10&months=2', cookie)
  assert.equal(oversight.status, 200)
  assert.equal(oversight.body.trend[1].archivedSchools, 2)
  assert.deepEqual(oversight.body.alerts.map((alert: { type: string; reportUid: string; value: number }) => [alert.type, alert.reportUid, alert.value]),
    [['negative_meal_fee_balance', latest.uid, -2.1]])
  const archivedOversight = await request(app, 'GET', base + '/supervision?month=2026-10&months=2', cookie)
  assert.equal(archivedOversight.status, 200)
  assert.equal(archivedOversight.body.trend[1].archivedSchools, 1)
  assert.deepEqual(archivedOversight.body.alerts.map((alert: { type: string }) => alert.type), ['missing_report'])
})

test('current view is unavailable before migration 004 and rejects invalid view values', async t => {
  const { app, headers } = setup(t)
  const cookie = await headers('operator')
  const archive = await request(app, 'GET', base, cookie)
  assert.equal(archive.body.currentReportsAvailable, undefined)
  assert.equal((await request(app, 'GET', base + '?view=current', cookie)).status, 404)
  assert.equal((await request(app, 'GET', base + '?view=other', cookie)).status, 400)
  assert.equal((await request(app, 'GET', base + '/monthly-status?month=2026-10&view=current', cookie)).status, 404)
  assert.equal((await request(app, 'GET', base + '?view=current&view=archive', cookie)).status, 400)
})

test('P1-16: non-numeric amount placeholder in a report does not crash financial-overview or supervision', async t => {
  const { app, db, headers } = setup(t, true)
  registerSchool(db, { uid: 'odd', name: '虚构占位符学校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000009' }] })
  importBureauReports(db, { regionUid, rows: [{
    ...report,
    sourceId: 'placeholder-1',
    school_code: '000009',
    expense_detail: { rows: [{ key: 'grain', amount: '--' }, { key: 'repair', amount: '12.50' }] },
  }] }, 'placeholder-fixture')
  const cookie = await headers('operator')
  const fin = await request(app, 'GET', base + '/financial-overview?month=2026-10', cookie)
  assert.equal(fin.status, 200)
  assert.equal(fin.body.expenses.foodExpense, 0)
  assert.equal(fin.body.expenses.totalExpense, 12.5)
  const sup = await request(app, 'GET', base + '/supervision?month=2026-10&months=1', cookie)
  assert.equal(sup.status, 200)
})

test('P3-7: unreported XLSX populates contact_name and contact_phone from bureau_school_registry', async t => {
  const { app, db, headers } = setup(t, true, 6)
  registerSchool(db, { uid: 'alpha', name: '虚构未报校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '000011' }] })
  db.prepare(`INSERT INTO bureau_school_registry (school_uid, report_mode, contact_name, contact_phone, status, key_digest, registered_at)
    VALUES ('alpha', 'api', '虚构联系人', '13800138000', 'active', ?, 1)`).run('c'.repeat(64))
  const cookie = await headers('operator')
  const book = await workbookFrom(await request(app, 'GET', base + '/status-matrix/unreported-export?month=2027-02&months=1', cookie), 'unreported-schools-2027-02.xlsx')
  const sheet = book.worksheets[0]
  const rowIndex = [2, 3].find(r => sheet.getCell(`B${r}`).value === '000011')
  assert.ok(rowIndex, 'alpha row present in unreported XLSX')
  assert.equal(sheet.getCell(`G${rowIndex}`).value, '虚构联系人')
  assert.equal(sheet.getCell(`H${rowIndex}`).value, '13800138000')
})
