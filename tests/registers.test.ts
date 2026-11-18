import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import type { ProfileRecord } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { exportRegister, parseTeachingLine, readDate, type PersonFile } from '../src/server/people/registers.js'
import { initializeRegion } from '../src/server/regions.js'
import { loadStatRows } from '../src/server/stats/service.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

// doc/人事档案对照表与导入导出方案-20261118.md §4–§5, with fictional people only.
const origin = 'https://registers-fixture.invalid'
const regionUid = 'registers'
const day = 86_400_000
const now = Date.parse('2026-11-18T00:00:00Z')
const school = (id: string) => ({ system: 'fixture', table: 'schools', id })
const alice = '11010119900101004X'
const bob = '110101199001010015'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 28)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{ source: { system: 'fixture', table: 'users', id: 'hr' }, loginName: 'hr', displayName: '虚构人事', passwordHash, disabled: false, mustChangePassword: false,
    grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }] }] })
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at)
    VALUES ('term-1', 's1', '第一学期', '2025-2026', '2025-09-01', '2026-01-31', 1, 'x', 'x')`).run()
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const session = await startSession(db, 'hr', password, now, day)
  assert.ok(session)
  const hr = { Cookie: '__Host-platform_session=' + session.token }
  const upload = (path: string, data: Buffer, query = '') => request(app, 'POST', '/api/schools/s1/registers/' + path + query, { ...hr, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('虚构登记表.xlsx') }, data)
  return { db, app, hr, keys, upload }
}

const record = (kind: ProfileRecord['kind'], values: Record<string, string | number>, period: Partial<Pick<ProfileRecord, 'validFrom' | 'validTo'>> = {}, uid = kind + Math.random()): ProfileRecord => ({
  recordUid: uid, personUid: 'p', schoolUid: 's1', revision: 1, kind, values, attachments: [], status: 'confirmed', datePrecision: period.validFrom ? (period.validFrom.length === 10 ? 'day' : 'month') : 'unknown',
  validFrom: period.validFrom ?? null, validTo: period.validTo ?? null, basis: '虚构', source: null })
// Two fictional teachers, written in the bureau's 附件1 layout by the exporter itself.
function fictionalPeople(): PersonFile[] {
  const credential = record('credential', { 学段: '小学', 学科: '语文', 证书号码: '20103200000000001', 证书状态: '有效', 核实状态: '已核实' }, {}, 'cred-1')
  return [{
    personUid: 'a', name: '虚构甲', schoolName: '虚构学校', ownership: '公办', activeTerm: { termUid: 'term-1', startDate: '2025-09-01', endDate: '2026-01-31' }, records: [
      record('basic', { 姓名: '虚构甲', 身份证号码: alice, 性别: '女', 民族: '汉族', 籍贯: '江苏宿迁', 政治面貌: '中共党员', 入党时间: '2015-07-01', 本县入编时间: '2012-08', 联系电话: '13800000001' }),
      record('education', { 学习形式: '全日制', 学历: '专科', 毕业日期: '2012-07', 毕业院校: '虚构师范学院', 专业: '小学教育', 取得状态: '已取得', 核实状态: '已核实' }),
      record('education', { 学习形式: '非全日制', 学历: '本科', 毕业日期: '2016-06', 毕业院校: '虚构大学', 专业: '汉语言文学', 取得状态: '已取得', 核实状态: '已核实' }),
      credential,
      record('registration', { 资格记录号: 'cred-1', 注册结论: '已注册' }, { validFrom: '2021-09-01', validTo: '2026-09-01' }),
      record('title', { 职称: '一级教师', 学科: '语文', 获得日期: '2019-12-01' }),
      record('employment', { 人员性质: '事业编制', 编制单位: '虚构学校', 实际工作单位: '虚构学校', 人员状态: '在职', 是否在岗: '是', 岗位类别: '教学岗' }, { validFrom: '2012-09-01' }),
      record('teaching', { 学期编号: 'term-1', 任教学校: '虚构学校', 年级: '三年级', 班级: '三年级2班', 学科: '语文', 周课时: 6, 是否班主任: '是', 核实状态: '已核实' }, { validFrom: '2025-09-01' }),
      record('teaching', { 学期编号: 'term-1', 任教学校: '虚构学校', 年级: '三年级', 班级: '三年级3班', 学科: '道德与法治', 周课时: 2, 是否班主任: '否', 核实状态: '已核实' }, { validFrom: '2025-09-01' }),
      record('experience', { 工作单位: '虚构中心小学', 核实状态: '已核实' }, { validFrom: '2012-09', validTo: '2018-08' }),
      record('experience', { 工作单位: '虚构学校', 核实状态: '已核实' }, { validFrom: '2018-08' }),
    ] }, {
    personUid: 'b', name: '虚构乙', schoolName: '虚构学校', ownership: '公办', activeTerm: null, records: [
      record('basic', { 姓名: '虚构乙', 身份证号码: bob, 性别: '男', 民族: '回族', 联系电话: '13800000002' }),
      record('education', { 学习形式: '全日制', 学历: '本科', 毕业日期: '2014-07', 毕业院校: '虚构大学', 专业: '数学', 取得状态: '已取得', 核实状态: '已核实' }),
    ] }]
}
async function cells(buffer: Buffer) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(buffer).buffer)
  const sheet = workbook.worksheets[0]
  const rows: string[][] = []
  sheet.eachRow((row, number) => { if (number >= 6) rows.push((row.values as unknown[]).slice(1).map(value => value === null || value === undefined ? '' : String(value))) })
  return { sheet, rows }
}

test('dates and teaching lines are read in the ways the registers write them', () => {
  assert.deepEqual(readDate('20240901'), { value: '2024-09-01', precision: 'day' })
  assert.deepEqual(readDate('197102'), { value: '1971-02', precision: 'month' })
  assert.deepEqual(readDate('197102.0'), { value: '1971-02', precision: 'month' })
  assert.deepEqual(readDate('2024年9月1日'), { value: '2024-09-01', precision: 'day' })
  assert.equal(readDate('不详'), null)
  assert.deepEqual(parseTeachingLine('三年级2班语文6节'), { 年级: '三年级', 班级: '2班', 学科: '语文', 周课时: 6 })
  assert.deepEqual(parseTeachingLine('年级一 班级2 数学6'), { 年级: '一年级', 班级: '2班', 学科: '数学', 周课时: 6 })
  assert.equal(parseTeachingLine('看不懂的一行'), null)
})

test('附件1 round trip: an exported register imports into an empty school and exports back the same', async t => {
  const { db, app, hr, upload } = await setup(t)
  const original = await exportRegister('basicInfo', fictionalPeople(), '虚构学校', 2025, db, () => now)
  const { sheet, rows: originalRows } = await cells(original)
  assert.equal(sheet.getCell(3, 11).value, '学历', 'a two-level header keeps its parent')
  assert.equal(String(originalRows[0][10]).split('\n').length, 4, '全日制学历及专业 is four lines')

  const preview = await upload('basicInfo/import-preview', original, '?mode=initial')
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.deepEqual(preview.body.summary, { create: 2, update: 0, skip: 0, error: 0, choose: 0 })
  assert.equal(JSON.stringify(preview.body).includes(alice), false, 'identity numbers are masked in the preview')
  const kinds = preview.body.rows[0].changes.map((change: { kind: string }) => change.kind)
  for (const kind of ['basic', 'education', 'credential', 'registration', 'title', 'employment', 'teaching', 'experience']) assert.ok(kinds.includes(kind), kind + ' in ' + kinds.join(',') + JSON.stringify(preview.body.rows[0].issues))
  assert.equal(kinds.filter((kind: string) => kind === 'education').length, 2)
  assert.equal(kinds.filter((kind: string) => kind === 'teaching').length, 2)

  const applied = await upload('basicInfo/import-apply', original, '?mode=initial')
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.deepEqual([applied.body.applied, applied.body.failures], [2, []], JSON.stringify(applied.body.failures))
  const people = db.prepare<[], number>("SELECT count(*) FROM people_school_affiliations WHERE school_uid = 's1'").pluck().get()
  assert.equal(people, 2)
  const statuses = db.prepare<[], { kind: string; status: string }>('SELECT kind, status FROM hr_records ORDER BY kind').all()
  assert.ok(statuses.filter(row => row.kind === 'teaching').every(row => row.status === 'confirmed'), 'teaching takes the term dates and is confirmed')
  assert.ok(db.prepare<[], number>("SELECT count(*) FROM hr_record_versions v JOIN hr_records r USING (record_uid)").pluck().get() as number >= statuses.length, 'every record has its history')

  const exported = await request(app, 'GET', '/api/schools/s1/registers/basicInfo/export', hr)
  assert.equal(exported.status, 200)
  const { rows: roundTrip } = await cells(exported.body as Buffer)
  const byName = (rows: string[][], name: string) => rows.find(row => row[2] === name) as string[]
  for (const name of ['虚构甲', '虚构乙']) {
    const before = byName(originalRows, name)
    const after = byName(roundTrip, name)
    // Every column comes back the same except 序号 (row order) and the columns that are not imported.
    for (const index of [2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 25, 26, 27, 28, 32, 33, 34]) assert.equal(after[index], before[index], name + ' column ' + index)
  }

  const again = await upload('basicInfo/import-preview', original, '?mode=initial')
  assert.deepEqual(again.body.summary, { create: 0, update: 0, skip: 2, error: 0, choose: 0 }, 'people already in the school are skipped (Q9)')
})

test('update only the chosen columns, by identity number; a broken identity number stops that row', async t => {
  const { db, upload } = await setup(t)
  const original = await exportRegister('basicInfo', fictionalPeople(), '虚构学校', 2025, db, () => now)
  await upload('basicInfo/import-apply', original, '?mode=initial')
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(original).buffer)
  const sheet = workbook.worksheets[0]
  const rowOf = (name: string) => { let found = 0; sheet.eachRow((row, number) => { if (row.getCell(3).value === name) found = number }); return found }
  sheet.getCell(rowOf('虚构甲'), 34).value = '13900000009'
  sheet.getCell(rowOf('虚构甲'), 6).value = '回族'
  sheet.getCell(rowOf('虚构乙'), 5).value = '123'
  const changed = Buffer.from(await workbook.xlsx.writeBuffer())
  const preview = await upload('basicInfo/import-preview', changed, '?mode=update&columns=phone')
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  const alicePlan = preview.body.rows.find((row: { name: string }) => row.name === '虚构甲')
  assert.equal(alicePlan.action, 'update', JSON.stringify(alicePlan))
  assert.deepEqual(alicePlan.changes.flatMap((change: { fields: { field: string; after: string }[] }) => change.fields.map(field => field.field + '=' + field.after)), ['联系电话=13900000009'], '民族 was not chosen, so it does not change')
  assert.equal(preview.body.rows.find((row: { name: string }) => row.name === '虚构乙').action, 'error')
})

test('附件4 updates by school and name: shared names are chosen by hand, written forms become standard values', async t => {
  const { db, keys, upload } = await setup(t)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'p', id: '1' }, schoolSource: school('1'), identity: alice, name: '虚构丙' },
    { source: { system: 'hr', table: 'p', id: '2' }, schoolSource: school('1'), identity: bob, name: '虚构丙' },
  ] }, keys, 1, 'tester')
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('结果表')
  sheet.addRow(['虚构学校 2025 年度考核结果登记表'])
  sheet.addRow(['单位（盖公章）：虚构学校'])
  sheet.addRow(['本校序号', '学校名称', '姓名', '职务、岗位', '考核等次', '性别', '民族', '出生年月', '工作年月', '工作性质', '公、民办', '最高学历的层次', '何年、何校、何专业、何形式毕业', '何年何职称', '教师证', '普通话', '入党年月', '编制所在学校', '备注'])
  sheet.addRow([1, '虚构学校', '虚构丙', '教师', '优秀', '女', '汉', 199001, 201209, '国干', '公办', '本科', '2012虚构大学中文函授', '19一级', '小学', '二甲', '', '虚构学校', '13800000003'])
  const file = Buffer.from(await workbook.xlsx.writeBuffer())
  const columns = 'gender,ethnicity,birth,workStart,workNature,putonghua,remark'
  const first = await upload('assessment/import-preview', file, '?mode=update&columns=' + columns)
  assert.equal(first.status, 200, JSON.stringify(first.body))
  const row = first.body.rows[0]
  assert.deepEqual([row.action, row.candidates.length], ['choose', 2])
  const chosen = row.candidates[1].personUid as string
  const resolved = await upload('assessment/import-apply', file, '?mode=update&columns=' + columns + '&resolutions=' + encodeURIComponent(JSON.stringify({ [row.rowNumber]: chosen })))
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body))
  assert.deepEqual([resolved.body.applied, resolved.body.failures], [1, []], JSON.stringify(resolved.body.failures))
  const basic = JSON.parse(db.prepare<[string], string>("SELECT values_json FROM hr_records WHERE person_uid = ? AND kind = 'basic'").pluck().get(chosen) as string)
  assert.deepEqual([basic.民族, basic.普通话等级, basic.出生日期, basic.参加工作时间, basic.联系电话], ['汉族', '二级甲等', '1990-01', '2012-09', '13800000003'])
  const employment = JSON.parse(db.prepare<[string], string>("SELECT values_json FROM hr_records WHERE person_uid = ? AND kind = 'employment'").pluck().get(chosen) as string)
  assert.equal(employment.工作性质, '国干', 'the custom field 工作性质 is filled')
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE person_uid = ?").pluck().get(row.candidates[0].personUid), 0, 'the other person of the same name is untouched')
  assert.equal(db.prepare<[], string>("SELECT status FROM hr_registration_batches").pluck().get(), 'applied')
})

test('statistics read the HR archive first, keep payroll-only fields from the migrated row, and fall back per school', async t => {
  const { db, upload } = await setup(t)
  registerSchool(db, { uid: 's2', name: '虚构二校', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const worksheet = (schoolUid: string, n: number, values: Record<string, string>) => db.prepare(`INSERT INTO hr_worksheet_rows (uid, school_uid, table_name, row_uid, base_json, values_json, revision, updated_by, updated_at)
    VALUES (?, ?, '人事信息', ?, NULL, ?, 1, 'tester', 'x')`).run('w' + n, schoolUid, 'r' + n, JSON.stringify(values))
  worksheet('s1', 1, { 姓名: '虚构甲', 身份证号码: alice, 性别: '男', 薪级: '20级', 人员状态: '在职' })
  worksheet('s1', 2, { 姓名: '只在迁入数据里', 人员状态: '在职' })
  worksheet('s2', 3, { 姓名: '虚构二校人', 人员状态: '在职', 性别: '女' })
  await upload('basicInfo/import-apply', await exportRegister('basicInfo', fictionalPeople(), '虚构学校', 2025, db, () => now), '?mode=initial')
  const { rows, sources } = loadStatRows(db, ['s1', 's2'])
  assert.deepEqual(sources, { archivePeople: 2, migratedPeople: 2 })
  assert.deepEqual(rows.map(row => [row.school, row.values.姓名]), [['虚构二校', '虚构二校人'], ['虚构学校', '虚构甲'], ['虚构学校', '虚构乙'], ['虚构学校', '只在迁入数据里']],
    'people in the archive come from it once; people not yet in it come from the migrated rows')
  const first = rows.find(row => row.values.姓名 === '虚构甲')?.values ?? {}
  assert.deepEqual([first.性别, first.薪级, first.最高学历, first.职称, first.人员状态], ['女', '20级', '本科', '一级教师', '在职'], 'archive values win; 薪级 stays from the migrated row')
  assert.equal(rows.filter(row => row.values.姓名 === '虚构甲').length, 1, 'a person in both is counted once')
})
