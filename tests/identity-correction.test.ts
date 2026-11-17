import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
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

const origin = 'https://correction-fixture.invalid'
const regionUid = 'correction'
const day = 86_400_000
const alice = '11010119900101004X'
const bob = '110101199001010015'
const carol = '110101198505050012'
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
  importAccounts(db, { regionUid, rows: [['hr1', 'school_hr', '1'], ['fin1', 'school_finance', '1'], ['admin1', 'school_admin', '1'], ['teacher1', 'teacher', '1'], ['hr2', 'school_hr', '2']].map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: alice, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: bob, name: '虚构乙' },
    { source: { system: 'hr', table: 'hr_people', id: 'c' }, schoolSource: school('2'), identity: '110101198505050018', name: '虚构丙' },
  ] }, keys, 1, 'tester')
  const personUid = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true, identityKeys: keys })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login, personUid }
}

test('name and identity correction updates the person, the basic record and its version, and refuses other roles', async t => {
  const { db, app, login, personUid } = await setup(t)
  const [hr, fin, teacher, other] = await Promise.all([login('hr1'), login('fin1'), login('teacher1'), login('hr2')])
  const uid = personUid('虚构甲')
  db.prepare("INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis) VALUES ('basic-a', ?, 's1', 'basic', 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '虚构依据')").run(uid, JSON.stringify({ 姓名: '虚构甲', 身份证号码: alice }))
  const base = '/api/schools/s1/people/' + uid + '/identity-correction'
  const post = (headers: Record<string, string>, payload: object, requestId?: string) => request(app, 'POST', base, { ...headers, ...json, ...(requestId ? { 'X-Request-Id': requestId } : {}) }, body({ ...payload, identity: (payload as { identity?: string }).identity === bob ? carol : (payload as { identity?: string }).identity }))
  assert.equal((await post(fin, { personUid: uid, name: '虚构甲', identity: bob, reason: '错' })).status, 403)
  assert.equal((await post(teacher, { personUid: uid, name: '虚构甲', identity: bob, reason: '错' })).status, 403)
  assert.equal((await post(hr, { personUid: uid, name: '虚构甲', identity: 'short', reason: '错' })).status, 400)
  assert.equal((await post(hr, { personUid: uid, name: '虚构甲', identity: bob, reason: '' })).status, 400)
  const first = await post(hr, { personUid: uid, name: '虚构甲新', identity: bob, reason: '证件登记错误' }, 'correction-001')
  assert.deepEqual([first.status, first.body.name, first.body.seesIdentity], [200, '虚构甲新', true])
  const replay = await post(hr, { personUid: uid, name: '虚构甲新', identity: bob, reason: '证件登记错误' }, 'correction-001')
  // The replay returns the same current state because no new version is made for an unchanged identity.
  assert.equal(replay.status, 200)
  const rows = db.prepare<[string], { name: string; revision: number }>('SELECT name, revision FROM people_persons WHERE person_uid = ?').get(uid)
  assert.equal(rows?.name, '虚构甲新')
  const basic = db.prepare<[string], { revision: number; values_json: string }>("SELECT revision, values_json FROM hr_records WHERE kind = 'basic' AND person_uid = ? ORDER BY revision DESC LIMIT 1").get(uid)
  assert.equal(basic?.revision, 2)
  assert.equal(JSON.parse(basic?.values_json).身份证号码, carol)
  const events = db.prepare<[string], { action: string; detail: string }>('SELECT action, detail FROM people_events WHERE person_uid = ? ORDER BY occurred_at DESC LIMIT 1').get(uid)
  assert.equal(events?.action, 'correct_identity')
  assert.equal(events?.detail.includes(carol), false)
  assert.equal((await post(hr, { personUid: uid, name: '虚构甲新', identity: alice, reason: '恢复' })).status, 200)
  assert.equal((await post(other, { personUid: uid, name: 'x', identity: carol, reason: '不能跨校' })).status, 403)
})
