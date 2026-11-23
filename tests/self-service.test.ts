import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createProfileRecords } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://self-service-fixture.invalid'
const regionUid = 'self-service'
const day = 86_400_000
const now = Date.parse('2026-11-19T00:00:00Z')
const school = (id: string) => ({ system: 'fixture', table: 'schools', id })
const aliceId = '11010119900101004X'
const bobId = '110101199001010015'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 31)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构第一小学', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构第二小学', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [{
      source: { system: 'fixture', table: 'users', id: 'hr1' },
      loginName: 'hr1',
      displayName: '虚构人事',
      passwordHash,
      disabled: false,
      mustChangePassword: false,
      grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }],
    }],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(
    db,
    {
      regionUid,
      rows: [
        { source: { system: 'fixture', table: 'people', id: 'p1' }, schoolSource: school('1'), name: '虚构甲', identity: aliceId },
        { source: { system: 'fixture', table: 'people', id: 'p2' }, schoolSource: school('2'), name: '虚构乙', identity: bobId },
      ],
    },
    keys,
    now,
    'fixture',
  )

  const person1 = db.prepare("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get() as string
  const profileRecords = createProfileRecords(db, { keys })
  profileRecords.write(
    's1',
    { accountUid: null, name: '初始导入' },
    {
      kind: 'basic',
      personUid: person1,
      baseRevision: 0,
      values: { 姓名: '虚构甲', 身份证号码: aliceId, 性别: '女', 联系电话: '13800000001', 政治面貌: '群众' },
      status: 'confirmed',
      datePrecision: 'unknown',
      validFrom: null,
      validTo: null,
      basis: '初始导入',
    },
    'init-basic',
    now,
  )

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const session = await startSession(db, 'hr1', password, now, day)
  assert.ok(session)
  const hrHeaders = { Cookie: '__Host-platform_session=' + session.token, Origin: origin, 'Content-Type': 'application/json' }
  return { db, app, hrHeaders, person1, keys, regionUid }
}

test('teacher self-service link management, identity query, pending modifications, and HR approval/rejection', async t => {
  const { app, hrHeaders, person1 } = await setup(t)

  // 1. HR gets self-service link settings (auto-created with enabled = true)
  const settingsRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', hrHeaders)
  assert.equal(settingsRes.status, 200)
  const settings = settingsRes.body as { slug: string; enabled: boolean }
  assert.equal(settings.enabled, true)
  assert.ok(settings.slug.length >= 16)

  // 2. Public school lookup by slug
  const schoolRes = await request(app, 'GET', '/api/public/hr/school?s=' + settings.slug)
  assert.equal(schoolRes.status, 200)
  assert.deepEqual(schoolRes.body, { schoolName: '虚构第一小学' })

  // 3. Query fails with wrong ID number, wrong name, or person from another school
  const wrongIdRes = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: bobId,
  }))
  assert.equal(wrongIdRes.status, 400)

  const otherSchoolRes = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构乙', identity: bobId,
  }))
  assert.equal(otherSchoolRes.status, 400)

  const wrongNameRes = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '错误姓名', identity: aliceId,
  }))
  assert.equal(wrongNameRes.status, 400)
  assert.match((wrongNameRes.body as { message: string }).message, /姓名与身份证号码不匹配/)

  // 4. Query rejects missing name, and succeeds with name + last 6 digits (lowercase 'x' normalized, identity masked in response)
  const noNameRes = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, identity: aliceId.toLowerCase(),
  }))
  assert.equal(noNameRes.status, 400)

  const queryRes = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: aliceId.slice(-6).toLowerCase(),
  }))
  assert.equal(queryRes.status, 200)
  const queried = queryRes.body as { personUid: string; name: string; identity: string; records: { kind: string; values: Record<string, unknown> }[] }
  assert.equal(queried.personUid, person1)
  assert.ok(queried.identity.includes('********'), 'self-service response must mask full identity number')
  assert.equal(queried.records.length, 1)
  assert.ok(String(queried.records[0].values.身份证号码).includes('********'))
  assert.equal(queried.records[0].values.联系电话, '13800000001')

  // 5. Teacher cannot modify locked fields (姓名, 身份证号码) or locked kinds (employment, appointment)
  const lockNameRes = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: aliceId, kind: 'basic', values: { 姓名: '改名甲', 联系电话: '13900000002' },
  }))
  assert.equal(lockNameRes.status, 400)
  assert.match((lockNameRes.body as { message: string }).message, /姓名不可自助修改/)

  const lockKindRes = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: aliceId, kind: 'appointment', values: { 职务类别: '专业技术', 岗位职务: '教师', 岗位等级: '专技十级', 是否兼任: '否', 依据: '测试' },
  }))
  assert.equal(lockKindRes.status, 400)
  assert.match((lockKindRes.body as { message: string }).message, /不支持自助修改/)

  // 6. Teacher submits basic info modification and new education record
  const modBasicRes = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: aliceId, kind: 'basic', values: { 联系电话: '13900000002', 政治面貌: '中共党员', 入党时间: '2020-07' },
  }))
  assert.equal(modBasicRes.status, 201)
  const basicReq = (modBasicRes.body as { request: { requestUid: string; status: string } }).request
  assert.equal(basicReq.status, 'pending')

  const addEduRes = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug, name: '虚构甲', identity: aliceId, kind: 'education', values: { 学习形式: '全日制', 学历: '本科', 学位: '学士', 毕业院校: '虚构师范大学', 专业: '汉语言文学', 毕业日期: '2012-07' },
  }))
  assert.equal(addEduRes.status, 201)
  const eduReq = (addEduRes.body as { request: { requestUid: string; status: string } }).request
  assert.equal(eduReq.status, 'pending')

  // Before HR approves, hr_records still has the old phone number and no education record
  const beforeRecsRes = await request(app, 'GET', `/api/schools/s1/people/${person1}/records`, hrHeaders)
  const beforeRecs = beforeRecsRes.body as { kind: string; values: Record<string, unknown> }[]
  assert.equal(beforeRecs.length, 1)
  assert.equal(beforeRecs[0].values.联系电话, '13800000001')

  // 7. HR lists pending requests, approves basic info modification, rejects education addition
  const listPendingRes = await request(app, 'GET', '/api/schools/s1/self-service/requests?status=pending', hrHeaders)
  assert.equal(listPendingRes.status, 200)
  assert.equal((listPendingRes.body as { requests: unknown[] }).requests.length, 2)

  const approveRes = await request(app, 'POST', `/api/schools/s1/self-service/requests/${basicReq.requestUid}/approve`, hrHeaders, JSON.stringify({}))
  assert.equal(approveRes.status, 200)

  const rejectRes = await request(app, 'POST', `/api/schools/s1/self-service/requests/${eduReq.requestUid}/reject`, hrHeaders, JSON.stringify({ note: '请补充毕业证书编号后再提交' }))
  assert.equal(rejectRes.status, 200)
  const rejectedReq = (rejectRes.body as { request: { status: string; reviewNote: string } }).request
  assert.equal(rejectedReq.status, 'rejected')
  assert.equal(rejectedReq.reviewNote, '请补充毕业证书编号后再提交')

  // 8. Verify hr_records now reflects approved basic info change and recorded version history
  const afterRecsRes = await request(app, 'GET', `/api/schools/s1/people/${person1}/records`, hrHeaders)
  const afterRecs = afterRecsRes.body as { recordUid: string; kind: string; revision: number; values: Record<string, unknown>; basis: string }[]
  assert.equal(afterRecs.length, 1)
  assert.equal(afterRecs[0].revision, 2)
  assert.equal(afterRecs[0].values.联系电话, '13900000002')
  assert.equal(afterRecs[0].values.政治面貌, '中共党员')
  assert.equal(afterRecs[0].basis, '教师本人自助提交，人事确认采纳')

  // 9. Teacher submits multiple current-term teaching records -> directly saved into hr_records without queue
  const teachRes = await request(app, 'POST', '/api/public/hr/teaching', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug,
    name: '虚构甲',
    identity: aliceId,
    items: [
      { 年级: '三年级', 班级: '1班', 学科: '英语', 周课时: 4, 是否班主任: '是' },
      { 年级: '三年级', 班级: '2班', 学科: '英语', 周课时: 4, 是否班主任: '否' },
      { 年级: '三年级', 班级: '3班', 学科: '英语', 周课时: 4, 是否班主任: '否' },
    ],
  }))
  assert.equal(teachRes.status, 201)
  const teachBody = teachRes.body as { savedCount: number; records: { recordUid: string; values: Record<string, unknown> }[] }
  assert.equal(teachBody.savedCount, 3)

  // Attempting to submit teaching again for the same term is locked (teacher must ask HR to modify)
  const repeatTeachRes = await request(app, 'POST', '/api/public/hr/teaching', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug: settings.slug,
    name: '虚构甲',
    identity: aliceId,
    items: [{ 年级: '三年级', 班级: '1班', 学科: '英语', 周课时: 6, 是否班主任: '是' }],
  }))
  assert.equal(repeatTeachRes.status, 400)
  assert.match((repeatTeachRes.body as { message: string }).message, /任课信息已入库锁定/)

  // HR modifies the teacher's teaching records in the backend (updates class 1 hours, removes class 3)
  const hrEditTeachRes = await request(app, 'PUT', `/api/schools/s1/people/${person1}/teaching`, hrHeaders, JSON.stringify({
    items: [
      { recordUid: teachBody.records[0].recordUid, 年级: '三年级', 班级: '1班', 学科: '英语', 周课时: 6, 是否班主任: '是' },
      { recordUid: teachBody.records[1].recordUid, 年级: '三年级', 班级: '2班', 学科: '英语', 周课时: 4, 是否班主任: '否' },
    ],
  }))
  assert.equal(hrEditTeachRes.status, 200)

  const afterTeachRecsRes = await request(app, 'GET', `/api/schools/s1/people/${person1}/records`, hrHeaders)
  const liveTeaching = (afterTeachRecsRes.body as { kind: string; status: string; values: Record<string, unknown> }[])
    .filter(r => r.kind === 'teaching' && r.status !== 'voided')
  assert.equal(liveTeaching.length, 2)
  assert.equal(liveTeaching.find(r => r.values.班级 === '1班')?.values.周课时, 6)
  assert.equal(liveTeaching.find(r => r.values.班级 === '2班')?.values.周课时, 4)

  // School-wide teaching overview endpoint (for the top-level 任课情况 page)
  const schoolTeachingRes = await request(app, 'GET', '/api/schools/s1/teaching', hrHeaders)
  assert.equal(schoolTeachingRes.status, 200)
  const schoolTeaching = schoolTeachingRes.body as {
    summary: { totalStaff: number; filledStaff: number; headTeacherCount: number; totalWeeklyHours: number }
    rows: { personUid: string; totalHours: number; isHeadTeacher: boolean; items: unknown[] }[]
  }
  assert.equal(schoolTeaching.summary.totalStaff, 1)
  assert.equal(schoolTeaching.summary.filledStaff, 1)
  assert.equal(schoolTeaching.summary.headTeacherCount, 1)
  assert.equal(schoolTeaching.summary.totalWeeklyHours, 10)
  assert.equal(schoolTeaching.rows[0].items.length, 2)

  // 10. HR pauses link -> public school lookup returns 404
  await request(app, 'PUT', '/api/schools/s1/self-service/settings', hrHeaders, JSON.stringify({ enabled: false }))
  const pausedRes = await request(app, 'GET', '/api/public/hr/school?s=' + settings.slug)
  assert.equal(pausedRes.status, 404)
})

// ---- Restored committed tests from HEAD: D-17 account-to-person binding & own payroll; D-06 HR/travel attachments ----
async function setupBindingsAndAttachments(t: TestContext, attachments = true) {
  const db = openPlatformDatabase(':memory:', 26)
  const dir = mkdtempSync(join(tmpdir(), 'self-service-'))
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) {
    registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  }
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['fin1', 'school_finance', '1'], ['hr1', 'school_hr', '1'], ['admin1', 'school_admin', '1'], ['teacherA', 'teacher', '1'], ['teacherB', 'teacher', '1'], ['hr2', 'school_hr', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, schoolId]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: '虚构' + name,
    passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(schoolId), role }] })) })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: aliceId, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: bobId, name: '虚构乙' },
  ] }, keys, 1, 'tester')
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    SELECT 'rec-a', person_uid, 's1', 'basic', 1, 'confirmed', 'day', '2020-01-01', NULL, '{}', '[]', '虚构依据' FROM people_persons WHERE name = '虚构甲'`).run()
  const current = Date.parse('2026-11-17T00:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, travel: true, identityKeys: keys,
    ...(attachments ? { attachmentDir: dir } : {}) })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const uid = (table: 'auth_accounts' | 'people_persons', name: string) => db.prepare<[string], string>(table === 'auth_accounts'
    ? 'SELECT account_uid FROM auth_accounts WHERE login_name = ?' : 'SELECT person_uid FROM people_persons WHERE name = ?').pluck().get(name) as string
  return { db, app, login, uid }
}

const payrollJsonHeaders = { Origin: origin, 'Content-Type': 'application/json' }
const schoolPath = (suffix: string, schoolUid = 's1') => `/api/schools/${schoolUid}/${suffix}`
const pdfFixture = Buffer.from('%PDF-1.4 fictional attachment')
const samplePublication = {
  format: 'gongzi.payroll-publication', version: 1, schoolCode: '100001', schoolName: '虚构学校1', period: '2026-10', source: 'current',
  generatedAt: '2026-10-31T00:00:00.000Z', rows: [
    { identity: aliceId.toLowerCase(), name: '虚构甲', category: '在职', batch: 'b1', values: { 人员编号: 'P001', 实发工资: 5000 } },
    { identity: bobId, name: '虚构乙', category: '在职', batch: 'b1', values: { 人员编号: 'P002', 实发工资: 4000 } },
  ],
}

test('HR binds a teacher account to a person and the teacher reads only their own payroll rows, without identity numbers', async t => {
  const { db, app, login, uid } = await setupBindingsAndAttachments(t)
  const [fin, hr, teacherA, teacherB, hr2] = await Promise.all(['fin1', 'hr1', 'teacherA', 'teacherB', 'hr2'].map(name => login(name)))
  assert.equal((await request(app, 'POST', schoolPath('payroll/publish'), { ...fin, ...payrollJsonHeaders }, JSON.stringify({ package: samplePublication, baseHash: null }))).status, 200)
  assert.equal((await request(app, 'GET', schoolPath('my/payroll'), teacherA)).status, 404)

  const bind = (headers: Record<string, string>, account: string, personUid: string | null, schoolUid = 's1') =>
    request(app, 'PUT', schoolPath('person-bindings/' + uid('auth_accounts', account), schoolUid), { ...headers, ...payrollJsonHeaders }, JSON.stringify({ personUid }))
  assert.equal((await bind(teacherA, 'teacherA', uid('people_persons', '虚构甲'))).status, 403)
  assert.equal((await bind(fin, 'teacherA', uid('people_persons', '虚构甲'))).status, 403)
  assert.equal((await bind(hr2, 'teacherA', uid('people_persons', '虚构甲'), 's2')).status, 404)
  assert.equal((await request(app, 'PUT', schoolPath('person-bindings/' + uid('auth_accounts', 'teacherA')), { ...hr, 'Content-Type': 'application/json' }, JSON.stringify({ personUid: null }))).status, 403)
  const bound = await bind(hr, 'teacherA', uid('people_persons', '虚构甲'))
  assert.equal(bound.status, 200)
  assert.equal(bound.body.find((row: { loginName: string }) => row.loginName === 'teacherA').personName, '虚构甲')
  assert.equal((await bind(hr, 'teacherB', uid('people_persons', '虚构甲'))).status, 409)

  const own = await request(app, 'GET', schoolPath('my/payroll'), teacherA)
  assert.equal(own.status, 200)
  assert.equal(own.body.name, '虚构甲')
  assert.deepEqual(own.body.items.map((item: { period: string; values: Record<string, unknown> }) => [item.period, item.values.实发工资]), [['2026-10', 5000]])
  assert.equal(JSON.stringify(own.body).toUpperCase().includes(aliceId), false)
  assert.equal(JSON.stringify(own.body).includes(bobId), false)
  assert.equal((await request(app, 'GET', schoolPath('my/payroll'), teacherB)).status, 404)

  assert.equal((await bind(hr, 'teacherA', null)).status, 200)
  assert.equal((await request(app, 'GET', schoolPath('my/payroll'), teacherA)).status, 404)
  assert.equal((await bind(hr, 'teacherA', null)).status, 409)
  assert.deepEqual(db.prepare<[], string>('SELECT action FROM audit_person_binding ORDER BY event_id').pluck().all(), ['bind', 'unbind'])
  assert.throws(() => db.prepare('DELETE FROM audit_person_binding').run(), /immutable/)
})

test('attachments on HR records and travel registrations check type, school, role and origin', async t => {
  const { app, login } = await setupBindingsAndAttachments(t)
  const [hr, fin, admin, hr2] = await Promise.all(['hr1', 'fin1', 'admin1', 'hr2'].map(name => login(name)))
  const upload = (headers: Record<string, string>, url: string, name: string, data: Buffer) =>
    request(app, 'POST', url, { ...headers, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }, data)
  const records = schoolPath('records/rec-a/attachments')
  assert.equal((await upload(fin, records, '证明.pdf', pdfFixture)).status, 403)
  assert.equal((await upload(hr, records, '证明.txt', pdfFixture)).status, 400)
  assert.equal((await upload(hr, records, '伪装.pdf', Buffer.from('not a pdf'))).status, 400)
  assert.equal((await upload(hr, records, '11010119900101004X证明.pdf', pdfFixture)).status, 400)
  assert.equal((await request(app, 'POST', records, { ...hr, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'a.pdf' }, pdfFixture)).status, 403)
  const saved = await upload(hr, records, '证明.pdf', pdfFixture)
  assert.equal(saved.status, 201)
  assert.deepEqual(saved.body.map((file: { fileName: string }) => file.fileName), ['证明.pdf'])
  const fileUid = saved.body[0].fileUid as string
  const listed = await request(app, 'GET', records, fin)
  assert.equal(listed.body.length, 1)
  const download = await request(app, 'GET', records + '/' + fileUid, fin)
  assert.deepEqual([download.status, download.headers.get('content-type'), download.headers.get('x-content-type-options')], [200, 'application/pdf', 'nosniff'])
  assert.equal(download.body, pdfFixture.toString('utf8'))
  assert.equal((await request(app, 'GET', schoolPath('records/rec-a/attachments/' + fileUid, 's2'), hr2)).status, 404)
  assert.equal((await upload(hr2, schoolPath('records/rec-a/attachments', 's2'), '证明.pdf', pdfFixture)).status, 400)

  const qr = (await request(app, 'GET', schoolPath('travel/settings'), admin)).body.qrSlug as string
  const travel = await request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.5.1' }, JSON.stringify({ school_slug: qr, applicant_name: '虚构甲', lines: [{ travel_date: '2026-11-10', start_place: '虚构甲地', end_place: '虚构乙地', purpose: '虚构培训', days: 2, allowance_standard: 0 }] }))
  assert.equal(travel.status, 200, JSON.stringify(travel.body))
  const travelFiles = schoolPath('travel/applications/' + travel.body.uid + '/attachments')
  assert.equal((await upload(hr, travelFiles, '车票.pdf', pdfFixture)).status, 403)
  const ticket = await upload(admin, travelFiles, '车票.pdf', pdfFixture)
  assert.equal(ticket.status, 201)
  // 2026-11-22: HR no longer views travel registrations or their attachments.
  assert.equal((await request(app, 'GET', travelFiles, hr)).status, 403)
  assert.equal((await request(app, 'GET', travelFiles, fin)).body.length, 1)
  assert.equal((await request(app, 'GET', travelFiles + '/' + fileUid, fin)).status, 200)
  const removed = await request(app, 'DELETE', travelFiles + '/' + fileUid, { ...admin, Origin: origin })
  assert.deepEqual([removed.status, removed.body.length], [200, 0])
  assert.equal((await request(app, 'GET', travelFiles + '/' + fileUid, fin)).status, 404)
  assert.equal((await request(app, 'GET', records + '/' + fileUid, fin)).status, 200)
})

test('without an attachment directory the attachment routes say so', async t => {
  const { app, login } = await setupBindingsAndAttachments(t, false)
  const response = await request(app, 'GET', schoolPath('records/rec-a/attachments'), await login('hr1'))
  assert.deepEqual([response.status, response.body.error], [404, 'attachments_unavailable'])
})

test('P1-5, P1-8 & P1-9: public HR rejects inactive/unlicensed school, bindings unbind departed accounts, and duplicate teacher names fail teaching import', async t => {
  // P1-5 & P1-9 on latest schema with licenseEnforcement
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校二', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const pw = randomBytes(16).toString('hex')
  const sl = randomBytes(16).toString('hex')
  const ph = sl + ':' + pbkdf2Sync(pw, sl, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [
    { source: { system: 'travel', table: 'users', id: 'hr1' }, loginName: 'hr1', displayName: 'hr1', passwordHash: ph, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }] },
  ] })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'd1' }, schoolSource: school('1'), identity: aliceId, name: '虚构同名' },
    { source: { system: 'hr', table: 'hr_people', id: 'd2' }, schoolSource: school('1'), identity: bobId, name: '虚构同名' },
  ] }, keys, 1, 'tester')
  const now = Date.parse('2026-11-17T00:00:00Z')
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, school_year, term_name, active, created_at, updated_at) VALUES ('term-1', 's1', '2026-2027', '2026年秋', 1, '2026-09-01', '2026-09-01')`).run()
  db.prepare(`INSERT INTO license_claims (claim_uid, global_school_id, sequence, key_id, payload_json, signature, applied_at) VALUES ('cl-1', 'GS-1', 1, 'k1', '{}', 'sig', ?)`).run(now)
  db.prepare(`INSERT INTO school_modules (school_uid, module, valid_from, valid_until, claim_uid) VALUES ('s1', 'hr', 0, ?, 'cl-1')`).run(now + 365 * day)
  db.prepare(`INSERT INTO hr_self_service_links (school_uid, slug, enabled, updated_at) VALUES ('s1', 'slug-s1-test-0001', 1, '2026-11-17'), ('s2', 'slug-s2-test-0002', 1, '2026-11-17')`).run()
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => now, hr: true, identityKeys: keys, licenseEnforcement: true })
  const hrSession = await startSession(db, 'hr1', pw, now, 3650 * day)
  const hrHeaders = { Cookie: '__Host-platform_session=' + hrSession!.token, ...payrollJsonHeaders }

  // P1-5: unlicensed s2 gets 403 on GET /api/public/hr/school; active licensed s1 gets 200; once s1 is inactive it gets 404
  assert.equal((await request(app, 'GET', '/api/public/hr/school?s=slug-s2-test-0002')).status, 403)
  assert.equal((await request(app, 'GET', '/api/public/hr/school?s=slug-s1-test-0001')).status, 200)
  // P1-9: duplicate teacher names in importSchoolTeaching fail with 400 instead of silently writing to the first match
  const dupImport = await request(app, 'POST', '/api/schools/s1/teaching/import', hrHeaders, JSON.stringify({
    termUid: 'term-1',
    rows: [{ 姓名: '虚构同名', 年级: '三年级', 班级: '1班', 学科: '数学', 周课时: 5, 是否班主任: '否' }],
  }))
  assert.equal(dupImport.status, 400)
  assert.match(String(dupImport.body.message ?? ''), /同名/)
  assert.equal(db.prepare<[], number>("SELECT count(*) FROM hr_records WHERE kind = 'teaching'").pluck().get(), 0)

  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 's1'").run()
  assert.equal((await request(app, 'GET', '/api/public/hr/school?s=slug-s1-test-0001')).status, 404)

  // P1-8: bindings list still shows bound accounts after membership removal/disable, and allows unbinding
  const b = await setupBindingsAndAttachments(t)
  const hr = await b.login('hr1')
  const teacherAUid = b.uid('auth_accounts', 'teacherA')
  const aliceUid = b.uid('people_persons', '虚构甲')
  assert.equal((await request(b.app, 'PUT', schoolPath('person-bindings/' + teacherAUid), { ...hr, ...payrollJsonHeaders }, JSON.stringify({ personUid: aliceUid }))).status, 200)
  b.db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(teacherAUid)
  b.db.prepare('UPDATE auth_accounts SET disabled = 1 WHERE account_uid = ?').run(teacherAUid)
  const listed = await request(b.app, 'GET', schoolPath('person-bindings'), hr)
  assert.equal(listed.status, 200)
  assert.ok(listed.body.some((row: { accountUid: string; personUid: string | null }) => row.accountUid === teacherAUid && row.personUid === aliceUid))
  const unbound = await request(b.app, 'PUT', schoolPath('person-bindings/' + teacherAUid), { ...hr, ...payrollJsonHeaders }, JSON.stringify({ personUid: null }))
  assert.equal(unbound.status, 200)
})

test('P2-10: approving a request targeting a voided record fails without resurrecting, and approve-all handles partial failures independently', async t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const pw = randomBytes(16).toString('hex')
  const sl = randomBytes(16).toString('hex')
  const ph = sl + ':' + pbkdf2Sync(pw, sl, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [
    { source: { system: 'travel', table: 'users', id: 'hr1' }, loginName: 'hr1', displayName: 'hr1', passwordHash: ph, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }] },
  ] })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: aliceId, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: bobId, name: '虚构乙' },
  ] }, keys, 1, 'tester')
  const uidA = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get()!
  const uidB = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构乙'").pluck().get()!
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('edu-void-a', ?, 's1', 'education', 1, 'confirmed', 'day', '2012-06-30', NULL, ?, '[]', '建档')`)
    .run(uidA, JSON.stringify({ 学习形式: '全日制', 学历: '本科', 毕业院校: '虚构大学', 专业: '中文', 取得状态: '已取得', 核实状态: '待核实' }))
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('basic-b', ?, 's1', 'basic', 1, 'confirmed', 'unknown', NULL, NULL, ?, '[]', '建档')`)
    .run(uidB, JSON.stringify({ 姓名: '虚构乙', 身份证号码: bobId, 民族: '汉族' }))

  const now = Date.parse('2026-11-19T00:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => now, hr: true, identityKeys: keys })
  const hrSession = await startSession(db, 'hr1', pw, now, 3650 * day)
  const hrHeaders = { Cookie: '__Host-platform_session=' + hrSession!.token, ...payrollJsonHeaders }
  const settings = await request(app, 'GET', '/api/schools/s1/self-service/settings', { Cookie: '__Host-platform_session=' + hrSession!.token })
  const slug = settings.body.slug as string

  // Teacher A submits edit for edu-void-a; Teacher B submits valid basic edit
  const reqA = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '虚构甲', identity: aliceId, kind: 'education', targetRecordUid: 'edu-void-a',
    values: { 学习形式: '全日制', 学历: '本科', 毕业院校: '虚构大学改', 专业: '中文', 取得状态: '已取得' },
  }))
  assert.equal(reqA.status, 201, JSON.stringify(reqA.body))
  const reqB = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '虚构乙', identity: bobId, kind: 'basic', targetRecordUid: 'basic-b',
    values: { 姓名: '虚构乙', 身份证号码: bobId, 民族: '汉族', 联系电话: '13900001234' },
  }))
  assert.equal(reqB.status, 201, JSON.stringify(reqB.body))

  // Now HR voids edu-void-a before approving
  db.prepare("UPDATE hr_records SET status = 'voided' WHERE record_uid = 'edu-void-a'").run()

  // Single approve on voided target returns 400 and does NOT create a resurrected record
  const singleFail = await request(app, 'POST', `/api/schools/s1/self-service/requests/${reqA.body.request.requestUid}/approve`, hrHeaders, '{}')
  assert.equal(singleFail.status, 400)
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE person_uid = ? AND kind = 'education' AND status <> 'voided'").pluck().get(uidA), 0)

  // approve-all applies B's valid request while reporting A's failure in failures (instead of rolling back B)
  const batch = await request(app, 'POST', '/api/schools/s1/self-service/requests/approve-all', hrHeaders, '{}')
  assert.equal(batch.status, 200, JSON.stringify(batch.body))
  assert.equal(batch.body.approvedCount, 1)
  assert.equal(batch.body.failedCount, 1)
  assert.equal(batch.body.failures.length, 1)
  const bAfter = JSON.parse(db.prepare<[], string>("SELECT values_json FROM hr_records WHERE record_uid = 'basic-b'").pluck().get()!)
  assert.equal(bAfter.联系电话, '13900001234')
})

test('self-service name + last-6 verification: lockout after 5 failures and disambiguation on rare collision', async t => {
  const { db, app, hrHeaders, keys, regionUid } = await setup(t)
  const settingsRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', hrHeaders)
  const slug = (settingsRes.body as { slug: string }).slug

  // 5 consecutive wrong last-6 attempts for 虚构甲 trigger a 15-minute per-person lockout (429)
  for (let i = 0; i < 5; i++) {
    const res = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
      slug, name: '虚构甲', identity: '00000' + i,
    }))
    assert.equal(res.status, 400)
  }
  const locked = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '虚构甲', identity: aliceId.slice(-6),
  }))
  assert.equal(locked.status, 429)
  assert.match(String((locked.body as { message?: string }).message), /15 分钟/)

  // Add two same-name teachers with identical last-6 digits -> last-6 asks for full 18, full 18 succeeds
  const idDup1 = '11010119910506001X'
  const idDup2 = '11010219920506001X'
  const now = Date.parse('2026-11-19T00:00:00Z')
  importPeople(
    db,
    {
      regionUid,
      rows: [
        { source: { system: 'fixture', table: 'people', id: 'dup1' }, schoolSource: school('1'), name: '重名师', identity: idDup1 },
        { source: { system: 'fixture', table: 'people', id: 'dup2' }, schoolSource: school('1'), name: '重名师', identity: idDup2 },
      ],
    },
    keys,
    now,
    'fixture',
  )
  const collide = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '重名师', identity: '06001x',
  }))
  assert.equal(collide.status, 400)
  assert.match(String((collide.body as { message?: string }).message), /完整 18 位/)

  const disambiguated = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({
    slug, name: '重名师', identity: idDup2,
  }))
  assert.equal(disambiguated.status, 200)
  assert.equal((disambiguated.body as { identity: string }).identity, '110102********001X')
})
