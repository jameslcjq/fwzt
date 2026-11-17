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

const origin = 'https://assessments-fixture.invalid'
const regionUid = 'assessments'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 16)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['hr1', 'school_hr', '1'], ['admin1', 'school_admin', '1'], ['fin1', 'school_finance', '1'], ['teacher1', 'teacher', '1'], ['hr2', 'school_hr', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: '1:a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: '1:b' }, schoolSource: school('1'), identity: '110101199001010015', name: '虚构乙' },
  ] }, deriveRegionKeys(randomBytes(32), regionUid), 1, 'tester')
  const personUid = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login, personUid }
}

const base = '/api/schools/s1/assessments'

test('grades are listed per year for everyone in the school, saved in batches, and every change is kept', async t => {
  const { app, login, personUid, db } = await setup(t)
  const [hr, fin] = await Promise.all([login('hr1'), login('fin1')])
  const first = await request(app, 'GET', base + '?year=2025', hr)
  assert.deepEqual([first.status, first.body.rows.map((row: { name: string; grade: string | null }) => [row.name, row.grade])], [200, [['虚构乙', null], ['虚构甲', null]]])
  assert.ok(first.body.grades.includes('优秀'))

  const saved = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }, { personUid: personUid('虚构乙'), grade: '合格', remark: '  病假较多  ' }] }))
  assert.deepEqual([saved.status, saved.body], [200, { changed: 2, unchanged: 0 }])
  const listed = (await request(app, 'GET', base + '?year=2025', fin)).body.rows
  const alpha = listed.find((row: { name: string }) => row.name === '虚构甲')
  assert.deepEqual([alpha.grade, alpha.revision, listed.find((row: { name: string }) => row.name === '虚构乙').remark], ['优秀', 1, '病假较多'])
  assert.equal((await request(app, 'GET', base + '?year=2024', hr)).body.rows.every((row: { grade: string | null }) => row.grade === null), true)

  const again = await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '优秀' }] }))
  assert.deepEqual(again.body, { changed: 0, unchanged: 1 })
  await request(app, 'POST', base, { ...hr, ...json }, body({ year: 2025, items: [{ personUid: personUid('虚构甲'), grade: '合格', baseRevision: 1 }] }))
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
  // a school's staff cannot grade another school's people
  assert.equal((await post(other, { year: 2025, items: [item('虚构乙')] }, '/api/schools/s2/assessments')).body.message, '人员不在本校')
  assert.equal((await request(app, 'GET', '/api/schools/s2/assessments?year=2025', other)).body.rows.length, 0)
  const rejected = (payload: unknown) => post(hr, payload)
  assert.equal((await rejected({ year: 2025, items: [item('虚构乙'), { personUid: personUid('虚构甲'), grade: '很好' }] })).body.message, '考核等次无效')
  assert.equal((await request(app, 'GET', base + '?year=2025', hr)).body.rows.find((row: { name: string }) => row.name === '虚构乙').grade, null)
  assert.equal((await rejected({ year: 1999, items: [item('虚构乙')] })).body.message, '考核年度无效')
  assert.equal((await rejected({ year: 2025, items: [item('虚构乙'), item('虚构乙')] })).body.message, '同一个人在本次提交中重复')
  assert.equal((await rejected({ year: 2025, items: [] })).body.message, '请提交 1 至 1000 条考核')
  assert.equal((await rejected({ year: 2025, items: [{ ...item('虚构乙'), baseRevision: 3 }] })).status, 409)
  assert.equal((await request(app, 'GET', base + '?year=abc', hr)).body.error, 'rejected')
})
