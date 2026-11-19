import assert from 'node:assert/strict'
import { pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import bcrypt from 'bcryptjs'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { request } from './support/http-fixture.js'

const base = '/api/platform/auth'
const origin = 'https://platform-fixture.invalid'
const cookieName = '__Host-platform_session'
const password = ' fictional-password '
const loginBody = JSON.stringify({ username: 'fictional-user', password })
const newPassword = ' fictional-new-password '
const changePasswordPath = base + '/change-password'
const changePasswordBody = JSON.stringify({ currentPassword: password, newPassword })
const jsonHeaders = { Origin: origin, 'Content-Type': 'application/json' }
const initialTime = Date.UTC(2026, 10, 15, 8)
const ttlMs = 60_000

function setup(t: TestContext, overrides: { mustChangePassword?: boolean; disabled?: boolean; passwordHash?: string } = {}, filename = ':memory:') {
  const db = openPlatformDatabase(filename, 2)
  t.after(() => { if (db.open) db.close() })
  const regionUid = 'fictional-region'
  const schoolSource = { system: 'fictional-travel', table: 'schools', id: '001' }
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000001', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, {
    uid: 'fictional-school', name: '虚构学校', sources: [schoolSource],
    identifiers: [{ scheme: 'finance_code', value: '000123' }, { scheme: 'bureau_code', value: '007' }],
  })
  const salt = '0123456789abcdef0123456789abcdef'
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{
    source: { system: 'fictional-travel', table: 'users', id: '042' }, loginName: 'fictional-user',
    displayName: '虚构账号', passwordHash, disabled: false, mustChangePassword: false,
    grants: [{ scope: 'school', schoolSource, role: 'approver' }], ...overrides,
  }] })
  let time = initialTime
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: ttlMs, now: () => time })
  return { app, db, advance: (ms: number) => { time += ms } }
}

function sessionCookie(header: string | undefined): string {
  assert.ok(header)
  const cookie = header.split(';')[0]
  assert.match(cookie, /^__Host-platform_session=[A-Za-z0-9_-]{43}$/)
  return cookie
}

test('the web app requires a canonical HTTPS origin and a positive integer session lifetime', t => {
  const db = openPlatformDatabase(':memory:', 2)
  t.after(() => db.close())
  const options = { db, trustedOrigin: origin, sessionTtlMs: ttlMs }
  for (const trustedOrigin of ['malformed-url', 'http://platform-fixture.invalid', origin + '/']) {
    assert.throws(() => createPlatformApp({ ...options, trustedOrigin }), /canonical HTTPS origin/)
  }
  for (const sessionTtlMs of [0, -1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => createPlatformApp({ ...options, sessionTtlMs }), /positive session lifetime/)
  }
})

test('the web app rejects a database without migration 002', t => {
  const db = openPlatformDatabase(':memory:', 1)
  t.after(() => db.close())
  assert.throws(() => createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: ttlMs }), /requires migration 002/)
})

test('login sets a host-scoped cookie and session returns only public identity and grants', async t => {
  const { app } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  assert.equal(login.status, 200)
  const cookieHeader = login.headers.get('set-cookie')
  assert.ok(cookieHeader)
  const cookie = sessionCookie(cookieHeader)
  assert.match(cookieHeader, /; Path=\//)
  assert.match(cookieHeader, /; HttpOnly/)
  assert.match(cookieHeader, /; Secure/)
  assert.match(cookieHeader, /; SameSite=Lax/)
  assert.ok(!cookieHeader.includes('Domain='))
  assert.ok(cookieHeader.includes('Expires=' + new Date(initialTime + ttlMs).toUTCString()))
  assert.ok(!JSON.stringify(login.body).includes(cookie.split('=')[1]))
  assert.ok(!JSON.stringify(login.body).includes('passwordHash'))
  assert.equal(login.headers.get('cache-control'), 'no-store')
  const session = await request(app, 'GET', base + '/session', { Cookie: cookie })
  assert.equal(session.status, 200)
  assert.deepEqual(session.body, login.body)
  assert.equal(session.body.user.loginName, 'fictional-user')
  assert.equal(session.body.grants[0].schoolUid, 'fictional-school')
  assert.equal(session.headers.get('cache-control'), 'no-store')
})

test('login rejects wrong origins, including forwarded-host spoofing and an omitted origin', async t => {
  const { app, db } = setup(t)
  for (const headers of [
    { 'Content-Type': 'application/json' },
    { ...jsonHeaders, Origin: 'https://other-fixture.invalid', 'X-Forwarded-Host': 'other-fixture.invalid' },
  ]) {
    const result = await request(app, 'POST', base + '/login', headers, loginBody)
    assert.equal(result.status, 403)
    assert.equal(result.headers.get('set-cookie'), undefined)
  }
  assert.equal(db.prepare('SELECT count(*) FROM auth_sessions').pluck().get(), 0)
})

test('invalid login failures have a common response and never set a session cookie', async t => {
  const { app } = setup(t)
  const cases = [
    { username: 'unknown-fixture', password },
    { username: 'fictional-user', password: password.trim() },
  ]
  const disabled = setup(t, { disabled: true })
  for (const [target, body] of [...cases.map(input => [app, JSON.stringify(input)] as const), [disabled.app, loginBody] as const]) {
    const failed = await request(target, 'POST', base + '/login', jsonHeaders, body)
    assert.equal(failed.status, 401)
    assert.deepEqual(failed.body, { error: 'invalid_credentials' })
    assert.equal(failed.headers.get('set-cookie'), undefined)
    assert.equal(failed.headers.get('cache-control'), 'no-store')
  }
})

test('invalid, malformed and oversized login bodies return bounded errors', async t => {
  const { app } = setup(t)
  const cases = [
    [400, jsonHeaders, '{"password":"fixture-incomplete'],
    [400, jsonHeaders, '[]'],
    [400, jsonHeaders, '{"username":123,"password":"fictional"}'],
    [415, { ...jsonHeaders, 'Content-Type': 'text/plain' }, loginBody],
    [413, jsonHeaders, JSON.stringify({ username: 'fictional-user', password: 'A'.repeat(20_000) })],
  ] as const
  for (const [status, headers, body] of cases) {
    const bad = await request(app, 'POST', base + '/login', headers, body)
    assert.equal(bad.status, status)
    assert.equal(bad.headers.get('cache-control'), 'no-store')
    assert.ok(!JSON.stringify(bad.body).includes('fixture-incomplete'))
  }
})

test('a forced-password-change session exposes no business grants', async t => {
  const { app } = setup(t, { mustChangePassword: true })
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  assert.equal(login.status, 200)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const session = await request(app, 'GET', base + '/session', { Cookie: cookie })
  assert.equal(session.body.mustChangePassword, true)
  assert.deepEqual(session.body.grants, [])
})

test('logout rejects another origin and revokes the same-origin cookie at the server', async t => {
  const { app } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const denied = await request(app, 'POST', base + '/logout', { Cookie: cookie, Origin: 'https://other-fixture.invalid' })
  assert.equal(denied.status, 403)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: cookie })).status, 200)
  const result = await request(app, 'POST', base + '/logout', { Cookie: cookie, Origin: origin })
  assert.equal(result.status, 204)
  assert.match(result.headers.get('set-cookie') ?? '', /__Host-platform_session=; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Lax/)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: cookie })).status, 401)
  assert.equal((await request(app, 'POST', base + '/logout', { Cookie: cookie, Origin: origin })).status, 204)
})

test('expired sessions and ambiguous cookie headers cannot return an identity', async t => {
  const { app, advance } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const ambiguous = await request(app, 'GET', base + '/session', { Cookie: cookie + '; ' + cookieName + '=fixture' })
  assert.equal(ambiguous.status, 401)
  assert.equal((await request(app, 'GET', base + '/session')).status, 401)
  advance(ttlMs)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: cookie })).status, 401)
})

test('a second successful login rotates the prior browser session', async t => {
  const { app } = setup(t)
  const first = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const oldCookie = sessionCookie(first.headers.get('set-cookie'))
  const second = await request(app, 'POST', base + '/login', { ...jsonHeaders, Cookie: oldCookie }, loginBody)
  const newCookie = sessionCookie(second.headers.get('set-cookie'))
  assert.notEqual(newCookie, oldCookie)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: oldCookie })).status, 401)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: newCookie })).status, 200)
})

test('forced password change lifts the restriction only after signing in again and invalidates every previous session', async t => {
  const { app } = setup(t, { mustChangePassword: true })
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const otherLogin = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const otherCookie = sessionCookie(otherLogin.headers.get('set-cookie'))

  const changed = await request(app, 'POST', changePasswordPath, { ...jsonHeaders, Cookie: cookie }, changePasswordBody)
  assert.equal(changed.status, 204)
  assert.equal(changed.body, undefined)
  assert.equal(changed.headers.get('cache-control'), 'no-store')
  assert.match(changed.headers.get('set-cookie') ?? '', /__Host-platform_session=; Path=\/; Expires=.*; HttpOnly; Secure; SameSite=Lax/)
  for (const previous of [cookie, otherCookie]) {
    assert.equal((await request(app, 'GET', base + '/session', { Cookie: previous })).status, 401)
  }
  assert.equal((await request(app, 'POST', base + '/login', jsonHeaders, loginBody)).status, 401)
  const changedLoginBody = JSON.stringify({ username: 'fictional-user', password: newPassword })
  const signedIn = await request(app, 'POST', base + '/login', jsonHeaders, changedLoginBody)
  assert.equal(signedIn.status, 200)
  assert.equal(signedIn.body.user.accountUid, login.body.user.accountUid)
  assert.equal(signedIn.body.mustChangePassword, false)
  assert.equal(signedIn.body.grants[0].schoolUid, 'fictional-school')
})

test('password change requires the current password, a single valid cookie and the configured origin', async t => {
  const { app, db } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  for (const [status, error, headers, body] of [
    [401, 'invalid_session', jsonHeaders, changePasswordBody],
    [401, 'invalid_session', { ...jsonHeaders, Cookie: cookie + '; ' + cookieName + '=fixture' }, changePasswordBody],
    [403, 'origin_not_allowed', { ...jsonHeaders, Cookie: cookie, Origin: 'https://other-fixture.invalid' }, changePasswordBody],
    [401, 'invalid_credentials', { ...jsonHeaders, Cookie: cookie }, JSON.stringify({ currentPassword: password.trim(), newPassword })],
    [400, 'invalid_body', { ...jsonHeaders, Cookie: cookie }, JSON.stringify({ currentPassword: password })],
  ] as const) {
    const denied = await request(app, 'POST', changePasswordPath, headers, body)
    assert.equal(denied.status, status)
    assert.deepEqual(denied.body, { error })
    assert.equal(denied.headers.get('set-cookie'), undefined)
  }
  assert.equal(db.prepare('SELECT credential_version FROM auth_accounts').pluck().get(), 1)
  assert.equal((await request(app, 'GET', base + '/session', { Cookie: cookie })).status, 200)
})

test('password change rejects short, oversized and reused credentials and accepts the 72-byte boundary', async t => {
  const { app, db } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const headers = { ...jsonHeaders, Cookie: cookie }
  for (const [candidate, error] of [
    ['课'.repeat(14), 'invalid_new_password'],
    ['课'.repeat(25), 'invalid_new_password'],
    [password, 'password_reused'],
  ] as const) {
    const result = await request(app, 'POST', changePasswordPath, headers,
      JSON.stringify({ currentPassword: password, newPassword: candidate }))
    assert.equal(result.status, 400)
    assert.deepEqual(result.body, { error })
  }
  assert.equal(db.prepare('SELECT credential_version FROM auth_accounts').pluck().get(), 1)
  const boundary = '课'.repeat(24)
  const changed = await request(app, 'POST', changePasswordPath, headers,
    JSON.stringify({ currentPassword: password, newPassword: boundary }))
  assert.equal(changed.status, 204)
  const signedIn = await request(app, 'POST', base + '/login', jsonHeaders,
    JSON.stringify({ username: 'fictional-user', password: boundary }))
  assert.equal(signedIn.status, 200)
})

test('of two concurrent changes authenticated with an imported bcrypt password only one is applied', async t => {
  const { app, db } = setup(t, { passwordHash: bcrypt.hashSync(password, 4) })
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const candidates = [newPassword, 'different-fixture-password']
  const attempts = await Promise.all(candidates.map(candidate => request(app, 'POST', changePasswordPath,
    { ...jsonHeaders, Cookie: cookie }, JSON.stringify({ currentPassword: password, newPassword: candidate }))))
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [204, 401])
  const rejected = attempts.find(attempt => attempt.status === 401)
  assert.deepEqual(rejected?.body, { error: 'invalid_session' })
  assert.equal(rejected?.headers.get('set-cookie'), undefined)
  assert.equal(db.prepare('SELECT credential_version FROM auth_accounts').pluck().get(), 2)
  for (const [index, candidate] of candidates.entries()) {
    const signedIn = await request(app, 'POST', base + '/login', jsonHeaders,
      JSON.stringify({ username: 'fictional-user', password: candidate }))
    assert.equal(signedIn.status, attempts[index].status === 204 ? 200 : 401)
  }
})

test('password update is refused if the session expires while the request is being processed', async t => {
  const { app, db } = setup(t)
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  let time = initialTime
  const expiringApp = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: ttlMs, now: () => {
    const currentTime = time
    time = initialTime + ttlMs
    return currentTime
  } })
  const expired = await request(expiringApp, 'POST', changePasswordPath, { ...jsonHeaders, Cookie: cookie }, changePasswordBody)
  assert.equal(expired.status, 401)
  assert.deepEqual(expired.body, { error: 'invalid_session' })
  assert.equal(db.prepare('SELECT credential_version FROM auth_accounts').pluck().get(), 1)
})

test('workspace returns the configured district and only currently granted schools', async t => {
  const { app, db } = setup(t)
  registerSchool(db, { uid: 'other-school', name: '另一所学校', identifiers: [], sources: [] })
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const workspace = await request(app, 'GET', base + '/workspace', { Cookie: cookie })
  assert.equal(workspace.status, 200)
  assert.equal(workspace.headers.get('cache-control'), 'no-store')
  assert.deepEqual(workspace.body, {
    region: { uid: 'fictional-region', name: '虚构地区' },
    schools: [{ uid: 'fictional-school', name: '虚构学校', codes: ['000123'] }],
    session: login.body,
  })

  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = ?").run('fictional-school')
  const after = await request(app, 'GET', base + '/workspace', { Cookie: cookie })
  assert.deepEqual(after.body.schools, [])
  assert.deepEqual(after.body.session.grants, [])
})

test('workspace returns no district or school context for guests, expired sessions and forced password changes', async t => {
  const { app, advance } = setup(t, { mustChangePassword: true })
  const noCookie = await request(app, 'GET', base + '/workspace')
  assert.equal(noCookie.status, 401)
  assert.deepEqual(noCookie.body, { error: 'invalid_session' })
  const login = await request(app, 'POST', base + '/login', jsonHeaders, loginBody)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const restricted = await request(app, 'GET', base + '/workspace', { Cookie: cookie })
  assert.equal(restricted.status, 403)
  assert.deepEqual(restricted.body, { error: 'password_change_required' })
  advance(ttlMs)
  assert.equal((await request(app, 'GET', base + '/workspace', { Cookie: cookie })).status, 401)
})

test('the optional portal serves the entry and hashed assets without treating API misses as pages', async t => {
  const { db } = setup(t)
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: ttlMs, webDirectory: 'dist/web' })
  const page = await request(app, 'GET', '/')
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.match(page.body, /<html lang="zh-CN">/)
  assert.match(page.body, /<title>老九办公云平台<\/title>/)
  const assetPath = page.body.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(assetPath)
  const asset = await request(app, 'GET', assetPath)
  assert.equal(asset.status, 200)
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/)
  assert.equal((await request(app, 'GET', '/api/platform/missing')).status, 404)
})

test('the portal reopens a fictional WAL database with the same workspace and persistent session revocation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'portal-reopen-'))
  const filename = join(root, 'platform.db')
  const initial = setup(t, {}, filename)
  const options = { trustedOrigin: origin, sessionTtlMs: ttlMs, now: () => initialTime + 5000, webDirectory: 'dist/web' }
  t.after(() => {
    if (initial.db.open) initial.db.close()
    for (const file of readdirSync(root)) rmSync(join(root, file))
    rmdirSync(root)
  })
  assert.equal(initial.db.pragma('journal_mode', { simple: true }), 'wal')
  const login = await request(initial.app, 'POST', base + '/login', jsonHeaders, loginBody)
  assert.equal(login.status, 200)
  const cookie = sessionCookie(login.headers.get('set-cookie'))
  const before = await request(initial.app, 'GET', base + '/workspace', { Cookie: cookie })
  assert.equal(before.status, 200)
  initial.db.close()

  const resumed = openPlatformDatabase(filename, 2)
  try {
    const app = createPlatformApp({ db: resumed, ...options })
    const workspace = await request(app, 'GET', base + '/workspace', { Cookie: cookie })
    assert.equal(workspace.status, 200)
    assert.deepEqual(workspace.body, before.body)
    assert.equal((await request(app, 'GET', '/')).status, 200)
    assert.equal((await request(app, 'POST', base + '/logout', { Origin: origin, Cookie: cookie })).status, 204)
    assert.equal(resumed.pragma('quick_check', { simple: true }), 'ok')
  } finally {
    resumed.close()
  }

  const verified = openPlatformDatabase(filename, 2)
  try {
    const app = createPlatformApp({ db: verified, ...options })
    assert.equal((await request(app, 'GET', base + '/workspace', { Cookie: cookie })).status, 401)
    assert.equal((await request(app, 'POST', base + '/login', jsonHeaders, loginBody)).status, 200)
  } finally {
    verified.close()
  }
})

test('P2-5 & P2-6: login endpoint rate-limits repeated attempts and malformed JSON returns bounded JSON without stack trace', async t => {
  const { app } = setup(t)
  // Malformed JSON returns 400 JSON without HTML stack trace
  const badJson = await request(app, 'POST', base + '/login', jsonHeaders, '{broken')
  assert.equal(badJson.status, 400)
  assert.equal(typeof badJson.body, 'object')
  assert.equal(JSON.stringify(badJson.body).includes('SyntaxError'), false)
  assert.equal(JSON.stringify(badJson.body).includes('node_modules'), false)

  // Rate limit triggers 429 after 10 attempts for the same username from one IP
  let lastStatus = 0
  for (let i = 0; i < 12; i += 1) {
    const attempt = await request(app, 'POST', base + '/login', { ...jsonHeaders, 'X-Forwarded-For': '198.51.100.12' }, JSON.stringify({ username: 'rate-limit-user', password: 'wrong-password-12345' }))
    lastStatus = attempt.status
    if (lastStatus === 429) break
  }
  assert.equal(lastStatus, 429)
})

test('P3-8: pruneAuthSessions removes expired and old revoked sessions while keeping active and recently-revoked ones', async t => {
  const { pruneAuthSessions, revokeSession, startSession } = await import('../src/server/auth/sessions.js')
  const { db } = setup(t)
  const day = 86_400_000
  const sExpired = await startSession(db, 'fictional-user', password, initialTime, 10_000)
  const sOldRevoked = await startSession(db, 'fictional-user', password, initialTime, 30 * day)
  const sRecentRevoked = await startSession(db, 'fictional-user', password, initialTime, 30 * day)
  const sActive = await startSession(db, 'fictional-user', password, initialTime, 30 * day)
  assert.ok(sExpired && sOldRevoked && sRecentRevoked && sActive)
  assert.equal(revokeSession(db, sOldRevoked.token, initialTime + 1000), true)
  assert.equal(revokeSession(db, sRecentRevoked.token, initialTime + 9 * day), true)

  const removed = pruneAuthSessions(db, initialTime + 10 * day, 7 * day)
  assert.equal(removed, 2, 'expired + >7d-old revoked sessions pruned')
  assert.equal(db.prepare<[], number>('SELECT count(*) FROM auth_sessions').pluck().get(), 2, 'active + recently-revoked sessions preserved')
})
