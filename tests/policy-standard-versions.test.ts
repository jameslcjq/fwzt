import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createLookups } from '../src/server/admin/lookups.js'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createPayrollLedger } from '../src/server/people/payroll-ledger.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://policy-versions-fixture.invalid'
const regionUid = 'pv-fixture'
const day = 86_400_000
const now2026 = Date.parse('2026-12-15T00:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

// Synthetic valid 18-digit GB 11643-1999 test ID number only.
const idA = '110101198501010017'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构实验中学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880011' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'users', id: 'bureau1' },
        loginName: 'bureau1', displayName: '虚构局管理员', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'region', role: 'bureau_admin' }],
      },
      {
        source: { system: 'fixture', table: 'users', id: 'hr1' },
        loginName: 'hr1', displayName: '虚构人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'pA' }, schoolSource: schoolSrc('1'), name: '虚构教师甲', identity: idA },
    ],
  }, keys, now2026, 'fixture')

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now2026, hr: true, identityKeys: keys })
  const headersFor = async (loginName: string) => {
    const s = await startSession(db, loginName, password, now2026, day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token, Origin: origin, 'Content-Type': 'application/json' }
  }
  return {
    db, app, keys,
    bureauHeaders: await headersFor('bureau1'),
    hrHeaders: await headersFor('hr1'),
  }
}

test('policy standard versions: CRUD, date resolution, core_lookup_rows sync, and validation', async t => {
  const { db } = await setup(t)
  const lookups = createLookups(db, () => now2026)

  // Non-reference lookup tables cannot store policy versions.
  const anyValueMap = lookups.tables().find(item => item.kind === 'value_map')
  assert.ok(anyValueMap)
  assert.throws(
    () => lookups.saveVersion(anyValueMap.tableUid, { effectiveFrom: '2026-01-01', rows: [{ '标准值': '男', '写法': '1' }] }, '测试管理员'),
    /仅参考标准表/,
  )

  // Invalid dates and reversed ranges are rejected.
  assert.throws(
    () => lookups.saveVersion('ref-post-wage', { effectiveFrom: '2026/01/01', rows: [{ '金额': '3000', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }] }, '测试管理员'),
    /生效起始日期/,
  )
  assert.throws(
    () => lookups.saveVersion('ref-post-wage', { effectiveFrom: '2026-07-01', effectiveTo: '2026-06-30', rows: [{ '金额': '3000', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }] }, '测试管理员'),
    /不能早于/,
  )

  // Save a 2026 version first, then add an older 2024 historical version.
  const v2026 = lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2026-07-01',
    policyDoc: '虚构调标文〔2026〕1号',
    rows: [
      { '金额': '3200', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' },
      { '金额': '3500', '级别': '专技9级', '执行基本工资对应岗位': '专技九级' },
    ],
  }, '测试管理员')
  const v2024 = lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2024-07-01',
    effectiveTo: '2026-06-30',
    policyDoc: '虚构调标文〔2024〕1号',
    rows: [
      { '金额': '2500', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' },
      { '金额': '2800', '级别': '专技9级', '执行基本工资对应岗位': '专技九级' },
    ],
  }, '测试管理员')

  const versions = lookups.listVersions('ref-post-wage')
  assert.equal(versions.length, 2)
  assert.equal(versions[0]!.versionUid, v2026.versionUid)
  assert.equal(versions[1]!.versionUid, v2024.versionUid)

  // Adding the older 2024 version must NOT overwrite current core_lookup_rows (which must stay synced to latest 2026).
  const currentRows = lookups.rows('ref-post-wage')
  assert.equal(currentRows.find(r => r.values['级别'] === '专技10级')?.values['金额'], '3200')

  // Historical asOf resolution works for both YYYY-MM and YYYY-MM-DD.
  const res2025 = lookups.resolveVersion('ref-post-wage', '2025-10')
  assert.equal(res2025.version?.versionUid, v2024.versionUid)
  assert.equal(res2025.fallback, false)
  assert.equal(res2025.rows.find(r => r.values['级别'] === '专技10级')?.values['金额'], '2500')

  const resBoundary = lookups.resolveVersion('ref-post-wage', '2026-06-30')
  assert.equal(resBoundary.version?.versionUid, v2024.versionUid)

  const resNew = lookups.resolveVersion('ref-post-wage', '2026-07-01')
  assert.equal(resNew.version?.versionUid, v2026.versionUid)
  assert.equal(resNew.rows.find(r => r.values['级别'] === '专技10级')?.values['金额'], '3200')

  // Date earlier than all stored versions: resolveVersion reports no match, while rowsAsOf falls back cleanly.
  const resTooOld = lookups.resolveVersion('ref-post-wage', '2020-01')
  assert.equal(resTooOld.version, null)
  assert.equal(resTooOld.rows.length, 0)
  assert.equal(resTooOld.fallback, false)
  const fallbackRows = lookups.rowsAsOf('ref-post-wage', '2020-01')
  assert.equal(fallbackRows.find(r => r.values['级别'] === '专技10级')?.values['金额'], '2500')

  // Deleting the latest 2026 version automatically re-syncs core_lookup_rows to the remaining 2024 version.
  lookups.deleteVersion('ref-post-wage', v2026.versionUid, '测试管理员')
  assert.equal(lookups.listVersions('ref-post-wage').length, 1)
  assert.equal(lookups.rows('ref-post-wage').find(r => r.values['级别'] === '专技10级')?.values['金额'], '2500')
})

test('policy standard versions: HTTP routes enforce bureau_admin and serve version CRUD', async t => {
  const { app, bureauHeaders, hrHeaders } = await setup(t)

  // School HR cannot manage region policy standard versions.
  const denied = await request(
    app,
    'POST',
    '/api/platform/hr-settings/lookups/ref-post-wage/versions',
    hrHeaders,
    JSON.stringify({ effectiveFrom: '2026-07-01', rows: [{ '岗位类别': '专业技术岗', '岗位等级': '十级', '岗位工资': '3200' }] }),
  )
  assert.equal(denied.status, 403)

  // Bureau admin creates, lists, and deletes a policy standard version.
  const created = await request(
    app,
    'POST',
    '/api/platform/hr-settings/lookups/ref-post-wage/versions',
    bureauHeaders,
    JSON.stringify({
      effectiveFrom: '2026-07-01',
      policyDoc: '测试调标文〔2026〕8号',
      rows: [{ '金额': '3333', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }],
    }),
  )
  assert.equal(created.status, 200)
  const versionUid = (created.body as { version: { versionUid: string } }).version.versionUid
  assert.ok(versionUid.startsWith('lver-'))

  const listed = await request(app, 'GET', '/api/platform/hr-settings/lookups/ref-post-wage/versions', bureauHeaders)
  assert.equal(listed.status, 200)
  assert.equal((listed.body as { versions: unknown[] }).versions.length, 1)

  const deleted = await request(
    app,
    'DELETE',
    `/api/platform/hr-settings/lookups/ref-post-wage/versions/${versionUid}`,
    bureauHeaders,
  )
  assert.equal(deleted.status, 200)

  const afterDelete = await request(app, 'GET', '/api/platform/hr-settings/lookups/ref-post-wage/versions', bureauHeaders)
  assert.equal((afterDelete.body as { versions: unknown[] }).versions.length, 0)
})

test('policy standard versions: payroll ledger resolves historical vs new periods against matching standard version', async t => {
  const { db, keys } = await setup(t)
  const lookups = createLookups(db, () => now2026)

  lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2024-07-01',
    effectiveTo: '2026-06-30',
    policyDoc: '旧标准〔2024〕1号',
    rows: [
      { '金额': '2500', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' },
    ],
  }, '测试管理员')
  lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2026-07-01',
    policyDoc: '新标准〔2026〕1号',
    rows: [
      { '金额': '3200', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' },
    ],
  }, '测试管理员')

  const ledger = createPayrollLedger(db, { now: () => now2026, identityKeys: keys })
  const school = { schoolUid: 's1', code: '880011', name: '虚构实验中学' }
  const actorUid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get() as string
  const actor = { accountUid: actorUid, name: '虚构人事' }

  const csv2025 = Buffer.from(
    `单位编码,单位名称,业务年度,月份,姓名,证件号码,岗位工资,薪级工资,应发合计,实发合计\n880011,虚构实验中学,2025,10,虚构教师甲,${idA},2500,1000,3500,3500\n`,
    'utf8',
  )
  await ledger.commitImport(school, actor, '202510.csv', csv2025, '2025-10')

  const csv2026 = Buffer.from(
    `单位编码,单位名称,业务年度,月份,姓名,证件号码,岗位工资,薪级工资,应发合计,实发合计\n880011,虚构实验中学,2026,8,虚构教师甲,${idA},3200,1000,4200,4200\n`,
    'utf8',
  )
  await ledger.commitImport(school, actor, '202608.csv', csv2026, '2026-08')

  const detail2025 = ledger.getPeriodDetail('s1', '2025-10')
  assert.ok(detail2025)
  assert.equal(detail2025.rows[0]?.executionPostLevel, '专技十级')

  const detail2026 = ledger.getPeriodDetail('s1', '2026-08')
  assert.ok(detail2026)
  assert.equal(detail2026.rows[0]?.executionPostLevel, '专技十级')

  // If 2026-09 still paid the old 2500 amount, under the 2026-07 standard it no longer matches 专技十级.
  const csv2026OldAmount = Buffer.from(
    `单位编码,单位名称,业务年度,月份,姓名,证件号码,岗位工资,薪级工资,应发合计,实发合计\n880011,虚构实验中学,2026,9,虚构教师甲,${idA},2500,1000,3500,3500\n`,
    'utf8',
  )
  await ledger.commitImport(school, actor, '202609.csv', csv2026OldAmount, '2026-09')
  const detail2026Old = ledger.getPeriodDetail('s1', '2026-09')
  assert.ok(detail2026Old)
  assert.equal(detail2026Old.rows[0]?.executionPostLevel, null)
})
