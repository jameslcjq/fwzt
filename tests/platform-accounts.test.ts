import assert from 'node:assert/strict'
import { generateKeyPairSync, pbkdf2Sync, randomBytes, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { readSession, startSession } from '../src/server/auth/sessions.js'
import { readBureauMonthlyStatus } from '../src/server/bureau/monthly-status.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { applyLicenseClaim, claimSigningText, productModules, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://accounts-fixture.invalid'
const regionUid = 'accounts-fixture'
const now = Date.parse('2026-11-17T00:00:00Z')
const day = 86_400_000
const password = randomBytes(12).toString('hex')
const salt = randomBytes(16).toString('hex')
const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
const keyPair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const write = { Origin: origin, 'Content-Type': 'application/json' }

function setup(t: TestContext, version: 24 | 25 = 25) {
  const db = openPlatformDatabase(':memory:', version)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 'listed', name: '虚构名单学校', sources: [{ system: 'fixture', table: 'schools', id: 'listed' }],
    identifiers: [{ scheme: 'finance_code', value: '100001' }, { scheme: 'bureau_code', value: '000001' }] })
  registerSchool(db, { uid: 'closed', name: '虚构停用学校', sources: [], identifiers: [] })
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'closed'").run()
  const claim: ClaimPayload = { v: 1, claimUid: 'claim-new', sequence: 1, regionUid, globalSchoolId: 'GS-0002',
    school: { name: '虚构新开学校', financeCode: '100002' },
    modules: productModules.payroll.map(module => ({ module, validFrom: now, validUntil: now + 365 * day })),
    admin: { loginName: 'new-admin', displayName: '虚构管理员', passwordHash }, issuedAt: now }
  const opened = applyLicenseClaim(db, { keyId: 'k1', payload: claim, signature: sign(null, Buffer.from(claimSigningText(claim)), keyPair.privateKey).toString('base64url') }, trusted, now)
  db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'bureau_code', '000002')").run(opened.schoolUid)
  importAccounts(db, { regionUid, rows: ([
    ['vendor', { scope: 'platform', role: 'platform_admin' }],
    ['bureau', { scope: 'region', role: 'bureau_admin' }],
    ['teacher', { scope: 'school', schoolSource: { system: 'fixture', table: 'schools', id: 'listed' }, role: 'teacher' }],
  ] as const).map(([name, grant]) => ({ source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: '虚构' + name,
    passwordHash, disabled: false, mustChangePassword: false, grants: [grant] })) })
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60 * 60_000, now: () => now })
  const login = async (name: string, secret = password) => {
    const session = await startSession(db, name, secret, now, 60 * 60_000)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login, openedUid: opened.schoolUid }
}

test('the school list shows verification and only the vendor can confirm an unverified school, with a reason and a kept record', async t => {
  const { db, app, login, openedUid } = setup(t)
  const [vendor, bureau, teacher] = await Promise.all([login('vendor'), login('bureau'), login('teacher')])
  assert.equal((await request(app, 'GET', '/api/platform/accounts/schools', teacher)).status, 403)
  assert.equal((await request(app, 'GET', '/api/platform/accounts/schools', bureau)).status, 403)
  const listed = await request(app, 'GET', '/api/platform/accounts/schools', vendor)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.canVerify, true)
  const byUid = new Map(listed.body.schools.map((school: { schoolUid: string; verification: unknown }) => [school.schoolUid, school.verification]))
  assert.deepEqual([byUid.get('listed'), byUid.get(openedUid), byUid.get('closed')], [null, 'unverified', null])

  const path = '/api/platform/accounts/schools/' + openedUid + '/verification'
  const put = (headers: Record<string, string>, body: object) => request(app, 'PUT', path, headers, JSON.stringify(body))
  assert.equal((await put({ ...bureau, ...write }, { verification: 'verified', reason: '核对过' })).status, 403)
  assert.equal((await put({ ...vendor, 'Content-Type': 'application/json' }, { verification: 'verified', reason: '核对过' })).status, 403)
  assert.equal((await put({ ...vendor, ...write }, { verification: 'verified', reason: '  ' })).status, 400)
  assert.equal((await put({ ...vendor, ...write }, { verification: 'maybe', reason: '核对过' })).status, 400)
  assert.equal(readBureauMonthlyStatus(db, '2026-10').summary.totalSchools, 1)

  const confirmed = await put({ ...vendor, ...write }, { verification: 'verified', reason: '电话核对教育局名单' })
  assert.equal(confirmed.status, 200)
  assert.equal(readBureauMonthlyStatus(db, '2026-10').summary.totalSchools, 2)
  assert.equal((await put({ ...vendor, ...write }, { verification: 'verified', reason: '再次确认' })).status, 409)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/listed/verification', { ...vendor, ...write },
    JSON.stringify({ verification: 'verified', reason: '名单内' }))).status, 409)
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/missing/verification', { ...vendor, ...write },
    JSON.stringify({ verification: 'verified', reason: '不存在' }))).status, 404)
  assert.equal((await put({ ...vendor, ...write }, { verification: 'unverified', reason: '名称有误，改回' })).status, 200)
  assert.equal(readBureauMonthlyStatus(db, '2026-10').summary.totalSchools, 1)

  const events = await request(app, 'GET', '/api/platform/accounts/schools/' + openedUid + '/verification-events', vendor)
  assert.deepEqual(events.body.events.map((event: { fromState: string; toState: string; actorName: string; reason: string }) =>
    [event.fromState, event.toState, event.actorName, event.reason]),
  [['unverified', 'verified', '虚构vendor', '电话核对教育局名单'], ['verified', 'unverified', '虚构vendor', '名称有误，改回']])
  assert.throws(() => db.prepare('DELETE FROM audit_school_verification').run(), /immutable/)
  assert.throws(() => db.prepare("UPDATE audit_school_verification SET reason = 'x'").run(), /immutable/)
})

test('before migration 025 the list still works and confirmation is unavailable', async t => {
  const { app, login, openedUid } = setup(t, 24)
  const vendor = await login('vendor')
  const listed = await request(app, 'GET', '/api/platform/accounts/schools', vendor)
  assert.deepEqual([listed.status, listed.body.canVerify], [200, false])
  assert.equal((await request(app, 'PUT', '/api/platform/accounts/schools/' + openedUid + '/verification', { ...vendor, ...write },
    JSON.stringify({ verification: 'verified', reason: '核对过' }))).status, 404)
})

test('a school account gets a server-generated initial password that works once and must be changed', async t => {
  const { db, app, login } = setup(t)
  const [vendor, bureau] = await Promise.all([login('vendor'), login('bureau')])
  const post = (headers: Record<string, string>, body: object) => request(app, 'POST', '/api/platform/accounts/school-accounts', headers, JSON.stringify(body))
  const valid = { loginName: 'listed-hr', displayName: '虚构人事', schoolUid: 'listed', roles: ['school_hr', 'school_finance', 'school_hr'] }
  assert.equal((await post({ ...(await login('teacher')), ...write }, valid)).status, 403)
  assert.equal((await post({ ...bureau, ...write }, valid)).status, 403)
  assert.equal((await post({ ...vendor, 'Content-Type': 'application/json' }, valid)).status, 403)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, loginName: 'x' })).status, 400)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, roles: ['platform_admin'] })).status, 400)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, roles: [] })).status, 400)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, schoolUid: 'closed' })).status, 400)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, schoolUid: 'missing' })).status, 400)
  assert.equal((await post({ ...vendor, ...write }, { ...valid, loginName: 'teacher' })).status, 409)

  const created = await post({ ...vendor, ...write }, valid)
  assert.equal(created.status, 201)
  assert.equal(created.body.loginName, 'listed-hr')
  assert.match(created.body.initialPassword, /^[A-HJ-NP-Za-kmnp-z2-9]{20}$/)
  assert.equal((await post({ ...vendor, ...write }, valid)).status, 409)
  const stored = db.prepare<[], { must_change_password: number; password_algorithm: string; password_hash: string }>(
    "SELECT must_change_password, password_algorithm, password_hash FROM auth_accounts WHERE login_name = 'listed-hr'").get()
  assert.deepEqual([stored?.must_change_password, stored?.password_algorithm], [1, 'bcrypt'])
  assert.equal(stored?.password_hash.includes(created.body.initialPassword), false)
  assert.deepEqual(db.prepare<[], { role: string; school_uid: string }>(`SELECT m.role, m.school_uid FROM auth_memberships m
    JOIN auth_accounts a USING (account_uid) WHERE a.login_name = 'listed-hr' ORDER BY m.role`).all().map(row => [row.school_uid, row.role]),
  [['listed', 'school_finance'], ['listed', 'school_hr']])
  const session = await startSession(db, 'listed-hr', created.body.initialPassword, now, 60_000)
  assert.ok(session)
  assert.equal(readSession(db, session.token, now)?.state, 'password-change-required')
  const accounts = await request(app, 'GET', '/api/platform/accounts', vendor)
  assert.equal(JSON.stringify(accounts.body).includes(created.body.initialPassword), false)
})

test('the workspace separates platform_admin (accounts + license link) from bureau_admin (hrSettings + viewer)', async t => {
  const { app, login } = setup(t)
  const workspace = async (name: string) => (await request(app, 'GET', '/api/platform/auth/workspace', await login(name))).body
  const v = await workspace('vendor')
  assert.deepEqual([v.accountAdmin, v.platformAdmin, v.licenseAdminUrl, v.hrSettings, v.viewer], [true, true, '/api/license/admin/center', undefined, undefined])
  const b = await workspace('bureau')
  assert.deepEqual([b.accountAdmin, b.platformAdmin, b.licenseAdminUrl, b.hrSettings, b.viewer], [undefined, undefined, undefined, true, true])
  assert.equal((await workspace('teacher')).accountAdmin, undefined)
})

test('an administrator cannot disable their own account, and bureau_admin is denied account management', async t => {
  const { db, app, login } = setup(t)
  const [vendor, bureau] = await Promise.all([login('vendor'), login('bureau')])
  const uid = (name: string) => db.prepare<[string], string>('SELECT account_uid FROM auth_accounts WHERE login_name = ?').pluck().get(name) as string
  const disable = (headers: Record<string, string>, name: string, disabled = true) =>
    request(app, 'PUT', '/api/platform/accounts/' + uid(name) + '/disabled', { ...headers, ...write }, JSON.stringify({ disabled }))
  assert.equal((await disable(bureau, 'bureau')).status, 403)
  assert.equal((await disable(vendor, 'vendor')).status, 409)
  assert.equal((await disable(bureau, 'vendor')).status, 403)
  assert.equal((await disable(bureau, 'teacher')).status, 403)
  importAccounts(db, { regionUid, rows: [{ source: { system: 'fixture', table: 'users', id: 'vendor2' }, loginName: 'vendor2', displayName: '虚构vendor2',
    passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'platform', role: 'platform_admin' }] }] })
  assert.equal((await disable(vendor, 'vendor2')).status, 200)
  const vendor2 = db.prepare<[], number>("SELECT disabled FROM auth_accounts WHERE login_name = 'vendor2'").pluck().get()
  assert.equal(vendor2, 1)
  assert.equal((await disable(vendor, 'vendor2', false)).status, 200)
  assert.equal((await disable(vendor, 'teacher')).status, 200)
  assert.equal((await disable(vendor, 'teacher', false)).status, 200)
})

test('only platform_admin may call /accounts/import or /accounts/preview, malformed preview returns 400, and imports are audited', async t => {
  const db27 = openPlatformDatabase(':memory:', 27)
  t.after(() => db27.close())
  initializeRegion(db27, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db27, { uid: 'listed', name: '虚构名单学校', sources: [{ system: 'fixture', table: 'schools', id: 'listed' }], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  importAccounts(db27, { regionUid, rows: ([
    ['vendor', { scope: 'platform', role: 'platform_admin' }],
    ['bureau', { scope: 'region', role: 'bureau_admin' }],
  ] as const).map(([name, grant]) => ({ source: { system: 'fixture', table: 'users', id: name }, loginName: name, displayName: '虚构' + name,
    passwordHash, disabled: false, mustChangePassword: false, grants: [grant] })) })
  const app27 = createPlatformApp({ db: db27, trustedOrigin: origin, sessionTtlMs: 60 * 60_000, now: () => now })
  const signIn = async (name: string) => {
    const s = await startSession(db27, name, password, now, 60 * 60_000)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token }
  }
  const [vendor, bureau] = await Promise.all([signIn('vendor'), signIn('bureau')])
  const payload = JSON.stringify({ rows: [{
    source: { system: 'fixture', table: 'users', id: 'new-vendor' },
    loginName: 'new-vendor', displayName: '虚构新超管', passwordHash, disabled: false, mustChangePassword: false,
    grants: [{ scope: 'platform', role: 'platform_admin' }],
  }] })

  assert.equal((await request(app27, 'GET', '/api/platform/accounts/preview?rows=[]', bureau)).status, 403)
  assert.equal((await request(app27, 'POST', '/api/platform/accounts/import', { ...bureau, ...write }, payload)).status, 403)
  assert.equal(db27.prepare<[], number>("SELECT count(*) FROM auth_accounts WHERE login_name = 'new-vendor'").pluck().get(), 0)

  assert.equal((await request(app27, 'GET', '/api/platform/accounts/preview?rows=%7B', vendor)).status, 400)
  const imported = await request(app27, 'POST', '/api/platform/accounts/import', { ...vendor, ...write }, payload)
  assert.equal(imported.status, 200, JSON.stringify(imported.body))
  const events = db27.prepare<[], { action: string; detail_json: string }>("SELECT action, detail_json FROM audit_admin_events WHERE target_type = 'account' AND action = 'import'").all()
  assert.equal(events.length, 1)
  assert.equal(events[0].detail_json.includes(passwordHash), false, 'audit log never records password hashes')
})

test('P1-1: bureau_admin cannot enable/disable non-school accounts, and disable/enable writes audit_admin_events', async t => {
  const db27 = openPlatformDatabase(':memory:', 27)
  t.after(() => db27.close())
  initializeRegion(db27, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db27, { uid: 'listed', name: '虚构名单学校', sources: [{ system: 'fixture', table: 'schools', id: 'listed' }], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  importAccounts(db27, { regionUid, rows: [
    { source: { system: 'fixture', table: 'users', id: 'vendor' }, loginName: 'vendor', displayName: '虚构vendor', passwordHash, disabled: false, mustChangePassword: false,
      grants: [{ scope: 'platform', role: 'platform_admin' }] },
    { source: { system: 'fixture', table: 'users', id: 'vendor2' }, loginName: 'vendor2', displayName: '虚构vendor2', passwordHash, disabled: true, mustChangePassword: false,
      grants: [{ scope: 'platform', role: 'platform_admin' }] },
    { source: { system: 'fixture', table: 'users', id: 'bureau' }, loginName: 'bureau', displayName: '虚构bureau', passwordHash, disabled: false, mustChangePassword: false,
      grants: [{ scope: 'region', role: 'bureau_admin' }] },
    { source: { system: 'fixture', table: 'users', id: 'viewer' }, loginName: 'viewer', displayName: '虚构viewer', passwordHash, disabled: false, mustChangePassword: false,
      grants: [{ scope: 'region', role: 'bureau_viewer' }] },
    { source: { system: 'fixture', table: 'users', id: 'teacher' }, loginName: 'teacher', displayName: '虚构teacher', passwordHash, disabled: false, mustChangePassword: false,
      grants: [{ scope: 'school', schoolSource: { system: 'fixture', table: 'schools', id: 'listed' }, role: 'teacher' }] },
  ] })
  const app27 = createPlatformApp({ db: db27, trustedOrigin: origin, sessionTtlMs: 60 * 60_000, now: () => now })
  const signIn = async (name: string) => {
    const s = await startSession(db27, name, password, now, 60 * 60_000)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token }
  }
  const [vendor, bureau] = await Promise.all([signIn('vendor'), signIn('bureau')])
  const uid = (name: string) => db27.prepare<[string], string>('SELECT account_uid FROM auth_accounts WHERE login_name = ?').pluck().get(name) as string
  const toggle = (headers: Record<string, string>, name: string, disabled: boolean) =>
    request(app27, 'PUT', '/api/platform/accounts/' + uid(name) + '/disabled', { ...headers, ...write }, JSON.stringify({ disabled }))

  // bureau_admin cannot access platform account management at all; platform_admin can toggle accounts and actions are audited
  assert.equal((await toggle(bureau, 'vendor2', false)).status, 403)
  assert.equal((await toggle(bureau, 'viewer', true)).status, 403)
  assert.equal((await toggle(bureau, 'teacher', true)).status, 403)
  assert.equal((await toggle(vendor, 'vendor2', false)).status, 200)
  assert.equal((await toggle(vendor, 'viewer', true)).status, 200)
  assert.equal((await toggle(vendor, 'teacher', true)).status, 200)
  assert.equal((await toggle(vendor, 'teacher', false)).status, 200)
  const actions = db27.prepare<[], { action: string }>("SELECT action FROM audit_admin_events WHERE target_type = 'account' AND action IN ('disable', 'enable') ORDER BY event_id").all().map(r => r.action)
  assert.deepEqual(actions, ['enable', 'disable', 'disable', 'enable'])
})

