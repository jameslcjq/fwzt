import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

// D-17: account-to-person binding and the teacher's own payroll; D-06: attachments on HR records and travel registrations.
const origin = 'https://self-service-fixture.invalid'
const regionUid = 'self-service'
const day = 86_400_000
const alice = '11010119900101004X'
const bob = '110101199001010015'
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })
const path = (suffix: string, schoolUid = 's1') => `/api/schools/${schoolUid}/${suffix}`
const pdf = Buffer.from('%PDF-1.4 fictional attachment')

async function setup(t: TestContext, attachments = true) {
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
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: alice, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: bob, name: '虚构乙' },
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

const publication = { format: 'gongzi.payroll-publication', version: 1, schoolCode: '100001', schoolName: '虚构学校1', period: '2026-10', source: 'current',
  generatedAt: '2026-10-31T00:00:00.000Z', rows: [
    { identity: alice.toLowerCase(), name: '虚构甲', category: '在职', batch: 'b1', values: { 人员编号: 'P001', 实发工资: 5000 } },
    { identity: bob, name: '虚构乙', category: '在职', batch: 'b1', values: { 人员编号: 'P002', 实发工资: 4000 } },
  ] }

test('HR binds a teacher account to a person and the teacher reads only their own payroll rows, without identity numbers', async t => {
  const { db, app, login, uid } = await setup(t)
  const [fin, hr, teacherA, teacherB, hr2] = await Promise.all(['fin1', 'hr1', 'teacherA', 'teacherB', 'hr2'].map(name => login(name)))
  assert.equal((await request(app, 'POST', path('payroll/publish'), { ...fin, ...json }, body({ package: publication, baseHash: null }))).status, 200)
  assert.equal((await request(app, 'GET', path('my/payroll'), teacherA)).status, 404)

  const bind = (headers: Record<string, string>, account: string, personUid: string | null, schoolUid = 's1') =>
    request(app, 'PUT', path('person-bindings/' + uid('auth_accounts', account), schoolUid), { ...headers, ...json }, body({ personUid }))
  assert.equal((await bind(teacherA, 'teacherA', uid('people_persons', '虚构甲'))).status, 403)
  assert.equal((await bind(fin, 'teacherA', uid('people_persons', '虚构甲'))).status, 403)
  assert.equal((await bind(hr2, 'teacherA', uid('people_persons', '虚构甲'), 's2')).status, 404)
  assert.equal((await request(app, 'PUT', path('person-bindings/' + uid('auth_accounts', 'teacherA')), { ...hr, 'Content-Type': 'application/json' }, body({ personUid: null }))).status, 403)
  const bound = await bind(hr, 'teacherA', uid('people_persons', '虚构甲'))
  assert.equal(bound.status, 200)
  assert.equal(bound.body.find((row: { loginName: string }) => row.loginName === 'teacherA').personName, '虚构甲')
  assert.equal((await bind(hr, 'teacherB', uid('people_persons', '虚构甲'))).status, 409)

  const own = await request(app, 'GET', path('my/payroll'), teacherA)
  assert.equal(own.status, 200)
  assert.equal(own.body.name, '虚构甲')
  assert.deepEqual(own.body.items.map((item: { period: string; values: Record<string, unknown> }) => [item.period, item.values.实发工资]), [['2026-10', 5000]])
  assert.equal(JSON.stringify(own.body).toUpperCase().includes(alice), false)
  assert.equal(JSON.stringify(own.body).includes(bob), false)
  assert.equal((await request(app, 'GET', path('my/payroll'), teacherB)).status, 404)

  assert.equal((await bind(hr, 'teacherA', null)).status, 200)
  assert.equal((await request(app, 'GET', path('my/payroll'), teacherA)).status, 404)
  assert.equal((await bind(hr, 'teacherA', null)).status, 409)
  assert.deepEqual(db.prepare<[], string>('SELECT action FROM audit_person_binding ORDER BY event_id').pluck().all(), ['bind', 'unbind'])
  assert.throws(() => db.prepare('DELETE FROM audit_person_binding').run(), /immutable/)
})

test('attachments on HR records and travel registrations check type, school, role and origin', async t => {
  const { app, login } = await setup(t)
  const [hr, fin, admin, hr2] = await Promise.all(['hr1', 'fin1', 'admin1', 'hr2'].map(name => login(name)))
  const upload = (headers: Record<string, string>, url: string, name: string, data: Buffer) =>
    request(app, 'POST', url, { ...headers, Origin: origin, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }, data)
  const records = path('records/rec-a/attachments')
  assert.equal((await upload(fin, records, '证明.pdf', pdf)).status, 403)
  assert.equal((await upload(hr, records, '证明.txt', pdf)).status, 400)
  assert.equal((await upload(hr, records, '伪装.pdf', Buffer.from('not a pdf'))).status, 400)
  assert.equal((await request(app, 'POST', records, { ...hr, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'a.pdf' }, pdf)).status, 403)
  const saved = await upload(hr, records, '证明.pdf', pdf)
  assert.equal(saved.status, 201)
  assert.deepEqual(saved.body.map((file: { fileName: string }) => file.fileName), ['证明.pdf'])
  const fileUid = saved.body[0].fileUid as string
  const listed = await request(app, 'GET', records, fin)
  assert.equal(listed.body.length, 1)
  const download = await request(app, 'GET', records + '/' + fileUid, fin)
  assert.deepEqual([download.status, download.headers.get('content-type'), download.headers.get('x-content-type-options')], [200, 'application/pdf', 'nosniff'])
  assert.equal(download.body, pdf.toString('utf8'))
  assert.equal((await request(app, 'GET', path('records/rec-a/attachments/' + fileUid, 's2'), hr2)).status, 404)
  assert.equal((await upload(hr2, path('records/rec-a/attachments', 's2'), '证明.pdf', pdf)).status, 400)

  const travel = await request(app, 'POST', path('travel/applications'), { ...admin, ...json }, body({ applicant_name: '虚构甲', lines: [{ travel_date: '2026-11-10', start_place: '虚构甲地', end_place: '虚构乙地', purpose: '虚构培训', days: 2, allowance_standard: 0 }] }))
  assert.equal(travel.status, 201, JSON.stringify(travel.body))
  const travelFiles = path('travel/applications/' + travel.body.uid + '/attachments')
  assert.equal((await upload(fin, travelFiles, '车票.pdf', pdf)).status, 403)
  const ticket = await upload(admin, travelFiles, '车票.pdf', pdf)
  assert.equal(ticket.status, 201)
  assert.equal((await request(app, 'GET', travelFiles, fin)).body.length, 1)
  assert.equal((await request(app, 'GET', travelFiles + '/' + fileUid, fin)).status, 200)
  const removed = await request(app, 'DELETE', travelFiles + '/' + fileUid, { ...admin, Origin: origin })
  assert.deepEqual([removed.status, removed.body.length], [200, 0])
  assert.equal((await request(app, 'GET', travelFiles + '/' + fileUid, fin)).status, 404)
  assert.equal((await request(app, 'GET', records + '/' + fileUid, fin)).status, 200)
})

test('without an attachment directory the attachment routes say so', async t => {
  const { app, login } = await setup(t, false)
  const response = await request(app, 'GET', path('records/rec-a/attachments'), await login('hr1'))
  assert.deepEqual([response.status, response.body.error], [404, 'attachments_unavailable'])
})
