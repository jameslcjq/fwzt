import assert from 'node:assert/strict'
import { generateKeyPairSync, pbkdf2Sync, randomBytes, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { claimSigningText, productModules, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://hr-api-fixture.invalid'
const regionUid = 'hr-api'
const day = 86_400_000
const alice = '11010119900101004X'
const bob = '110101199001010015'
const pair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext, options: { enforcement?: boolean } = {}) {
  const db = openPlatformDatabase(':memory:', 14)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) {
    registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  }
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const people = [['fin1', 'school_finance', '1'], ['hr1', 'school_hr', '1'], ['admin1', 'school_admin', '1'], ['teacher1', 'teacher', '1'], ['fin2', 'school_finance', '2']] as const
  importAccounts(db, { regionUid, rows: people.map(([name, role, schoolId]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name,
    passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(schoolId), role }] })) })
  let current = Date.parse('2026-11-17T00:00:00Z')
  const now = () => current
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: '1:a' }, schoolSource: school('1'), identity: alice, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: '1:b' }, schoolSource: school('1'), identity: bob, name: '虚构乙' },
  ] }, keys, 1, 'tester')
  const personUid = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  let n = 0
  const record = (name: string, kind: string, values: object) => {
    n += 1
    const data = { status: 'confirmed', datePrecision: 'day', validFrom: '2020-01-01', validTo: null }
    db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
      VALUES (?, ?, 's1', ?, 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '虚构依据')`).run('r' + n, personUid(name), kind, JSON.stringify(values))
    db.prepare("INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_name, recorded_at, payload_hash) VALUES (?, ?, 1, NULL, ?, '虚构', '2026-01-01', ?)")
      .run('v' + n, 'r' + n, JSON.stringify({ kind, values, ...data }), '0'.repeat(64))
  }
  record('虚构甲', 'basic', { 姓名: '虚构甲', 身份证号码: alice })
  record('虚构乙', 'basic', { 姓名: '虚构乙', 身份证号码: bob })
  record('虚构甲', 'employment', { 人员状态: '在职' })
  record('虚构乙', 'employment', { 人员状态: '退休' })
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now, hr: true, licenseClaims: trusted, licenseEnforcement: options.enforcement === true })
  async function login(name: string) {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const claim = (overrides: Partial<ClaimPayload> = {}, key = pair.privateKey) => {
    const payload: ClaimPayload = { v: 1, claimUid: 'c1', sequence: 1, regionUid, globalSchoolId: 'GS-1', school: { name: '虚构学校1', financeCode: '100001' },
      modules: productModules.payroll.map(module => ({ module, validFrom: current - day, validUntil: current + 30 * day })), issuedAt: current, ...overrides }
    return body({ keyId: 'k1', payload, signature: sign(null, Buffer.from(claimSigningText(payload)), key).toString('base64url') })
  }
  return { db, app, login, claim, advance: (ms: number) => { current += ms } }
}

const publication = (extra: Record<string, unknown> = {}) => ({ format: 'gongzi.payroll-publication', version: 1, schoolCode: '100001', schoolName: '虚构学校1', period: '2026-10',
  source: 'current', generatedAt: '2026-10-31T00:00:00.000Z', rows: [{ identity: alice, name: '虚构甲', category: '在职', batch: 'b1', values: { 人员编号: 'P001', 实发工资: 5000 } }], ...extra })
const path = (suffix: string, school = 's1') => `/api/schools/${school}/${suffix}`

test('payroll endpoints are limited to the school finance and admin roles, with origin and media type checks', async t => {
  const { app, login } = await setup(t)
  const [fin1, hr1, teacher, fin2] = await Promise.all([login('fin1'), login('hr1'), login('teacher1'), login('fin2')])
  const preview = (headers: Record<string, string>, school = 's1') => request(app, 'POST', path('payroll/preview', school), headers, body({ package: publication() }))
  assert.equal((await preview(json)).status, 401)
  assert.equal((await preview({ ...hr1, ...json })).status, 403)
  assert.equal((await preview({ ...teacher, ...json })).status, 403)
  assert.equal((await preview({ ...fin2, ...json })).status, 403)
  assert.equal((await preview({ ...fin2, ...json }, 's2')).status, 400)
  assert.equal((await request(app, 'POST', path('payroll/preview'), { ...fin1, Origin: 'https://other.invalid', 'Content-Type': 'application/json' }, body({ package: publication() }))).status, 403)
  assert.equal((await request(app, 'POST', path('payroll/preview'), { ...fin1, Origin: origin, 'Content-Type': 'text/plain' }, 'x')).status, 415)
  const ok = await preview({ ...fin1, ...json })
  assert.deepEqual([ok.status, ok.body.count, ok.body.baseHash, ok.body.repeated], [200, 1, null, false])
  assert.equal((await request(app, 'GET', path('payroll/publications'), hr1)).status, 403)
  assert.equal((await request(app, 'GET', path('payroll/nowhere'), fin1)).status, 404)
})

test('finance publishes through the chain, repeats are recognised and a stale base is refused with a readable reason', async t => {
  const { app, login } = await setup(t)
  const fin1 = { ...(await login('fin1')), ...json }
  const view = (await request(app, 'POST', path('payroll/preview'), fin1, body({ package: publication() }))).body
  const first = await request(app, 'POST', path('payroll/publish'), fin1, body({ package: publication(), baseHash: null }))
  assert.deepEqual([first.status, first.body.repeated, first.body.count], [200, false, 1])
  assert.equal((await request(app, 'POST', path('payroll/publish'), fin1, body({ package: publication(), baseHash: view.sourceHash }))).body.repeated, true)
  const newer = publication({ generatedAt: '2026-11-02T00:00:00.000Z' })
  const stale = await request(app, 'POST', path('payroll/publish'), fin1, body({ package: newer, baseHash: null }))
  assert.deepEqual([stale.status, stale.body.error, stale.body.message], [400, 'rejected', '预览后线上工资已变化，请重新预览'])
  assert.equal((await request(app, 'POST', path('payroll/publish'), fin1, body({ package: newer, baseHash: 5 }))).status, 400)
  const wrong = await request(app, 'POST', path('payroll/preview'), fin1, body({ package: publication({ schoolCode: '999999' }) }))
  assert.deepEqual([wrong.status, wrong.body.message], [400, '工资文件版本或学校不一致'])
  const list = await request(app, 'GET', path('payroll/publications?period=2026-10'), fin1)
  assert.deepEqual(list.body.map((item: { period: string; count: number }) => [item.period, item.count]), [['2026-10', 1]])
  assert.equal('rows' in list.body[0], false)
})

test('the personnel snapshot is built from confirmed profile data and people are shown with identity only to HR and admins', async t => {
  const { app, login } = await setup(t)
  const [fin1, hr1, admin1, teacher] = await Promise.all([login('fin1'), login('hr1'), login('admin1'), login('teacher1')])
  await request(app, 'POST', path('payroll/publish'), { ...fin1, ...json }, body({ package: publication(), baseHash: null }))
  const snapshot = await request(app, 'POST', path('payroll/personnel-snapshot'), { ...fin1, ...json }, body({ period: '2026-10' }))
  assert.equal(snapshot.status, 200)
  assert.deepEqual(snapshot.body.rows.map((row: { name: string; status: string; code: string }) => [row.name, row.status, row.code]), [['虚构乙', '退休', ''], ['虚构甲', '在职', 'P001']])
  assert.equal((await request(app, 'POST', path('payroll/personnel-snapshot'), { ...fin1, ...json }, body({ period: 'x' }))).status, 400)
  const read = async (headers: Record<string, string>) => (await request(app, 'GET', path('people'), headers))
  const asHr = await read(hr1)
  assert.deepEqual(asHr.body.map((row: { name: string; identity: string }) => [row.name, row.identity]), [['虚构乙', bob], ['虚构甲', alice]].sort((a, b) => a[0] < b[0] ? -1 : 1))
  assert.equal((await read(admin1)).body[0].identity.length, 18)
  // The list carries each person's current status from the newest employment record.
  assert.deepEqual(asHr.body.map((row: { name: string; status: string | null }) => [row.name, row.status]).sort(), [['虚构乙', '退休'], ['虚构甲', '在职']].sort())
  const asFinance = await read(fin1)
  assert.ok(asFinance.body.every((row: { identity: string }) => /^\d{3}\*{11}\d{3}[\dX]$/.test(row.identity)))
  assert.equal(JSON.stringify(asFinance.body).includes(alice), false)
  assert.equal((await read(teacher)).status, 403)
})

test('with licence enforcement a module must be active; after the 30-day grace it is read-only and keeps its data', async t => {
  const { app, db, login, claim, advance } = await setup(t, { enforcement: true })
  const fin1 = { ...(await login('fin1')), ...json }
  const denied = await request(app, 'POST', path('payroll/preview'), fin1, body({ package: publication() }))
  assert.deepEqual([denied.status, denied.body.error], [403, 'module_inactive'])
  const opened = await request(app, 'POST', '/api/platform/license/claims', json, claim())
  assert.deepEqual([opened.status, opened.body.schoolUid, opened.body.linked, opened.body.adminCreated], [200, 's1', true, false])
  assert.equal((await request(app, 'POST', path('payroll/publish'), fin1, body({ package: publication(), baseHash: null }))).status, 200)
  const workspace = await request(app, 'GET', '/api/platform/auth/workspace', await login('hr1'))
  assert.deepEqual(workspace.body.schools[0].modules, ['academic', 'hr', 'invoice', 'travel', 'verify'])
  // D-13 (2026-11-17): the window ended a day ago, but the 30-day grace keeps the module fully usable.
  advance(31 * day)
  assert.equal((await request(app, 'GET', path('payroll/publications'), await login('fin1'))).status, 200)
  assert.equal((await request(app, 'POST', path('payroll/preview'), { ...(await login('fin1')), ...json }, body({ package: publication() }))).status, 200)
  // Past the grace: reading and exporting still work, every write is refused with its own reason.
  advance(30 * day)
  const expired = await request(app, 'GET', path('payroll/publications'), await login('fin1'))
  assert.equal(expired.status, 200)
  assert.equal(expired.body.length, 1)
  const blocked = await request(app, 'POST', path('payroll/preview'), { ...(await login('fin1')), ...json }, body({ package: publication() }))
  assert.deepEqual([blocked.status, blocked.body.error], [403, 'module_expired'])
  const workspace2 = await request(app, 'GET', '/api/platform/auth/workspace', await login('hr1'))
  assert.deepEqual([workspace2.body.schools[0].modules, workspace2.body.schools[0].expiredModules], [[], ['academic', 'hr', 'invoice', 'travel', 'verify']])
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM payroll_web_publications').get()?.n, 1)
  const renewed = claim({ claimUid: 'c2', sequence: 2, modules: [{ module: 'hr', validFrom: 0, validUntil: Date.parse('2027-12-31') }] })
  assert.equal((await request(app, 'POST', '/api/platform/license/claims', json, renewed)).status, 200)
  assert.equal((await request(app, 'GET', path('payroll/publications'), await login('fin1'))).status, 200)
})

test('the claim entry authenticates by signature only and reports why a claim is refused', async t => {
  const { app, claim } = await setup(t)
  const post = (text: string, headers: Record<string, string> = json) => request(app, 'POST', '/api/platform/license/claims', headers, text)
  const other = generateKeyPairSync('ed25519')
  assert.deepEqual([(await post(claim({}, other.privateKey))).status, (await post(claim({}, other.privateKey))).body.error], [400, 'bad-signature'])
  assert.equal((await post(claim({ regionUid: 'elsewhere' }))).body.error, 'wrong-region')
  const first = await post(claim())
  assert.deepEqual([first.status, first.body.created, first.body.linked], [200, false, true])
  const again = await post(claim())
  assert.deepEqual([again.status, again.body.error], [200, 'duplicate'])
  const stale = await post(claim({ claimUid: 'older', sequence: 1 }))
  assert.deepEqual([stale.status, stale.body.error], [409, 'stale'])
  assert.equal((await post('x', { 'Content-Type': 'text/plain' })).status, 415)
  assert.equal((await post('{"a":'.padEnd(20_000, ' '))).status, 413)
  assert.equal((await post('{bad')).status, 400)
})
