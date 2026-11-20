import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { chineseDate } from '../src/server/people/register-style.js'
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
  assert.deepEqual([first.status, first.body.rows.map((row: { name: string; grade: string; gradeSaved: boolean }) => [row.name, row.grade, row.gradeSaved]), first.body.summary, first.body.settings.excellentCap],
    [200, [['虚构甲', '合格', false]], { total: 1, graded: 0, ungraded: 1, excellent: 0, byGrade: { '合格': 1 } }, 30])
  assert.ok(first.body.grades.includes('优秀'))

  // Single-person school s1 raises its excellent cap to 100% before grading the sole staff member as 优秀.
  assert.equal((await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ year: 2025, excellentCap: 100 }))).status, 200)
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
  assert.equal((await request(app, 'PUT', base + '/settings', { ...admin, ...json }, body({ year: 2025, excellentCap: 100 }))).status, 200)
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

  // School s3 has 20 active staff: default 30% cap allows 6 excellent, blocks 7th; raising to 35% allows 7th.
  const { createAssessments } = await import('../src/server/people/assessments.js')
  const svc = createAssessments(db, () => Date.parse('2026-11-17T04:00:00Z'))
  const s3List = svc.list('s3', 2025)
  assert.equal(s3List.settings.excellentCap, 30)
  const s3Uids = s3List.rows.map(r => r.personUid)
  assert.equal(s3Uids.length, 20)
  const actor = { accountUid: db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get() as string, name: 'hr1' }
  assert.equal(svc.save('s3', actor, 2025, s3Uids.slice(0, 6).map(personUid => ({ personUid, grade: '优秀' }))).changed, 6)
  assert.throws(() => svc.save('s3', actor, 2025, [{ personUid: s3Uids[6], grade: '优秀' }]), /不能超过上限（6 人）/)
  assert.deepEqual(svc.updateSettings('s3', actor, 2025, { excellentCap: 35 }), { requiredGrade: '合格', excellentCap: 35 })
  assert.equal(svc.save('s3', actor, 2025, [{ personUid: s3Uids[6], grade: '优秀' }]).changed, 1)
})

test('finalizing locks the year until it is un-finalized with a reason', async t => {
  const { app, login, personUid } = await setup(t)
  const hr = await login('hr1')
  const fin = await login('fin1')
  const finz = (payload: unknown) => request(app, 'PUT', base + '/finalize', { ...hr, ...json }, body(payload))
  await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ year: 2025, excellentCap: 100 }))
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
  await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ year: 2025, excellentCap: 100 }))
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))
  // The http fixture returns JSON bodies only; the workbook is a binary download, so use the register builder.
  const { buildAssessmentRegister } = await import('../src/server/people/assessment-register.js')
  const register = buildAssessmentRegister(db, 's1', '虚构学校一', 2025, () => Date.now())
  assert.equal(register.columns.length, 21)
  assert.deepEqual([register.rows.length, register.rows[0].name, register.rows[0].grade], [1, '虚构甲', '优秀'])
  assert.equal(register.rows[0].seq, 1)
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

test('historical assessment grades are retained when a teacher later retires, and per-person multi-year history is returned', async t => {
  const { app, login, personUid, db } = await setup(t)
  const hr = await login('hr1')
  const uidA = personUid('虚构甲')

  // 1. Save 2024 and 2025 grades for 虚构甲 while still serving
  await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ year: 2024, excellentCap: 100 }))
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2024, items: [{ personUid: uidA, grade: '优秀', remark: '2024表现突出' }] }))
  await request(app, 'PUT', base + '/finalize', { ...hr, ...json }, body({ year: 2024, finalized: true }))
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: uidA, grade: '合格' }] }))

  // 2. Per-person multi-year history endpoint returns 2025 and 2024 in descending order
  const historyRes = await request(app, 'GET', `/api/schools/s1/people/${uidA}/assessments`, hr)
  assert.equal(historyRes.status, 200)
  const list = (historyRes.body as { assessments: { year: number; grade: string; finalized: boolean; remark: string | null }[] }).assessments
  assert.equal(list.length, 2)
  assert.deepEqual([list[0].year, list[0].grade, list[0].finalized], [2025, '合格', false])
  assert.deepEqual([list[1].year, list[1].grade, list[1].finalized, list[1].remark], [2024, '优秀', true, '2024表现突出'])

  // 3. Now 虚构甲 retires (new employment record with 人员状态 = '退休')
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('emp-retire-a', ?, 's1', 'employment', 2, 'confirmed', 'day', '2026-09-01', NULL, ?, '[]', '退休')`)
    .run(uidA, JSON.stringify({ 编制单位: '虚构学校一', 实际工作单位: '虚构学校一', 人员状态: '退休', 是否在岗: '否' }))

  // 4. Looking back at 2024 (where 虚构甲 has a saved assessment record): 虚构甲 is STILL in the 2024 roster with retired: true
  const y2024 = await request(app, 'GET', base + '?year=2024', hr)
  assert.equal(y2024.status, 200)
  assert.equal(y2024.body.rows.length, 1)
  assert.equal(y2024.body.rows[0].personUid, uidA)
  assert.equal(y2024.body.rows[0].grade, '优秀')
  assert.equal(y2024.body.rows[0].retired, true)
  assert.ok(Array.isArray(y2024.body.years))

  // 5. Looking at a future un-assessed year (2026): retired 虚构甲 is excluded
  const y2026 = await request(app, 'GET', base + '?year=2026', hr)
  assert.equal(y2026.status, 200)
  assert.equal(y2026.body.rows.length, 0)
})

test('migration 035 preserves existing assessments/events and isolates assessments & retirement status per school after transfer', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'assessments-m35-'))
  const file = join(dir, 'platform.db')
  const before = openPlatformDatabase(file, 34)
  initializeRegion(before, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) {
    registerSchool(before, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  }
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(before, {
    regionUid,
    rows: (['1', '2'] as const).map(id => ({
      source: { system: 'travel', table: 'users', id: 'hr' + id },
      loginName: 'hr' + id,
      displayName: 'hr' + id,
      passwordHash,
      disabled: false,
      mustChangePassword: false,
      grants: [{ scope: 'school' as const, schoolSource: school(id), role: 'school_hr' as const }],
    })),
  })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const idA = '11010119900101004X'
  importPeople(before, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: '1:a' }, schoolSource: school('1'), identity: idA, name: '虚构甲' }] }, keys, 1, 'tester')
  const uidA = before.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get() as string
  before.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('e-s1-a', ?, 's1', 'employment', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '在职')`).run(uidA, JSON.stringify({ 人员状态: '在职' }))

  const current = Date.parse('2026-11-19T04:00:00Z')
  const appBefore = createPlatformApp({ db: before, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, identityKeys: keys })
  const sess1 = await startSession(before, 'hr1', password, current, 3650 * day)
  assert.ok(sess1)
  const hr1Before = { Cookie: '__Host-platform_session=' + sess1.token }
  assert.equal((await request(appBefore, 'PUT', '/api/schools/s1/assessments/settings', { ...hr1Before, ...json }, body({ year: 2025, excellentCap: 100 }))).status, 200)
  assert.equal((await request(appBefore, 'POST', '/api/schools/s1/assessments', { ...hr1Before, ...json }, body({ year: 2025, items: [{ personUid: uidA, grade: '优秀', remark: '原校评优' }] }))).status, 200)
  assert.equal((await request(appBefore, 'PUT', '/api/schools/s1/assessments/finalize', { ...hr1Before, ...json }, body({ year: 2025, finalized: true }))).status, 200)
  const assessmentsBefore = before.prepare('SELECT assessment_uid, school_uid, person_uid, year, grade, remark, revision FROM hr_assessments').all()
  const eventsBefore = before.prepare('SELECT event_uid, assessment_uid, revision FROM hr_assessment_events').all()
  before.close()

  // Upgrade from 34 -> latestMigrationVersion (35)
  const db = openPlatformDatabase(file, latestMigrationVersion)
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.deepEqual(db.prepare('SELECT assessment_uid, school_uid, person_uid, year, grade, remark, revision FROM hr_assessments').all(), assessmentsBefore)
  assert.deepEqual(db.prepare('SELECT event_uid, assessment_uid, revision FROM hr_assessment_events').all(), eventsBefore)
  assert.deepEqual(db.pragma('foreign_key_check'), [])
  assert.throws(() => db.prepare("UPDATE hr_assessment_events SET actor_name = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM hr_assessment_events').run(), /immutable/)

  // Even if s1 has a retired record for uidA, after transfer to s2 (where uidA is 在职), s2 grades uidA independently
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('e-s1-retire', ?, 's1', 'employment', 2, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '原校历史退休标记')`).run(uidA, JSON.stringify({ 人员状态: '退休' }))
  db.prepare('UPDATE people_school_affiliations SET valid_until = ? WHERE person_uid = ? AND school_uid = \'s1\'').run(Date.parse('2026-09-01T00:00:00Z'), uidA)
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: '2:a' }, schoolSource: school('2'), identity: idA, name: '虚构甲' }] }, keys, 2, 'tester')
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('e-s2-a', ?, 's2', 'employment', 1, 'confirmed', 'day', '2026-09-01', NULL, ?, '[]', '调入在职')`).run(uidA, JSON.stringify({ 人员状态: '在职' }))

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, identityKeys: keys })
  const [s1Sess, s2Sess] = await Promise.all([startSession(db, 'hr1', password, current, 3650 * day), startSession(db, 'hr2', password, current, 3650 * day)])
  assert.ok(s1Sess && s2Sess)
  const hr1 = { Cookie: '__Host-platform_session=' + s1Sess.token }
  const hr2 = { Cookie: '__Host-platform_session=' + s2Sess.token }

  const s2List = await request(app, 'GET', '/api/schools/s2/assessments?year=2025', hr2)
  assert.equal(s2List.status, 200)
  assert.equal(s2List.body.rows.length, 1, 's1 retirement record must not hide person in s2')
  assert.deepEqual([s2List.body.rows[0].personUid, s2List.body.rows[0].gradeSaved], [uidA, false])

  // s2 creates its own 2025 assessment with baseRevision: 0 (must not 409 or touch s1's finalized 优秀)
  const s2Save = await request(app, 'POST', '/api/schools/s2/assessments', { ...hr2, ...json }, body({ year: 2025, items: [{ personUid: uidA, grade: '合格', remark: '新校评定', baseRevision: 0 }] }))
  assert.deepEqual([s2Save.status, s2Save.body], [200, { changed: 1, unchanged: 0 }])
  const s2Update = await request(app, 'POST', '/api/schools/s2/assessments', { ...hr2, ...json }, body({ year: 2025, items: [{ personUid: uidA, grade: '基本合格', remark: '复核调整', baseRevision: 1 }] }))
  assert.deepEqual([s2Update.status, s2Update.body], [200, { changed: 1, unchanged: 0 }])

  // Verify s1's finalized 2025 assessment is completely untouched
  const s1List = await request(app, 'GET', '/api/schools/s1/assessments?year=2025', hr1)
  assert.equal(s1List.status, 200)
  assert.equal(s1List.body.rows.length, 1)
  assert.deepEqual([s1List.body.rows[0].grade, s1List.body.rows[0].remark, s1List.body.rows[0].revision, s1List.body.settings.finalized], ['优秀', '原校评优', 1, true])
  // And s2 has its own independent row
  const s2After = await request(app, 'GET', '/api/schools/s2/assessments?year=2025', hr2)
  assert.deepEqual([s2After.body.rows[0].grade, s2After.body.rows[0].remark, s2After.body.rows[0].revision], ['基本合格', '复核调整', 2])

  // P1-11: assessment remark and un-finalize reason reject suspected 18-digit IDs
  const badRemark = await request(app, 'POST', '/api/schools/s2/assessments', { ...hr2, ...json }, body({ year: 2025, items: [{ personUid: uidA, grade: '合格', remark: '证件' + idA, baseRevision: 2 }] }))
  assert.equal(badRemark.status, 400)
  const badReason = await request(app, 'PUT', '/api/schools/s1/assessments/finalize', { ...hr1, ...json }, body({ year: 2025, finalized: false, reason: '核对' + idA }))
  assert.equal(badReason.status, 400)

  // P2-12: un-finalizing without reason fails 400; with valid reason logs immutable event in hr_profile_events
  const missingReason = await request(app, 'PUT', '/api/schools/s1/assessments/finalize', { ...hr1, ...json }, body({ year: 2025, finalized: false, reason: '  ' }))
  assert.equal(missingReason.status, 400)
  const unfinalized = await request(app, 'PUT', '/api/schools/s1/assessments/finalize', { ...hr1, ...json }, body({ year: 2025, finalized: false, reason: '教育局复核要求微调' }))
  assert.equal(unfinalized.status, 200)
  const auditRow = db.prepare<[], { kind: string; data_json: string }>("SELECT kind, data_json FROM hr_profile_events WHERE school_uid = 's1' AND kind = 'assessment-unfinalized' ORDER BY rowid DESC LIMIT 1").get()
  assert.ok(auditRow)
  assert.equal(JSON.parse(auditRow.data_json).reason, '教育局复核要求微调')
})

test('chineseDate always formats in China Standard Time (UTC+8) and batch excellent swap is order-independent', async t => {
  // 2026-11-16T18:00:00Z is 2026-11-17 02:00 CST (Beijing) even on a UTC server
  assert.equal(chineseDate(Date.parse('2026-11-16T18:00:00Z')), '2026 年 11 月 17 日')
  assert.equal(chineseDate(Date.parse('2026-11-17T04:00:00Z')), '2026 年 11 月 17 日')

  const { app, login, personUid, db } = await setup(t)
  // s3 has 20 staff; set excellentCap = 5% -> cap = 1 person
  const pw = randomBytes(12).toString('hex')
  const sl = randomBytes(16).toString('hex')
  const ph = sl + ':' + pbkdf2Sync(pw, sl, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [{ source: { system: 'travel', table: 'users', id: 'hr3' }, loginName: 'hr3', displayName: 'hr3', passwordHash: ph,
      disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('3'), role: 'school_hr' }] }],
  })
  const sess3 = await startSession(db, 'hr3', pw, Date.parse('2026-11-17T04:00:00Z'), 3650 * day)
  assert.ok(sess3)
  const hr3 = { Cookie: '__Host-platform_session=' + sess3.token }
  const s3Base = '/api/schools/s3/assessments'
  assert.equal((await request(app, 'PUT', s3Base + '/settings', { ...hr3, ...json }, body({ year: 2025, excellentCap: 5 }))).status, 200)

  const p1 = personUid('虚构丙1')
  const p2 = personUid('虚构丙2')
  const p3 = personUid('虚构丙3')
  // Fill cap = 1 with p1 = 优秀
  assert.equal((await request(app, 'POST', s3Base, { ...hr3, ...json }, body({ year: 2025, items: [{ personUid: p1, grade: '优秀' }] }))).status, 200)

  // Swap p2 -> 优秀 BEFORE p1 -> 合格 in the same batch: net excellent count stays 1 <= cap, must succeed!
  const swap = await request(app, 'POST', s3Base, { ...hr3, ...json }, body({
    year: 2025,
    items: [
      { personUid: p2, grade: '优秀', baseRevision: 0 },
      { personUid: p1, grade: '合格', baseRevision: 1 },
    ],
  }))
  assert.deepEqual([swap.status, swap.body], [200, { changed: 2, unchanged: 0 }])

  // Net exceeding cap (p1 -> 优秀 and p3 -> 优秀 while p2 stays 优秀 -> 3 > 1) must still fail
  const over = await request(app, 'POST', s3Base, { ...hr3, ...json }, body({
    year: 2025,
    items: [{ personUid: p1, grade: '优秀' }, { personUid: p3, grade: '优秀' }],
  }))
  assert.equal(over.status, 400)

  // listYears omits empty past years (2024/2023 without records) and keeps current year + years with records
  const s3List = await request(app, 'GET', s3Base + '?year=2025', hr3)
  assert.equal(s3List.status, 200)
  assert.deepEqual((s3List.body.years as { year: number }[]).map(y => y.year), [2025])
})
