import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { createPersonBindings } from '../src/server/people/person-bindings.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createHrSelfService } from '../src/server/people/self-service.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://payroll-adjustments-fixture.invalid'
const regionUid = 'adj-fixture'
const day = 86_400_000
const now2026 = Date.parse('2026-12-15T00:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

// Synthetic valid 18-digit GB 11643-1999 test ID numbers only.
const idA = '110101198501010017'
const idB = '110101199002020020'
const idC = '11010119880303003X'
const idDup1 = '110101199504040048'
const idDup2 = '110101196005050053'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构实验高中', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880001' }] })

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
        source: { system: 'fixture', table: 'users', id: 'teacher1' },
        loginName: 'teacher1', displayName: '虚构甲账号', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'teacher' }],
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
      { source: { system: 'fixture', table: 'p', id: 'pD1' }, schoolSource: schoolSrc('1'), name: '重名老师', identity: idDup1 },
      { source: { system: 'fixture', table: 'p', id: 'pD2' }, schoolSource: schoolSrc('1'), name: '重名老师', identity: idDup2 },
    ],
  }, keys, now2026, 'fixture')

  const personA = db.prepare("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get() as string
  const hrUid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get() as string
  const teacherUid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'teacher1'").pluck().get() as string
  createPersonBindings(db, () => now2026).set('s1', teacherUid, personA, { accountUid: hrUid, name: '虚构人事' })

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now2026, hr: true, identityKeys: keys })
  const headersFor = async (loginName: string) => {
    const s = await startSession(db, loginName, password, now2026, day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token, Origin: origin, 'Content-Type': 'application/json' }
  }
  const slug = createHrSelfService(db, { now: () => now2026, keys }).getSettings('s1').slug
  return {
    db, app, keys, slug,
    finHeaders: await headersFor('fin1'),
    hrHeaders: await headersFor('hr1'),
    teacherHeaders: await headersFor('teacher1'),
  }
}

async function buildSampleAdjustmentXlsx(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const s1 = wb.addWorksheet('12月在编工资变动明细(2人)')
  s1.addRow(['虚构实验高中 2026年12月在编人员工资变动明细表（2人）'])
  s1.mergeCells('A1:T1')
  s1.addRow(['说明：变动月数均含12月当月（其中12月当月进工资表、前11个月进补发工资表）。单位：元'])
  s1.mergeCells('A2:T2')
  s1.addRow([
    '序号', '姓名', '身份证号码', '变动类别',
    '岗位工资\n(变动前)', '岗位工资\n(变动后)', '岗位工资\n变动(元/月)', '岗位变动\n月数(含12月)',
    '薪级工资\n(变动前)', '薪级工资\n(变动后)', '薪级工资\n变动(元/月)', '薪级变动\n月数(含12月)',
    '岗位津贴\n(变动前)', '岗位津贴\n(变动后)', '岗位津贴\n变动(元/月)', '岗位津贴变动\n月数(含12月)',
    '12月当月\n月增减额', '12月以前\n补发/补扣额', '本次变动\n总金额(含12月)', '备注',
  ])
  // Use uncached formulas (no result property, like openpyxl output) to verify live formula evaluation
  s1.addRow([
    1, '虚构甲', idA, '薪级+职称晋升',
    2404, 2651, { formula: 'F4-E4' }, 10,
    1667, 1764, { formula: 'J4-I4' }, 12,
    882, 1024, { formula: 'N4-M4' }, 10,
    { formula: 'G4+K4+O4' }, { formula: 'G4*MAX(H4-1,0)+K4*MAX(L4-1,0)+90*11+52*9' },
    { formula: 'Q4+R4' }, '任职时间2026.02',
  ])
  s1.addRow([
    2, '虚构乙', idB, '调入标准修正',
    3856, 3586, { formula: 'F5-E5' }, 2,
    2173, 2173, { formula: 'J5-I5' }, 0,
    1189, 1189, { formula: 'N5-M5' }, 0,
    { formula: 'G5+K5+O5' }, { formula: 'G5*MAX(H5-1,0)+K5*MAX(L5-1,0)+O5*MAX(P5-1,0)' },
    { formula: 'Q5+R5' }, '补扣11月270元',
  ])
  s1.addRow(['合计', '2人', '', '', 6260, 6237, -23, '', 3840, 3937, 97, '', 2071, 2213, 142, '', 216, 4478, 4694, ''])

  const s2 = wb.addWorksheet('未进12月统发调资补充(3人)')
  s2.addRow(['未纳入12月统发表的调资人员补充明细（3人）'])
  s2.mergeCells('A1:K1')
  s2.addRow(['序号', '姓名', '任职时间', '薪级月增资', '薪级月数', '薪级金额', '职称月增资', '职称月数', '职称金额', '调资总金额', '备注'])
  s2.addRow([1, '虚构丙', '2025.12', 103, 12, { formula: 'D3*E3' }, 316, 12, { formula: 'G3*H3' }, { formula: 'F3+I3' }, '单走直接支付'])
  s2.addRow([2, '重名老师', '2024.09', 59, 10, 590, 0, 0, 0, 590, '重名应跳过'])
  s2.addRow([3, '未建档人', '2024.09', 65, 10, 650, 0, 0, 0, 650, '未建档应跳过'])
  s2.addRow(['合计', '3人', '', 227, '', 2476, 316, '', 3792, 6268, ''])

  const arrBuf = await wb.xlsx.writeBuffer()
  return Buffer.from(arrBuf)
}

test('salary adjustments: multi-sheet preview/commit, supplemental unique matching, publish lifecycle, self-service & my/payroll', async t => {
  const { app, slug, finHeaders, hrHeaders, teacherHeaders } = await setup(t)
  const buf = await buildSampleAdjustmentXlsx()
  const dataBase64 = buf.toString('base64')
  const pubJson = { 'Content-Type': 'application/json' }

  // 1. HR is denied finance-only adjustment endpoints; finance can read (but not mutate) self-service link
  const hrDenied = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/preview', hrHeaders, JSON.stringify({
    fileName: 'adj.xlsx', dataBase64,
  }))
  assert.equal(hrDenied.status, 403)

  const finLinkGet = await request(app, 'GET', '/api/schools/s1/self-service/settings', finHeaders)
  assert.equal(finLinkGet.status, 200)
  assert.equal(finLinkGet.body.slug, slug)
  assert.equal(finLinkGet.body.enabled, true)

  const finLinkPut = await request(app, 'PUT', '/api/schools/s1/self-service/settings', finHeaders, JSON.stringify({ enabled: false }))
  assert.equal(finLinkPut.status, 403)

  // 2. Finance previews multi-sheet adjustment workbook
  const preview = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/preview', finHeaders, JSON.stringify({
    fileName: '2026-12调资明细.xlsx', dataBase64,
  }))
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.equal(preview.body.suggestedPeriod, '2026-12')
  assert.match(preview.body.suggestedTitle, /2026年12月在编人员工资变动明细表/)
  assert.match(preview.body.suggestedDescription, /变动月数均含12月当月/)
  assert.equal(preview.body.primaryRowCount, 2)
  assert.equal(preview.body.skippedSummaryRows, 2)
  assert.equal(preview.body.matchedHr, 2)
  assert.equal(preview.body.totalMonthlyDelta, 216)
  assert.equal(preview.body.totalAmount, 4694)
  assert.equal(preview.body.supplemental.length, 3)
  assert.equal(preview.body.supplemental[0].matchStatus, 'matched_active')
  assert.equal(preview.body.supplemental[1].matchStatus, 'ambiguous')
  assert.equal(preview.body.supplemental[2].matchStatus, 'unmatched')

  // 3. Commit import as draft (includes 2 primary + 1 uniquely matched supplemental = 3 rows)
  const commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/commit', finHeaders, JSON.stringify({
    fileName: '2026-12调资明细.xlsx', dataBase64, includeSupplemental: true,
  }))
  assert.equal(commit.status, 200)
  assert.equal(commit.body.rowCount, 3)
  assert.equal(commit.body.supplementalCount, 1)
  const batchUid = commit.body.batchUid as string

  // 4. Draft batch is NOT visible in self-service or my/payroll
  const draftProfile = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(draftProfile.status, 200)
  assert.equal(draftProfile.body.publishedAdjustmentCount, 0)

  const draftSelf = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(draftSelf.status, 200)
  assert.deepEqual(draftSelf.body.adjustments, [])

  // 5. Publish batch -> visible in self-service query & my/payroll, never leaks ID
  const pub = await request(app, 'PUT', `/api/schools/s1/payroll-ledger/adjustments/${batchUid}/status`, finHeaders, JSON.stringify({ status: 'published' }))
  assert.equal(pub.status, 200)

  const pubProfile = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(pubProfile.status, 200)
  assert.equal(pubProfile.body.publishedAdjustmentCount, 1)

  const selfA = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(selfA.status, 200)
  assert.ok(!JSON.stringify(selfA.body).includes(idA), 'must never return plaintext identity number')
  assert.equal(selfA.body.adjustments.length, 1)
  const adjA = selfA.body.adjustments[0]
  assert.equal(adjA.changeCategory, '薪级+职称晋升')
  assert.equal(adjA.monthlyDelta, 486)
  assert.equal(adjA.retroactiveAmount, 4748)
  assert.equal(adjA.totalAmount, 5234)
  assert.equal(adjA.remark, '任职时间2026.02')
  assert.equal(adjA.values['岗位工资(变动前)'], 2404)
  assert.equal(adjA.values['岗位工资(变动后)'], 2651)

  // Supplemental uniquely-matched teacher also sees their adjustment
  const selfC = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '虚构丙', identity: idC }))
  assert.equal(selfC.status, 200)
  assert.equal(selfC.body.adjustments.length, 1)
  assert.equal(selfC.body.adjustments[0].totalAmount, 5028)
  assert.equal(selfC.body.adjustments[0].monthlyDelta, 419)
  assert.ok(selfC.body.adjustments[0].columns.includes('薪级金额'))

  // Ambiguous same-name teacher did NOT receive another person's row
  const selfDup = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug, name: '重名老师', identity: idDup1 }))
  assert.equal(selfDup.status, 200)
  assert.equal(selfDup.body.adjustments.length, 0)

  // Logged-in my/payroll also returns published adjustments without ID
  const myPay = await request(app, 'GET', '/api/schools/s1/my/payroll', teacherHeaders)
  assert.equal(myPay.status, 200)
  assert.ok(!JSON.stringify(myPay.body).includes(idA))
  assert.equal(myPay.body.adjustments.length, 1)
  assert.equal(myPay.body.adjustments[0].totalAmount, 5234)

  // 6. Published batch cannot be deleted directly; must unpublish first
  const delPublished = await request(app, 'DELETE', `/api/schools/s1/payroll-ledger/adjustments/${batchUid}`, finHeaders)
  assert.equal(delPublished.status, 409)

  const unpub = await request(app, 'PUT', `/api/schools/s1/payroll-ledger/adjustments/${batchUid}/status`, finHeaders, JSON.stringify({ status: 'draft' }))
  assert.equal(unpub.status, 200)

  const delDraft = await request(app, 'DELETE', `/api/schools/s1/payroll-ledger/adjustments/${batchUid}`, finHeaders)
  assert.equal(delDraft.status, 200)

  const listAfter = await request(app, 'GET', '/api/schools/s1/payroll-ledger/adjustments', finHeaders)
  assert.equal(listAfter.status, 200)
  assert.equal(listAfter.body.batches.length, 0)
})

test('salary adjustments: strict validation blocks entire import on bad checksum, formula error, duplicate ID, or ID in remark', async t => {
  const { app, finHeaders } = await setup(t)
  const badCsv = Buffer.from([
    '序号,姓名,身份证号码,变动类别,岗位工资(变动前),岗位工资(变动后),本次变动总金额,备注',
    `1,虚构甲,11010119850101001X,薪级普调,2404,2404,1080,正常`, // bad checksum (should end in 7)
    `2,虚构乙,${idB},薪级普调,#REF!,2145,936,正常`, // formula error
    `3,虚构乙,${idB},薪级普调,2145,2145,936,含身份证${idA}`, // duplicate ID + ID in remark
  ].join('\n'), 'utf8').toString('base64')

  const res = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/preview', finHeaders, JSON.stringify({
    fileName: 'bad.csv', dataBase64: badCsv,
  }))
  assert.equal(res.status, 400)
  assert.ok(Array.isArray(res.body.errors) && res.body.errors.length >= 4, JSON.stringify(res.body))
  assert.match(String(res.body.message), /校验码/)
  assert.match(String(res.body.message), /#REF!/)
  assert.match(String(res.body.message), /重复/)
  assert.match(String(res.body.message), /疑似身份证号码/)

  const commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/commit', finHeaders, JSON.stringify({
    fileName: 'bad.csv', dataBase64: badCsv,
  }))
  assert.equal(commit.status, 400)
  const batches = await request(app, 'GET', '/api/schools/s1/payroll-ledger/adjustments', finHeaders)
  assert.equal(batches.body.batches.length, 0)
})

test('salary adjustments: payroll-only self-service fallback works when HR archive is empty, blocks drafts, HR writes, and departed staff', async t => {
  const { db, app, keys, finHeaders, slug } = await setup(t)
  const pubJson = { 'Content-Type': 'application/json' }

  // Register a second school s2 with ZERO people in HR archive, plus a finance account.
  registerSchool(db, { uid: 's2', name: '虚构未建档高中', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '880002' }] })
  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [{
      source: { system: 'fixture', table: 'users', id: 'fin2' },
      loginName: 'fin2', displayName: '虚构二校财务', passwordHash, disabled: false, mustChangePassword: false,
      grants: [{ scope: 'school', schoolSource: schoolSrc('2'), role: 'school_finance' }],
    }],
  })
  const s2Session = await startSession(db, 'fin2', password, now2026, day)
  assert.ok(s2Session)
  const fin2Headers = { Cookie: '__Host-platform_session=' + s2Session.token, Origin: origin, 'Content-Type': 'application/json' }
  const s2Slug = createHrSelfService(db, { now: () => now2026, keys }).getSettings('s2').slug

  const csv = Buffer.from([
    '序号,姓名,身份证号码,变动类别,岗位工资(变动前),岗位工资(变动后),12月当月月增减额,12月以前补发/补扣额,本次变动总金额(含12月),备注',
    `1,虚构新师,${idA},薪级普调,2404,2404,90,990,1080,测试`,
  ].join('\n'), 'utf8').toString('base64')

  const commit = await request(app, 'POST', '/api/schools/s2/payroll-ledger/adjustments/import/commit', fin2Headers, JSON.stringify({
    fileName: 's2-2026-12.csv', dataBase64: csv,
  }))
  assert.equal(commit.status, 200)
  const batchUid = commit.body.batchUid as string

  // Draft adjustment must NOT allow self-service verification
  const draftQuery = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug: s2Slug, name: '虚构新师', identity: idA }))
  assert.equal(draftQuery.status, 400)

  // Publish -> now teacher can verify in payrollOnly mode
  const pub = await request(app, 'PUT', `/api/schools/s2/payroll-ledger/adjustments/${batchUid}/status`, fin2Headers, JSON.stringify({ status: 'published' }))
  assert.equal(pub.status, 200)

  // Wrong name still fails
  const badName = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug: s2Slug, name: '错误姓名', identity: idA }))
  assert.equal(badName.status, 400)

  // Matching name + 18-digit ID succeeds in payrollOnly mode
  const okQuery = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug: s2Slug, name: '虚构新师', identity: idA }))
  assert.equal(okQuery.status, 200)
  assert.equal(okQuery.body.payrollOnly, true)
  assert.equal(okQuery.body.publishedAdjustmentCount, 1)
  assert.ok(!JSON.stringify(okQuery.body).includes(idA))
  assert.deepEqual(okQuery.body.records, [])

  const okPay = await request(app, 'POST', '/api/public/hr/payroll', pubJson, JSON.stringify({ slug: s2Slug, name: '虚构新师', identity: idA }))
  assert.equal(okPay.status, 200)
  assert.equal(okPay.body.adjustments.length, 1)
  assert.equal(okPay.body.adjustments[0].totalAmount, 1080)
  assert.ok(!JSON.stringify(okPay.body).includes(idA))

  // Payroll-only user cannot submit HR change requests or teaching records
  const reqDenied = await request(app, 'POST', '/api/public/hr/requests', pubJson, JSON.stringify({
    slug: s2Slug, name: '虚构新师', identity: idA, kind: 'basic', values: { 联系电话: '13800000001' },
  }))
  assert.equal(reqDenied.status, 400)
  assert.match(String(reqDenied.body.message), /尚未由学校人事建档/)

  const teachDenied = await request(app, 'POST', '/api/public/hr/teaching', pubJson, JSON.stringify({
    slug: s2Slug, name: '虚构新师', identity: idA, items: [],
  }))
  assert.equal(teachDenied.status, 400)
  assert.match(String(teachDenied.body.message), /尚未由学校人事建档/)

  // Departed staff in s1 (valid_until IS NOT NULL) must STILL be blocked even if they have a published adjustment row
  const s1Csv = Buffer.from([
    '序号,姓名,身份证号码,变动类别,本次变动总金额(含12月)',
    `1,虚构甲,${idA},薪级普调,1080`,
  ].join('\n'), 'utf8').toString('base64')
  const s1Commit = await request(app, 'POST', '/api/schools/s1/payroll-ledger/adjustments/import/commit', finHeaders, JSON.stringify({
    fileName: 's1-2026-12.csv', dataBase64: s1Csv,
  }))
  assert.equal(s1Commit.status, 200)
  await request(app, 'PUT', `/api/schools/s1/payroll-ledger/adjustments/${s1Commit.body.batchUid}/status`, finHeaders, JSON.stringify({ status: 'published' }))
  // Mark 虚构甲 as departed from s1
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = (SELECT person_uid FROM people_persons WHERE name = '虚构甲')").run(now2026 - day)
  const departedQuery = await request(app, 'POST', '/api/public/hr/query', pubJson, JSON.stringify({ slug, name: '虚构甲', identity: idA }))
  assert.equal(departedQuery.status, 400)
})
