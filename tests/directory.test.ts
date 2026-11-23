import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { readAccountGrants } from '../src/server/auth/accounts.js'
import { readSession, startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import Database from 'better-sqlite3'
import { createDirectory } from '../src/server/admin/directory.js'
import { loadStatRows } from '../src/server/stats/service.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

// 2026-11-18: school information, 片区, account management at platform and school level, and read-only viewers.
const origin = 'https://directory-fixture.invalid'
const regionUid = 'directory'
const day = 86_400_000
const password = randomBytes(12).toString('hex')
const salt = randomBytes(16).toString('hex')
const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
const write = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const source = (id: string) => ({ system: 'fixture', table: 'schools', id })

function seed(db: ReturnType<typeof openPlatformDatabase>) {
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['a', '100001'], ['b', '100002'], ['c', '100003']]) {
    registerSchool(db, { uid: 's-' + id, name: '虚构学校' + id, sources: [source(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  }
  const rows: [string, object[]][] = [
    ['vendor', [{ scope: 'platform', role: 'platform_admin' }]],
    ['bureau', [{ scope: 'region', role: 'bureau_admin' }]],
    ['admin-a', [{ scope: 'school', schoolSource: source('a'), role: 'school_admin' }]],
    ['hr-a', [{ scope: 'school', schoolSource: source('a'), role: 'school_hr' }]],
    ['both', [{ scope: 'school', schoolSource: source('a'), role: 'school_hr' }, { scope: 'school', schoolSource: source('b'), role: 'school_hr' }]],
  ]
  importAccounts(db, { regionUid, rows: rows.map(([name, grants]) => ({ source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: '虚构' + name,
    passwordHash, disabled: false, mustChangePassword: false, grants: grants as never })) })
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 27)
  t.after(() => db.close())
  seed(db)
  const now = Date.parse('2026-11-18T00:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now })
  const login = async (name: string, secret = password) => {
    const session = await startSession(db, name, secret, now, day)
    assert.ok(session, 'login ' + name)
    return { Cookie: '__Host-platform_session=' + session.token, token: session.token }
  }
  const uid = (name: string) => db.prepare<[string], string>('SELECT account_uid FROM auth_accounts WHERE login_name = ?').pluck().get(name) as string
  return { db, app, login, uid, now }
}
const cookie = (session: { Cookie: string }) => ({ Cookie: session.Cookie })

test('migration 027 keeps every existing post when it rebuilds the membership table', t => {
  const dir = mkdtempSync(join(tmpdir(), 'directory-migration-'))
  const file = join(dir, 'platform.db')
  const before = openPlatformDatabase(file, 26)
  seed(before)
  const grantsBefore = before.prepare('SELECT account_uid, scope, school_uid, role FROM auth_memberships ORDER BY account_uid, school_uid, role').all()
  before.close()
  const after = openPlatformDatabase(file, 27)
  // Close before removing the folder (Windows refuses to remove an open database file).
  t.after(() => { after.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.deepEqual(after.prepare('SELECT account_uid, scope, school_uid, role FROM auth_memberships ORDER BY account_uid, school_uid, role').all(), grantsBefore)
  assert.equal(after.prepare("SELECT count(*) FROM auth_memberships WHERE district_uid IS NOT NULL").pluck().get(), 0)
})

test('platform administrators add and edit schools, codes, status and districts, with bureau_admin denied and every change kept', async t => {
  const { app, login } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const schoolAdmin = cookie(await login('admin-a'))
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...schoolAdmin, ...write }, body({ name: '新学校' }))).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...bureau, ...write }, body({ name: '新学校' }))).status, 403)
  const district = await request(app, 'POST', '/api/platform/accounts/districts', { ...vendor, ...write }, body({ name: '东片' }))
  assert.equal(district.status, 200)
  const districtUid = district.body.districtUid as string
  assert.equal((await request(app, 'POST', '/api/platform/accounts/districts', { ...vendor, ...write }, body({ name: '东片' }))).status, 409)

  const created = await request(app, 'POST', '/api/platform/accounts/schools', { ...vendor, ...write }, body({ name: '虚构新学校', codes: { finance_code: '100009', school_id_code: 'X9' }, districtUid }))
  assert.equal(created.status, 200, JSON.stringify(created.body))
  const schoolUid = created.body.schoolUid as string
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...vendor, ...write }, body({ name: '虚构新学校' }))).status, 409)
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...vendor, ...write }, body({ name: '另一所', codes: { finance_code: '100001' } }))).status, 409)
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...vendor, ...write }, body({ name: ' ' }))).status, 400)

  const updated = await request(app, 'PUT', '/api/platform/accounts/schools/' + schoolUid, { ...vendor, ...write }, body({ name: '虚构新学校（改名）', status: 'inactive', codes: { school_id_code: null, bureau_code: 'B9' }, districtUid: null }))
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  const listed = (await request(app, 'GET', '/api/platform/accounts/schools', vendor)).body.schools.find((school: { schoolUid: string }) => school.schoolUid === schoolUid)
  assert.deepEqual([listed.name, listed.status, listed.codes.map((code: { scheme: string; value: string }) => code.scheme + '=' + code.value), listed.districtUid ?? null],
    ['虚构新学校（改名）', 'inactive', ['bureau_code=B9', 'finance_code=100009'], null])
  const history = await request(app, 'GET', '/api/platform/accounts/schools/' + schoolUid + '/history', vendor)
  assert.deepEqual(history.body.events.map((event: { action: string }) => event.action), ['update', 'create'])

  await request(app, 'PUT', '/api/platform/accounts/schools/s-a', { ...vendor, ...write }, body({ districtUid }))
  assert.equal((await request(app, 'DELETE', '/api/platform/accounts/districts/' + districtUid, { ...vendor, Origin: origin })).status, 409)
  await request(app, 'PUT', '/api/platform/accounts/schools/s-a', { ...vendor, ...write }, body({ districtUid: null }))
  assert.equal((await request(app, 'DELETE', '/api/platform/accounts/districts/' + districtUid, { ...vendor, Origin: origin })).status, 200)
})

test('account details: posts change, passwords reset once with forced change, and old sessions end', async t => {
  const { db, app, login, uid, now } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const hr = await login('hr-a')
  assert.equal((await request(app, 'GET', '/api/platform/accounts/' + uid('hr-a'), bureau)).status, 403)
  const detail = await request(app, 'GET', '/api/platform/accounts/' + uid('hr-a'), vendor)
  assert.deepEqual(detail.body.account.grants.map((grant: { role: string; schoolUid: string }) => [grant.schoolUid, grant.role]), [['s-a', 'school_hr']])

  const changed = await request(app, 'PUT', '/api/platform/accounts/' + uid('hr-a'), { ...vendor, ...write },
    body({ displayName: '虚构人事甲', grants: [{ scope: 'school', schoolUid: 's-a', role: 'school_hr' }, { scope: 'school', schoolUid: 's-b', role: 'school_finance' }] }))
  assert.equal(changed.status, 200, JSON.stringify(changed.body))
  assert.equal(readSession(db, hr.token, now), null, 'a change of posts ends the sessions in use')
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/' + uid('hr-a'), { ...bureau, ...write }, body({ grants: [{ scope: 'region', role: 'bureau_viewer' }] }))).status, 403)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/' + uid('hr-a'), { ...vendor, ...write }, body({ grants: [] }))).status, 400)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/' + uid('vendor'), { ...vendor, ...write }, body({ grants: [{ scope: 'region', role: 'bureau_viewer' }] }))).status, 403)

  const reset = await request(app, 'POST', '/api/platform/accounts/' + uid('hr-a') + '/reset-password', { ...vendor, Origin: origin })
  assert.equal(reset.status, 200)
  assert.match(reset.body.initialPassword, /^[A-Za-z0-9]{20}$/)
  const fresh = await startSession(db, 'hr-a', reset.body.initialPassword, now, day)
  assert.ok(fresh)
  assert.equal(readSession(db, fresh.token, now)?.state, 'password-change-required')
  assert.equal(await startSession(db, 'hr-a', password, now, day), null, 'the old password no longer works')
  assert.equal((await request(app, 'POST', '/api/platform/accounts/' + uid('bureau') + '/reset-password', { ...bureau, Origin: origin })).status, 403)
  const events = await request(app, 'GET', '/api/platform/accounts/' + uid('hr-a'), vendor)
  assert.deepEqual(events.body.history.map((event: { action: string }) => event.action), ['reset_password', 'update'])
  assert.equal(JSON.stringify(db.prepare('SELECT detail_json FROM audit_admin_events').all()).includes(reset.body.initialPassword), false)
})

test('only the platform administrator creates viewer accounts, and viewers see exactly their schools, read only', async t => {
  const { db, app, login } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const districtUid = (await request(app, 'POST', '/api/platform/accounts/districts', { ...vendor, ...write }, body({ name: '西片' }))).body.districtUid as string
  await request(app, 'PUT', '/api/platform/accounts/schools/s-b', { ...vendor, ...write }, body({ districtUid }))
  await request(app, 'PUT', '/api/platform/accounts/schools/s-c', { ...vendor, ...write }, body({ districtUid }))
  assert.equal((await request(app, 'POST', '/api/platform/accounts/new', { ...bureau, ...write }, body({ loginName: 'viewer-all', grants: [{ scope: 'region', role: 'bureau_viewer' }] }))).status, 403)
  const all = await request(app, 'POST', '/api/platform/accounts/new', { ...vendor, ...write }, body({ loginName: 'viewer-all', grants: [{ scope: 'region', role: 'bureau_viewer' }] }))
  const west = await request(app, 'POST', '/api/platform/accounts/new', { ...vendor, ...write }, body({ loginName: 'viewer-west', grants: [{ scope: 'district', role: 'district_viewer', districtUid }] }))
  assert.deepEqual([all.status, west.status], [200, 200])
  assert.equal((await request(app, 'POST', '/api/platform/accounts/new', { ...vendor, ...write }, body({ loginName: 'viewer-x', grants: [{ scope: 'district', role: 'district_viewer', districtUid: 'missing' }] }))).status, 404)
  assert.deepEqual(readAccountGrants(db, west.body.accountUid).map(grant => [grant.scope, grant.role, grant.districtUid]), [['district', 'district_viewer', districtUid]])

  // The new accounts must change their initial password first; the fixture clears that so the pages can be read.
  db.prepare("UPDATE auth_accounts SET must_change_password = 0 WHERE login_name IN ('viewer-all', 'viewer-west')").run()
  const allViewer = cookie(await login('viewer-all', all.body.initialPassword))
  const westViewer = cookie(await login('viewer-west', west.body.initialPassword))
  const schoolsOf = async (headers: Record<string, string>, query = '') => (await request(app, 'GET', '/api/platform/view/overview' + query, headers)).body.schools.map((school: { schoolUid: string }) => school.schoolUid)
  assert.deepEqual(await schoolsOf(allViewer), ['s-a', 's-b', 's-c'])
  assert.deepEqual(await schoolsOf(allViewer, '?districtUid=' + districtUid), ['s-b', 's-c'])
  assert.deepEqual(await schoolsOf(westViewer), ['s-b', 's-c'])
  const workspace = (await request(app, 'GET', '/api/platform/auth/workspace', westViewer)).body
  assert.deepEqual([workspace.viewer, workspace.accountAdmin], [true, undefined])
  assert.deepEqual((await request(app, 'GET', '/api/platform/view/districts', westViewer)).body.districts.map((item: { name: string }) => item.name), ['西片'])
  assert.equal((await request(app, 'GET', '/api/platform/accounts', westViewer)).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/accounts/schools', { ...westViewer, ...write }, body({ name: 'x' }))).status, 403)
  assert.equal((await request(app, 'GET', '/api/platform/view/overview', cookie(await login('admin-a')))).status, 403)
})

test('a school administrator manages only the accounts and posts of that school', async t => {
  const { app, login, uid } = setup(t)
  const admin = cookie(await login('admin-a'))
  const base = '/api/schools/s-a/accounts'
  const listed = await request(app, 'GET', base, admin)
  assert.equal(listed.status, 200)
  const both = listed.body.accounts.find((item: { loginName: string }) => item.loginName === 'both')
  assert.deepEqual([both.managedElsewhere, both.grants.length], [true, 1], 'posts at other schools are hidden and flagged')
  assert.equal((await request(app, 'GET', '/api/schools/s-b/accounts', admin)).status, 403)
  assert.equal((await request(app, 'GET', base, cookie(await login('hr-a')))).status, 403)

  const created = await request(app, 'POST', base, { ...admin, ...write }, body({ loginName: 'teacher-a', displayName: '虚构教师', roles: ['teacher'] }))
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal((await request(app, 'POST', base, { ...admin, ...write }, body({ loginName: 'boss', roles: ['bureau_admin'] }))).status, 400)
  const promoted = await request(app, 'PUT', base + '/' + uid('teacher-a'), { ...admin, ...write }, body({ roles: ['teacher', 'school_hr'] }))
  assert.deepEqual(promoted.body.account.grants.map((grant: { role: string }) => grant.role).sort(), ['school_hr', 'teacher'])
  assert.equal((await request(app, 'POST', base + '/' + uid('both') + '/reset-password', { ...admin, Origin: origin })).status, 403)
  assert.equal((await request(app, 'POST', base + '/' + uid('vendor') + '/reset-password', { ...admin, Origin: origin })).status, 404)
  assert.equal((await request(app, 'POST', base + '/' + uid('hr-a') + '/reset-password', { ...admin, Origin: origin })).status, 200)
  assert.equal((await request(app, 'PUT', base + '/' + uid('admin-a') + '/disabled', { ...admin, ...write }, body({ disabled: true }))).status, 403)
  assert.equal((await request(app, 'PUT', base + '/' + uid('teacher-a') + '/disabled', { ...admin, ...write }, body({ disabled: true }))).status, 200)
  assert.equal((await request(app, 'POST', base, { ...admin, 'Content-Type': 'application/json' }, body({ loginName: 'no-origin', roles: ['teacher'] }))).status, 403)
})

test('统计分析: viewers get their schools split by school, drill-down hides personal fields, schools see only themselves', async t => {
  const { db, app, login } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const districtUid = (await request(app, 'POST', '/api/platform/accounts/districts', { ...vendor, ...write }, body({ name: '北片' }))).body.districtUid as string
  await request(app, 'PUT', '/api/platform/accounts/schools/s-b', { ...vendor, ...write }, body({ districtUid }))
  const person = (school: string, n: number, values: Record<string, string>) => db.prepare(`INSERT INTO hr_worksheet_rows (uid, school_uid, table_name, row_uid, base_json, values_json, revision, updated_by, updated_at)
    VALUES (?, ?, '人事信息', ?, NULL, ?, 1, 'fixture', '2026-11-18')`).run(school + '-' + n, school, 'r' + n, JSON.stringify({ 人员状态: '在职', 姓名: '虚构' + school + n, 身份证号码: '11010119900101004X', 联系电话: '13800000000', ...values }))
  person('s-a', 1, { 性别: '男', 最高学历: '本科' })
  person('s-a', 2, { 性别: '女', 最高学历: '本科' })
  person('s-b', 3, { 性别: '女', 最高学历: '专科' })
  person('s-b', 4, { 性别: '女', 最高学历: '本科', 人员状态: '退休' })

  assert.equal((await request(app, 'GET', '/api/platform/view/stats', vendor)).status, 403)
  const list = await request(app, 'GET', '/api/platform/view/stats', bureau)
  assert.equal(list.status, 200, JSON.stringify(list.body))
  assert.equal(list.body.reports.length, 17)
  assert.equal(list.body.pivotFields.includes('身份证号码'), false)
  const gender = await request(app, 'GET', '/api/platform/view/stats/by-gender?bySchool=1', bureau)
  assert.equal(gender.status, 200)
  const columns = gender.body.result.columns.map((column: { key: string }) => column.key)
  assert.ok(columns.includes('school:虚构学校a') && columns.includes('school:虚构学校b'), JSON.stringify(columns))
  const district = await request(app, 'GET', '/api/platform/view/stats/by-gender?districtUid=' + districtUid, bureau)
  assert.equal(district.body.sourceRows, 2, 'only 北片 rows are read')
  const female = gender.body.result.rows.find((row: { label: string }) => row.label === '女')
  const drill = await request(app, 'GET', `/api/platform/view/stats/by-gender/drill?row=${encodeURIComponent(female.key)}`, bureau)
  assert.equal(drill.status, 200)
  assert.deepEqual(drill.body.people.map((item: { 姓名: string }) => item.姓名).sort(), ['虚构s-a2', '虚构s-b3'], 'the retired person is not counted')
  assert.equal(JSON.stringify(drill.body).includes('11010119900101004X'), false)
  assert.equal(JSON.stringify(drill.body).includes('13800000000'), false)
  const pivot = { name: '按学校看学历', primaryWorksheetId: 'hr-info', joins: [], rows: [{ worksheetId: 'hr-info', fieldName: '学校' }], columns: [{ worksheetId: 'hr-info', fieldName: '最高学历' }],
    values: [{ worksheetId: 'hr-info', fieldName: '姓名', agg: 'count' }], filters: [], showRowSubtotal: false, showRowGrandTotal: true, showColumnGrandTotal: true }
  const pivoted = await request(app, 'POST', '/api/platform/view/stats-pivot', { ...bureau, 'Content-Type': 'application/json' }, body(pivot))
  assert.equal(pivoted.status, 200, JSON.stringify(pivoted.body))
  const pivotRows = pivoted.body.rows as Record<string, unknown>[]
  const sbRows = pivotRows.filter(row => row['学校'] === '虚构学校b')
  assert.ok(sbRows.length > 0, 'school b appears in pivot')
  const countAlias = (pivoted.body.valueAliases as string[])[0]
  const sbTotal = sbRows.reduce((sum, row) => sum + Number(row[countAlias] ?? 0), 0)
  assert.equal(sbTotal, 1, 'pivot excludes the retired person in s-b')
  const leaky = { ...pivot, rows: [{ worksheetId: 'hr-info', fieldName: '身份证号码' }] }
  assert.equal((await request(app, 'POST', '/api/platform/view/stats-pivot', { ...bureau, 'Content-Type': 'application/json' }, body(leaky))).status, 400)
  const exported = await request(app, 'GET', '/api/platform/view/stats/by-education/export', bureau)
  assert.equal(exported.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')

  // A school's own statistics cover only that school (the HR module must be enabled on the app).
  const hrApp = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => Date.parse('2026-11-18T00:00:00Z'), hr: true })
  const own = await request(hrApp, 'GET', '/api/schools/s-a/statistics/stats/by-gender', cookie(await login('hr-a')))
  assert.deepEqual([own.status, own.body.sourceRows], [200, 2])
  assert.equal((await request(hrApp, 'GET', '/api/schools/s-b/statistics/stats/by-gender', cookie(await login('hr-a')))).status, 403)

  // Decision 2: a school without a finance_code can still access its HR endpoints (no 404 school_not_found).
  db.prepare("DELETE FROM org_school_identifiers WHERE school_uid = 's-a' AND scheme = 'finance_code'").run()
  const peopleWithoutCode = await request(hrApp, 'GET', '/api/schools/s-a/people', cookie(await login('hr-a')))
  assert.equal(peopleWithoutCode.status, 200)
})

test('P1-13: stats strips alias sensitive fields (证件号码/工资卡号), deduplicates transferred legacy rows, and ignores blank archive IDs', async t => {
  const { db, app, login } = setup(t)
  const bureau = cookie(await login('bureau'))
  const movedId = '11010119900101004X'
  const legacyOnlyId = '110101199001010015'
  // Legacy worksheet rows in s-a (with alias sensitive fields 证件号码 and 工资卡号) and s-b
  db.prepare(`INSERT INTO hr_worksheet_rows (uid, school_uid, table_name, row_uid, base_json, values_json, revision, updated_by, updated_at)
    VALUES ('leg-a1', 's-a', '人事信息', 'r1', NULL, ?, 1, 'fixture', '2026-11-18'),
           ('leg-b1', 's-b', '人事信息', 'r2', NULL, ?, 1, 'fixture', '2026-11-18')`).run(
    JSON.stringify({ 人员状态: '在职', 姓名: '虚构调走', 证件号码: movedId, 工资卡号: '6222000000000000001', 性别: '男' }),
    JSON.stringify({ 人员状态: '在职', 姓名: '虚构旧表', 证件号码: legacyOnlyId, 性别: '女' }),
  )
  // Active hr_records in s-b for the moved teacher (same ID as leg-a1) + a person in s-a with blank ID
  db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, revision, created_at)
    VALUES ('p-moved', ?, 'v1.cipher', '虚构调走', 1, 1),
           ('p-blank', ?, 'v1.cipher', '虚构空证', 1, 1)`).run('a'.repeat(64), 'b'.repeat(64))
  db.prepare(`INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from, valid_until) VALUES ('p-moved', 's-b', 1, NULL), ('p-blank', 's-a', 1, NULL)`).run()
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('rec-m-b', 'p-moved', 's-b', 'basic', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '迁移'),
           ('rec-m-e', 'p-moved', 's-b', 'employment', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '迁移'),
           ('rec-bl-b', 'p-blank', 's-a', 'basic', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '建档'),
           ('rec-bl-e', 'p-blank', 's-a', 'employment', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '建档')`).run(
    JSON.stringify({ 姓名: '虚构调走', 身份证号码: movedId, 性别: '男' }),
    JSON.stringify({ 人员状态: '在职' }),
    JSON.stringify({ 姓名: '虚构空证', 身份证号码: '', 性别: '男' }),
    JSON.stringify({ 人员状态: '在职' }),
  )

  const list = await request(app, 'GET', '/api/platform/view/stats', bureau)
  assert.equal(list.status, 200)
  assert.equal(list.body.pivotFields.includes('证件号码'), false)
  assert.equal(list.body.pivotFields.includes('工资卡号'), false)
  const badPivot = {
    name: 'leak', primaryWorksheetId: 'hr-info', joins: [],
    rows: [{ worksheetId: 'hr-info', fieldName: '工资卡号' }],
    columns: [], values: [{ worksheetId: 'hr-info', fieldName: '姓名', agg: 'count' }],
    filters: [], showRowSubtotal: false, showRowGrandTotal: true, showColumnGrandTotal: true,
  }
  assert.equal((await request(app, 'POST', '/api/platform/view/stats-pivot', { ...bureau, 'Content-Type': 'application/json' }, body(badPivot))).status, 400)

  // Total across s-a and s-b: p-moved (once, NOT twice), p-blank, and leg-b1 (NOT suppressed by blank ID) = 3 people
  const gender = await request(app, 'GET', '/api/platform/view/stats/by-gender', bureau)
  assert.equal(gender.status, 200)
  assert.equal(gender.body.sourceRows, 3)
})

test('P3-1 & P3-3: viewer overview, stats and completeness exclude unverified and inactive schools, and resetPassword re-checks manageability', async t => {
  const { db, app, login, uid } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const adminA = cookie(await login('admin-a'))
  // Mark s-b as unverified via school_provisioning and s-c as inactive
  db.prepare(`INSERT INTO school_provisioning (school_uid, verification, created_at) VALUES ('s-b', 'unverified', 1)`).run()
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 's-c'").run()
  // Seed one active person in each of s-a, s-b, s-c
  for (const [idx, sUid] of [['1', 's-a'], ['2', 's-b'], ['3', 's-c']] as const) {
    const pUid = 'p-vis-' + idx
    db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, revision, created_at) VALUES (?, ?, 'v1.c', ?, 1, 1)`)
      .run(pUid, idx.repeat(64), '虚构人员' + idx)
    db.prepare('INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from, valid_until) VALUES (?, ?, 1, NULL)').run(pUid, sUid)
    db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
      VALUES (?, ?, ?, 'basic', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '建档'),
             (?, ?, ?, 'employment', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '建档')`)
      .run('rb-' + idx, pUid, sUid, JSON.stringify({ 姓名: '虚构人员' + idx, 性别: '女' }), 're-' + idx, pUid, sUid, JSON.stringify({ 人员状态: '在职' }))
  }

  const overview = await request(app, 'GET', '/api/platform/view/overview', bureau)
  assert.equal(overview.status, 200)
  assert.deepEqual(overview.body.schools.map((s: { schoolUid: string }) => s.schoolUid), ['s-a'])

  const stats = await request(app, 'GET', '/api/platform/view/stats/by-gender', bureau)
  assert.equal(stats.status, 200)
  assert.equal(stats.body.sourceRows, 1)

  const comp = await request(app, 'GET', '/api/platform/view/completeness', bureau)
  assert.equal(comp.status, 200)
  assert.deepEqual(comp.body.bySchool.map((s: { schoolUid: string }) => s.schoolUid), ['s-a'])

  // School admin of s-a cannot reset password of multi-school account 'both', while vendor can reset 'hr-a'
  assert.equal((await request(app, 'POST', '/api/schools/s-a/accounts/' + uid('both') + '/reset-password', { ...adminA, Origin: origin })).status, 403)
  const resetOk = await request(app, 'POST', '/api/platform/accounts/' + uid('hr-a') + '/reset-password', { ...vendor, Origin: origin })
  assert.equal(resetOk.status, 200)
  assert.equal(typeof resetOk.body.initialPassword, 'string')
})

test('school rename recovers fpgl_units on retry after a transient invoice.db write failure (with and without finance_code)', t => {
  const db = openPlatformDatabase(':memory:', 28)
  const invDb = new Database(':memory:')
  t.after(() => { db.close(); invDb.close() })
  seed(db)
  // Also add a school with NO finance_code
  registerSchool(db, { uid: 's-nocode', name: '无码旧校', sources: [], identifiers: [] })
  invDb.exec(`
    CREATE TABLE fpgl_units (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT, status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT, updated_at TEXT
    );
    INSERT INTO fpgl_units (id, name, code, status, created_at, updated_at)
    VALUES ('unt_100001', '虚构学校a', '100001', 'active', '2026-01-01', '2026-01-01'),
           ('unt_nocode', '无码旧校', NULL, 'active', '2026-01-01', '2026-01-01');
    CREATE TRIGGER block_unit_update BEFORE UPDATE ON fpgl_units
    BEGIN SELECT RAISE(ABORT, 'simulated invoice write error'); END;
  `)
  const dir = createDirectory(db, () => Date.parse('2026-11-20T00:00:00Z'), invDb)
  const vendorUid = db.prepare<[], string>("SELECT account_uid FROM auth_accounts WHERE login_name = 'vendor'").pluck().get() as string
  const actor = { accountUid: vendorUid, name: '管理员' }

  // 1. First rename attempt commits platform.db but fails on invoice.db
  assert.throws(() => dir.updateSchool('s-a', { name: '虚构学校a新名' }, actor), /simulated invoice write error/)
  assert.throws(() => dir.updateSchool('s-nocode', { name: '无码新校' }, actor), /simulated invoice write error/)
  assert.equal(invDb.prepare<[], string>("SELECT name FROM fpgl_units WHERE id = 'unt_100001'").pluck().get(), '虚构学校a')
  assert.equal(invDb.prepare<[], string>("SELECT name FROM fpgl_units WHERE id = 'unt_nocode'").pluck().get(), '无码旧校')

  // 2. Restore invoice.db writes and retry saving the same new name -> invoice.db recovers cleanly
  invDb.exec('DROP TRIGGER block_unit_update')
  dir.updateSchool('s-a', { name: '虚构学校a新名' }, actor)
  dir.updateSchool('s-nocode', { name: '无码新校' }, actor)
  assert.equal(invDb.prepare<[], string>("SELECT name FROM fpgl_units WHERE id = 'unt_100001'").pluck().get(), '虚构学校a新名')
  assert.equal(invDb.prepare<[], string>("SELECT name FROM fpgl_units WHERE id = 'unt_nocode'").pluck().get(), '无码新校')
})

test('transferred-out teacher is excluded from former school single-school stats and unattached departure stats', t => {
  const { db } = setup(t)
  const movedId = '110101199105050039'
  const leftOnlyId = '11010119920606005X'
  // Both teachers originally had migrated 人事信息 & 教职工学历 rows in s-a
  db.prepare(`INSERT INTO hr_worksheet_rows (uid, school_uid, table_name, row_uid, base_json, values_json, revision, updated_by, updated_at)
    VALUES ('u-w-moved', 's-a', '人事信息', 'w-moved', NULL, ?, 1, 'fixture', '2026-11-18'),
           ('u-w-left', 's-a', '人事信息', 'w-left', NULL, ?, 1, 'fixture', '2026-11-18'),
           ('u-we-moved', 's-a', '教职工学历', 'we-moved', NULL, ?, 1, 'fixture', '2026-11-18'),
           ('u-we-left', 's-a', '教职工学历', 'we-left', NULL, ?, 1, 'fixture', '2026-11-18')`).run(
    JSON.stringify({ 姓名: '虚构调入新校', 身份证号码: movedId, 性别: '男' }),
    JSON.stringify({ 姓名: '虚构仅调出', 身份证号码: leftOnlyId, 性别: '女' }),
    JSON.stringify({ 教职工身份证号: movedId, 学历: '大学本科' }),
    JSON.stringify({ 教职工身份证号: leftOnlyId, 学历: '大学本科' }),
  )
  db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, revision, created_at)
    VALUES ('p-m', ?, 'v1.c', '虚构调入新校', 1, 1), ('p-l', ?, 'v1.c', '虚构仅调出', 1, 1)`).run('c'.repeat(64), 'd'.repeat(64))
  // p-m transferred from s-a to s-b; p-l transferred out of s-a and has not joined another school yet
  db.prepare(`INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from, valid_until)
    VALUES ('p-m', 's-a', 1, 100), ('p-m', 's-b', 101, NULL), ('p-l', 's-a', 1, 100)`).run()
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('rm-b', 'p-m', 's-b', 'basic', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '调入'),
           ('rm-e', 'p-m', 's-b', 'employment', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '调入'),
           ('rl-b', 'p-l', 's-a', 'basic', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '原档'),
           ('rl-e', 'p-l', 's-a', 'employment', 1, 'confirmed', 'day', '2026-01-01', NULL, ?, '[]', '调出')`).run(
    JSON.stringify({ 姓名: '虚构调入新校', 身份证号码: movedId, 性别: '男' }),
    JSON.stringify({ 人员状态: '在职' }),
    JSON.stringify({ 姓名: '虚构仅调出', 身份证号码: leftOnlyId, 性别: '女' }),
    JSON.stringify({ 人员状态: '调出' }),
  )

  const onlyA = loadStatRows(db, ['s-a'])
  const onlyB = loadStatRows(db, ['s-b'])
  const bothAB = loadStatRows(db, ['s-a', 's-b'])
  assert.equal(onlyA.rows.length, 0)
  assert.equal(onlyA.education.length, 0)
  assert.equal(onlyB.rows.length, 1)
  assert.equal(bothAB.rows.length, 1)
  assert.equal(bothAB.rows[0].school, '虚构学校b')
})

test('bureau_admin manages bureau-level and district viewer accounts via /api/platform/bureau/accounts without touching platform or school posts', async t => {
  const { app, login, uid } = setup(t)
  const vendor = cookie(await login('vendor'))
  const bureau = cookie(await login('bureau'))
  const schoolAdmin = cookie(await login('admin-a'))

  // Workspace flag: only bureau_admin gets bureauAccounts.
  assert.equal((await request(app, 'GET', '/api/platform/auth/workspace', bureau)).body.bureauAccounts, true)
  assert.equal((await request(app, 'GET', '/api/platform/auth/workspace', vendor)).body.bureauAccounts, undefined)
  assert.equal((await request(app, 'GET', '/api/platform/auth/workspace', schoolAdmin)).body.bureauAccounts, undefined)

  // Only bureau_admin may access /api/platform/bureau/accounts.
  assert.equal((await request(app, 'GET', '/api/platform/bureau/accounts', vendor)).status, 403)
  assert.equal((await request(app, 'GET', '/api/platform/bureau/accounts', schoolAdmin)).status, 403)

  // Create a district via platform_admin so bureau_admin can grant district_viewer.
  const districtRes = await request(app, 'POST', '/api/platform/accounts/districts', { ...vendor, ...write }, body({ name: '南片' }))
  assert.equal(districtRes.status, 200)
  const districtUid = districtRes.body.districtUid as string

  // Bureau admin cannot grant platform or school posts.
  assert.equal((await request(app, 'POST', '/api/platform/bureau/accounts', { ...bureau, ...write },
    body({ loginName: 'bad-plat', displayName: '越权', grants: [{ scope: 'platform', role: 'platform_admin' }] }))).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/bureau/accounts', { ...bureau, ...write },
    body({ loginName: 'bad-sch', displayName: '越权', grants: [{ scope: 'school', schoolUid: 's-a', role: 'school_admin' }] }))).status, 403)

  // Bureau admin creates a bureau_operator + district_viewer account.
  const created = await request(app, 'POST', '/api/platform/bureau/accounts', { ...bureau, ...write },
    body({ loginName: 'jyj-op1', displayName: '教育局经办', grants: [{ scope: 'region', role: 'bureau_operator' }, { scope: 'district', role: 'district_viewer', districtUid }] }))
  assert.equal(created.status, 200, JSON.stringify(created.body))
  assert.equal(typeof created.body.initialPassword, 'string')
  const opUid = created.body.accountUid as string

  // Bureau admin updates, resets password, and disables the created account.
  const updated = await request(app, 'PUT', '/api/platform/bureau/accounts/' + opUid, { ...bureau, ...write },
    body({ displayName: '教育局经办一', grants: [{ scope: 'region', role: 'bureau_viewer' }] }))
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.body.account.grants.map((g: { role: string }) => g.role), ['bureau_viewer'])
  const resetRes = await request(app, 'POST', '/api/platform/bureau/accounts/' + opUid + '/reset-password', { ...bureau, ...write }, body({}))
  assert.equal(resetRes.status, 200)
  assert.equal(typeof resetRes.body.initialPassword, 'string')
  assert.equal((await request(app, 'PUT', '/api/platform/bureau/accounts/' + opUid + '/disabled', { ...bureau, ...write }, body({ disabled: true }))).status, 200)

  // Bureau admin cannot touch platform_admin or school-only accounts, nor demote/disable self.
  assert.equal((await request(app, 'PUT', '/api/platform/bureau/accounts/' + uid('vendor'), { ...bureau, ...write }, body({ displayName: '改' }))).status, 404)
  assert.equal((await request(app, 'PUT', '/api/platform/bureau/accounts/' + uid('hr-a'), { ...bureau, ...write }, body({ displayName: '改' }))).status, 404)
  assert.equal((await request(app, 'PUT', '/api/platform/bureau/accounts/' + uid('bureau'), { ...bureau, ...write },
    body({ grants: [{ scope: 'region', role: 'bureau_viewer' }] }))).status, 403)
  assert.equal((await request(app, 'PUT', '/api/platform/bureau/accounts/' + uid('bureau') + '/disabled', { ...bureau, ...write }, body({ disabled: true }))).status, 403)
})

test('migration 038 splits school_finance/school_travel/school_invoice, backfills existing finance accounts, and restricts school_admin to account management', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'role-split-038-'))
  const file = join(dir, 'platform.db')
  const invoiceDb = new Database(':memory:')
  const attachments = mkdtempSync(join(tmpdir(), 'role-split-att-'))
  const before = openPlatformDatabase(file, 37)
  initializeRegion(before, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(before, { uid: 's-a', name: '虚构学校a', sources: [source('a')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  importAccounts(before, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'users', id: 'adm' }, loginName: 'adm', displayName: '管理员', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: source('a'), role: 'school_admin' }] },
      { source: { system: 'fixture', table: 'users', id: 'fin' }, loginName: 'fin', displayName: '老财务', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: source('a'), role: 'school_finance' }] },
      { source: { system: 'fixture', table: 'users', id: 'hr' }, loginName: 'hr', displayName: '人事', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: source('a'), role: 'school_hr' }] },
    ],
  })
  before.close()

  const db = openPlatformDatabase(file, 38)
  t.after(() => { db.close(); invoiceDb.close(); rmSync(dir, { recursive: true, force: true }); rmSync(attachments, { recursive: true, force: true }) })
  const now = Date.parse('2026-11-23T00:00:00Z')
  const app = createPlatformApp({
    db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, travel: true,
    invoices: { db: invoiceDb as never, sessionSecret: 's'.repeat(40), desktopToken: 'd'.repeat(32), webBridgeSecret: 'b'.repeat(40), attachmentDir: attachments },
  })
  const login = async (name: string) => {
    const s = await startSession(db, name, password, now, day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token }
  }
  const [adm, fin, hr] = await Promise.all(['adm', 'fin', 'hr'].map(login))

  // Existing school_finance account was automatically backfilled with school_travel and school_invoice.
  const finUid = db.prepare<[string], string>('SELECT account_uid FROM auth_accounts WHERE login_name = ?').pluck().get('fin') as string
  const finRoles = readAccountGrants(db, finUid).map(g => g.role).sort()
  assert.deepEqual(finRoles, ['school_finance', 'school_invoice', 'school_travel'])

  // school_admin can manage school accounts, but is denied HR, travel, and invoice endpoints.
  assert.equal((await request(app, 'GET', '/api/schools/s-a/accounts', adm)).status, 200)
  assert.equal((await request(app, 'GET', '/api/schools/s-a/people', adm)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s-a/travel/applications', adm)).status, 403)
  assert.equal((await request(app, 'GET', '/api/fpgl/web/context', { ...adm, 'X-School-Uid': 's-a' })).status, 403)

  // Old finance account (now finance+travel+invoice) accesses payroll, travel, and invoice.
  assert.equal((await request(app, 'GET', '/api/schools/s-a/payroll-ledger/periods', fin)).status, 200)
  assert.equal((await request(app, 'GET', '/api/schools/s-a/travel/applications', fin)).status, 200)
  assert.equal((await request(app, 'GET', '/api/fpgl/web/context', { ...fin, 'X-School-Uid': 's-a' })).status, 200)

  // School admin creates an HR+Travel account: can access HR and travel, but NOT payroll or invoices.
  const hrTravel = await request(app, 'POST', '/api/schools/s-a/accounts', { ...adm, ...write },
    body({ loginName: 'hr-travel', displayName: '人事兼差旅', roles: ['school_hr', 'school_travel'] }))
  assert.equal(hrTravel.status, 200, JSON.stringify(hrTravel.body))
  const hrTravelUid = hrTravel.body.accountUid as string
  db.prepare('UPDATE auth_accounts SET must_change_password = 0 WHERE account_uid = ?').run(hrTravelUid)
  const hrTravelSession = await startSession(db, 'hr-travel', hrTravel.body.initialPassword as string, now, day)
  assert.ok(hrTravelSession)
  const hrt = { Cookie: '__Host-platform_session=' + hrTravelSession.token }
  assert.equal((await request(app, 'GET', '/api/schools/s-a/people', hrt)).status, 200)
  assert.equal((await request(app, 'GET', '/api/schools/s-a/travel/applications', hrt)).status, 200)
  assert.equal((await request(app, 'GET', '/api/schools/s-a/payroll-ledger/periods', hrt)).status, 403)
  assert.equal((await request(app, 'GET', '/api/fpgl/web/context', { ...hrt, 'X-School-Uid': 's-a' })).status, 403)

  // Pure HR cannot access travel.
  assert.equal((await request(app, 'GET', '/api/schools/s-a/travel/applications', hr)).status, 403)
})
