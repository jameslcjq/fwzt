import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { readAssessmentImport } from '../src/server/people/assessment-import.js'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://assessments-fixture.invalid'
const regionUid = 'assessments'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['hr1', 'school_hr', '1'], ['admin1', 'school_admin', '1'], ['fin1', 'school_finance', '1'], ['teacher1', 'teacher', '1'], ['hr2', 'school_hr', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: '1:a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: '1:b' }, schoolSource: school('1'), identity: '110101199001010015', name: '虚构乙' },
  ] }, keys, 1, 'tester')
  const personUid = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const record = (name: string, status: string) => {
    db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
      VALUES (?, ?, 's1', 'employment', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '虚构依据')`).run('e' + name, personUid(name), JSON.stringify({ 人员状态: status }))
  }
  record('虚构甲', '在职')
  record('虚构乙', '退休')
  // extra people for the batch and cap tests (school s3, all 在职)
  registerSchool(db, { uid: 's3', name: '虚构学校三', sources: [school('3')], identifiers: [{ scheme: 'finance_code', value: '100003' }] })
  const extra = Array.from({ length: 20 }, (_v, i) => '虚构丙' + (i + 1))
  const ids = ['110101199002010003', '110101199002020008', '110101199002030002', '110101199002040007', '110101199002050001', '110101199002060006', '110101199002070000', '110101199002080005', '11010119900209000X', '110101199002100008', '110101199002110002', '110101199002120007', '110101199002130001', '110101199002140006', '110101199002150000', '110101199002160005', '11010119900217000X', '110101199002180004', '110101199002190009', '110101199002200007']
  importPeople(db, { regionUid, rows: extra.map((name, i) => ({ source: { system: 'hr', table: 'hr_people', id: '3:' + i }, schoolSource: school('3'), identity: ids[i], name })) }, keys, 1, 'tester')
  for (const name of extra) db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES (?, ?, 's3', 'employment', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '虚构依据')`).run('e3' + name, personUid(name), JSON.stringify({ 人员状态: '在职' }))
  return { db, app, login, personUid }
}

const base = '/api/schools/s1/assessments'

test('everyone but the retired is listed, defaults to the required grade, saving works in batches and history is kept', async t => {
  const { app, login, personUid, db } = await setup(t)
  const [hr, fin] = await Promise.all([login('hr1'), login('fin1')])
  const first = await request(app, 'GET', base + '?year=2025', hr)
  // 虚构乙 is retired and must not appear; 虚构甲 shows the default grade though nothing is saved yet.
  assert.deepEqual([first.status, first.body.rows.map((row: { name: string; grade: string; gradeSaved: boolean }) => [row.name, row.grade, row.gradeSaved]), first.body.summary],
    [200, [['虚构甲', '合格', false]], { total: 1, graded: 0, ungraded: 1, excellent: 0, byGrade: { '合格': 1 } }])
  assert.ok(first.body.grades.includes('优秀'))

  const saved = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀', remark: '  病假较多  ' }] }))
  assert.deepEqual([saved.status, saved.body], [200, { changed: 1, unchanged: 0 }])
  const listed = (await request(app, 'GET', base + '?year=2025', fin)).body
  const alpha = listed.rows.find((row: { name: string }) => row.name === '虚构甲')
  assert.deepEqual([alpha.grade, alpha.revision, alpha.remark, listed.summary.graded], ['优秀', 1, '病假较多', 1])

  const again = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀', remark: '病假较多' }] }))
  assert.deepEqual(again.body, { changed: 0, unchanged: 1 })
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '合格', remark: null, baseRevision: 1 }] }))
  const history = await request(app, 'GET', `${base}/${alpha.assessmentUid}/events`, fin)
  assert.deepEqual(history.body.map((event: { revision: number; before: { grade: string } | null; after: { grade: string } }) => [event.revision, event.before?.grade ?? null, event.after.grade]), [[1, null, '优秀'], [2, '优秀', '合格']])
  assert.throws(() => db.prepare("UPDATE hr_assessment_events SET actor_name = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM hr_assessment_events').run(), /immutable/)
})

test('only HR and admin may write, other schools and unknown people are refused, and a bad item saves nothing', async t => {
  const { app, login, personUid } = await setup(t)
  const [hr, admin, fin, teacher, other] = await Promise.all(['hr1', 'admin1', 'fin1', 'teacher1', 'hr2'].map(login))
  const item = (name: string, grade = '优秀') => ({ personUid: personUid(name), grade })
  const post = (headers: Record<string, string>, payload: unknown, path = base) => request(app, 'POST', path, { ...headers, ...json }, body(payload))
  assert.equal((await post(fin, { year: 2025, items: [item('虚构甲')] })).status, 403)
  assert.equal((await post(teacher, { year: 2025, items: [item('虚构甲')] })).status, 403)
  assert.equal((await request(app, 'GET', base + '?year=2025', teacher)).status, 403)
  assert.equal((await request(app, 'POST', base, { ...hr, 'Content-Type': 'application/json' }, body({ year: 2025, items: [item('虚构甲')] }))).status, 403)
  assert.equal((await post(admin, { year: 2025, items: [item('虚构甲')] })).status, 200)
  // a school's staff cannot grade another school's people, and retired staff are not graded at all
  assert.equal((await post(other, { year: 2025, items: [item('虚构甲')] }, '/api/schools/s2/assessments')).body.message, '人员不在本校或已退休，不参加本年度考核')
  assert.equal((await request(app, 'GET', '/api/schools/s2/assessments?year=2025', other)).body.rows.length, 0)
  const rejected = (payload: unknown) => post(hr, payload)
  assert.equal((await rejected({ year: 2025, items: [{ personUid: personUid('虚构乙'), grade: '合格' }] })).body.message, '人员不在本校或已退休，不参加本年度考核')
  assert.equal((await rejected({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '很好' }] })).body.message, '考核等次无效')
  assert.equal((await request(app, 'GET', base + '?year=2025', hr)).body.summary.graded, 1)
  assert.equal((await rejected({ year: 1999, items: [item('虚构甲')] })).body.message, '考核年度无效')
  assert.equal((await rejected({ year: 2025, items: [item('虚构甲'), item('虚构甲')] })).body.message, '同一个人在本次提交中重复')
  assert.equal((await rejected({ year: 2025, items: [] })).body.message, '请提交 1 至 1000 条考核')
  assert.equal((await rejected({ year: 2025, items: [{ ...item('虚构甲'), baseRevision: 3 }] })).status, 409)
  assert.equal((await request(app, 'GET', base + '?year=abc', hr)).body.error, 'rejected')
})

test('the excellent cap is a percentage of the eligible staff and is enforced on save', async t => {
  const { app, login, personUid, db } = await setup(t)
  const hr = await login('hr1')
  const admin = await login('admin1')
  // school s1 has a single eligible person; a 50% cap allows 0 excellent
  const settings = (headers: Record<string, string>, payload: unknown) => request(app, 'PUT', base + '/settings', { ...headers, ...json }, body(payload))
  const fin = await login('fin1')
  assert.equal((await settings(fin, { year: 2025, excellentCap: 50 })).status, 403)
  assert.equal((await settings(hr, { year: 2025, excellentCap: 101 })).body.message, '优秀上限须为 0 至 100 之间的百分数')
  const saved = await settings(hr, { year: 2025, excellentCap: 50 })
  assert.deepEqual(saved.body, { requiredGrade: '合格', excellentCap: 50 })
  assert.match((await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))).body.message, /不能超过上限/)
  assert.equal((await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '合格' }] }))).status, 200)
})

test('finalizing locks the year until it is un-finalized with a reason', async t => {
  const { app, login, personUid } = await setup(t)
  const hr = await login('hr1')
  const fin = await login('fin1')
  const finz = (payload: unknown) => request(app, 'PUT', base + '/finalize', { ...hr, ...json }, body(payload))
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '合格' }] }))
  assert.equal((await finz({ year: 2025, finalized: true })).status, 200)
  const locked = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))
  assert.deepEqual([locked.status, locked.body.error], [409, 'finalized'])
  assert.equal((await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ year: 2025, excellentCap: 10 }))).status, 409)
  assert.equal((await request(app, 'GET', base + '?year=2025', fin)).body.settings.finalized, true)
  assert.equal((await finz({ year: 2025, finalized: false, reason: '上报发现一处错误' })).status, 200)
  assert.equal((await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))).status, 200)
})

test('the register export has the bureau form shape with the grade filled in', async t => {
  const { app, login, personUid, db } = await setup(t)
  const hr = await login('hr1')
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))
  // The http fixture returns JSON bodies only; the workbook is a binary download, so use the register builder.
  const { buildAssessmentRegister } = await import('../src/server/people/assessment-register.js')
  const register = buildAssessmentRegister(db, 's1', '虚构学校一', 2025, () => Date.now())
  assert.equal(register.columns.length, 21)
  assert.deepEqual([register.rows.length, register.rows[0].name, register.rows[0].grade], [1, '虚构甲', '优秀'])
  assert.equal(register.rows[0].seq, 1)
})

async function formWorkbook(rows: (string | null)[][]) {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('结果表')
  sheet.addRow(['虚构学校 2024 年度考核结果登记表'])
  sheet.addRow(['单位（盖公章）：虚构学校'])
  sheet.addRow(['序号', '姓 名', '性别', '考核等次', '备注'])
  rows.forEach((row, index) => sheet.addRow([index + 1, ...row]))
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

test('D-52: a filled-in form is matched by name; shared names, unknown names, bad or missing grades are reported, nothing is saved', async () => {
  const people = [{ personUid: 'p1', name: '虚构甲' }, { personUid: 'p2', name: '虚构乙' }, { personUid: 'p3', name: '虚构乙' }, { personUid: 'p4', name: '虚构丁' }]
  const data = await formWorkbook([['虚构 甲', '男', '优秀', null], ['虚构乙', '女', '合格', null], ['虚构戊', '女', '合格', null], ['虚构丁', '男', '称职', '病假'],
    ['虚构甲', '男', '合格', null], ['虚构己', '男', null, null]])
  const result = await readAssessmentImport(data, people)
  assert.equal(result.sheet, '结果表')
  assert.deepEqual(result.rows.map(row => [row.rowNumber, row.name, row.grade, row.status, row.personUid, row.candidates.length]), [
    [4, '虚构甲', '优秀', 'matched', 'p1', 1], [5, '虚构乙', '合格', 'ambiguous', null, 2], [6, '虚构戊', '合格', 'unknown_person', null, 0],
    [7, '虚构丁', '合格', 'matched', 'p4', 1], [8, '虚构甲', '合格', 'duplicate', null, 1], [9, '虚构己', null, 'no_grade', null, 0],
  ])
  assert.equal(result.rows[3].remark, '病假')
  const bad = await readAssessmentImport(await formWorkbook([['虚构甲', '男', '良好', null]]), people)
  assert.equal(bad.rows[0].status, 'bad_grade')
  await assert.rejects(readAssessmentImport(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), people), /另存为/)
  const noHeader = new ExcelJS.Workbook()
  noHeader.addWorksheet('x').addRow(['随便', '内容'])
  await assert.rejects(readAssessmentImport(Buffer.from(await noHeader.xlsx.writeBuffer()), people), /没有找到/)
})

test('D-52: the import preview runs for writers only and the matched rows save through the normal rules', async t => {
  const { app, login, personUid } = await setup(t)
  const [hr, fin] = await Promise.all([login('hr1'), login('fin1')])
  const data = await formWorkbook([['虚构甲', '男', '优秀', null], ['虚构乙', '女', '合格', null]])
  const preview = (headers: Record<string, string>) => request(app, 'POST', base + '/import-preview?year=2024', { ...headers, Origin: origin, 'Content-Type': 'application/octet-stream' }, data)
  assert.equal((await preview(fin)).status, 403)
  const result = await preview(hr)
  assert.equal(result.status, 200)
  // 虚构乙 is retired, so is not among the people to assess and is reported as unknown.
  assert.deepEqual(result.body.rows.map((row: { name: string; status: string }) => [row.name, row.status]), [['虚构甲', 'matched'], ['虚构乙', 'unknown_person']])
  const saved = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2024, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))
  assert.equal(saved.status, 200)
  const listed = await request(app, 'GET', base + '?year=2024', hr)
  assert.equal(listed.body.rows[0].grade, '优秀')
})

test('D-52: the exported register is styled for printing and dates the form correctly', async t => {
  const { app, login } = await setup(t)
  const exported = await request(app, 'GET', base + '/register?year=2025', await login('hr1'))
  assert.equal(exported.status, 200)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(exported.body as Buffer).buffer)
  const sheet = workbook.getWorksheet('结果表')
  assert.ok(sheet)
  assert.equal(sheet.getCell(1, 1).font?.bold, true)
  assert.equal(sheet.getCell(3, 1).border?.top?.style, 'thin')
  assert.equal(sheet.pageSetup.orientation, 'landscape')
  assert.equal(sheet.pageSetup.printTitlesRow, '3:3')
  assert.equal(sheet.getCell(2, 13).value, '填报日期：2026 年 11 月 17 日')
})
