import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { buildPersonnelSnapshot } from '../src/server/people/payroll-publication.js'
import type { ProfileRecord } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { exportRegister, parseTeachingLine, readDate, readRegister, resolveRegisterColumns, type PersonFile } from '../src/server/people/registers.js'
import { initializeRegion } from '../src/server/regions.js'
import { createCustomFields } from '../src/server/people/custom-fields.js'
import { createStatService, loadStatRows } from '../src/server/stats/service.js'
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
  const db = openPlatformDatabase(':memory:', 30)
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
  assert.deepEqual(parseTeachingLine('高一(2)班数学6节'), { 年级: '高一', 班级: '2班', 学科: '数学', 周课时: 6 })
  assert.deepEqual(parseTeachingLine('七（1）班道德与法治4'), { 年级: '七年级', 班级: '1班', 学科: '道德与法治', 周课时: 4 })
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

  // Month-end payroll snapshot works immediately after initial import without stalling on unconfirmed employment records.
  const snapshot = buildPersonnelSnapshot(db, { schoolUid: 's1', code: '100001', name: '虚构学校' }, '2026-10', now)
  assert.equal(snapshot.rows.length, 2)
  assert.ok(snapshot.rows.every(row => row.status === '在职'))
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

  // A person in the archive without 职称 does not inherit a stale 职称 from the migrated worksheet row.
  worksheet('s1', 4, { 姓名: '虚构乙', 身份证号码: bob, 性别: '男', 职称: '高级教师', 岗位职务: '副校长', 薪级: '18级', 人员状态: '在职' })
  const { rows: rowsAfter } = loadStatRows(db, ['s1'])
  const second = rowsAfter.find(row => row.values.姓名 === '虚构乙')?.values ?? {}
  assert.equal(second.职称, undefined, 'blank archive 职称 is not overwritten by stale migrated 职称')
  assert.equal(second.岗位职务, undefined, 'blank archive 岗位职务 is not overwritten by stale migrated 岗位职务')
  assert.equal(second.薪级, '18级', 'payroll-only 薪级 is still supplemented')
})

test('education blank lines stay aligned, dual degrees are both kept, suspected identity numbers and unknown options are refused in preview, and YYYYMM does not downgrade YYYY-MM-DD', async t => {
  const { db, app, hr, upload } = await setup(t)
  const colsRes = await request(app, 'GET', '/api/schools/s1/registers/basicInfo/columns', hr)
  const colIds = (colsRes.body.columns as { id: string }[]).map(c => c.id)
  for (const expected of ['credentialStage', 'credentialRegistration', 'appointingUnit', 'postSince', 'offDutySince', 'headTeacher']) {
    assert.ok(colIds.includes(expected), expected + ' is selectable in update mode')
  }

  // Initial import with: blank 毕业院校 on line 3 of fulltimeEducation, two non-fulltime bachelor degrees (8 lines) in highestEducation,
  // and open-ended registration period.
  const baseBuf = await exportRegister('basicInfo', [fictionalPeople()[0]], '虚构学校', 2025, db, () => now)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Uint8Array.from(baseBuf).buffer)
  const sheet = wb.worksheets[0]
  sheet.getCell(6, 11).value = '201207\n专科\n\n小学教育'
  sheet.getCell(6, 12).value = '201606\n本科\n虚构大学\n汉语言文学\n201906\n本科\n第二虚构大学\n数学与应用数学'
  sheet.getCell(6, 20).value = '20210901-至今'
  const imported = await upload('basicInfo/import-apply', Buffer.from(await wb.xlsx.writeBuffer()), '?mode=initial')
  assert.deepEqual([imported.body.applied, imported.body.failures], [1, []])

  const eduRows = db.prepare<[], { values_json: string }>("SELECT values_json FROM hr_records WHERE kind = 'education' ORDER BY valid_from, rowid").all()
    .map(r => JSON.parse(r.values_json) as Record<string, string>)
  assert.equal(eduRows.length, 3, '1 fulltime + 2 non-fulltime degrees are stored separately')
  const ft = eduRows.find(e => e.学习形式 === '全日制')!
  assert.deepEqual([ft.学历, ft.毕业院校, ft.专业], ['专科', undefined, '小学教育'])
  const teachingRows = db.prepare<[], { values_json: string }>("SELECT values_json FROM hr_records WHERE kind = 'teaching'").all()
    .map(r => JSON.parse(r.values_json) as Record<string, string>)
  assert.equal(teachingRows.filter(r => r.是否班主任 === '是').length, 1, 'only one class is marked head teacher when multiple classes are taught')

  // Updating partyJoined with YYYYMM (201507) must not downgrade existing YYYY-MM-DD (2015-07-01).
  sheet.getCell(6, 9).value = '201507'
  const sameMonthPreview = await upload('basicInfo/import-preview', Buffer.from(await wb.xlsx.writeBuffer()), '?mode=update&columns=partyJoined')
  assert.equal(sameMonthPreview.body.rows[0].action, 'skip', 'YYYYMM matching the same month of an existing YYYY-MM-DD is not a downgrade')

  // Suspected 18-digit identity number in 备注 is rejected in preview.
  sheet.getCell(6, 36).value = '联系家属 ' + bob
  const idLeakPreview = await upload('basicInfo/import-preview', Buffer.from(await wb.xlsx.writeBuffer()), '?mode=update&columns=remark')
  assert.equal(idLeakPreview.body.rows[0].action, 'error')
  assert.match(idLeakPreview.body.rows[0].reason, /疑似身份证号码/)

  // Unmapped / invalid option in 民族 is rejected in preview rather than silently written.
  sheet.getCell(6, 36).value = ''
  sheet.getCell(6, 6).value = '未知族'
  const badOptionPreview = await upload('basicInfo/import-preview', Buffer.from(await wb.xlsx.writeBuffer()), '?mode=update&columns=ethnicity')
  assert.equal(badOptionPreview.body.rows[0].action, 'error')
  assert.match(badOptionPreview.body.rows[0].reason, /不在对照表或标准选项里/)

  assert.ok(resolveRegisterColumns(db, 'basicInfo', () => now).length >= 36)
})

test('人事档案总表 (master) round-trips all fields including custom fields, and select-type custom fields automatically get a 按某某统计 report', async t => {
  const { db, app, hr, upload } = await setup(t)
  const custom = createCustomFields(db, () => now)
  custom.create({ kind: 'employment', name: '编制来源', type: 'select', options: ['统招', '特岗', '调入'] }, 'tester')

  const people = fictionalPeople()
  people[0].records.find(r => r.kind === 'employment')!.values.编制来源 = '特岗'
  people[0].records.find(r => r.kind === 'employment')!.values.工作性质 = '国干'
  const masterXlsx = await exportRegister('master', people, '虚构学校', 2025, db, () => now)

  const applied = await upload('master/import-apply', masterXlsx, '?mode=initial')
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.deepEqual([applied.body.applied, applied.body.failures], [2, []])

  const exportedAgain = await request(app, 'GET', '/api/schools/s1/registers/master/export', hr)
  assert.equal(exportedAgain.status, 200)

  const stats = createStatService(db, () => now)
  const defs = stats.definitions()
  assert.ok(defs.some(d => d.id === 'by-custom:编制来源' && d.name === '按编制来源统计'), 'select custom field gets its own report')
  const report = stats.run('by-custom:编制来源', ['s1'], false)
  assert.ok(report)
  assert.equal(report.result.rows.find(r => r.label === '特岗')?.values.合计, 1)
  const drilled = stats.drill('by-custom:编制来源', '特岗', '合计', ['s1'])
  assert.ok(drilled)
  assert.equal(drilled.people.length, 1)
  assert.equal(drilled.people[0].姓名, '虚构甲')
  assert.equal(drilled.people[0].编制来源, '特岗')
})

test('two-step school onboarding: Step 1 附件1 initial import + Step 2 附件4 supplement fills gaps without overwriting newer values, extracts birth date from ID, confirms appointments for stats, and skips retired/left staff', async t => {
  const { db, app, hr, upload } = await setup(t)
  // Clear manually inserted term so preset terms (2026 & 2027 Spring/Autumn) are automatically generated by the system.
  db.prepare("DELETE FROM acad_terms WHERE school_uid = 's1'").run()
  // Step 1: 附件1 initial import (虚构甲 has phone 13800000001 and appointment 副校长; 虚构乙 has blank phone).
  const step1People = fictionalPeople()
  step1People[0].records.push(record('appointment', { 职务类别: '行政管理', 岗位职务: '副校长', 任命单位: '县教育局', 批复文号: '教任〔2022〕1号', 是否兼任: '否', 依据: '文件' }, { validFrom: '2022-09-01' }))
  step1People[1].records.find(r => r.kind === 'basic')!.values.联系电话 = ''
  const annex1 = await exportRegister('master', step1People, '虚构学校', 2025, db, () => now)
  const res1 = await upload('master/import-apply', annex1, '?mode=initial')
  assert.deepEqual([res1.body.applied, res1.body.failures], [2, []])

  const presetTerms = (await request(app, 'GET', '/api/schools/s1/academic-terms', hr)).body as { termName: string; schoolYear: string }[]
  assert.deepEqual(
    presetTerms.map(item => item.termName),
    ['2026 年春季学期', '2026 年秋季学期', '2027 年春季学期', '2027 年秋季学期'],
  )
  const importedTeaching = db.prepare<[], string>("SELECT values_json FROM hr_records WHERE school_uid = 's1' AND kind = 'teaching' LIMIT 1").pluck().get()
  assert.ok(importedTeaching)
  assert.equal(JSON.parse(importedTeaching).学期编号, 'preset-s1-2026-autumn')

  // Exact day birth date was derived from the 18-digit ID card (19900101 -> 1990-01-01).
  const aliceBasic1 = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE kind = 'basic' AND json_extract(values_json, '$.姓名') = '虚构甲'").pluck().get()!)
  assert.equal(aliceBasic1.出生日期, '1990-01-01')

  // Step 2: last year's 附件4 with:
  // - 虚构甲: older phone 13799999999 (must NOT overwrite 13800000001), 工作年月 201008, 工作性质 国干, 普通话 一乙, 编制所在学校 虚构中心校
  // - 虚构乙: fills missing phone 13688888888, 职务 教研组长, 工作年月 201409, 普通话 二甲
  // - 已退休老教师: not in 附件1, must be skipped cleanly instead of erroring
  const wb4 = new ExcelJS.Workbook()
  const s4 = wb4.addWorksheet('结果表')
  s4.addRow(['虚构学校 2024 年度考核结果登记表'])
  s4.addRow(['单位（盖公章）：虚构学校'])
  s4.addRow(['本校序号', '学校名称', '姓名', '职务、岗位', '考核等次', '性别', '民族', '出生年月', '工作年月', '工作性质', '公、民办', '最高学历的层次', '何年、何校、何专业、何形式毕业', '何年何职称', '教师证', '普通话', '入党年月', '编制所在学校', '备注'])
  s4.addRow([1, '虚构学校', '虚构甲', '教师', '优秀', '女', '汉', 199001, 201008, '国干', '公办', '本科', '', '19一级', '小学', '一乙', 201507, '虚构中心校', '13799999999'])
  s4.addRow([2, '虚构学校', '虚构乙', '教研组长', '合格', '男', '回', 199001, 201409, '国干', '公办', '本科', '', '', '', '二甲', '', '虚构学校', '13688888888'])
  s4.addRow([3, '虚构学校', '已退休老教师', '教师', '合格', '男', '汉', 196405, 198408, '国干', '公办', '专科', '', '10高级', '小学', '二乙', '', '虚构学校', '13500000000'])
  const annex4 = Buffer.from(await wb4.xlsx.writeBuffer())

  const preview2 = await upload('assessment/import-preview', annex4, '?mode=supplement')
  assert.equal(preview2.status, 200, JSON.stringify(preview2.body))
  assert.deepEqual(preview2.body.summary, { create: 0, update: 2, skip: 1, error: 0, choose: 0 })

  const res2 = await upload('assessment/import-apply', annex4, '?mode=supplement')
  assert.deepEqual([res2.body.applied, res2.body.failures], [2, []])

  const aliceBasic2 = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE kind = 'basic' AND json_extract(values_json, '$.姓名') = '虚构甲'").pluck().get()!)
  assert.equal(aliceBasic2.联系电话, '13800000001', 'newer phone from 附件1 is NOT overwritten by last year 附件4')
  assert.equal(aliceBasic2.出生日期, '1990-01-01', 'exact birth date from ID is preserved')
  assert.equal(aliceBasic2.参加工作时间, '2010-08', 'missing 工作年月 is filled from 附件4')
  assert.equal(aliceBasic2.普通话等级, '一级乙等', 'missing 普通话 is filled and mapped to standard value')

  const aliceEmp = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records r JOIN people_persons p USING (person_uid) WHERE r.kind = 'employment' AND p.name = '虚构甲'").pluck().get()!)
  assert.equal(aliceEmp.工作性质, '国干')
  assert.equal(aliceEmp.编制单位, '虚构中心校', 'placeholder unverified school name is updated to actual 编制所在学校')

  const bobBasic2 = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE kind = 'basic' AND json_extract(values_json, '$.姓名') = '虚构乙'").pluck().get()!)
  assert.equal(bobBasic2.联系电话, '13688888888', 'blank phone in 附件1 is filled from 附件4')

  // Confirmed appointments are immediately visible in 统计分析.
  const { rows } = loadStatRows(db, ['s1'])
  assert.equal(rows.find(r => r.values.姓名 === '虚构甲')?.values.岗位职务, '副校长', 'existing 附件1 appointment was not overwritten by 附件4')
  assert.equal(rows.find(r => r.values.姓名 === '虚构乙')?.values.岗位职务, '教研组长', 'missing appointment was filled and confirmed for statistics')
})

test('工资花名册 (payrollRoster) imports only the 6 specified columns, and 事业单位工作人员信息表 (staffInfo) is export-only', async t => {
  const { db, app, hr, upload } = await setup(t)
  // Step 1: initial import of 附件1 so 虚构甲 and 虚构乙 exist in the school.
  const step1People = fictionalPeople()
  step1People[0].records.push(record('appointment', { 职务类别: '行政管理', 岗位职务: '校长', 任命单位: '县教育局', 批复文号: '教任〔2014〕1号', 是否兼任: '否', 依据: '文件' }, { validFrom: '2014-08-01' }))
  step1People[0].records.find(r => r.kind === 'basic')!.values.进本单位时间 = '2014-08'
  step1People[0].records.find(r => r.kind === 'employment')!.values.编制类别 = '全拨'
  step1People[0].records.find(r => r.kind === 'employment')!.values.聘期内合同起止时间 = '2026.08-2031.08'
  const annex1 = await exportRegister('master', step1People, '虚构学校', 2025, db, () => now)
  const res1 = await upload('master/import-apply', annex1, '?mode=initial')
  assert.deepEqual([res1.body.applied, res1.body.failures], [2, []])

  // staffInfo (附件2) is export-only and refuses import.
  assert.equal((await upload('staffInfo/import-preview', annex1, '?mode=supplement')).status, 400)

  // Step 2: 工资花名册 (payrollRoster) with all 21 columns and a trailing 合计 row.
  // Only 工作时间, 工作年限, 应计学龄, 工资职级 (→ 现聘岗位等级), 任职时间 (→ 现岗位等级聘用时间), 级别档次 (→ 薪级) are imported.
  const wbRoster = new ExcelJS.Workbook()
  const sRoster = wbRoster.addWorksheet('花名册')
  sRoster.addRow(['虚构学校　（截止：2025.11）'])
  sRoster.addRow([
    '序号', '单位名称', '人员\n编号', '姓名', '最高\n学历', '工作\n时间', '工作\n年限', '应计\n学龄',
    '工资\n类型', '工资\n职级', '性别', '任职\n时间', '级别\n档次', '本人\n身份', '出生\n年月',
    '工资\n总额', '职务\n工资', '级别\n工资', '义教\n津贴', '义教\n补贴', '备注',
  ])
  sRoster.addRow([
    1, '虚构学校', '6105310001', '虚构甲', '本科', '1990.08', 36, '--',
    '事业(义教)', '专技5级', '女', '2020.12', '35 级', '国干', '1970.07',
    9899.0, 4219.0, 3352.0, 1343.0, 985.0, '',
  ])
  sRoster.addRow([
    2, '虚构学校', '6105310028', '虚构乙', '大专', '1998.08', 28, '4 年',
    '事业(义教)', '专技8级', '男', '2022.05', '28 级', '国干', '1972.12',
    8575.0, 2935.0, 3479.0, 1176.0, 985.0, '',
  ])
  sRoster.addRow(['合计', '', '', '', '', '', '', '', '', '', '', '', '', '', '', 803593.0, 320467.0, 260948.0, 117768.0, 104410.0, ''])
  const bufRoster = Buffer.from(await wbRoster.xlsx.writeBuffer())

  const preview = await upload('payrollRoster/import-preview', bufRoster, '?mode=supplement')
  assert.equal(preview.status, 200, JSON.stringify(preview.body))
  assert.deepEqual(preview.body.summary, { create: 0, update: 2, skip: 0, error: 0, choose: 0 })

  const applied = await upload('payrollRoster/import-apply', bufRoster, '?mode=supplement')
  assert.deepEqual([applied.body.applied, applied.body.failures], [2, []], JSON.stringify(applied.body.failures))

  const { rows } = loadStatRows(db, ['s1'])
  const rowA = rows.find(r => r.values.姓名 === '虚构甲')?.values ?? {}
  assert.deepEqual(
    [rowA.出生日期, rowA.参加工作时间, rowA.工作年限, rowA.工龄, rowA.应计学龄, rowA.岗位职务, rowA.职级, rowA.岗位等级聘用时间, rowA.薪级],
    ['1990-01-01', '1990-08', '36', '36', undefined, '校长', '专技五级', '2020-12', '35 级'],
    '专技5级 normalises to 专技五级, -- is ignored for 应计学龄, and 出生年月 1970.07 in payrollRoster is ignored',
  )
  const rowB = rows.find(r => r.values.姓名 === '虚构乙')?.values ?? {}
  assert.deepEqual(
    [rowB.参加工作时间, rowB.工作年限, rowB.应计学龄, rowB.岗位职务, rowB.职级, rowB.岗位等级聘用时间, rowB.薪级],
    ['1998-08', '28', '4 年', '教师', '专技八级', '2022-05', '28 级'],
  )

  const exported = await request(app, 'GET', '/api/schools/s1/registers/staffInfo/export?year=2025', hr)
  assert.equal(exported.status, 200)
  const outWb = new ExcelJS.Workbook()
  await outWb.xlsx.load(Uint8Array.from(exported.body as Buffer).buffer)
  const outSheet = outWb.worksheets[0]
  const rowOfA = [4, 5].find(r => outSheet.getCell(r, 3).value === '虚构甲')!
  assert.equal(outSheet.getCell(rowOfA, 8).value, '专技五级')
  assert.equal(outSheet.getCell(rowOfA, 9).value, '2020.12')
  assert.equal(outSheet.getCell(rowOfA, 10).value, '校长201408')
  assert.equal(outSheet.getCell(rowOfA, 12).value, '全拨')
  assert.equal(outSheet.getCell(rowOfA, 17).value, '2014.08')
  assert.equal(outSheet.getCell(rowOfA, 18).value, '2026.08-2031.08')
  assert.equal(outSheet.getCell(rowOfA, 19).value, '', '党政纪处分情况 is never stored and exports blank')

  // Live spreadsheet view endpoint returns columns and rows matching the archive.
  const viewRes = await request(app, 'GET', '/api/schools/s1/registers/staffInfo/view', hr)
  assert.equal(viewRes.status, 200)
  const viewBody = viewRes.body as { title: string; columns: { id: string; label: string }[]; rows: { name: string; cells: Record<string, string> }[] }
  assert.equal(viewBody.title, '事业单位工作人员信息表')
  const viewRowA = viewBody.rows.find(r => r.name === '虚构甲')!
  assert.equal(viewRowA.cells.postLevel, '专技五级')
  assert.equal(viewRowA.cells.postLevelSince, '2020.12')
  assert.equal(viewRowA.cells.jobAndSince, '校长201408')
})

test('初始化状态跟踪 (registers/status) 与真实表格格式容错', async t => {
  const { db, app, hr, upload } = await setup(t)
  const status0 = (await request(app, 'GET', '/api/schools/s1/registers/status', hr)).body as {
    peopleCount: number
    importedForms: string[]
    initialized: boolean
  }
  assert.deepEqual(status0, { peopleCount: 0, importedForms: [], initialized: false })

  // Parse real-world quirks: 5-digit date 19998, 7-digit dates 2012074 / 2004415, "2025年评聘",
  // swapped school/degree lines in 4-line education, shorthand 岗位类别 "教学", and multi-item / 2-digit / range / kindergarten teaching lines.
  assert.deepEqual(readDate('19998.0'), { value: '1999-08', precision: 'month' })
  assert.deepEqual(readDate('2012074'), { value: '2012-07', precision: 'month' })
  assert.deepEqual(readDate('2004415'), { value: '2004-04-15', precision: 'day' })
  assert.deepEqual(readDate('2025年评聘'), { value: '2025', precision: 'year' })
  assert.deepEqual(parseTeachingLine('32道法2'), { 年级: '三年级', 班级: '2班', 学科: '道法', 周课时: 2 })
  assert.deepEqual(parseTeachingLine('71-73心理1'), { 年级: '七年级', 班级: '1-3班', 学科: '心理', 周课时: 1 })
  assert.deepEqual(parseTeachingLine('大班1音乐2'), { 年级: '大班', 班级: '1班', 学科: '音乐', 周课时: 2 })
  assert.deepEqual(parseTeachingLine('大班游戏4'), { 年级: '大班', 班级: '全年级', 学科: '游戏', 周课时: 4 })

  const templateBuf = await exportRegister('basicInfo', [fictionalPeople()[0]], '虚构学校', 2025, db, () => now)
  const wb1 = new ExcelJS.Workbook()
  await wb1.xlsx.load(Uint8Array.from(templateBuf).buffer)
  const s1 = wb1.worksheets[0]
  // Row 6 is the first data row in basicInfo: inject real-world quirks into the cells
  s1.getCell(6, 11).value = '199807\n虚构师范\n中师\n普师'
  s1.getCell(6, 12).value = '2012074\n本科\n虚构师大\n汉语言'
  s1.getCell(6, 13).value = 19998.0
  s1.getCell(6, 16).value = '2025年评聘'
  s1.getCell(6, 17).value = '小学'
  s1.getCell(6, 18).value = '小学教育'
  s1.getCell(6, 19).value = ''
  s1.getCell(6, 20).value = ''
  s1.getCell(6, 26).value = '教学'
  s1.getCell(6, 27).value = '12语文7   12美术2\n32道法2\n大班游戏4'
  s1.getCell(6, 35).value = '（202402 虚构学校 借用）'
  const buf1 = Buffer.from(await wb1.xlsx.writeBuffer())
  const r1 = await upload('basicInfo/import-apply', buf1, '?mode=initial')
  assert.deepEqual([r1.body.applied, r1.body.failures], [1, []], JSON.stringify(r1.body))

  const status1 = (await request(app, 'GET', '/api/schools/s1/registers/status', hr)).body as { initialized: boolean; importedForms: string[] }
  assert.equal(status1.initialized, false)
  assert.deepEqual(status1.importedForms, ['basicInfo'])

  const wb4 = new ExcelJS.Workbook()
  const s4 = wb4.addWorksheet('结果表')
  s4.addRow(['年度考核结果登记表'])
  s4.addRow(['单位：虚构学校'])
  s4.addRow(['本校序号', '学校名称', '姓名', '职务、岗位', '考核等次', '性别', '民族', '出生年月', '工作年月', '工作性质', '公、民办', '最高学历的层次', '何年、何校、何专业、何形式毕业', '何年何职称', '教师证', '普通话', '入党年月', '编制所在学校', '备注'])
  s4.addRow([1, '虚构学校', '虚构甲', '教师', '合格', '女', '汉', 199001, 200404, '国干', '公办', '本科', '', '', '', '二甲', '', '虚构学校', '13800000001'])
  const buf4 = Buffer.from(await wb4.xlsx.writeBuffer())
  await upload('assessment/import-apply', buf4, '?mode=supplement')

  const wbR = new ExcelJS.Workbook()
  const sR = wbR.addWorksheet('花名册')
  sR.addRow(['虚构学校'])
  sR.addRow(['序号', '单位名称', '人员编号', '姓名', '最高学历', '工作时间', '工作年限', '应计学龄', '工资类型', '工资职级', '性别', '任职时间', '级别档次'])
  sR.addRow([1, '虚构学校', '6105310001', '虚构甲', '本科', '2004.04', 22, '--', '事业(义教)', '专技8级', '女', '2025.01', '28 级'])
  const bufR = Buffer.from(await wbR.xlsx.writeBuffer())
  await upload('payrollRoster/import-apply', bufR, '?mode=supplement')

  const status3 = (await request(app, 'GET', '/api/schools/s1/registers/status', hr)).body as { initialized: boolean; importedForms: string[] }
  assert.equal(status3.initialized, true)
  assert.deepEqual(status3.importedForms.sort(), ['assessment', 'basicInfo', 'payrollRoster'])
})

test('三表批量初始化 (init-preview / init-apply) 按表头自动识别、按优先级自动取舍合并、支持 Option B，且 detect-columns 支持人事档案按列批量更新', async t => {
  const { db, app, hr } = await setup(t)
  const postJson = (path: string, body: unknown) =>
    request(app, 'POST', '/api/schools/s1/registers/' + path, { ...hr, Origin: origin, 'Content-Type': 'application/json' }, JSON.stringify(body))

  const people = fictionalPeople()
  people[0].records.push(record('appointment', { 职务类别: '行政管理', 岗位职务: '副校长', 任命单位: '县教育局', 批复文号: '教任〔2022〕1号', 是否兼任: '否', 依据: '文件' }, { validFrom: '2022-09-01' }))
  people[1].records.find(r => r.kind === 'basic')!.values.联系电话 = ''
  const basicBuf = await exportRegister('basicInfo', people, '虚构学校', 2025, db, () => now)

  const wbAssess = new ExcelJS.Workbook()
  const sAssess = wbAssess.addWorksheet('Sheet1')
  sAssess.addRow(['年度考核结果登记表'])
  sAssess.addRow(['单位：虚构学校'])
  sAssess.addRow(['本校序号', '学校名称', '姓名', '职务、岗位', '考核等次', '性别', '民族', '出生年月', '工作年月', '工作性质', '公、民办', '最高学历的层次', '何年、何校、何专业、何形式毕业', '何年何职称', '教师证', '普通话', '入党年月', '编制所在学校', '备注'])
  sAssess.addRow([1, '虚构学校', '虚构甲', '教师', '优秀', '女', '汉', 198801, 201109, '国干', '公办', '本科', '', '19一级', '小学', '一乙', 201401, '虚构中心校', '13799999999'])
  sAssess.addRow([2, '虚构学校', '虚构乙', '教研组长', '合格', '男', '回', 199001, 201409, '国干', '公办', '本科', '', '', '', '二甲', '', '虚构学校', '13688888888'])
  sAssess.addRow([3, '虚构学校', '已退休老教师', '教师', '合格', '男', '汉', 196405, 198408, '国干', '公办', '专科', '', '', '', '二乙', '', '虚构学校', '13500000000'])
  const assessBuf = Buffer.from(await wbAssess.xlsx.writeBuffer())

  const wbRoster = new ExcelJS.Workbook()
  const sRoster = wbRoster.addWorksheet('Sheet1')
  sRoster.addRow(['虚构学校'])
  sRoster.addRow(['序号', '单位名称', '人员编号', '姓名', '最高学历', '工作时间', '工作年限', '应计学龄', '工资类型', '工资职级', '性别', '任职时间', '级别档次', '本人身份', '出生年月', '工资总额'])
  sRoster.addRow([1, '虚构学校', '6105310001', '虚构甲', '大专', '2010.08', 16, '--', '事业(义教)', '专技5级', '女', '2020.12', '35 级', '国干', '1970.07', 9899])
  sRoster.addRow([2, '虚构学校', '6105310002', '虚构乙', '本科', '', 12, '4 年', '事业(义教)', '专技8级', '男', '2022.05', '28 级', '国干', '1990.01', 8575])
  sRoster.addRow([3, '虚构学校', '6105310099', '已调出教师', '本科', '2000.08', 26, '--', '事业(义教)', '专技7级', '女', '2018.01', '30 级', '国干', '1978.05', 9100])
  const rosterBuf = Buffer.from(await wbRoster.xlsx.writeBuffer())

  // Missing basicInfo is rejected with a clear message.
  const missingPrimary = await postJson('init-preview', {
    files: [{ fileName: '任意文件名A.xlsx', dataBase64: assessBuf.toString('base64') }],
  })
  assert.equal(missingPrimary.status, 400)
  assert.match(String(missingPrimary.body.message), /在编教职工基本信息登记表/)

  // Option B check: previewing with ONLY basicInfo succeeds and reports the 2 optional forms as missingOptionalForms.
  const singlePreview = await postJson('init-preview', {
    files: [{ fileName: '随便起名1.xlsx', dataBase64: basicBuf.toString('base64') }],
  })
  assert.equal(singlePreview.status, 200, JSON.stringify(singlePreview.body))
  assert.equal(singlePreview.body.missingOptionalForms.length, 2)
  assert.deepEqual(singlePreview.body.summary, { create: 2, update: 0, skip: 0, error: 0, choose: 0 })

  // Shuffled 3-file batch preview + apply with arbitrary filenames:
  const batchPreview = await postJson('init-preview', {
    files: [
      { fileName: '文件C.xlsx', dataBase64: rosterBuf.toString('base64') },
      { fileName: '文件B.xlsx', dataBase64: assessBuf.toString('base64') },
      { fileName: '文件A.xlsx', dataBase64: basicBuf.toString('base64') },
    ],
  })
  assert.equal(batchPreview.status, 200, JSON.stringify(batchPreview.body))
  assert.deepEqual(batchPreview.body.summary, { create: 2, update: 0, skip: 0, error: 0, choose: 0 })
  const assessMeta = (batchPreview.body.files as { form: string; matchedRows: number; discardedRows: number }[]).find(f => f.form === 'assessment')!
  const rosterMeta = (batchPreview.body.files as { form: string; matchedRows: number; discardedRows: number }[]).find(f => f.form === 'payrollRoster')!
  assert.deepEqual([assessMeta.matchedRows, assessMeta.discardedRows], [2, 1], 'retired person in assessment is automatically discarded')
  assert.deepEqual([rosterMeta.matchedRows, rosterMeta.discardedRows], [2, 1], 'transferred person in payrollRoster is automatically discarded')

  const batchApplied = await postJson('init-apply', {
    files: [
      { fileName: '文件C.xlsx', dataBase64: rosterBuf.toString('base64') },
      { fileName: '文件B.xlsx', dataBase64: assessBuf.toString('base64') },
      { fileName: '文件A.xlsx', dataBase64: basicBuf.toString('base64') },
    ],
  })
  assert.equal(batchApplied.status, 200, JSON.stringify(batchApplied.body))
  assert.deepEqual([batchApplied.body.applied, batchApplied.body.failures], [2, []])

  // Status immediately turns initialized = true so the 初始化 menu hides.
  const statusAfter = (await request(app, 'GET', '/api/schools/s1/registers/status', hr)).body as { initialized: boolean; peopleCount: number }
  assert.deepEqual([statusAfter.initialized, statusAfter.peopleCount], [true, 2])

  // Field priority & discard verification:
  const { rows } = loadStatRows(db, ['s1'])
  const aliceVals = rows.find(r => r.values.姓名 === '虚构甲')!.values
  assert.equal(aliceVals.出生日期, '1990-01-01', 'exact ID birth date wins over assessment 198801 and roster 1970.07')
  assert.equal(aliceVals.参加工作时间, '2010-08', 'payrollRoster 工作时间 2010.08 wins over assessment 工作年月 201109')
  assert.equal(aliceVals.联系电话, '13800000001', 'basicInfo phone wins over assessment old phone 13799999999')
  assert.equal(aliceVals.入党时间, '2015-07-01', 'basicInfo exact party date wins over assessment 201401')
  assert.equal(aliceVals.岗位职务, '副校长', 'basicInfo appointment wins over assessment 教师')
  assert.equal(aliceVals.职级, '专技五级', 'payrollRoster 工资职级 merged into the same appointment record')
  assert.equal(aliceVals.岗位等级聘用时间, '2020-12')
  assert.equal(aliceVals.薪级, '35 级')
  assert.equal(aliceVals.工作年限, '16')
  assert.equal(aliceVals.应计学龄, undefined, '-- is discarded')
  assert.equal(aliceVals.工作性质, '国干')
  const aliceBasic = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE kind = 'basic' AND json_extract(values_json, '$.姓名') = '虚构甲'").pluck().get()!)
  assert.equal(aliceBasic.普通话等级, '一级乙等', 'mapped from assessment 一乙')
  const aliceEmp = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records r JOIN people_persons p USING (person_uid) WHERE r.kind = 'employment' AND p.name = '虚构甲'").pluck().get()!)
  assert.equal(aliceEmp.编制单位, '虚构中心校', 'filled from assessment 编制所在学校')
  assert.equal(db.prepare<[], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND kind = 'teaching'").pluck().get(), 0, '任教信息 is discarded during batch initialization')
  assert.equal(db.prepare<[], number>("SELECT count(*) FROM hr_assessments WHERE school_uid = 's1'").pluck().get(), 0, '考核等次 is discarded during batch initialization')

  const bobVals = rows.find(r => r.values.姓名 === '虚构乙')!.values
  assert.equal(bobVals.参加工作时间, '2014-09', 'falls back to assessment 工作年月 when payrollRoster 工作时间 is blank')
  assert.equal(bobVals.联系电话, '13688888888', 'blank phone in basicInfo is filled from assessment 备注')
  assert.equal(bobVals.岗位职务, '教研组长', 'blank duty in basicInfo is filled from assessment and merged with payrollRoster 专技八级')
  assert.equal(bobVals.职级, '专技八级')
  assert.equal(bobVals.应计学龄, '4 年')

  // detect-columns endpoint for 人事档案 -> 批量更新字段:
  const detected = await request(app, 'POST', '/api/schools/s1/registers/detect-columns', { ...hr, Origin: origin, 'Content-Type': 'application/octet-stream' }, rosterBuf)
  assert.equal(detected.status, 200)
  assert.equal(detected.body.form, 'payrollRoster')
  assert.equal(detected.body.hasIdentity, false)
  assert.deepEqual((detected.body.columns as { id: string }[]).map(c => c.id), ['workStart', 'workingYears', 'schoolingYears', 'postLevel', 'postLevelSince', 'salaryGrade'])
})

test('numeric IDs and ambiguous General YYYY.1 dates are rejected, 0.00 dates read as October, sparse xlsx works, and transferred teachers can be imported into s2', async t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校1', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校2', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: (['1', '2'] as const).map(id => ({
      source: { system: 'fixture', table: 'users', id: 'hr' + id },
      loginName: 'hr' + id,
      displayName: '虚构人事' + id,
      passwordHash,
      disabled: false,
      mustChangePassword: false,
      grants: [{ scope: 'school' as const, schoolSource: school(id), role: 'school_hr' as const }],
    })),
  })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const [sess1, sess2] = await Promise.all([startSession(db, 'hr1', password, now, day), startSession(db, 'hr2', password, now, day)])
  assert.ok(sess1 && sess2)
  const hr1 = { Cookie: '__Host-platform_session=' + sess1.token }
  const hr2 = { Cookie: '__Host-platform_session=' + sess2.token }
  const uploadTo = (schoolUid: string, headers: Record<string, string>, path: string, data: Buffer, query = '') =>
    request(app, 'POST', `/api/schools/${schoolUid}/registers/${path}${query}`, { ...headers, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('虚构登记表.xlsx') }, data)

  // 1. Numeric 18-digit ID rejected; General 1990.1 rejected; numFmt 0.00 1990.1 accepted as 1990-10
  const baseBuf = await exportRegister('basicInfo', [fictionalPeople()[0]], '虚构学校1', 2025, db, () => now)
  const wbNumId = new ExcelJS.Workbook()
  await wbNumId.xlsx.load(Uint8Array.from(baseBuf).buffer)
  wbNumId.worksheets[0].getCell(6, 5).value = 110101199001010000
  const numIdPreview = await uploadTo('s1', hr1, 'basicInfo/import-preview', Buffer.from(await wbNumId.xlsx.writeBuffer()), '?mode=initial')
  assert.equal(numIdPreview.status, 200)
  assert.equal(numIdPreview.body.summary.error, 1)
  assert.match(String(numIdPreview.body.rows[0].reason ?? ''), /数值.*文本/)

  const wbAmb = new ExcelJS.Workbook()
  await wbAmb.xlsx.load(Uint8Array.from(baseBuf).buffer)
  const wsAmb = wbAmb.worksheets[0]
  wsAmb.getCell(6, 13).value = 1990.1
  wsAmb.getCell(6, 13).numFmt = 'General'
  const ambPreview = await uploadTo('s1', hr1, 'basicInfo/import-preview', Buffer.from(await wbAmb.xlsx.writeBuffer()), '?mode=initial')
  assert.equal(ambPreview.status, 200)
  assert.equal(ambPreview.body.summary.error, 1)
  assert.ok(ambPreview.body.rows[0].issues.some((i: { column: string; message: string }) => i.column === 'countyEstablished' && i.message.includes('10 月')))

  const wbOct = new ExcelJS.Workbook()
  await wbOct.xlsx.load(Uint8Array.from(baseBuf).buffer)
  const wsOct = wbOct.worksheets[0]
  wsOct.getCell(6, 13).value = 1990.1
  wsOct.getCell(6, 13).numFmt = '0.00'
  // Sparse row test: move the single person down to row 5000 (rows 6..4999 completely empty)
  for (let c = 1; c <= 35; c++) {
    const src = wsOct.getCell(6, c)
    const dst = wsOct.getCell(5000, c)
    dst.value = src.value
    if (src.numFmt) dst.numFmt = src.numFmt
    src.value = null
  }
  const sparseApplied = await uploadTo('s1', hr1, 'basicInfo/import-apply', Buffer.from(await wbOct.xlsx.writeBuffer()), '?mode=initial')
  assert.equal(sparseApplied.status, 200, JSON.stringify(sparseApplied.body))
  assert.deepEqual([sparseApplied.body.applied, sparseApplied.body.failures], [1, []])
  const aliceBasicS1 = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE school_uid = 's1' AND kind = 'basic'").pluck().get()!)
  assert.equal(aliceBasicS1.本县入编时间, '1990-10', 'numFmt 0.00 preserves trailing zero as October')

  // 2. Transfer out of s1, then import into s2 via 附件1 on migration 035
  const uid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get()!
  const transferRes = await request(app, 'POST', `/api/schools/s1/people/${uid}/transfer-out`, { ...hr1, Origin: origin, 'Content-Type': 'application/json' }, JSON.stringify({ reason: '调往二校' }))
  assert.equal(transferRes.status, 200)
  const s2Buf = await exportRegister('basicInfo', [fictionalPeople()[0]], '虚构学校2', 2025, db, () => now)
  const s2Applied = await uploadTo('s2', hr2, 'basicInfo/import-apply', s2Buf, '?mode=initial')
  assert.equal(s2Applied.status, 200, JSON.stringify(s2Applied.body))
  assert.deepEqual([s2Applied.body.applied, s2Applied.body.failures], [1, []])
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE person_uid = ? AND kind = 'basic'").pluck().get(uid), 2)
})

test('P1-12 & P1-11: re-import preserves exact validFrom/validTo/verified status, column-selective postLevel/headTeacher updates work, and filename rejects IDs', async t => {
  const { db, app, hr, upload } = await setup(t)
  // Step 1: initial import of 附件1 with an appointment record
  const people = fictionalPeople()
  people[0].records.push(record('appointment', { 职务类别: '行政管理', 岗位职务: '副校长', 任命单位: '县教育局', 批复文号: '教任1号', 是否兼任: '否', 依据: '文件' }, { validFrom: '2022-09-15', validTo: '2027-09-15' }))
  const baseBuf = await exportRegister('basicInfo', [people[0]], '虚构学校', 2025, db, () => now)
  const res1 = await upload('basicInfo/import-apply', baseBuf, '?mode=initial')
  assert.deepEqual([res1.body.applied, res1.body.failures], [1, []])

  // Upgrade appointment & credential in DB to exact dates + validTo + 已核实
  const uid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get()!
  db.prepare(`UPDATE hr_records SET date_precision = 'day', valid_from = '2022-09-15', valid_to = '2027-09-15'
    WHERE school_uid = 's1' AND person_uid = ? AND kind = 'appointment'`).run(uid)
  db.prepare(`UPDATE hr_records SET values_json = json_set(values_json, '$.核实状态', '已核实')
    WHERE school_uid = 's1' AND person_uid = ? AND kind = 'credential'`).run(uid)

  // Re-import basicInfo (which only exports postSince as YYYYMM '202209' and has no validTo) with updated approvalNumber -> exact validFrom/validTo preserved, credential 核实状态 preserved
  const wbUpd = new ExcelJS.Workbook()
  await wbUpd.xlsx.load(Uint8Array.from(baseBuf).buffer)
  wbUpd.worksheets[0].getCell(6, 23).value = '教任2号'
  const updBuf = Buffer.from(await wbUpd.xlsx.writeBuffer())
  const res2 = await upload('basicInfo/import-apply', updBuf, '?mode=update&columns=appointment,appointingUnit,approvalNumber,postSince,credentialStage,credentialSubject,credentialNumber')
  assert.equal(res2.status, 200, JSON.stringify(res2.body))
  assert.deepEqual([res2.body.applied, res2.body.failures], [1, []])
  const apptAfter1 = db.prepare<[string], { date_precision: string; valid_from: string; valid_to: string | null; values_json: string }>(
    "SELECT date_precision, valid_from, valid_to, values_json FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'appointment'").get(uid)!
  assert.equal(apptAfter1.date_precision, 'day')
  assert.equal(apptAfter1.valid_from, '2022-09-15')
  assert.equal(apptAfter1.valid_to, '2027-09-15')
  assert.equal(JSON.parse(apptAfter1.values_json).批复文号, '教任2号')
  const credAfter = JSON.parse(db.prepare<[string], string>("SELECT values_json FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'credential'").pluck().get(uid)!)
  assert.equal(credAfter.核实状态, '已核实')

  // Column-selective update with only postLevel (on master) and only headTeacher (on basicInfo) succeeds cleanly
  const masterBuf = await exportRegister('master', [people[0]], '虚构学校', 2025, db, () => now)
  const wbMaster = new ExcelJS.Workbook()
  await wbMaster.xlsx.load(Uint8Array.from(masterBuf).buffer)
  // Find the 岗位等级 column header dynamically
  let postLevelCol = 0
  wbMaster.worksheets[0].getRow(4).eachCell((cell, col) => { if (String(cell.value ?? '') === '岗位等级') postLevelCol = col })
  assert.ok(postLevelCol > 0)
  wbMaster.worksheets[0].getCell(5, postLevelCol).value = '专技九级'
  const postRes = await upload('master/import-apply', Buffer.from(await wbMaster.xlsx.writeBuffer()), '?mode=update&columns=postLevel')
  assert.equal(postRes.status, 200, JSON.stringify(postRes.body))
  assert.deepEqual([postRes.body.applied, postRes.body.failures], [1, []])
  const apptAfter2 = JSON.parse(db.prepare<[string], string>("SELECT values_json FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'appointment'").pluck().get(uid)!)
  assert.equal(apptAfter2.岗位等级, '专技九级')

  const headRes = await upload('basicInfo/import-apply', baseBuf, '?mode=update&columns=headTeacher')
  assert.equal(headRes.status, 200, JSON.stringify(headRes.body))
  assert.deepEqual(headRes.body.failures, [])

  // P1-11: filename with suspected 18-digit ID rejected
  const badFile = await request(app, 'POST', '/api/schools/s1/registers/basicInfo/import-preview?mode=update', {
    ...hr, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent('11010119900101004X-表.xlsx'),
  }, baseBuf)
  assert.equal(badFile.status, 400)
})

test('P2-11: register headTeacher column filters teaching records by activeTerm', async t => {
  const { db } = await setup(t)
  const people = fictionalPeople()
  // Keep only an OLD term head-teacher record and a CURRENT term non-head-teacher record
  people[0].activeTerm = { termUid: 'term-cur', startDate: '2026-09-01', endDate: '2027-01-31' }
  people[0].records = people[0].records.filter(r => r.kind !== 'teaching')
  people[0].records.push(
    record('teaching', { 学期编号: 'term-old', 年级: '三年级', 班级: '1班', 学科: '语文', 周课时: 6, 是否班主任: '是' }),
    record('teaching', { 学期编号: 'term-cur', 年级: '四年级', 班级: '2班', 学科: '数学', 周课时: 5, 是否班主任: '否' }),
  )
  const basicBuf = await exportRegister('basicInfo', [people[0]], '虚构学校', 2026, db, () => now)
  const readBack = await readRegister('basicInfo', basicBuf)
  assert.equal(readBack.rows[0].cells.headTeacher, '否')

  // P3-7: payrollRoster export uses 在职人员工资花名册 as worksheet name and filename
  const rosterBuf = await exportRegister('payrollRoster', [people[0]], '虚构学校', 2026, db, () => now)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Uint8Array.from(rosterBuf).buffer)
  assert.equal(wb.worksheets[0].name, '在职人员工资花名册')
})

test('2026-11-22: strict HR register validation catches bad checksum, gender mismatch, bad phone, duplicate ID and blocks whole-table import', async t => {
  const { db, upload } = await setup(t)
  const people = fictionalPeople()
  // Export valid basicInfo workbook, then inject strict-validation errors into row 2 while keeping row 1 valid.
  const validBuf = await exportRegister('basicInfo', people, '虚构学校', 2026, db, () => now)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(Uint8Array.from(validBuf).buffer)
  const sheet = wb.worksheets[0]
  // Find column indices from header row 4/5
  const headerMap = new Map<string, number>()
  for (let r = 3; r <= 5; r++) {
    const row = sheet.getRow(r)
    row.eachCell((cell, col) => {
      const val = String(cell.value ?? '').trim()
      if (val) headerMap.set(val, col)
    })
  }
  const idCol = headerMap.get('身份证号码') ?? headerMap.get('身份证号')!
  const genderCol = headerMap.get('性别')!
  const phoneCol = headerMap.get('联系电话') ?? headerMap.get('手机号码')!
  // Row 6 (first person): exact 11-digit numeric phone cell from Excel should be accepted losslessly
  if (phoneCol) sheet.getRow(6).getCell(phoneCol).value = 13800000001
  // Row 7 (second person): bad checksum + wrong gender + bad phone
  sheet.getRow(7).getCell(idCol).value = '110101199001010019' // wrong check digit (should be 5)
  sheet.getRow(7).getCell(genderCol).value = '女' // 17th digit is 1 (男)
  if (phoneCol) sheet.getRow(7).getCell(phoneCol).value = '1380000' // invalid phone
  const badBuf = Buffer.from(await wb.xlsx.writeBuffer())

  const preview = await upload('basicInfo/import-preview', badBuf, '?mode=initial')
  assert.equal(preview.status, 200)
  assert.equal(preview.body.summary.create, 1)
  assert.equal(preview.body.summary.error, 1)
  const errRow = preview.body.rows.find((r: { action: string }) => r.action === 'error')
  assert.match(String(errRow.reason), /校验码/)
  assert.match(String(errRow.reason), /性别/)

  // Whole-table block: apply rejects with 400 and imports 0 people (even though row 1 was valid).
  const applied = await upload('basicInfo/import-apply', badBuf, '?mode=initial')
  assert.equal(applied.status, 400)
  assert.match(String(applied.body.message), /已阻拦整表导入/)
  const count = db.prepare<[], number>('SELECT count(*) FROM people_persons').pluck().get()
  assert.equal(count, 0)
})

test('2026-11-22: master export supports selectable columns (forcing 姓名 & 身份证号码), auto-includes region custom fields across registers, and round-trips via detect-columns + update', async t => {
  const { db, app, hr, upload } = await setup(t)
  // 1. Add a region custom field (特长标签) and seed one person.
  const custom = createCustomFields(db, () => now).create({ kind: 'basic', name: '特长标签', type: 'select', options: ['合唱指挥', '田径裁判'] }, 'admin')
  const people = fictionalPeople()
  people[0].records[0].values.特长标签 = '合唱指挥'
  // Initial import of fictionalPeople[0]
  const initBuf = await exportRegister('basicInfo', [people[0]], '虚构学校', 2026, db, () => now)
  // Verify basicInfo export automatically included the region custom field 特长标签
  const basicWb = new ExcelJS.Workbook()
  await basicWb.xlsx.load(Uint8Array.from(initBuf).buffer)
  const basicHeaders: string[] = []
  for (let r = 3; r <= 5; r++) basicWb.worksheets[0].getRow(r).eachCell(c => { const v = String(c.value ?? '').trim(); if (v) basicHeaders.push(v) })
  assert.ok(basicHeaders.includes('特长标签'), 'basicInfo export must auto-include active custom field')

  const initApply = await upload('basicInfo/import-apply', initBuf, '?mode=initial')
  assert.equal(initApply.status, 200)
  assert.equal(initApply.body.applied, 1)

  // 2. Fetch selectable columns for master export.
  const colsRes = await request(app, 'GET', '/api/schools/s1/registers/master/columns', hr)
  assert.equal(colsRes.status, 200)
  const exportCols = colsRes.body.exportColumns as { id: string; leaf: string; required: boolean }[]
  assert.ok(exportCols.find(c => c.id === 'name' && c.required))
  assert.ok(exportCols.find(c => c.id === 'identity' && c.required))
  const customColId = 'custom_' + custom.fieldUid
  assert.ok(exportCols.find(c => c.id === customColId && c.leaf === '特长标签'))

  // 3. Export master with ONLY phone + custom field requested (omitting name/identity -> backend enforces them!).
  const subsetBuf = await exportRegister('master', [people[0]], '虚构学校', 2026, db, () => now, { columns: ['phone', customColId] })
  const subWb = new ExcelJS.Workbook()
  await subWb.xlsx.load(Uint8Array.from(subsetBuf).buffer)
  const subSheet = subWb.worksheets[0]
  // Expect 5 columns: 序号, 姓名, 身份证号码, 联系电话, 特长标签
  assert.equal(subSheet.columnCount, 5)
  assert.equal(String(subSheet.getCell(5, 2).value), '虚构甲')
  assert.equal(String(subSheet.getCell(5, 3).value), alice)
  assert.equal(String(subSheet.getCell(5, 4).value), '13800000001')
  assert.equal(String(subSheet.getCell(5, 5).value), '合唱指挥')

  // 4. Modify 联系电话 & 特长标签 in the subset workbook, detect-columns recognizes it as master, and update applies cleanly!
  subSheet.getCell(5, 4).value = '13900001234'
  subSheet.getCell(5, 5).value = '田径裁判'
  const editedBuf = Buffer.from(await subWb.xlsx.writeBuffer())
  const detected = await upload('detect-columns', editedBuf)
  assert.equal(detected.status, 200)
  assert.equal(detected.body.form, 'master')
  const updated = await upload('master/import-apply', editedBuf, `?mode=update&columns=phone,${customColId}`)
  assert.equal(updated.status, 200)
  assert.equal(updated.body.applied, 1)
})
