import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { hashRecord } from '../src/server/people/profile-rules.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://records-fixture.invalid'
const regionUid = 'records'
const alice = '11010119900101004X'
const bob = '110101199001010015'
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext, withKeys = true) {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['hr1', 'school_hr', '1'], ['fin1', 'school_finance', '1'], ['admin1', 'school_admin', '1'], ['acad1', 'school_academic', '1'], ['teacher1', 'teacher', '1'], ['hr2', 'school_hr', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: alice, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: bob, name: '虚构乙' },
    { source: { system: 'hr', table: 'hr_people', id: 'c' }, schoolSource: school('2'), identity: '110101198505050012', name: '虚构丙' },
  ] }, keys, 1, 'tester')
  const person = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  const day = 86_400_000
  let current = Date.parse('2026-11-17T00:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, identityKeys: withKeys ? keys : undefined })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const rec = (kind: string, personUid: string, values: object, extra: Record<string, unknown> = {}) => ({ kind, personUid, baseRevision: 0, values, status: 'confirmed',
    datePrecision: 'day', validFrom: '2024-01-01', validTo: null, basis: '虚构依据', ...extra })
  const write = async (headers: Record<string, string>, input: object, requestId?: string, school = 's1') =>
    request(app, 'POST', `/api/schools/${school}/records`, { ...headers, ...json, ...(requestId ? { 'X-Request-Id': requestId } : {}) }, body(input))
  return { db, app, login, person, rec, write, tick: () => { current += 1000 } }
}

const education = { 学习形式: '全日制', 学历: '本科', 毕业院校: '虚构大学', 专业: '虚构专业', 取得状态: '已取得', 核实状态: '已核实' }
const credential = { 学段: '小学', 学科: '语文', 证书号码: '2014360000000001', 证书状态: '有效', 核实状态: '已核实' }
const employment = (status = '在职') => ({ 编制单位: '虚构学校1', 实际工作单位: '虚构学校1', 人员状态: status, 是否在岗: '是' })
const appointment = (extra: object = {}) => ({ 职务类别: '班主任', 岗位职务: '班主任', 是否兼任: '否', 依据: '聘任文件', ...extra })

test('a basic record needs the identity keys, matches the person, is unique and keeps its identity on update', async t => {
  const none = await setup(t, false)
  const hrNone = await none.login('hr1')
  const refused = await none.write(hrNone, none.rec('basic', none.person('虚构甲'), { 姓名: '虚构甲', 身份证号码: alice }))
  assert.deepEqual([refused.status, refused.body.message], [400, '未配置证件号校验密钥，暂不能新建基本资料'])

  const { db, login, person, rec, write } = await setup(t)
  const hr = await login('hr1')
  const uid = person('虚构甲')
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构乙', 身份证号码: alice }))).body.message, '姓名证件变更须使用身份更正流程')
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: bob }))).body.message, '姓名证件变更须使用身份更正流程')
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice }, { status: 'voided' }))).body.message, '基本身份档案不能作废，请通过任职状态记录变动')
  const created = await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice, 性别: '男' }))
  assert.deepEqual([created.status, created.body.revision], [200, 1])
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice }))).body.message, '基本资料只能维护一份')
  const next = await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice, 性别: '女' }, { recordUid: created.body.recordUid, baseRevision: 1 }))
  assert.deepEqual([next.status, next.body.revision, next.body.values.性别], [200, 2, '女'])
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: bob }, { recordUid: created.body.recordUid, baseRevision: 2 }))).body.message, '姓名证件变更须使用身份更正流程')
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM hr_record_versions').get()?.n, 2)
})

test('each change adds an immutable version with before, after, actor, request id and a verifiable hash, and replays are idempotent', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const hr = await login('hr1')
  const uid = person('虚构甲')
  const first = await write(hr, rec('employment', uid, employment()), 'request-000001')
  const replay = await write(hr, rec('employment', uid, employment('退休'), { recordUid: first.body.recordUid, baseRevision: 0 }), 'request-000001')
  assert.deepEqual([first.status, replay.status, replay.body.revision, replay.body.values.人员状态], [200, 200, 1, '在职'])
  const update = await write(hr, rec('employment', uid, employment('退休'), { recordUid: first.body.recordUid, baseRevision: 1 }), 'request-000002')
  assert.equal(update.body.revision, 2)
  const versions = await request(app, 'GET', `/api/schools/s1/records/${first.body.recordUid}/versions`, hr)
  assert.deepEqual(versions.body.map((v: { revision: number }) => v.revision), [1, 2])
  assert.equal(versions.body[0].before, null)
  assert.equal(versions.body[1].before.values.人员状态, '在职')
  assert.equal(versions.body[1].after.values.人员状态, '退休')
  assert.deepEqual(versions.body.map((v: { actorName: string; requestUid: string }) => [v.actorName, v.requestUid]), [['hr1', 'request-000001'], ['hr1', 'request-000002']])
  for (const version of versions.body) assert.equal(hashRecord(version.after), version.payloadHash)
  assert.throws(() => db.prepare("UPDATE hr_record_versions SET actor_name = 'x'").run(), /immutable/)
  assert.equal((await write(hr, rec('employment', uid, employment()), 'short')).status, 400)
})

test('a stale revision is a conflict, other schools and strangers are refused, and attachments are not enabled', async t => {
  const { login, person, rec, write } = await setup(t)
  const hr = await login('hr1')
  const uid = person('虚构甲')
  const created = await write(hr, rec('title', uid, { 职称: '一级教师', 学科: '语文' }))
  const stale = await write(hr, rec('title', uid, { 职称: '高级教师', 学科: '语文' }, { recordUid: created.body.recordUid, baseRevision: 0 }))
  assert.deepEqual([stale.status, stale.body.error, stale.body.message], [409, 'conflict', '资料版本已变化，请重新核对'])
  assert.equal((await write(hr, rec('education', uid, education, { recordUid: created.body.recordUid, baseRevision: 1 }))).body.message, '不能改变资料类别')
  assert.equal((await write(hr, rec('title', person('虚构丙'), { 职称: '一级教师', 学科: '语文' }))).body.message, '本校人员不存在')
  assert.equal((await write(await login('hr2'), rec('title', uid, { 职称: 'x', 学科: 'y' }), undefined, 's1')).status, 403)
  assert.equal((await write(hr, rec('title', uid, { 职称: '一级教师', 学科: '数学' }, { attachments: ['file-1'] }))).body.message, '附件功能尚未启用，暂不能关联证明附件')
  assert.equal((await write(hr, { ...rec('title', uid, { 职称: 'x', 学科: 'y' }), kind: 'nonsense' })).body.message, '资料类型无效')
  assert.equal((await write(hr, { personUid: uid })).status, 400)
})

test('write access follows the kind department and read access is wider', async t => {
  const { login, person, rec, write, app } = await setup(t)
  const [hr, fin, admin, acad, teacher] = await Promise.all(['hr1', 'fin1', 'admin1', 'acad1', 'teacher1'].map(login))
  const uid = person('虚构甲')
  assert.equal((await write(fin, rec('title', uid, { 职称: 'x', 学科: 'y' }))).status, 403)
  assert.equal((await write(teacher, rec('title', uid, { 职称: 'x', 学科: 'y' }))).status, 403)
  assert.equal((await write(acad, rec('title', uid, { 职称: 'x', 学科: 'y' }))).status, 403)
  assert.equal((await write(admin, rec('title', uid, { 职称: 'x', 学科: 'y' }))).status, 200)
  assert.equal((await write(hr, rec('title', uid, { 职称: 'x2', 学科: 'y' }))).status, 200)
  const teaching = rec('teaching', uid, { 学期编号: 't', 任教学校: 's', 班级: 'c', 学科: 'y', 周课时: 4, 是否班主任: '否', 核实状态: '已核实' })
  assert.equal((await write(hr, teaching)).status, 403)
  assert.equal((await write(acad, teaching)).body.message, '任教安排必须选择本校已启用的教务学期')
  const term = await request(app, 'POST', '/api/schools/s1/academic-terms', { ...acad, ...json }, body({ termName: '教学学期', schoolYear: '2026' }))
  assert.equal(term.status, 201)
  assert.equal((await write(acad, rec('teaching', uid, { ...teaching.values, 学期编号: term.body.termUid }))).status, 200)
  const read = (headers: Record<string, string>) => request(app, 'GET', `/api/schools/s1/people/${uid}/records`, headers)
  assert.deepEqual([(await read(fin)).status, (await read(acad)).status, (await read(teacher)).status], [200, 200, 403])
  assert.equal((await request(app, 'GET', `/api/schools/s1/people/${person('虚构丙')}/records`, hr)).status, 404)
})

test('registration needs a live credential, duplicates and overlaps are refused, and only the stated overlaps are allowed', async t => {
  const { app, login, person, rec, write } = await setup(t)
  const hr = await login('hr1')
  const uid = person('虚构甲')
  assert.equal((await write(hr, rec('registration', uid, { 资格记录号: 'nope', 注册结论: '合格' }))).body.message, '须关联本人未作废资格证')
  const cert = await write(hr, rec('credential', uid, credential))
  assert.equal((await write(hr, rec('credential', uid, credential))).body.message, '相同经历或证书已存在，请选择原记录更新')
  assert.equal((await write(hr, rec('education', uid, education))).status, 200)
  assert.equal((await write(hr, rec('education', uid, education))).body.message, '相同经历或证书已存在，请选择原记录更新')
  const registration = await write(hr, rec('registration', uid, { 资格记录号: cert.body.recordUid, 注册结论: '合格' }, { validTo: '2025-01-01' }))
  assert.equal(registration.status, 200)
  assert.equal((await write(hr, rec('registration', uid, { 资格记录号: cert.body.recordUid, 注册结论: '合格' }, { validFrom: '2024-06-01' }))).body.message, '同类状态或注册有效期间重叠')
  assert.equal((await write(hr, rec('registration', uid, { 资格记录号: cert.body.recordUid, 注册结论: '合格' }, { validFrom: '2025-01-01' }))).status, 200)
  assert.equal((await write(hr, rec('credential', uid, credential, { recordUid: cert.body.recordUid, baseRevision: 1, status: 'voided' }))).body.message, '请先作废该证书的注册记录并保留原因')

  assert.equal((await write(hr, rec('employment', uid, employment()))).status, 200)
  assert.equal((await write(hr, rec('employment', uid, employment('借调')))).body.message, '同类状态或注册有效期间重叠')
  assert.equal((await write(hr, rec('employment', uid, employment('借调'), { status: 'draft' }))).status, 200)

  assert.equal((await write(hr, rec('appointment', uid, appointment()))).status, 200)
  assert.equal((await write(hr, rec('appointment', uid, appointment({ 岗位职务: '副班主任' })))).body.message, '同类非兼任聘任期间重叠')
  assert.equal((await write(hr, rec('appointment', uid, appointment({ 岗位职务: '副班主任', 是否兼任: '是' })))).status, 200)
  assert.equal((await write(hr, rec('appointment', uid, appointment({ 职务类别: '教研组长' })))).status, 200)
  assert.equal((await write(hr, rec('appointment', uid, appointment({ 职务类别: '年级组长', 依据编号: 'sub-1' })))).body.message, '依据编号须先在“依据编号登记”中登记并审批')
  await request(app, 'POST', '/api/schools/s1/evidence', { ...hr, ...json }, body({ docNumber: 'sub-1' }))
  await request(app, 'PUT', '/api/schools/s1/evidence/sub-1/status', { ...hr, ...json }, body({ status: 'approved' }))
  assert.equal((await write(hr, rec('appointment', uid, appointment({ 职务类别: '年级组长', 依据编号: 'sub-1' })))).status, 200)
  const month = await write(hr, rec('appointment', uid, appointment({ 职务类别: '备课组长' }), { datePrecision: 'month', validFrom: '2024-01' }))
  assert.equal(month.body.message, '确认期间型记录前须核实生效日期')
})

test('identity numbers are shown in full only to HR and admins, in records and in version history', async t => {
  const { app, login, person, rec, write } = await setup(t)
  const [hr, fin, admin] = await Promise.all(['hr1', 'fin1', 'admin1'].map(login))
  const uid = person('虚构甲')
  const created = await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice }))
  assert.equal(created.body.values.身份证号码, alice)
  const list = (headers: Record<string, string>) => request(app, 'GET', `/api/schools/s1/people/${uid}/records`, headers)
  assert.equal((await list(hr)).body[0].values.身份证号码, alice)
  assert.equal((await list(admin)).body[0].values.身份证号码, alice)
  const masked = await list(fin)
  assert.match(masked.body[0].values.身份证号码, /^110\*{11}004X$/)
  const versions = await request(app, 'GET', `/api/schools/s1/records/${created.body.recordUid}/versions`, fin)
  assert.equal(JSON.stringify(versions.body).includes(alice), false)
  assert.equal(JSON.stringify(masked.body).includes(alice), false)
  assert.equal((await request(app, 'GET', '/api/schools/s1/records/missing/versions', fin)).status, 404)
})

test('the basic record accepts a Putonghua level from the closed list and refuses anything else', async () => {
  const { validateRecord } = await import('../src/server/people/profile-rules.js')
  const basic = (values: Record<string, unknown>) => validateRecord({ kind: 'basic', attachments: [], values: { 姓名: '虚构甲', 身份证号码: '11010119900101004X', ...values }, validFrom: '2020-09-01', validTo: null,
    datePrecision: 'day', status: 'confirmed', basis: '虚构依据', source: null })
  assert.equal(basic({ 普通话等级: '二级甲等' }).values.普通话等级, '二级甲等')
  assert.equal(basic({}).values.普通话等级, undefined)
  assert.throws(() => basic({ 普通话等级: '二甲' }), /普通话等级选项无效/)
})

test('HR or school admin can correct a person name or identity number with a reason and full audit history', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const [hr, fin] = await Promise.all(['hr1', 'fin1'].map(login))
  const uid = person('虚构甲')
  assert.equal((await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice, 备注: '含证件号 110101199001010015 的文本' }))).body.message, '备注中不能包含疑似身份证号码')
  const created = await write(hr, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice, 性别: '男' }))
  assert.equal(created.status, 200)

  const newIdentity = '110101199202020022'
  // Finance cannot correct identity.
  assert.equal((await request(app, 'POST', `/api/schools/s1/people/${uid}/identity`, { ...fin, ...json }, body({ name: '虚构甲更名', identity: newIdentity, reason: '核对身份证原件' }))).status, 403)
  // Missing reason is refused.
  assert.equal((await request(app, 'POST', `/api/schools/s1/people/${uid}/identity`, { ...hr, ...json }, body({ name: '虚构甲更名', identity: newIdentity, reason: '  ' }))).status, 400)
  // Duplicate identity number already held by 虚构乙 is refused with 409.
  assert.equal((await request(app, 'POST', `/api/schools/s1/people/${uid}/identity`, { ...hr, ...json }, body({ name: '虚构甲更名', identity: bob, reason: '误填他人号码' }))).status, 409)

  const corrected = await request(app, 'POST', `/api/schools/s1/people/${uid}/identity`, { ...hr, ...json }, body({ name: '虚构甲更名', identity: newIdentity, reason: '核对身份证原件更正' }))
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body))
  assert.deepEqual([corrected.body.name, corrected.body.identity], ['虚构甲更名', newIdentity])

  const versions = await request(app, 'GET', `/api/schools/s1/records/${created.body.recordUid}/versions`, hr)
  assert.equal(versions.body.length, 2)
  assert.equal(versions.body[1].after.values.姓名, '虚构甲更名')
  assert.equal(versions.body[1].after.values.身份证号码, newIdentity)
  const events = db.prepare<[string], { action: string; detail: string }>('SELECT action, detail FROM people_events WHERE person_uid = ? ORDER BY occurred_at DESC').all(uid)
  assert.equal(events[0]?.action, 'correct_identity')
  assert.equal(events[0]?.detail.includes(newIdentity), false, 'people_events never stores plaintext identity numbers')
})

test('adding a newer confirmed employment or appointment record auto-truncates the older open-ended record, and transfer-out releases school affiliation', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const hr1 = await login('hr1')
  const uid = person('虚构甲')

  const firstEmp = await write(hr1, rec('employment', uid, employment('在职'), { validFrom: '2020-09-01', validTo: null }))
  assert.equal(firstEmp.status, 200)
  const secondEmp = await write(hr1, rec('employment', uid, employment('退休'), { validFrom: '2025-03-01', validTo: null }))
  assert.equal(secondEmp.status, 200)

  const allEmp = ((await request(app, 'GET', `/api/schools/s1/people/${uid}/records`, hr1)).body as { recordUid: string; kind: string; validFrom: string; validTo: string | null }[])
    .filter(r => r.kind === 'employment')
  const closedOld = allEmp.find(r => r.recordUid === firstEmp.body.recordUid)
  assert.equal(closedOld?.validTo, '2025-03-01', 'previous open-ended employment record is auto-truncated to the new record start date')

  // Explicit transfer-out closes the person's active affiliation in s1
  const bobUid = person('虚构乙')
  const transferred = await request(app, 'POST', `/api/schools/s1/people/${bobUid}/transfer-out`, { ...hr1, ...json }, body({ reason: '调往虚构学校2' }))
  assert.equal(transferred.status, 200)
  const activeAff = db.prepare<[string, string], number>('SELECT count(*) FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL').pluck().get(bobUid, 's1')
  assert.equal(activeAff, 0, 'school affiliation in s1 is closed upon transfer-out')
})

test('migration 035 scopes basic uniqueness per school so a transferred teacher can hold basic records at the new school', async t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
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
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: 'a1' }, schoolSource: school('1'), identity: alice, name: '虚构甲' }] }, keys, 1, 'tester')
  const uid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构甲'").pluck().get() as string
  const current = Date.parse('2026-11-19T00:00:00Z')
  const day = 86_400_000
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, identityKeys: keys })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const [hr1, hr2] = await Promise.all([login('hr1'), login('hr2')])
  const basicPayload = { kind: 'basic', personUid: uid, baseRevision: 0, values: { 姓名: '虚构甲', 身份证号码: alice, 性别: '女' }, status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '建档' }

  const s1Created = await request(app, 'POST', '/api/schools/s1/records', { ...hr1, ...json }, body(basicPayload))
  assert.equal(s1Created.status, 200, JSON.stringify(s1Created.body))
  const transferred = await request(app, 'POST', `/api/schools/s1/people/${uid}/transfer-out`, { ...hr1, ...json }, body({ reason: '跨校调动' }))
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body))

  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: 'a2' }, schoolSource: school('2'), identity: alice, name: '虚构甲' }] }, keys, 2, 'tester')

  const s2Created = await request(app, 'POST', '/api/schools/s2/records', { ...hr2, ...json }, body(basicPayload))
  assert.equal(s2Created.status, 200, JSON.stringify(s2Created.body))
  const s2Dup = await request(app, 'POST', '/api/schools/s2/records', { ...hr2, ...json }, body(basicPayload))
  assert.deepEqual([s2Dup.status, s2Dup.body.message], [400, '基本资料只能维护一份'])
  const count = db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE person_uid = ? AND kind = 'basic'").pluck().get(uid)
  assert.equal(count, 2, 'both s1 historical basic and s2 new basic coexist')
})

test('P1-7 & P1-11: transfer-out appends a new employment record (preserving historical payroll snapshot), and source/non-education 证书号 reject suspected IDs', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const hr1 = await login('hr1')
  const fin1 = await login('fin1')
  const uid = person('虚构甲')
  assert.equal((await write(hr1, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice }))).status, 200)
  const origEmp = await write(hr1, rec('employment', uid, employment('在职'), { validFrom: '2020-09-01', validTo: null }))
  assert.equal(origEmp.status, 200)

  // P1-11: source_json and non-education 证书号 reject suspected 18-digit IDs
  assert.equal((await write(hr1, rec('title', uid, { 专业技术资格名称: '一级教师', 级别: '中级', 证书号: alice }))).status, 400)
  assert.equal((await write(hr1, rec('title', uid, { 专业技术资格名称: '一级教师', 级别: '中级' }, { source: { note: '含' + alice } }))).status, 400)

  // P1-7: transfer-out on 2026-11-17 truncates the 2020-09-01 在职 record instead of overwriting it in-place
  const transferred = await request(app, 'POST', `/api/schools/s1/people/${uid}/transfer-out`, { ...hr1, ...json }, body({ reason: '调往外校' }))
  assert.equal(transferred.status, 200)
  const emps = db.prepare<[string], { record_uid: string; valid_from: string; valid_to: string | null; values_json: string }>(
    "SELECT record_uid, valid_from, valid_to, values_json FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'employment' ORDER BY valid_from").all(uid)
  assert.equal(emps.length, 2)
  assert.equal(JSON.parse(emps[0].values_json).人员状态, '在职')
  assert.equal(emps[0].valid_from, '2020-09-01')
  assert.equal(emps[0].valid_to, '2026-11-17')
  assert.equal(JSON.parse(emps[1].values_json).人员状态, '调出')
  assert.equal(emps[1].valid_from, '2026-11-17')
  assert.equal(emps[1].valid_to, null)

  // Historical payroll snapshot for 2026-10 still sees 虚构甲 as 在职!
  const snap = await request(app, 'POST', '/api/schools/s1/payroll/personnel-snapshot', { ...fin1, ...json }, body({ period: '2026-10' }))
  assert.equal(snap.status, 200)
  const snapRow = (snap.body.rows as { name: string; status: string }[]).find(r => r.name === '虚构甲')
  assert.equal(snapRow?.status, '在职')
})

test('P2-11: closed historical backfill does not truncate ongoing employment, and auto-truncation preserves original basis', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const hr1 = await login('hr1')
  const uid = person('虚构甲')

  const openRec = await write(hr1, rec('employment', uid, employment('在职'), { validFrom: '2020-09-01', validTo: null, basis: '原始入职依据' }))
  assert.equal(openRec.status, 200)

  // Adding a closed historical period (validTo != null) overlapping an open-ended record must NOT silently truncate the open-ended record
  const backfill = await write(hr1, rec('employment', uid, employment('借调'), { validFrom: '2022-09-01', validTo: '2023-08-31', basis: '历史借调补录' }))
  assert.equal(backfill.status, 400)
  const openAfterBackfill = db.prepare<[string], { valid_to: string | null; basis: string }>('SELECT valid_to, basis FROM hr_records WHERE record_uid = ?').get(openRec.body.recordUid)
  assert.deepEqual(openAfterBackfill, { valid_to: null, basis: '原始入职依据' })

  // Adding a newer open-ended record auto-truncates the older open-ended record while preserving its original basis
  const newerOpen = await write(hr1, rec('employment', uid, employment('退休'), { validFrom: '2026-09-01', validTo: null, basis: '退休批复' }))
  assert.equal(newerOpen.status, 200)
  const truncated = db.prepare<[string], { valid_to: string | null; basis: string }>('SELECT valid_to, basis FROM hr_records WHERE record_uid = ?').get(openRec.body.recordUid)
  assert.equal(truncated?.valid_to, '2026-09-01')
  assert.match(truncated?.basis ?? '', /原始入职依据/)
})

test('removePerson ends school affiliation, voids school records with immutable versions, and releases identity number', async t => {
  const { db, app, login, person, rec, write } = await setup(t)
  const hr1 = await login('hr1')
  const uid = person('虚构甲')
  assert.equal((await write(hr1, rec('basic', uid, { 姓名: '虚构甲', 身份证号码: alice }))).status, 200)
  assert.equal((await write(hr1, rec('employment', uid, employment('在职'), { validFrom: '2020-09-01', validTo: null }))).status, 200)

  const removed = await request(app, 'POST', `/api/schools/s1/people/${uid}/remove`, { ...hr1, ...json }, body({ reason: '误录删除' }))
  assert.equal(removed.status, 200)
  assert.equal(removed.body.voidedRecords, 2)
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM people_school_affiliations WHERE school_uid = 's1' AND person_uid = ? AND valid_until IS NULL").pluck().get(uid), 0)
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND status <> 'voided'").pluck().get(uid), 0)
  const listed = await request(app, 'GET', '/api/schools/s1/people', hr1)
  assert.equal(listed.status, 200)
  assert.equal((listed.body as { personUid: string }[]).some(p => p.personUid === uid), false)
})
