import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { createAssessments } from '../src/server/people/assessments.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createProfileRecords } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createHrSelfService } from '../src/server/people/self-service.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { annualReportColumns } from '../src/shared/payroll.js'
import { request } from './support/http-fixture.js'

const origin = 'https://payroll-ledger-fixture.invalid'
const regionUid = 'payroll-fixture'
const day = 86_400_000
const now2026 = Date.parse('2026-11-20T00:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

// Fictional valid 18-digit ID numbers with valid GB 11643-1999 check digits (synthetic test data only).
const idA = '110101198501010017' // 专技七级 (已聘未兑资: 工资仍发专技八级), 在职, 工龄15
const idB = '110101199002020020' // 专技十级 (2023-09 聘 -> 2026年满3年应提醒), 在职
const idC = '11010119880303003X' // 专技十级 (2023-09 聘, 但 2024年考核不合格 -> 顺延至2027年, 2026不提醒)
const idD = '110101199504040048' // 专技十一级 (2020-09 聘 -> 初级到中级跨大类不提醒)
const idE = '110101196005050053' // 已退休 (但工资表仍在发 -> 高风险提醒; 且工龄不跨年递增)
const idF = '110101199206060067' // 工勤岗 (不提醒晋小档)

async function setup(t: TestContext, clock = () => now2026) {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构实验中学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880001' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'users', id: 'fin1' },
        loginName: 'fin1', displayName: '虚构财务', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }],
      },
      {
        source: { system: 'fixture', table: 'users', id: 'hr1' },
        loginName: 'hr1', displayName: '虚构人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'users', id: 'bureau1' },
        loginName: 'bureau1', displayName: '虚构教育局', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'region', role: 'bureau_admin' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'pA' }, schoolSource: schoolSrc('1'), name: '虚构甲', identity: idA },
      { source: { system: 'fixture', table: 'p', id: 'pB' }, schoolSource: schoolSrc('1'), name: '虚构乙', identity: idB },
      { source: { system: 'fixture', table: 'p', id: 'pC' }, schoolSource: schoolSrc('1'), name: '虚构丙', identity: idC },
      { source: { system: 'fixture', table: 'p', id: 'pD' }, schoolSource: schoolSrc('1'), name: '虚构丁', identity: idD },
      { source: { system: 'fixture', table: 'p', id: 'pE' }, schoolSource: schoolSrc('1'), name: '虚构戊', identity: idE },
      { source: { system: 'fixture', table: 'p', id: 'pF' }, schoolSource: schoolSrc('1'), name: '虚构己', identity: idF },
    ],
  }, keys, now2026, 'fixture')

  const uidOf = (name: string) =>
    db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)!.person_uid
  const records = createProfileRecords(db, { keys })
  const actor = { accountUid: null, name: '初始化' }

  const seedPerson = (name: string, id: string, opts: {
    workingYears: string; schoolingYears?: string; status?: string; postCategory?: string
    postLevel?: string; appointedSince?: string; salaryGrade?: string; ethnicity?: string
  }) => {
    const personUid = uidOf(name)
    records.write('s1', actor, {
      personUid, kind: 'basic', baseRevision: 0, status: 'confirmed', datePrecision: 'unknown',
      validFrom: null, validTo: null, basis: '初始化',
      values: {
        姓名: name, 身份证号码: id, 民族: opts.ethnicity ?? '汉族', 参加工作时间: '2010-09-01',
        工作年限: opts.workingYears, 工作年限核定年份: '2026', 应计学龄: opts.schoolingYears ?? '4',
      },
    }, null, now2026)
    records.write('s1', actor, {
      personUid, kind: 'employment', baseRevision: 0, status: 'confirmed', datePrecision: 'day',
      validFrom: opts.status === '退休' ? '2025-06-01' : '2020-09-01', validTo: null, basis: '初始化',
      values: {
        编制单位: '虚构实验中学', 实际工作单位: '虚构实验中学', 是否在编: '是',
        人员状态: opts.status ?? '在职', 是否在岗: opts.status === '退休' ? '否' : '是',
        岗位类别: opts.postCategory ?? '教学岗', 核实状态: '已核实',
      },
    }, null, now2026)
    if (opts.postLevel) {
      records.write('s1', actor, {
        personUid, kind: 'appointment', baseRevision: 0, status: 'confirmed', datePrecision: 'day',
        validFrom: opts.appointedSince ?? '2023-09-01', validTo: null, basis: '初始化',
        values: {
          职务类别: opts.postCategory === '工勤岗' ? '工勤技能' : '专业技术',
          岗位职务: '教师', 岗位等级: opts.postLevel, 岗位等级聘用时间: opts.appointedSince ?? '2023-09-01',
          薪级: opts.salaryGrade ?? '20级', 是否兼任: '否', 依据: '初始化',
        },
      }, null, now2026)
    }
    return personUid
  }

  seedPerson('虚构甲', idA, { workingYears: '15', postLevel: '专技七级', appointedSince: '2025-03-01', salaryGrade: '25级', ethnicity: '回族' })
  seedPerson('虚构乙', idB, { workingYears: '10', postLevel: '专技十级', appointedSince: '2023-09-01', salaryGrade: '18级' })
  const uidC = seedPerson('虚构丙', idC, { workingYears: '10', postLevel: '专技十级', appointedSince: '2023-09-01', salaryGrade: '18级' })
  seedPerson('虚构丁', idD, { workingYears: '8', postLevel: '专技十一级', appointedSince: '2020-09-01', salaryGrade: '15级' })
  seedPerson('虚构戊', idE, { workingYears: '35', status: '退休', postLevel: '专技五级', appointedSince: '2018-09-01', salaryGrade: '40级' })
  seedPerson('虚构己', idF, { workingYears: '12', postCategory: '工勤岗', postLevel: '专技十级', appointedSince: '2020-09-01' })

  const hrUid = db.prepare<[], string>("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get()!
  // 虚构丙 2024 年度考核不合格 -> 2026 年顺延不提醒
  createAssessments(db, clock).save('s1', { accountUid: hrUid, name: '虚构人事' }, 2024, [{ personUid: uidC, grade: '不合格' }])

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: clock, hr: true, identityKeys: keys })
  const headersFor = async (loginName: string) => {
    const s = await startSession(db, loginName, password, clock(), day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token, Origin: origin, 'Content-Type': 'application/json' }
  }
  const slug = createHrSelfService(db, { now: clock, keys }).getSettings('s1').slug
  return {
    db, app, keys, slug,
    finHeaders: await headersFor('fin1'),
    hrHeaders: await headersFor('hr1'),
    bureauHeaders: await headersFor('bureau1'),
  }
}

function buildSamplePayrollCsv(unitCode = '880001') {
  const header = '单位编码,单位名称,工资类别编码,工资类别名称,业务年度,月份,姓名,证件号码,工资批次编码,工资批次名称,内设部门,部门内序号,岗位工资,薪级工资,岗位津贴,生活补贴,绩效工资,工作性津贴,教（工）龄补贴,特岗性津补贴,交通费,公车补贴,住房补贴,基础绩效奖,补发工资,补扣工资,其他一,其他二,其他三,当月个人所得税,公积金,养老保险缴费,职业年金缴费,医疗保险,失业保险,支出一,支出二,支出三,代扣工资,代扣合计,实发合计,备注二,备注三,备注一,备注,应发工资,支出一备注,支出二备注,支出三备注'
  // 2935 = 专技八级 (from migration 030), 2420 = 专技十级, 4219 = 专技五级
  const rows = [
    `${unitCode},虚构实验中学,002,事业,2026.0,11.0,虚构甲,${idA},001,工资,财务室,1.0,2935.0,2187.0,1076.0,985.0,0.0,0.0,10.0,0.0,300.0,0.0,1994.0,0.0,1000.0,0.0,0.0,0.0,0.0,0.0,1292.0,677.36,338.68,174.34,42.34,0.0,0.0,0.0,2524.72,0.0,7928.28,,,,,7928.28,,,`,
    `${unitCode},虚构实验中学,002,事业,2026.0,11.0,虚构乙,${idB},001,工资,财务室,2.0,2420.0,1112.0,882.0,985.0,0.0,0.0,3.0,0.0,300.0,0.0,1718.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1019.0,517.84,258.92,134.46,32.37,0.0,0.0,0.0,1962.59,0.0,5435.41,,,,,5435.41,,,`,
    `${unitCode},虚构实验中学,002,事业,2026.0,11.0,虚构戊,${idE},001,工资,财务室,3.0,4219.0,3352.0,1343.0,985.0,0.0,0.0,10.0,0.0,300.0,0.0,2260.0,0.0,0.0,0.0,0.0,0.0,0.0,0.0,1686.0,918.64,459.32,234.66,57.42,0.0,0.0,0.0,3356.04,0.0,9061.96,,,,,9061.96,,,`,
    ',,,,,,,,,,,,9510.0,6608.0,3301.0,2955.0,0.0,0.0,23.0,0.0,900.0,0.0,5972.0,0.0,1000.0,0.0,0.0,0.0,0.0,0.0,3997.0,2113.84,1056.92,543.46,132.13,0.0,0.0,0.0,7843.35,0.0,22425.65,,,,,22425.65,,,',
  ]
  return Buffer.from([header, ...rows].join('\n'), 'utf8')
}

test('monthly payroll import, carry-forward, role isolation, reconciliation, and self-service payroll query', async t => {
  const { app, slug, finHeaders, hrHeaders } = await setup(t)
  const csvBase64 = buildSamplePayrollCsv().toString('base64')
  const pubJson = { 'Content-Type': 'application/json' }

  // HR cannot access finance-only payroll endpoints.
  const hrDenied = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/preview', hrHeaders, JSON.stringify({ fileName: '2026-11.csv', dataBase64: csvBase64 }))
  assert.equal(hrDenied.status, 403)

  // Wrong unit code is rejected.
  const wrongUnit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/preview', finHeaders, JSON.stringify({ fileName: 'wrong.csv', dataBase64: buildSamplePayrollCsv('999999').toString('base64') }))
  assert.equal(wrongUnit.status, 400)

  // Preview skips trailing summary row and matches all 3 people.
  const preview = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/preview', finHeaders, JSON.stringify({ fileName: '2026-11.csv', dataBase64: csvBase64 }))
  assert.equal(preview.status, 200)
  const pBody = preview.body as { period: string; rowCount: number; skippedSummaryRows: number; matchedHr: number }
  assert.equal(pBody.period, '2026-11')
  assert.equal(pBody.rowCount, 3)
  assert.equal(pBody.skippedSummaryRows, 1)
  assert.equal(pBody.matchedHr, 3)

  // Commit import -> draft.
  const commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/commit', finHeaders, JSON.stringify({ fileName: '2026-11.csv', dataBase64: csvBase64 }))
  assert.equal(commit.status, 200)

  // Draft payroll is NOT visible to teacher self-service.
  const draftSelf = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(draftSelf.status, 200)
  assert.equal((draftSelf.body as { periods: unknown[] }).periods.length, 0)

  // Carry forward 2026-11 -> 2026-12: automatically zeroes 虚构甲's 1000 补发工资 and adjusts netPay.
  const carry = await request(app, 'POST', '/api/schools/s1/payroll-ledger/carry-forward', finHeaders, JSON.stringify({ sourcePeriod: '2026-11', targetPeriod: '2026-12' }))
  assert.equal(carry.status, 200)
  assert.equal((carry.body as { clearedOneTimeCount: number }).clearedOneTimeCount, 1)

  const decDetail = await request(app, 'GET', '/api/schools/s1/payroll-ledger/periods/2026-12', finHeaders)
  assert.equal(decDetail.status, 200)
  const decRowA = (decDetail.body as { rows: { personName: string; netPay: number; values: Record<string, number> }[] }).rows.find(r => r.personName === '虚构甲')!
  assert.equal(decRowA.values['补发工资'], 0)
  assert.equal(decRowA.netPay, 6928.28)

  // Publish 2026-11 -> teacher self-service requires BOTH name & ID and never leaks ID number.
  const pub = await request(app, 'PUT', '/api/schools/s1/payroll-ledger/periods/2026-11/status', finHeaders, JSON.stringify({ status: 'published' }))
  assert.equal(pub.status, 200)

  const missingName = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '', identity: idA }))
  assert.equal(missingName.status, 400)

  const pubSelf = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(pubSelf.status, 200)
  const selfText = JSON.stringify(pubSelf.body)
  assert.ok(!selfText.includes(idA), 'self-service payroll must never return identity number')
  const selfPeriods = (pubSelf.body as { periods: { period: string; rows: { netPay: number }[] }[] }).periods
  assert.equal(selfPeriods.length, 1)
  assert.equal(selfPeriods[0].period, '2026-11')
  assert.equal(selfPeriods[0].rows[0].netPay, 7928.28)

  // Reconciliation: 虚构甲 is pendingCashout (专技七级 vs 2915 专技八级), 虚构戊 is highRiskRetiredPaid.
  const finRec = await request(app, 'GET', '/api/schools/s1/payroll-ledger/reconcile?period=2026-11', finHeaders)
  assert.equal(finRec.status, 200)
  const finRecBody = finRec.body as {
    pendingCashout: { name: string; postWage?: number }[]
    highRiskRetiredPaid: { name: string; netPay?: number }[]
  }
  assert.equal(finRecBody.pendingCashout.length, 1)
  assert.equal(finRecBody.pendingCashout[0].name, '虚构甲')
  assert.equal(finRecBody.pendingCashout[0].postWage, 2935)
  assert.equal(finRecBody.highRiskRetiredPaid.length, 1)
  assert.equal(finRecBody.highRiskRetiredPaid[0].name, '虚构戊')

  // HR sees reconciliation WITHOUT any monetary amounts.
  const hrRec = await request(app, 'GET', '/api/schools/s1/payroll-ledger/reconcile?period=2026-11', hrHeaders)
  assert.equal(hrRec.status, 200)
  const hrRecBody = hrRec.body as {
    pendingCashout: { name: string; postWage?: number }[]
    highRiskRetiredPaid: { name: string; netPay?: number }[]
  }
  assert.equal(hrRecBody.pendingCashout[0].postWage, undefined)
  assert.equal(hrRecBody.highRiskRetiredPaid[0].netPay, undefined)
})

test('bureau finance-visible HR fields, working years annual +1 (frozen when retired), and technical promotion reminders', async t => {
  const now2028 = Date.parse('2028-03-01T00:00:00Z')
  const { app, finHeaders, hrHeaders, bureauHeaders } = await setup(t, () => now2028)

  const saveCfg = await request(app, 'PUT', '/api/platform/hr-settings/finance-hr-fields', bureauHeaders, JSON.stringify({ fields: ['basic.姓名', 'basic.工作年限', 'employment.人员状态'] }))
  assert.equal(saveCfg.status, 200)

  const roster = await request(app, 'GET', '/api/schools/s1/payroll-ledger/hr-roster', finHeaders)
  assert.equal(roster.status, 200)
  const rosterBody = roster.body as { visibleFields: string[]; rows: { name: string; fields: Record<string, unknown> }[] }
  assert.deepEqual(rosterBody.visibleFields, ['basic.姓名', 'basic.工作年限', 'employment.人员状态'])
  const rowA = rosterBody.rows.find(r => r.name === '虚构甲')!
  const rowE = rosterBody.rows.find(r => r.name === '虚构戊')!
  assert.equal(rowA.fields['basic.工作年限'], 17) // 15 + (2028 - 2026)
  assert.equal(rowE.fields['basic.工作年限'], 35) // retired in 2025 -> frozen
  assert.equal(rowA.fields['basic.身份证号码'], undefined)

  // Technical post-level promotion reminders for year 2026 vs 2027.
  const promo2026 = await request(app, 'GET', '/api/schools/s1/payroll-ledger/grade-promotions?year=2026', hrHeaders)
  assert.equal(promo2026.status, 200)
  assert.deepEqual((promo2026.body as { items: { name: string }[] }).items.map(i => i.name), ['虚构乙'])

  const promo2027 = await request(app, 'GET', '/api/schools/s1/payroll-ledger/grade-promotions?year=2027', hrHeaders)
  assert.equal(promo2027.status, 200)
  const names2027 = (promo2027.body as { items: { name: string }[] }).items.map(i => i.name)
  assert.ok(names2027.includes('虚构丙'), 'unqualified year delays promotion by 1 year to 2027')
  assert.ok(!names2027.includes('虚构丁'), 'cross-tier 十一→十 is never reminded')
  assert.ok(!names2027.includes('虚构己'), 'worker post is never reminded')
})

test('annual payroll report 42-column generation, exact total balancing, inline edit, and XLSX export', async t => {
  const { app, finHeaders } = await setup(t)
  const commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/commit', finHeaders, JSON.stringify({ fileName: '2026-11.csv', dataBase64: buildSamplePayrollCsv().toString('base64') }))
  assert.equal(commit.status, 200)

  const gen = await request(app, 'POST', '/api/schools/s1/payroll-ledger/annual-reports/generate', finHeaders, JSON.stringify({
    year: 2027,
    basePeriod: '2026-11',
    totalPerformance: 90000,
    totalHeadTeacher: 12000,
    totalOvertime: 15001,
    defaultCompulsoryEdu: '否',
  }))
  assert.equal(gen.status, 200)
  const report = (gen.body as { report: { rows: Record<string, string | number | null>[] } }).report
  assert.equal(report.rows.length, 3)

  const sumPerf = report.rows.reduce((s, r) => s + Number(r['奖励性绩效工资'] ?? 0), 0)
  const sumOvertime = report.rows.reduce((s, r) => s + Number(r['教师课后延时补贴（元/年）'] ?? 0), 0)
  assert.equal(sumPerf, 102000)
  assert.equal(sumOvertime, 15001)

  const rowA = report.rows.find(r => r['姓名'] === '虚构甲')!
  assert.equal(rowA['民族'], '回')
  assert.equal(rowA['是否属于义务教育教师'], '否')
  assert.equal(rowA['工龄(年）'], 16) // 15 + (2027 - 2026)
  assert.equal(rowA['执行基本工资对应岗位聘用起始时间'], '2025-03-01')

  rowA['说明'] = '测试微调'
  const saved = await request(app, 'PUT', '/api/schools/s1/payroll-ledger/annual-reports/2027/rows', finHeaders, JSON.stringify({ rows: report.rows }))
  assert.equal(saved.status, 200)

  const exported = await request(app, 'GET', '/api/schools/s1/payroll-ledger/annual-reports/2027/export', finHeaders)
  assert.equal(exported.status, 200)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(exported.body as unknown as ArrayBuffer)
  const sheet = wb.worksheets[0]
  assert.equal(sheet.rowCount, 4)
  const headerValues = (sheet.getRow(1).values as (string | undefined)[]).slice(1)
  assert.deepEqual(headerValues, [...annualReportColumns])
})

test('payroll ledger review fixes: carry-forward deductions, corrupt upload 400, ID-in-remark guard, annual report zero perf & teaching allowance, and full-ID self payroll', async t => {
  const { app, finHeaders, hrHeaders } = await setup(t)

  // 1. Corrupt xlsx returns 400 instead of 500
  const badUpload = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/preview', finHeaders, JSON.stringify({
    fileName: 'corrupt.xlsx',
    dataBase64: Buffer.from('not-a-valid-zip-file').toString('base64'),
  }))
  assert.equal(badUpload.status, 400)

  // 2. Import a row with deductions (应发工资 > 实发合计), 补发工资, 补扣工资, 乡镇补贴 (without 教龄补贴)
  const csv = [
    '单位编码,单位名称,工资类别编码,工资类别名称,业务年度,月份,姓名,证件号码,工资批次编码,工资批次名称,岗位工资,薪级工资,教（工）龄补贴,其他一,备注一,补发工资,补扣工资,公积金,代扣工资,代扣合计,应发工资,实发合计',
    `880001,虚构实验中学,002,事业,2026,10,虚构甲,${idA},001,工资,2460,1500,0,500,乡镇补贴,400,100,600,700,700,4860,4160`,
  ].join('\n')
  const imp = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/commit', finHeaders, JSON.stringify({
    fileName: '2026-10.csv',
    dataBase64: Buffer.from(csv, 'utf8').toString('base64'),
  }))
  assert.equal(imp.status, 200)

  // 3. Carry forward zeros 补发工资 & 补扣工资 and adjusts 应发工资, 代扣合计, 代扣工资, 实发合计 consistently
  const cf = await request(app, 'POST', '/api/schools/s1/payroll-ledger/carry-forward', finHeaders, JSON.stringify({
    sourcePeriod: '2026-10',
    targetPeriod: '2026-11',
  }))
  assert.equal(cf.status, 200)
  const detailNov = await request(app, 'GET', '/api/schools/s1/payroll-ledger/periods/2026-11', finHeaders)
  const rowNov = detailNov.body.rows[0]
  assert.equal(rowNov.values['补发工资'], 0)
  assert.equal(rowNov.values['补扣工资'], 0)
  assert.equal(rowNov.values['应发工资'], 4460) // 4860 - 400
  assert.equal(rowNov.values['代扣合计'], 600) // 700 - 100
  assert.equal(rowNov.values['实发合计'], 3860) // 4160 - 400 + 100

  // 4. updateRow rejects suspected 18-digit ID in remarks and ignores unknown arbitrary keys
  const badEdit = await request(app, 'PUT', `/api/schools/s1/payroll-ledger/periods/2026-11/rows/${rowNov.rowUid}`, finHeaders, JSON.stringify({
    values: { 备注: '身份证' + idA },
  }))
  assert.equal(badEdit.status, 400)
  const goodEdit = await request(app, 'PUT', `/api/schools/s1/payroll-ledger/periods/2026-11/rows/${rowNov.rowUid}`, finHeaders, JSON.stringify({
    values: { 备注: '正常备注', __arbitrary__: 'should-be-ignored' },
  }))
  assert.equal(goodEdit.status, 200)
  assert.equal(goodEdit.body.values['__arbitrary__'], undefined)

  // 5. Annual report: 乡镇补贴 alone must NOT set 教龄津贴, and totalPerformance=0 must not produce negative values
  const ann = await request(app, 'POST', '/api/schools/s1/payroll-ledger/annual-reports/generate', finHeaders, JSON.stringify({
    year: 2026,
    basePeriod: '2026-11',
    totalPerformance: 0,
    totalHeadTeacher: 0,
    totalOvertime: 0,
    defaultCompulsoryEdu: '是',
  }))
  assert.equal(ann.status, 200)
  const annRow = ann.body.report.rows[0]
  assert.equal(annRow['乡镇工作补贴（元/月）'], 500)
  assert.equal(annRow['教龄津贴'], '')
  assert.equal(annRow['奖励性绩效工资'], 0)

  // 6. Self-service payroll query works with name + full ID after publishing
  await request(app, 'PUT', '/api/schools/s1/payroll-ledger/periods/2026-11/status', finHeaders, JSON.stringify({ status: 'published' }))
  const linkRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', hrHeaders)
  const slug = linkRes.body.slug as string
  const shortId = await request(app, 'POST', '/api/public/hr/payroll', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '虚构甲', identity: idA.slice(-6),
  }))
  assert.equal(shortId.status, 400)
  assert.equal(shortId.body.periods, undefined)
  const selfPay = await request(app, 'POST', '/api/public/hr/payroll', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '虚构甲', identity: idA.toLowerCase(),
  }))
  assert.equal(selfPay.status, 200)
  assert.equal(selfPay.body.periods.length, 1)
  assert.equal(selfPay.body.periods[0].rows[0].netPay, 3860)
})

test('2026-11-22: payroll import collects all row errors across the sheet and blocks the entire import', async t => {
  const { app, finHeaders } = await setup(t)
  const header = '单位编码,单位名称,工资类别编码,工资类别名称,业务年度,月份,姓名,证件号码,工资批次编码,工资批次名称,内设部门,部门内序号,岗位工资,薪级工资,实发合计,应发工资'
  const badCsv = Buffer.from([
    header,
    `880001,虚构实验中学,002,事业,2026,11,虚构甲,11010119850101001X,001,工资,财务室,1,2935,2187,5122,5122`, // bad checksum (should end in 7)
    `880001,虚构实验中学,002,事业,2026,11,虚构乙,${idB},001,工资,财务室,2,#REF!,1112,3532,3532`, // formula error
    `880001,虚构实验中学,002,事业,2026,11,虚构乙,${idB},001,工资,财务室,3,2420,1112,3532,3532`, // duplicate row
  ].join('\n'), 'utf8').toString('base64')

  const res = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/preview', finHeaders, JSON.stringify({ fileName: 'bad.csv', dataBase64: badCsv }))
  assert.equal(res.status, 400)
  assert.ok(Array.isArray(res.body.errors) && res.body.errors.length >= 3, JSON.stringify(res.body))
  assert.match(String(res.body.message), /校验码/)
  assert.match(String(res.body.message), /#REF!/)
  assert.match(String(res.body.message), /重复/)

  // Commit also blocks the whole file and imports 0 periods.
  const commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/import/commit', finHeaders, JSON.stringify({ fileName: 'bad.csv', dataBase64: badCsv }))
  assert.equal(commit.status, 400)
  const periods = await request(app, 'GET', '/api/schools/s1/payroll-ledger/periods', finHeaders)
  assert.equal(periods.body.periods.length, 0)
})
