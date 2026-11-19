import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { importPeople } from '../src/server/people/person-import.js'
import { hashRecord } from '../src/server/people/profile-rules.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { request } from './support/http-fixture.js'

const origin = 'https://verification-fixture.invalid'
const regionUid = 'verification'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [['hr1', 'school_hr', '1'], ['fin1', 'school_finance', '1'], ['admin1', 'school_admin', '1']].map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' }] }, deriveRegionKeys(randomBytes(32), regionUid), 1, 'tester')
  const personUid = () => db.prepare<[], { person_uid: string }>('SELECT person_uid FROM people_persons').get()?.person_uid as string
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const recordUid = 'rec-1'
  db.prepare("INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis) VALUES (?, ?, 's1', 'education', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '虚构依据')").run(recordUid, personUid(), JSON.stringify({ 学习形式: '全日制', 学历: '本科', 毕业院校: '虚构大学', 专业: '虚构专业', 取得状态: '已取得', 核实状态: '待核实' }))
  return { db, app, login, recordUid }
}

test('verification summary, flip, history and permissions', async t => {
  const { app, login, recordUid, db } = await setup(t)
  const [hr, fin, admin] = await Promise.all([login('hr1'), login('fin1'), login('admin1')])
  assert.equal((await request(app, 'GET', '/api/schools/s1/verification', fin)).status, 403)
  assert.deepEqual((await request(app, 'GET', '/api/schools/s1/verification', hr)).body, { total: 1, verified: 0, pending: 1 })
  const flip = (headers: Record<string, string>, status: string, basis = '核对材料') => request(app, 'POST', '/api/schools/s1/records/' + recordUid + '/verify', { ...headers, ...json }, body({ status, basis }))
  assert.equal((await flip(fin, '已核实')).status, 403)
  assert.equal((await flip(hr, '已核实', '')).status, 400)
  const saved = await flip(hr, '已核实')
  assert.deepEqual([saved.status, saved.body.changed], [200, true])
  assert.equal((await flip(admin, '待核实', '发现材料不全')).body.changed, true)
  assert.deepEqual((await request(app, 'GET', '/api/schools/s1/verification', hr)).body, { total: 1, verified: 0, pending: 1 })
  const history = (await request(app, 'GET', '/api/schools/s1/records/' + recordUid + '/verification-events', fin)).body
  assert.deepEqual(history.map((event: { fromStatus: string; toStatus: string }) => [event.fromStatus, event.toStatus]), [['待核实', '已核实'], ['已核实', '待核实']])
  assert.throws(() => db.prepare("UPDATE verify_events SET basis = 'x'").run(), /immutable/)

  // P1-11: verification basis rejects suspected 18-digit ID numbers
  assert.equal((await flip(hr, '已核实', '见身份证11010119900101004X原件')).status, 400)
})

test('P1-6: verification-events cannot be read across schools', async t => {
  const { db, app, recordUid } = await setup(t)
  registerSchool(db, { uid: 's2', name: '虚构学校二', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const pw = randomBytes(16).toString('hex')
  const sl = randomBytes(16).toString('hex')
  const ph = sl + ':' + pbkdf2Sync(pw, sl, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{ source: { system: 'travel', table: 'users', id: 'hr2' }, loginName: 'hr2', displayName: 'hr2', passwordHash: ph, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('2'), role: 'school_hr' }] }] })
  const session = await startSession(db, 'hr2', pw, Date.parse('2026-11-17T04:00:00Z'), 3650 * day)
  const res = await request(app, 'GET', '/api/schools/s2/records/' + recordUid + '/verification-events', { Cookie: '__Host-platform_session=' + session!.token })
  assert.equal(res.status, 404)
})

test('P2-1: verification.flip writes full canonical hr_record_versions snapshot, valid payload_hash and actor_account_uid', async t => {
  const { db, app, login, recordUid } = await setup(t)
  const hr = await login('hr1')
  const hrAccountUid = db.prepare<[], string>("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get()
  assert.ok(hrAccountUid)
  const flipped = await request(app, 'POST', '/api/schools/s1/records/' + recordUid + '/verify', { ...hr, ...json }, body({ status: '已核实', basis: '原件一致' }))
  assert.equal(flipped.status, 200)
  const version = db.prepare<[string], { before_json: string; after_json: string; payload_hash: string; actor_account_uid: string | null }>(
    'SELECT before_json, after_json, payload_hash, actor_account_uid FROM hr_record_versions WHERE record_uid = ? ORDER BY revision DESC LIMIT 1',
  ).get(recordUid)
  assert.ok(version)
  const after = JSON.parse(version.after_json)
  assert.deepEqual([after.kind, after.status, after.datePrecision, after.validFrom, after.basis], ['education', 'confirmed', 'day', '2020-01-01', '原件一致'])
  assert.equal(after.values.核实状态, '已核实')
  assert.equal(version.payload_hash, hashRecord(after))
  assert.equal(version.actor_account_uid, hrAccountUid)
  const verifyEvent = db.prepare<[string], { actor_account_uid: string | null }>('SELECT actor_account_uid FROM verify_events WHERE record_uid = ? ORDER BY revision DESC LIMIT 1').get(recordUid)
  assert.equal(verifyEvent?.actor_account_uid, hrAccountUid)
})
