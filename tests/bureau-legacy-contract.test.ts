import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import express, { type RequestHandler } from 'express'
import ts from 'typescript'
import ExcelJS from 'exceljs'
import { archiveStatus, summarizeMonthlyStatus } from '../src/server/bureau/monthly-status.js'
import { summarizeBureauFinances } from '../src/server/bureau/financial-overview.js'
import { previewBureauReports } from '../src/server/bureau/report-import-preview.js'
import { buildSchoolReportXlsx } from '../src/server/bureau/report-xlsx.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const deployedProject = process.env.PLATFORM_BUREAU_DEPLOYED
const maintainedProject = process.env.PLATFORM_BUREAU_MAINTAINED
if (!deployedProject || !maintainedProject) {
  throw new Error('Set PLATFORM_BUREAU_DEPLOYED and PLATFORM_BUREAU_MAINTAINED to the two bureau-server directories')
}
const maintainedRequire = createRequire(resolve(maintainedProject, 'package.json'))
const schoolCode = '000071'
const anotherSchoolCode = '000072'
const apiKey = 'fictional-bureau-contract-key'
const schoolName = '虚构报表学校'
const receivedAt = '2026-11-15T00:00:00.000Z'
const reportPath = '/api/school-report'
const publicFormPath = '/api/public-form/' + schoolCode + '/2026-10'
const json = { 'Content-Type': 'application/json' }
const authorized = { ...json, 'X-API-Key': apiKey }
const publicSchoolPath = '/api/public-form/school/' + schoolCode
const collectPath = '/api/collect/' + schoolCode + '/2026-10'
const payload = {
  school_code: schoolCode, school_name: '请求中的虚构学校名称', month: '2026-10',
  expense_detail: { current: { rows: [] } }, income_expense: [], meal_fee: {}, balance_sheet: [],
  submitted_at: '2026-11-14T00:00:00.000Z',
}
const split = { student: 0, teacher: 0, other: 0 }
const legacyForm = {
  expense_detail: { current: { rows: [{ key: 'fuel', label: '燃料', amount: 18.75 }] } },
  income_expense: { current: { income: split, expense: { ...split, other: 18.75 }, closing: { ...split, other: -18.75 } } },
  meal_fee: { current: { opening_balance: 0, collections: 0, payments_school: 0, refunds: 0, closing_balance: 0 } },
  balance_sheet: [{ account_code: '0010', account_name: '虚构科目', closing_debit: 18.75, closing_credit: 0 }],
}
const simplified = { simplified_report: { total_income: 100, personnel_expense: 30, operating_expense: 40 } }

type TestRow = Record<string, unknown>
type Query = { where: TestRow; attributes?: string[] }
function matches(row: TestRow | null, { where }: Query): row is TestRow {
  return row !== null && Object.entries(where).every(([field, value]) =>
    Array.isArray(value) ? value.includes(row[field]) : row[field] === value)
}

function fixture(project: string, mode: 'api' | 'form', initialReport: TestRow | null = null, status: 'active' | 'disabled' = 'active') {
  let report = initialReport
  const writes: TestRow[] = []
  const school: TestRow = { school_code: schoolCode, school_name: schoolName, api_key: apiKey, status, report_mode: mode }
  function reportRecord(row: TestRow) {
    return {
      ...row,
      toJSON: () => report,
      async update(next: TestRow) {
        report = { ...report, ...next }
        writes.push(next)
      },
      async destroy() { report = null },
    }
  }
  const models = {
    SchoolRegistry: {
      async findOne(query: Query) { return matches(school, query) ? school : null },
      async findAll(query: Query) {
        if (!matches(school, query)) return []
        const row = query.attributes ? Object.fromEntries(query.attributes.map(key => [key, school[key]])) : school
        return [{ toJSON: () => row }]
      },
    },
    SchoolReport: {
      async findOne(query: Query) { return matches(report, query) ? reportRecord(report) : null },
      async create(next: TestRow) {
        report = { ...next, received_at: receivedAt }
        writes.push(next)
        return reportRecord(report)
      },
    },
  }
  const adminGuard: RequestHandler = (_request, response) => {
    response.status(401).json({ error: 'fixture_admin_session_required' })
  }
  const builtins: Record<string, unknown> = {
    express, crypto: require('node:crypto'), zod: maintainedRequire('zod'),
  }
  const relativeImports = new Set([
    'routes/school-report.js', 'routes/public-form.js', 'routes/collect.js', 'routes/dashboard-helpers.js', 'middleware/api-key.js',
    'utils/async-handler.js', 'utils/months.js', 'utils/report-source.js', 'utils/private-school-report.js',
  ].map(file => join(project, 'dist/server', file)))
  const modules = new Map<string, { exports: Record<string, unknown> }>()

  function load(file: string): Record<string, unknown> {
    if (!relativeImports.has(file)) throw new Error('Unexpected module in legacy fixture: ' + file)
    const cached = modules.get(file)
    if (cached) return cached.exports
    const state = { exports: {} }
    modules.set(file, state)
    const javascript = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    const dependency = (name: string): unknown => {
      if (Object.hasOwn(builtins, name)) return builtins[name]
      if (name === '../models/index.js') return models
      if (name === '../middleware/auth.js') return { authMiddleware: adminGuard, adminMiddleware: adminGuard }
      return load(resolve(dirname(file), name))
    }
    const evaluate = new Function('module', 'exports', 'require', javascript)
    evaluate(state, state.exports, dependency)
    return state.exports
  }
  function mount(app: ReturnType<typeof express>, url: string, file: string) {
    const router = load(join(project, 'dist/server', file)).default
    if (typeof router !== 'function') throw new Error('Missing legacy router: ' + file)
    const handler: RequestHandler = (req, res, next) => { router(req, res, next) }
    app.use(url, handler)
  }

  const app = express()
  app.use(express.json())
  mount(app, reportPath, 'routes/school-report.js')
  mount(app, '/api/public-form', 'routes/public-form.js')
  // The original app-level session gates are outside the mounted route in this fixture.
  mount(app, '/api/collect', 'routes/collect.js')
  return { app, writes, load: (file: string) => load(join(project, 'dist/server', file)) }
}

const deployed = resolve(deployedProject)
const maintained = resolve(maintainedProject)
for (const [name, project] of [['0.1.0', deployed], ['1.1.1', maintained]]) {
  test(name + ' desktop reports retain the path, API Key binding, response fields and leading zeros', async () => {
    const { app, writes } = fixture(project, 'api')
    const send = (headers: Record<string, string>, body = payload) =>
      request(app, 'POST', reportPath, headers, JSON.stringify(body))
    assert.equal((await send(json)).status, 401)
    assert.equal((await send({ ...json, 'X-API-Key': 'fictional-invalid-key' })).status, 401)
    assert.equal((await send(authorized, { ...payload, school_code: anotherSchoolCode })).status, 403)
    assert.equal((await send(authorized, { ...payload, month: 'invalid-month' })).status, 400)
    assert.equal(writes.length, 0)
    const accepted = await send(authorized)
    assert.equal(accepted.status, 200)
    assert.deepEqual(accepted.body, { success: true, received_at: receivedAt })
    assert.equal(writes[0].school_code, schoolCode)
    assert.equal(writes[0].school_name, schoolName)
    assert.equal(writes[0].period_status, 'open')
  })
}

test('legacy and maintained desktop routes differ on calendar months and form overwrite protection', async () => {
  const formReport = { ...payload, report_source: 'form', received_at: receivedAt }
  const old = fixture(deployed, 'api', formReport)
  const current = fixture(maintained, 'api', formReport)
  const submit = (target: typeof old, month: string) =>
    request(target.app, 'POST', reportPath, authorized, JSON.stringify({ ...payload, month }))
  assert.equal((await submit(old, '2026-10')).status, 200)
  assert.equal((await submit(current, '2026-10')).status, 409)
  assert.equal((await submit(old, '2026-13')).status, 200)
  assert.equal((await submit(current, '2026-13')).status, 400)
  assert.equal(old.writes.length, 2)
  assert.equal(current.writes.length, 0)
})

test('public form reads and writes differ in authentication and payload between the two baselines', async () => {
  const old = fixture(deployed, 'form')
  const current = fixture(maintained, 'form')
  assert.equal((await request(old.app, 'GET', publicFormPath)).status, 200)
  assert.equal((await request(current.app, 'GET', publicFormPath)).status, 401)
  assert.equal((await request(current.app, 'GET', publicFormPath, authorized)).status, 200)
  assert.equal((await request(current.app, 'GET', publicFormPath.replace(schoolCode, anotherSchoolCode), authorized)).status, 403)

  const submit = (target: typeof old, headers: Record<string, string>, body: object) =>
    request(target.app, 'PUT', publicFormPath, headers, JSON.stringify(body))
  assert.equal((await submit(old, json, legacyForm)).status, 200)
  assert.equal((await submit(current, json, simplified)).status, 401)
  assert.equal((await submit(current, authorized, legacyForm)).status, 400)
  assert.equal((await submit(current, authorized, simplified)).status, 200)
  assert.equal(current.writes[0].report_source, 'form')
  assert.equal(current.writes[0].period_status, 'closed')
})

test('both public forms look up a single enabled form school, and only the deployed build lists form schools', async () => {
  const old = fixture(deployed, 'form')
  const current = fixture(maintained, 'form')
  const metadata = { school_code: schoolCode, school_name: schoolName }
  const list = await request(old.app, 'GET', '/api/public-form/schools')
  assert.equal(list.status, 200)
  assert.deepEqual(list.body, [metadata])
  const oldSchool = await request(old.app, 'GET', publicSchoolPath)
  assert.equal(oldSchool.status, 200)
  assert.deepEqual(oldSchool.body, metadata)
  const currentSchool = await request(current.app, 'GET', publicSchoolPath)
  assert.equal(currentSchool.status, 200)
  assert.deepEqual(currentSchool.body, { ...metadata, collection_type: 'simplified_report' })
  assert.equal((await request(current.app, 'GET', '/api/public-form/schools')).status, 404)
  assert.equal((await request(fixture(maintained, 'api').app, 'GET', publicSchoolPath)).status, 404)
})

test('public forms differ on whether the same school and month can overwrite a software submission', async t => {
  const unmarkedReport = { ...payload, received_at: receivedAt }
  const old = fixture(deployed, 'form', unmarkedReport)
  const current = fixture(maintained, 'form', { ...unmarkedReport, report_source: 'api' })
  assert.equal((await request(old.app, 'GET', publicFormPath)).status, 200)
  assert.equal((await request(old.app, 'PUT', publicFormPath, json, JSON.stringify(legacyForm))).status, 200)
  assert.equal(old.writes.length, 1)
  const reread = await request(old.app, 'GET', publicFormPath)
  assert.equal(reread.body.data.received_at, receivedAt)
  for (const key of ['expense_detail', 'income_expense', 'meal_fee', 'balance_sheet'] as const) {
    assert.deepEqual(reread.body.data[key], legacyForm[key])
  }
  const db = openPlatformDatabase(':memory:', 1)
  t.after(() => db.close())
  const regionUid = 'fictional-form-region'
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(db, { uid: 'fictional-form-school', name: schoolName, sources: [], identifiers: [{ scheme: 'bureau_code', value: schoolCode }] })
  const preview = previewBureauReports(db, { regionUid, rows: [{ ...reread.body.data, sourceId: 'legacy-public-form' }] })
  assert.deepEqual(preview.summary, { inputRows: 1, ready: 0, needsReview: 1 })
  assert.equal(preview.records[0].reportSource, null)
  assert.deepEqual(preview.records[0].issues, ['unknown-report-source'])

  assert.equal((await request(current.app, 'GET', publicFormPath, authorized)).status, 409)
  assert.equal((await request(current.app, 'PUT', publicFormPath, authorized, JSON.stringify(simplified))).status, 409)
  assert.equal(current.writes.length, 0)
})

test('regulator forms differ on reading, overwriting and deleting a software submission on the same month', async () => {
  const old = fixture(deployed, 'form', { ...payload, received_at: receivedAt })
  const current = fixture(maintained, 'form', { ...payload, received_at: receivedAt, report_source: 'api' })
  const read = await request(old.app, 'GET', collectPath)
  assert.equal(read.status, 200)
  assert.equal(read.body.exists, true)
  const written = await request(old.app, 'PUT', collectPath, json, JSON.stringify(legacyForm))
  assert.equal(written.status, 200)
  assert.equal(written.body.success, true)
  assert.equal(old.writes.length, 1)
  assert.equal((await request(old.app, 'DELETE', collectPath)).status, 200)
  assert.deepEqual((await request(old.app, 'GET', collectPath)).body, { exists: false, data: null })

  assert.equal((await request(current.app, 'GET', collectPath)).status, 409)
  assert.equal((await request(current.app, 'PUT', collectPath, json, JSON.stringify(simplified))).status, 409)
  assert.equal((await request(current.app, 'DELETE', collectPath)).status, 409)
  assert.equal(current.writes.length, 0)
  assert.equal((await request(current.app, 'GET', collectPath)).status, 409)
})

test('the deployed regulator can edit a disabled form school while the maintained form routes deny access', async () => {
  const old = fixture(deployed, 'form', null, 'disabled')
  const current = fixture(maintained, 'form', null, 'disabled')
  assert.equal((await request(old.app, 'GET', publicSchoolPath)).status, 404)
  assert.equal((await request(current.app, 'GET', publicSchoolPath)).status, 404)
  assert.equal((await request(old.app, 'PUT', collectPath, json, JSON.stringify(legacyForm))).status, 200)
  assert.equal((await request(old.app, 'GET', collectPath)).body.exists, true)
  assert.equal((await request(current.app, 'GET', collectPath)).status, 404)
  assert.equal((await request(current.app, 'PUT', collectPath, json, JSON.stringify(simplified))).status, 404)
  assert.equal(current.writes.length, 0)
})

test('a maintained form accepts the private_school alias and its signed surplus survives the platform workbook', async () => {
  const { app, writes } = fixture(maintained, 'form')
  const form = { private_school: { total_income: 100.125, personnel_expense: 66.446, operating_expense: 45.11 } }
  assert.equal((await request(app, 'PUT', publicFormPath, authorized, JSON.stringify(form))).status, 200)
  const read = await request(app, 'GET', publicFormPath, authorized)
  assert.equal(read.status, 200)
  assert.equal(read.body.data.school_code, schoolCode)
  assert.equal(read.body.data.report_source, 'form')
  assert.equal(read.body.data.period_status, 'closed')
  assert.deepEqual(read.body.data.income_expense.current.simplified_report, {
    total_income: 100.13, personnel_expense: 66.45, operating_expense: 45.11, total_expense: 111.56, surplus: -11.43,
  })
  assert.equal(summarizeBureauFinances([read.body.data]).surplus.other.closing, -11.43)

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(await buildSchoolReportXlsx(read.body.data)).buffer)
  const sheet = workbook.getWorksheet('单独填报汇总')
  assert.ok(sheet)
  assert.equal(sheet.getCell('B5').value, 111.56)
  assert.equal(sheet.getCell('B6').value, -11.43)

  const invalid = { simplified_report: { ...form.private_school, operating_expense: -0.01 } }
  assert.equal((await request(app, 'PUT', publicFormPath, authorized, JSON.stringify(invalid))).status, 400)
  assert.equal(writes.length, 1)
})

test('legacy self-registration and the maintained admin guard must be decided before switching', async () => {
  const old = fixture(deployed, 'api')
  const current = fixture(maintained, 'api')
  const body = JSON.stringify({ school_code: schoolCode, school_name: schoolName })
  const oldResult = await request(old.app, 'POST', reportPath + '/register', json, body)
  assert.equal(oldResult.status, 200)
  assert.equal(oldResult.body.api_key === apiKey, true)
  assert.equal((await request(current.app, 'POST', reportPath + '/register', json, body)).status, 401)
})

test('maintained dashboard balances avoid summing parent and child accounts twice', () => {
  const { load } = fixture(maintained, 'api')
  const { getBalanceAmountByPrefixes } = load('routes/dashboard-helpers.js')
  if (typeof getBalanceAmountByPrefixes !== 'function') throw new Error('Dashboard balance helper not available')
  const lines = [
    { account_code: '203', closing_credit: 100 },
    { account_code: '20301', closing_credit: 60 },
    { account_code: '20302', closing_credit: 40 },
    { account_code: '110', closing_debit: 0 },
    { account_code: '11001', closing_debit: 20 },
  ]
  assert.equal(getBalanceAmountByPrefixes({ balance_sheet: lines }, ['203']), 100)
  assert.equal(getBalanceAmountByPrefixes({ balance_sheet: lines.slice(1) }, ['203']), 100)
  assert.equal(getBalanceAmountByPrefixes({ balance_sheet: lines }, ['110']), 0)
})

test('monthly status matches the legacy status classification and percentage rounding on the same roster', () => {
  const { load } = fixture(maintained, 'api')
  const { getStatusFromReport, safeRatio } = load('routes/dashboard-helpers.js')
  if (typeof getStatusFromReport !== 'function' || typeof safeRatio !== 'function') {
    throw new Error('Dashboard status helpers not available')
  }
  const periods = [' CLoSeD\u00a0', 'open', '', null]
  const original = [null, ...periods.map(period_status => ({ period_status }))]
  const statuses = original.map(report => archiveStatus(report ? { periodStatus: report.period_status } : null))
  const expected = original.map(report => getStatusFromReport(report).status)
  assert.deepEqual(statuses, expected)
  const monthly = summarizeMonthlyStatus(statuses)
  const archived = expected.filter(status => status !== 'none').length
  const closed = expected.filter(status => status === 'closed').length
  assert.equal(monthly.archiveRate, safeRatio(archived, expected.length))
  assert.equal(monthly.closeRate, safeRatio(closed, expected.length))
  assert.equal(summarizeMonthlyStatus(['closed', 'submitted', 'none']).archiveRate, safeRatio(2, 3))
  assert.equal(summarizeMonthlyStatus([]).archiveRate, safeRatio(0, 0))
})

test('financial overview matches the maintained helpers for current-period food, meal fees, surplus and balance prefixes', () => {
  const { load } = fixture(maintained, 'api')
  const { getExpenseMetrics, getMealFeeMetrics, getIncomeExpenseMetrics, getBalanceAmountByPrefixes, safeRatio } = load('routes/dashboard-helpers.js')
  if (typeof getExpenseMetrics !== 'function' || typeof getMealFeeMetrics !== 'function' ||
      typeof getIncomeExpenseMetrics !== 'function' || typeof getBalanceAmountByPrefixes !== 'function' ||
      typeof safeRatio !== 'function') throw new Error('Dashboard financial helpers not available')
  const sample = {
    expense_detail: { current: { rows: [{ key: 'oil', amount: '1,030.21' }, { key: 'fuel', amount: '48.45' }] },
      cumulative: { rows: [{ key: 'oil', amount: 9100 }] } },
    income_expense: { income: { student: '200.35', teacher: 20 }, expense: { teacher: '28.50' }, closing: { teacher: '-8.50' } },
    meal_fee: { current: { opening_balance: 7, collections: '108.10', payments_school: 90, refunds: '5.75', closing_balance: '19.35' } },
    balance_sheet: [{ account_code: '203', closing_credit: '10.02' }, { account_code: '20301', closing_credit: '9.98' },
      { account_code: '110', closing_debit: 0 }, { account_code: '11001', closing_debit: 8 }, { account_code: '20601', closing_credit: '50.75' }],
  }
  const result = summarizeBureauFinances([sample])
  const { foodExpenseRate: _rate, ...expenses } = getExpenseMetrics(sample)
  const fees = getMealFeeMetrics(sample)
  assert.deepEqual(result.expenses, expenses)
  assert.deepEqual(result.mealFees, { ...fees, refundRate: safeRatio(fees.refunds, fees.collections) })
  assert.deepEqual(result.surplus, getIncomeExpenseMetrics(sample))
  assert.deepEqual(result.balances, {
    payables: getBalanceAmountByPrefixes(sample, ['203']), receivables: getBalanceAmountByPrefixes(sample, ['110']),
    escrowBalance: getBalanceAmountByPrefixes(sample, ['206']),
  })
})
