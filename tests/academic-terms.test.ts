import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { currentActiveTerm } from '../src/server/people/academic-terms.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://academic-terms-fixture.invalid'
const regionUid = 'academic-terms'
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
  importAccounts(db, { regionUid, rows: [['acad1', 'school_academic', '1'], ['admin1', 'school_admin', '1'], ['hr1', 'school_hr', '1'], ['fin1', 'school_finance', '1'], ['acad2', 'school_academic', '2']].map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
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
  return { app, login, personUid }
}

test('a term can be created, deduplicated, disabled and used only inside the same school', async t => {
  const { app, login, personUid } = await setup(t)
  const [acad, admin, fin, acad2] = await Promise.all([login('acad1'), login('admin1'), login('fin1'), login('acad2')])
  const base = '/api/schools/s1/academic-terms'
  const create = (headers: Record<string, string>, payload: unknown) => request(app, 'POST', base, { ...headers, ...json }, body(payload))
  assert.equal((await create(fin, { termName: '2026秋', schoolYear: '2026' })).status, 403)
  const created = await create(acad, { termName: '2026秋', schoolYear: '2026', startDate: '2026-09-01', endDate: '2027-01-15' })
  assert.deepEqual([created.status, created.body.active], [201, true])
  assert.equal((await create(acad, { termName: '2026秋', schoolYear: '2026' })).body.message, '这个学期名称已存在')
  assert.equal((await create(acad, { termName: '坏学期', schoolYear: '2026', startDate: '2027-01-02', endDate: '2027-01-01' })).body.message, '学期结束日期必须晚于开始日期')

  // Cross-school IDOR: school s2 cannot toggle school s1's term
  const crossToggle = await request(app, 'PUT', '/api/schools/s2/academic-terms/' + created.body.termUid + '/active', { ...acad2, ...json }, body({ active: false }))
  assert.equal(crossToggle.status, 400)
  const s1Terms = (await request(app, 'GET', base, fin)).body as { termUid: string; active: boolean; isCurrent?: boolean }[]
  assert.equal(s1Terms.find(item => item.termUid === created.body.termUid)?.active, true)
  assert.equal(s1Terms.find(item => item.termUid === created.body.termUid)?.isCurrent, true)

  const record = (term: string) => ({ kind: 'teaching', personUid: personUid(), baseRevision: 0, values: { 学期编号: term, 任教学校: '虚构学校一', 年级: '一年级', 班级: '1班', 学科: '语文', 周课时: 12, 是否班主任: '是', 核实状态: '已核实' }, status: 'confirmed', datePrecision: 'day', validFrom: '2026-09-01', validTo: '2027-01-15', basis: '虚构依据' })
  const write = (headers: Record<string, string>, input: object) => request(app, 'POST', '/api/schools/s1/records', { ...headers, ...json }, body(input))
  assert.equal((await write(acad, record('wrong'))).body.message, '任教安排必须选择本校已启用的教务学期')
  assert.equal((await write(acad, record(created.body.termUid))).status, 200)
  await request(app, 'PUT', base + '/' + created.body.termUid + '/active', { ...admin, ...json }, body({ active: false }))
  assert.equal((await write(acad, record(created.body.termUid))).body.message, '任教安排必须选择本校已启用的教务学期')
  assert.equal((await request(app, 'GET', base, fin)).body.length, 1)
})

test('ended or future custom terms do not hijack currentActiveTerm away from the active current-period preset', t => {
  const db = openPlatformDatabase(':memory:', 28)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校1', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const nov2026 = Date.parse('2026-11-17T04:00:00Z')

  // 1. Ended custom term active alongside presets -> current term stays 2026 年秋季学期
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at)
    VALUES ('custom-ended', 's1', '2025年秋自定义', '2025', '2025-09-01', '2026-01-20', 1, 'x', 'x')`).run()
  assert.equal(currentActiveTerm(db, 's1', nov2026)?.termUid, 'preset-s1-2026-autumn')

  // 2. Future custom term active alongside presets -> current term STILL stays 2026 年秋季学期
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at)
    VALUES ('custom-future', 's1', '2027年春提前建', '2027', '2027-02-20', '2027-07-05', 1, 'x', 'x')`).run()
  assert.equal(currentActiveTerm(db, 's1', nov2026)?.termUid, 'preset-s1-2026-autumn')

  // 3. Custom term whose [start_date, end_date] actually covers today DOES take precedence over preset
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at)
    VALUES ('custom-now', 's1', '2026年秋自定义', '2026', '2026-09-01', '2027-01-15', 1, 'x', 'x')`).run()
  assert.equal(currentActiveTerm(db, 's1', nov2026)?.termUid, 'custom-now')
})
