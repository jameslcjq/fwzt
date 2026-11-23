import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { createLookups } from '../src/server/admin/lookups.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

// 2026-11-18 (doc/人事档案对照表与导入导出方案): custom HR fields, 对照表, region-wide terms, 公办/民办, 岗位类别.
const origin = 'https://hr-settings-fixture.invalid'
const regionUid = 'hr-settings'
const day = 86_400_000
const write = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'fixture', table: 'schools', id })

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 28)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const id of ['1', '2']) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: '10000' + id }] })
  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: ([['vendor', { scope: 'platform', role: 'platform_admin' }], ['bureau', { scope: 'region', role: 'bureau_admin' }], ['hr1', { scope: 'school', schoolSource: school('1'), role: 'school_hr' }]] as const)
    .map(([name, grant]) => ({ source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: '虚构' + name, passwordHash, disabled: false, mustChangePassword: false, grants: [grant as never] })) })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'people', id: 'a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' }] }, keys, 1, 'tester')
  const personUid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get() as string
  const now = Date.parse('2026-11-18T00:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, now, day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  let n = 0
  const saveRecord = (headers: Record<string, string>, kind: string, values: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    request(app, 'POST', '/api/schools/s1/records', { ...headers, ...write, 'X-Request-Id': 'request-0000' + (++n) }, body({ kind, personUid, recordUid: 'rec-' + n, baseRevision: 0, values,
      status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '虚构依据', ...extra }))
  return { db, app, login, saveRecord, now }
}

test('custom fields: the bureau adds one, school HR fills it, and the in-use rules hold', async t => {
  const { db, app, login, saveRecord } = await setup(t)
  const [bureau, hr] = await Promise.all([login('bureau'), login('hr1')])
  const listed = await request(app, 'GET', '/api/platform/hr-settings/custom-fields', bureau)
  assert.deepEqual(listed.body.fields.map((field: { kind: string; name: string }) => [field.kind, field.name]), [['employment', '工作性质']])
  assert.equal((await request(app, 'GET', '/api/platform/hr-settings/custom-fields', hr)).status, 403)
  const post = (payload: object) => request(app, 'POST', '/api/platform/hr-settings/custom-fields', { ...bureau, ...write }, body(payload))
  assert.equal((await post({ kind: 'basic', name: '性别', type: 'text' })).status, 409, 'a built-in field name is refused')
  assert.equal((await post({ kind: 'basic', name: '健康状况', type: 'select', options: [] })).status, 400)
  const created = await post({ kind: 'basic', name: '健康状况', type: 'select', options: ['良好', '一般'] })
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const forSchool = await request(app, 'GET', '/api/schools/s1/custom-fields', hr)
  assert.ok(forSchool.body.fields.some((field: { name: string }) => field.name === '健康状况'))

  assert.equal((await saveRecord(hr, 'basic', { 姓名: '虚构甲', 身份证号码: '11010119900101004X', 健康状况: '很差' })).status, 400)
  const good = await saveRecord(hr, 'basic', { 姓名: '虚构甲', 身份证号码: '11010119900101004X', 健康状况: '良好' })
  assert.equal(good.status, 200, JSON.stringify(good.body))
  const uid = created.body.fieldUid as string
  const put = (payload: object) => request(app, 'PUT', '/api/platform/hr-settings/custom-fields/' + uid, { ...bureau, ...write }, body(payload))
  assert.equal((await put({ type: 'text' })).status, 409, 'type cannot change once data exists')
  assert.equal((await put({ options: ['一般'] })).status, 409, 'an option in use cannot be removed')
  assert.equal((await put({ options: ['良好', '一般', '较差'], active: false })).status, 200)
  assert.equal((await request(app, 'DELETE', '/api/platform/hr-settings/custom-fields/' + uid, { ...bureau, Origin: origin })).status, 409)
  // P2-18: custom-field mutations are logged to immutable core_lookup_events
  const events = db.prepare<[string], string>('SELECT action FROM core_lookup_events WHERE table_uid = ? ORDER BY event_id').pluck().all('custom_field:' + uid)
  assert.deepEqual(events, ['create', 'update'])
})

test('standard fields: 岗位类别 takes only its three options and 工作履历 no longer needs 职务岗位', async t => {
  const { app, login, saveRecord } = await setup(t)
  const hr = await login('hr1')
  const employment = { 编制单位: '虚构学校1', 实际工作单位: '虚构学校1', 人员状态: '在职', 是否在岗: '是', 依据: '虚构文件' }
  const day1 = { datePrecision: 'day', validFrom: '2020-09-01' }
  assert.equal((await saveRecord(hr, 'employment', { ...employment, 岗位类别: '后勤岗' }, day1)).status, 400)
  const saved = await saveRecord(hr, 'employment', { ...employment, 岗位类别: '教学岗', 工作性质: '国干' }, day1)
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const history = await saveRecord(hr, 'experience', { 工作单位: '虚构中心小学', 核实状态: '待核实' }, { datePrecision: 'month', validFrom: '2010-09', validTo: '2015-08' })
  assert.equal(history.status, 200, JSON.stringify(history.body))
})

test('对照表: value maps reject one written form for two standards, desktop seeds import as reference tables', async t => {
  const { db, app, login, now } = await setup(t)
  const bureau = await login('bureau')
  const tables = await request(app, 'GET', '/api/platform/hr-settings/lookups', bureau)
  assert.deepEqual(tables.body.tables.filter((table: { kind: string }) => table.kind === 'value_map').map((table: { name: string }) => table.name).sort(), ['普通话等级', '民族', '职称简称'].sort())
  const lookups = createLookups(db, () => now)
  assert.equal(lookups.valueMap('普通话等级').standard('二甲'), '二级甲等')
  assert.equal(lookups.valueMap('普通话等级').written('二级甲等'), '二甲')
  assert.equal(lookups.valueMap('普通话等级').standard('二级甲等'), '二级甲等')
  const ethnicity = tables.body.tables.find((table: { name: string }) => table.name === '民族').tableUid
  const conflict = await request(app, 'PUT', '/api/platform/hr-settings/lookups/' + ethnicity + '/rows', { ...bureau, ...write },
    body({ rows: [{ 标准值: '汉族', 写法: '汉' }, { 标准值: '回族', 写法: '汉' }] }))
  assert.equal(conflict.status, 409)
  const seeds = { version: 1, tables: { 岗位工资对照: [{ 级别: '虚构一级', 金额: 100, md_created_at: 'x' }, { 级别: '虚构二级', 金额: 90 }], 学校对照表: [{ 单位名称: '虚构学校', 单位预算编码: '000001' }] } }
  const imported = await request(app, 'POST', '/api/platform/hr-settings/lookups-import-desktop', { ...bureau, ...write }, body(seeds))
  assert.equal(imported.status, 200, JSON.stringify(imported.body))
  assert.deepEqual(imported.body.imported.map((item: { name: string; rows: number }) => [item.name, item.rows]), [['岗位工资对照', 2], ['学校对照表', 1]])
  const wage = (await request(app, 'GET', '/api/platform/hr-settings/lookups', bureau)).body.tables.find((table: { name: string }) => table.name === '岗位工资对照')
  assert.deepEqual(wage.columns, ['级别', '金额'], 'the desktop bookkeeping columns are left out')
  assert.equal((await request(app, 'POST', '/api/platform/hr-settings/lookups-import-desktop', { ...bureau, ...write }, body(seeds))).body.imported[0].created, false)
  assert.equal(db.prepare('SELECT count(*) FROM core_lookup_events').pluck().get() as number > 0, true)
})

test('region terms are created in every school once, and 公办/民办 is kept with the school', async t => {
  const { db, app, login } = await setup(t)
  const bureau = await login('bureau')
  const vendor = await login('vendor')
  const post = () => request(app, 'POST', '/api/platform/hr-settings/terms', { ...bureau, ...write }, body({ schoolYear: '2025-2026', termName: '第一学期', startDate: '2025-09-01', endDate: '2026-01-31' }))
  assert.deepEqual((await post()).body, { created: 2, schools: 2 })
  assert.deepEqual((await post()).body, { created: 0, schools: 2 })
  assert.equal((await request(app, 'POST', '/api/platform/hr-settings/terms', { ...vendor, ...write }, body({ schoolYear: '2025-2026', termName: '第二学期', startDate: '2026-02-01', endDate: '2026-07-01' }))).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/hr-settings/terms', { ...bureau, ...write }, body({ schoolYear: '2025', termName: 'x' }))).status, 400)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/s1', { ...bureau, ...write }, body({ ownership: '民办' }))).status, 403)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/s1', { ...vendor, ...write }, body({ ownership: '民办' }))).status, 200)
  assert.equal(db.prepare("SELECT ownership FROM org_schools WHERE school_uid = 's1'").pluck().get(), '民办')
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/s1', { ...vendor, ...write }, body({ ownership: '私立' }))).status, 400)
})

test('migration 30 seeds the three generic wage and township reference lookup tables', async t => {
  const db = openPlatformDatabase(':memory:', 30)
  t.after(() => db.close())
  const lookups = createLookups(db, () => 0)
  const references = lookups.tables().filter(item => item.kind === 'reference')
  assert.deepEqual(
    references.map(item => [item.name, item.rows]),
    [['乡镇工作年限对照', 9], ['岗位工资对照', 13], ['薪级工资对照', 36]],
  )
  const postWage = references.find(item => item.name === '岗位工资对照')!
  assert.deepEqual(postWage.columns, ['金额', '级别', '工资类别', '事业人员岗位工资级别', '职称类别', '岗位工资级别', '执行基本工资对应岗位', '职称'])
  assert.equal(lookups.rows(postWage.tableUid)[1]?.values.职称, '中小学三级')
  const gradeWage = references.find(item => item.name === '薪级工资对照')!
  assert.equal(lookups.rows(gradeWage.tableUid)[0]?.values.薪级级别, '42 级')
  assert.equal(lookups.rows(gradeWage.tableUid)[35]?.values.薪级工资, '660')
  const township = references.find(item => item.name === '乡镇工作年限对照')!
  assert.deepEqual(lookups.rows(township.tableUid)[0]?.values, { 金额: '1040', 乡镇工作年限: '40' })
  assert.deepEqual(lookups.rows(township.tableUid)[8]?.values, { 金额: '560', 乡镇工作年限: '1' })
  assert.equal(lookups.valueMap('学历').standard('中师'), '中专')
  assert.equal(lookups.valueMap('学历').standard('大专'), '专科')
  assert.equal(lookups.valueMap('学历').standard('职幼'), '中专')
  assert.equal(lookups.valueMap('职称简称').standard('中小学高级'), '高级教师')
  assert.equal(lookups.valueMap('职称简称').standard('中小学一级'), '一级教师')
})
