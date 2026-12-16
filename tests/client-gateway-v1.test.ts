import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { createLookups } from '../src/server/admin/lookups.js'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { createClientGateway } from '../src/server/client/gateway.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { createClientGate, sendClientOk } from '../src/server/http/client-gate.js'
import { licenseGraceMs } from '../src/server/licensing/claims.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createProfileRecords } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://client-gateway-fixture.invalid'
const regionUid = 'cg-fixture'
const day = 86_400_000
const baseTime = Date.parse('2026-12-15T08:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

async function setup(t: TestContext, options?: { licenseEnforcement?: boolean; minClientVersions?: Partial<Record<'payroll' | 'canteen' | 'fund', string>> }) {
  let currentTime = baseTime
  const now = () => currentTime
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())

  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构一中', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880101' }] })
  registerSchool(db, { uid: 's2', name: '虚构二中', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '880102' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')

  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'u', id: 'admin1' },
        loginName: 'admin1', displayName: '一中管理员', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_admin' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'hr1' },
        loginName: 'hr1', displayName: '一中人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'disabled1' },
        loginName: 'disabled1', displayName: '停用账号', passwordHash, disabled: true, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'mustchange1' },
        loginName: 'mustchange1', displayName: '待改密账号', passwordHash, disabled: false, mustChangePassword: true,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'hr2' },
        loginName: 'hr2', displayName: '二中人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('2'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'fin1' },
        loginName: 'fin1', displayName: '一中财务', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const app = createPlatformApp({
    db,
    trustedOrigin: origin,
    sessionTtlMs: day,
    now,
    hr: true,
    identityKeys: keys,
    licenseEnforcement: options?.licenseEnforcement ?? false,
    clientMinVersions: options?.minClientVersions,
  })

  const webHeadersFor = async (loginName: string) => {
    const s = await startSession(db, loginName, password, now(), day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token, Origin: origin, 'Content-Type': 'application/json' }
  }

  return {
    db, app, password, now, keys,
    setNow: (ts: number) => { currentTime = ts },
    adminHeaders: await webHeadersFor('admin1'),
    hrHeaders: await webHeadersFor('hr1'),
  }
}

function clientHeaders(token: string, instanceUid: string, overrides?: Record<string, string>) {
  return {
    Authorization: 'Bearer ' + token,
    'X-Protocol-Version': '1',
    'X-Client-App': 'payroll',
    'X-Client-Version': '1.2.0',
    'X-Client-Instance': instanceUid,
    'Content-Type': 'application/json',
    ...overrides,
  }
}

test('client gateway v1: school_admin manages instances, plaintext token never stored, rotate & revoke enforce immediately', async t => {
  const { db, app, adminHeaders, hrHeaders } = await setup(t)

  // Non-admin cannot access client instance endpoints.
  const denied = await request(app, 'GET', '/api/schools/s1/accounts/client-instances', hrHeaders)
  assert.equal(denied.status, 403)

  // School accounts overview flags clientInstancesEnabled.
  const overview = await request(app, 'GET', '/api/schools/s1/accounts', adminHeaders)
  assert.equal(overview.status, 200)
  assert.equal((overview.body as { clientInstancesEnabled: boolean }).clientInstancesEnabled, true)

  // Issue a new desktop client instance.
  const issued = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'payroll', label: '财务室1号电脑' }),
  )
  assert.equal(issued.status, 200)
  const { instance, token } = issued.body as { instance: { instanceUid: string; status: string }; token: string }
  assert.ok(instance.instanceUid.startsWith('ci-'))
  assert.ok(token.startsWith('ptk_'))

  // Plaintext token must NEVER exist in auth_client_tokens or audit_admin_events.
  const rawTokenHits = db.prepare('SELECT count(*) FROM auth_client_tokens WHERE token_hash = ?').pluck().get(token)
  assert.equal(rawTokenHits, 0)
  const auditHits = db.prepare("SELECT count(*) FROM audit_admin_events WHERE detail_json LIKE '%' || ? || '%'").pluck().get(token)
  assert.equal(auditHits, 0)
  const auditActions = db.prepare("SELECT action FROM audit_admin_events WHERE target_uid = 's1'").pluck().all()
  assert.ok(auditActions.includes('client_instance_issued'))

  // Bootstrap succeeds with the issued Tier A token and records lastSeenAt + lastClientVersion.
  const boot1 = await request(app, 'GET', '/api/client/v1/bootstrap', clientHeaders(token, instance.instanceUid))
  assert.equal(boot1.status, 200)
  const boot1Body = boot1.body as { ok: boolean; protocolVersion: number; readOnly: boolean; data: { tier: string; school: { financeCode: string } } }
  assert.equal(boot1Body.ok, true)
  assert.equal(boot1Body.protocolVersion, 1)
  assert.equal(boot1Body.readOnly, false)
  assert.equal(boot1Body.data.tier, 'instance')
  assert.equal(boot1Body.data.school.financeCode, '880101')

  const listed = await request(app, 'GET', '/api/schools/s1/accounts/client-instances', adminHeaders)
  const firstRow = (listed.body as { instances: { lastSeenAt: number | null; lastClientVersion: string | null }[] }).instances[0]!
  assert.equal(firstRow.lastSeenAt, baseTime)
  assert.equal(firstRow.lastClientVersion, '1.2.0')

  // Rotate token: old token immediately rejected, new token works.
  const rotated = await request(app, 'POST', `/api/schools/s1/accounts/client-instances/${instance.instanceUid}/rotate-token`, adminHeaders)
  assert.equal(rotated.status, 200)
  const newToken = (rotated.body as { token: string }).token
  assert.notEqual(newToken, token)

  const oldBoot = await request(app, 'GET', '/api/client/v1/bootstrap', clientHeaders(token, instance.instanceUid))
  assert.equal(oldBoot.status, 401)
  assert.equal((oldBoot.body as { error: { code: string } }).error.code, 'token_revoked')

  const newBoot = await request(app, 'GET', '/api/client/v1/bootstrap', clientHeaders(newToken, instance.instanceUid))
  assert.equal(newBoot.status, 200)

  // Revoke instance: new token immediately rejected with instance_revoked.
  const revoked = await request(app, 'POST', `/api/schools/s1/accounts/client-instances/${instance.instanceUid}/revoke`, adminHeaders)
  assert.equal(revoked.status, 200)
  assert.equal((revoked.body as { instance: { status: string } }).instance.status, 'revoked')

  const afterRevoke = await request(app, 'GET', '/api/client/v1/bootstrap', clientHeaders(newToken, instance.instanceUid))
  assert.equal(afterRevoke.status, 401)
  assert.equal((afterRevoke.body as { error: { code: string } }).error.code, 'instance_revoked')
})

test('client gateway v1: protocol headers, 426 min version, instance mismatch, and Tier B login/logout lifecycle', async t => {
  const { db, app, password, adminHeaders } = await setup(t, {
    minClientVersions: { payroll: '1.5.0' },
  })

  const issued = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'payroll', label: '人事办电脑' }),
  )
  const { instance, token: instToken } = issued.body as { instance: { instanceUid: string }; token: string }

  // Wrong protocol version -> 400.
  const badProto = await request(
    app,
    'GET',
    '/api/client/v1/bootstrap',
    clientHeaders(instToken, instance.instanceUid, { 'X-Protocol-Version': '2', 'X-Client-Version': '1.5.0' }),
  )
  assert.equal(badProto.status, 400)
  assert.equal((badProto.body as { error: { code: string } }).error.code, 'protocol_version_unsupported')

  // Version below minClientVersions -> 426 client_upgrade_required.
  const tooOld = await request(
    app,
    'GET',
    '/api/client/v1/bootstrap',
    clientHeaders(instToken, instance.instanceUid, { 'X-Client-Version': '1.4.9' }),
  )
  assert.equal(tooOld.status, 426)
  const tooOldErr = (tooOld.body as { error: { code: string; details: { minVersion: string } } }).error
  assert.equal(tooOldErr.code, 'client_upgrade_required')
  assert.equal(tooOldErr.details.minVersion, '1.5.0')

  // Mismatched instance header or app code -> 403 instance_mismatch.
  const wrongInst = await request(
    app,
    'GET',
    '/api/client/v1/bootstrap',
    clientHeaders(instToken, 'ci-other', { 'X-Client-Version': '1.5.0' }),
  )
  assert.equal(wrongInst.status, 403)
  assert.equal((wrongInst.body as { error: { code: string } }).error.code, 'instance_mismatch')

  const wrongApp = await request(
    app,
    'GET',
    '/api/client/v1/bootstrap',
    clientHeaders(instToken, instance.instanceUid, { 'X-Client-App': 'canteen', 'X-Client-Version': '1.5.0' }),
  )
  assert.equal(wrongApp.status, 403)
  assert.equal((wrongApp.body as { error: { code: string } }).error.code, 'instance_mismatch')

  // Tier B login validations: wrong password, disabled account, must-change-password account, other school account.
  const vHeaders = clientHeaders(instToken, instance.instanceUid, { 'X-Client-Version': '1.5.0' })
  const badPass = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'hr1', password: 'wrong-password' }))
  assert.equal(badPass.status, 401)
  assert.equal((badPass.body as { error: { code: string } }).error.code, 'invalid_credentials')

  const disabledLogin = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'disabled1', password }))
  assert.equal(disabledLogin.status, 401)

  const mustChangeLogin = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'mustchange1', password }))
  assert.equal(mustChangeLogin.status, 403)
  assert.equal((mustChangeLogin.body as { error: { code: string } }).error.code, 'password_change_required')

  const otherSchoolLogin = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'hr2', password }))
  assert.equal(otherSchoolLogin.status, 403)
  assert.equal((otherSchoolLogin.body as { error: { code: string } }).error.code, 'role_not_allowed')

  // Valid Tier B user login succeeds.
  const loginOk = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'hr1', password }))
  assert.equal(loginOk.status, 200)
  const loginData = (loginOk.body as { data: { token: string; account: { loginName: string; roles: string[] } } }).data
  assert.ok(loginData.token.startsWith('ptk_'))
  assert.equal(loginData.account.loginName, 'hr1')
  assert.deepEqual(loginData.account.roles, ['school_hr'])

  // Tier B token works on /bootstrap and reports tier === 'user'.
  const userHeaders = clientHeaders(loginData.token, instance.instanceUid, { 'X-Client-Version': '1.5.0' })
  const userBoot = await request(app, 'GET', '/api/client/v1/bootstrap', userHeaders)
  assert.equal(userBoot.status, 200)
  assert.equal((userBoot.body as { data: { tier: string; account: { loginName: string } } }).data.tier, 'user')
  assert.equal((userBoot.body as { data: { account: { loginName: string } } }).data.account.loginName, 'hr1')

  // Tier B token cannot call /auth/login (requires Tier A instance token).
  const loginWithUserToken = await request(app, 'POST', '/api/client/v1/auth/login', userHeaders, JSON.stringify({ loginName: 'hr1', password }))
  assert.equal(loginWithUserToken.status, 403)
  assert.equal((loginWithUserToken.body as { error: { code: string } }).error.code, 'tier_not_allowed')

  // Logout revokes the Tier B user token immediately, while Tier A instance token still works.
  const logout = await request(app, 'POST', '/api/client/v1/auth/logout', userHeaders)
  assert.equal(logout.status, 200)
  assert.equal((logout.body as { data: { revoked: boolean } }).data.revoked, true)

  const afterLogout = await request(app, 'GET', '/api/client/v1/bootstrap', userHeaders)
  assert.equal(afterLogout.status, 401)
  assert.equal((afterLogout.body as { error: { code: string } }).error.code, 'token_revoked')

  // Login again, then bump credential_version (simulating password change/reset) -> Tier B token immediately invalidated.
  const login2 = await request(app, 'POST', '/api/client/v1/auth/login', vHeaders, JSON.stringify({ loginName: 'hr1', password }))
  const userToken2 = (login2.body as { data: { token: string } }).data.token
  db.prepare("UPDATE auth_accounts SET credential_version = credential_version + 1 WHERE login_name = 'hr1'").run()
  const afterPwdChange = await request(
    app,
    'GET',
    '/api/client/v1/bootstrap',
    clientHeaders(userToken2, instance.instanceUid, { 'X-Client-Version': '1.5.0' }),
  )
  assert.equal(afterPwdChange.status, 401)
  assert.equal((afterPwdChange.body as { error: { code: string } }).error.code, 'token_revoked')
})

test('client gateway v1: /standards serves only reference tables with asOf version resolution', async t => {
  const { db, app, adminHeaders } = await setup(t)
  const lookups = createLookups(db, () => baseTime)
  lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2024-07-01',
    effectiveTo: '2026-06-30',
    policyDoc: '旧标准',
    rows: [{ '金额': '2500', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }],
  }, '测试管理员')
  lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2026-07-01',
    policyDoc: '新标准',
    rows: [{ '金额': '3200', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }],
  }, '测试管理员')

  const issued = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'payroll', label: '标准同步端' }),
  )
  const { instance, token } = issued.body as { instance: { instanceUid: string }; token: string }
  const headers = clientHeaders(token, instance.instanceUid)

  const list = await request(app, 'GET', '/api/client/v1/standards', headers)
  assert.equal(list.status, 200)
  const tables = (list.body as { data: { tables: { tableUid: string; versionCount: number }[] } }).data.tables
  assert.ok(tables.some(item => item.tableUid === 'ref-post-wage' && item.versionCount === 2))
  const anyValueMap = lookups.tables().find(item => item.kind === 'value_map')
  assert.ok(anyValueMap)
  assert.equal(tables.some(item => item.tableUid === anyValueMap.tableUid), false)

  const oldStd = await request(app, 'GET', '/api/client/v1/standards/ref-post-wage?asOf=2025-10', headers)
  assert.equal(oldStd.status, 200)
  assert.equal((oldStd.body as { data: { rows: Record<string, string>[] } }).data.rows[0]?.['金额'], '2500')

  const newStd = await request(app, 'GET', '/api/client/v1/standards/ref-post-wage?asOf=2026-08', headers)
  assert.equal(newStd.status, 200)
  assert.equal((newStd.body as { data: { rows: Record<string, string>[] } }).data.rows[0]?.['金额'], '3200')

  const allVersions = await request(app, 'GET', '/api/client/v1/standards/ref-post-wage?allVersions=1', headers)
  assert.equal(allVersions.status, 200)
  assert.equal((allVersions.body as { data: { versions: unknown[] } }).data.versions.length, 2)

  const badAsOf = await request(app, 'GET', '/api/client/v1/standards/ref-post-wage?asOf=not-a-date', headers)
  assert.equal(badAsOf.status, 400)
  assert.equal((badAsOf.body as { error: { code: string } }).error.code, 'invalid_as_of')

  const notFound = await request(app, 'GET', `/api/client/v1/standards/${anyValueMap.tableUid}`, headers)
  assert.equal(notFound.status, 404)
  assert.equal((notFound.body as { error: { code: string } }).error.code, 'standard_not_found')
})

test('client gateway v1: license enforcement, expired readOnly downgrade, and X-Idempotency-Key replay/conflict', async t => {
  const { db, app, adminHeaders, now, setNow } = await setup(t, { licenseEnforcement: true })

  // Mount a small test write route using createClientGate with write: true + requireIdempotency: true.
  let writeExecutions = 0
  const gate = createClientGate({ db, now, licenseEnforcement: true })
  const writeApp = express()
  writeApp.post(
    '/api/client/v1/test-write',
    express.json({ limit: '16kb' }),
    gate.requireClient({ tier: 'instance', write: true, requireIdempotency: true }),
    (req, res) => {
      writeExecutions += 1
      sendClientOk(res, { count: writeExecutions, echoed: (req.body as { value?: string })?.value ?? null }, now, 201)
    },
  )

  const issued = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'payroll', label: '授权测试端' }),
  )
  const { instance, token } = issued.body as { instance: { instanceUid: string }; token: string }
  const headers = clientHeaders(token, instance.instanceUid)

  // With only 'invoice' licensed, narrowed payroll client (requires 'hr') must get 403 module_inactive.
  db.prepare(`INSERT INTO license_claims (claim_uid, global_school_id, sequence, key_id, payload_json, signature, applied_at)
    VALUES ('claim-1', 'gs-1', 1, 'k1', '{}', 'sig', ?)`).run(baseTime - 10 * day)
  db.prepare(`INSERT INTO school_modules (school_uid, module, valid_from, valid_until, claim_uid)
    VALUES ('s1', 'invoice', ?, ?, 'claim-1')`).run(baseTime - 10 * day, baseTime + 10 * day)

  const noHr = await request(app, 'GET', '/api/client/v1/bootstrap', headers)
  assert.equal(noHr.status, 403)
  assert.equal((noHr.body as { error: { code: string } }).error.code, 'module_inactive')

  // Grant active 'hr' module -> bootstrap succeeds with readOnly: false.
  db.prepare(`INSERT INTO school_modules (school_uid, module, valid_from, valid_until, claim_uid)
    VALUES ('s1', 'hr', ?, ?, 'claim-1')`).run(baseTime - 10 * day, baseTime + 5 * day)

  const activeBoot = await request(app, 'GET', '/api/client/v1/bootstrap', headers)
  assert.equal(activeBoot.status, 200)
  assert.equal((activeBoot.body as { readOnly: boolean }).readOnly, false)

  // Idempotency checks on write route while active:
  const missingKey = await request(writeApp, 'POST', '/api/client/v1/test-write', headers, JSON.stringify({ value: 'alpha' }))
  assert.equal(missingKey.status, 400)
  assert.equal((missingKey.body as { error: { code: string } }).error.code, 'missing_idempotency_key')

  const firstWrite = await request(
    writeApp,
    'POST',
    '/api/client/v1/test-write',
    { ...headers, 'X-Idempotency-Key': 'idem-key-001' },
    JSON.stringify({ value: 'alpha' }),
  )
  assert.equal(firstWrite.status, 201)
  assert.equal((firstWrite.body as { data: { count: number } }).data.count, 1)
  assert.equal(writeExecutions, 1)

  // Replay with identical key and payload -> returns exact first response without re-running handler.
  const replay = await request(
    writeApp,
    'POST',
    '/api/client/v1/test-write',
    { ...headers, 'X-Idempotency-Key': 'idem-key-001' },
    JSON.stringify({ value: 'alpha' }),
  )
  assert.equal(replay.status, 201)
  assert.equal(replay.headers.get('x-idempotency-replayed'), '1')
  assert.equal((replay.body as { data: { count: number } }).data.count, 1)
  assert.equal(writeExecutions, 1)

  // Same key with different payload -> 409 idempotency_mismatch.
  const conflict = await request(
    writeApp,
    'POST',
    '/api/client/v1/test-write',
    { ...headers, 'X-Idempotency-Key': 'idem-key-001' },
    JSON.stringify({ value: 'beta' }),
  )
  assert.equal(conflict.status, 409)
  assert.equal((conflict.body as { error: { code: string } }).error.code, 'idempotency_mismatch')
  assert.equal(writeExecutions, 1)

  // Advance clock past valid_until + 30-day grace -> readOnly downgrade!
  setNow(baseTime + 5 * day + licenseGraceMs + 1000)

  const expiredBoot = await request(app, 'GET', '/api/client/v1/bootstrap', headers)
  assert.equal(expiredBoot.status, 200)
  assert.equal((expiredBoot.body as { readOnly: boolean }).readOnly, true)

  const expiredStd = await request(app, 'GET', '/api/client/v1/standards', headers)
  assert.equal(expiredStd.status, 200)
  assert.equal((expiredStd.body as { readOnly: boolean }).readOnly, true)

  const expiredWrite = await request(
    writeApp,
    'POST',
    '/api/client/v1/test-write',
    { ...headers, 'X-Idempotency-Key': 'idem-key-002' },
    JSON.stringify({ value: 'gamma' }),
  )
  assert.equal(expiredWrite.status, 403)
  assert.equal((expiredWrite.body as { error: { code: string } }).error.code, 'module_expired')
  assert.equal(writeExecutions, 1)

  // Ensure gateway helper directly rejects cross-school rotation/revocation attempts.
  const gw = createClientGateway(db, now)
  const adminUid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'admin1'").pluck().get() as string
  assert.throws(
    () => gw.revokeInstance('s2', instance.instanceUid, { accountUid: adminUid, name: '一中管理员' }),
    /未找到该客户端实例/,
  )
})

test('client gateway v1 Template B: HR roster, monotonic seq changes, identity masking, and idempotent event acks', async t => {
  const { db, app, password, keys, adminHeaders } = await setup(t)
  // Synthetic valid 18-digit GB 11643-1999 test ID numbers only.
  const idOne = '110101198501010017'
  const idTwo = '110101199002020020'
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'p1' }, schoolSource: schoolSrc('1'), name: '虚构老师甲', identity: idOne },
      { source: { system: 'fixture', table: 'p', id: 'p2' }, schoolSource: schoolSrc('2'), name: '虚构老师乙', identity: idTwo },
    ],
  }, keys, baseTime, 'fixture')

  const person1 = db.prepare("SELECT person_uid FROM people_persons WHERE name = '虚构老师甲'").pluck().get() as string
  const person2 = db.prepare("SELECT person_uid FROM people_persons WHERE name = '虚构老师乙'").pluck().get() as string
  const hr1Uid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr1'").pluck().get() as string
  const hr2Uid = db.prepare("SELECT account_uid FROM auth_accounts WHERE login_name = 'hr2'").pluck().get() as string

  const records = createProfileRecords(db, { keys })
  // Create basic (seq 1), employment (seq 2), update employment (seq 3), void employment (seq 4), plus school s2 record (seq 5).
  records.write('s1', { accountUid: hr1Uid, name: '一中人事' }, {
    personUid: person1, baseRevision: 0,
    kind: 'basic', status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null,
    values: { 姓名: '虚构老师甲', 性别: '男', 出生日期: '1985-01-01', 身份证号码: idOne },
    basis: '建档',
  }, 'req-1', baseTime)

  const emp = records.write('s1', { accountUid: hr1Uid, name: '一中人事' }, {
    personUid: person1, baseRevision: 0,
    kind: 'employment', status: 'confirmed', datePrecision: 'day', validFrom: '2024-09-01', validTo: null,
    values: { 人员状态: '在职', 编制单位: '虚构一中', 实际工作单位: '虚构一中', 是否在岗: '是', 岗位类别: '教学岗' },
    basis: '入职登记',
  }, 'req-2', baseTime + 1000)

  records.write('s1', { accountUid: hr1Uid, name: '一中人事' }, {
    personUid: person1, recordUid: emp.recordUid, baseRevision: emp.revision,
    kind: 'employment', status: 'confirmed', datePrecision: 'day', validFrom: '2024-09-01', validTo: null,
    values: { 人员状态: '在职', 编制单位: '虚构一中', 实际工作单位: '虚构一中', 是否在岗: '是', 岗位类别: '行政岗' },
    basis: '岗位调整',
  }, 'req-3', baseTime + 2000)

  records.write('s1', { accountUid: hr1Uid, name: '一中人事' }, {
    personUid: person1, recordUid: emp.recordUid, baseRevision: emp.revision + 1,
    kind: 'employment', status: 'voided', datePrecision: 'day', validFrom: '2024-09-01', validTo: null,
    values: { 人员状态: '在职', 编制单位: '虚构一中', 实际工作单位: '虚构一中', 是否在岗: '是', 岗位类别: '行政岗' },
    basis: '作废重录',
  }, 'req-4', baseTime + 3000)

  records.write('s2', { accountUid: hr2Uid, name: '二中人事' }, {
    personUid: person2, baseRevision: 0,
    kind: 'basic', status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null,
    values: { 姓名: '虚构老师乙', 身份证号码: idTwo },
    basis: '二中建档',
  }, 'req-5', baseTime + 4000)

  const issuedPayroll = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'payroll', label: '工资档案同步机' }),
  )
  const { instance: pInst, token: pToken } = issuedPayroll.body as { instance: { instanceUid: string }; token: string }
  const instHeaders = clientHeaders(pToken, pInst.instanceUid)

  // Issue a canteen instance to verify app_not_allowed on HR endpoints.
  const issuedCanteen = await request(
    app,
    'POST',
    '/api/schools/s1/accounts/client-instances',
    adminHeaders,
    JSON.stringify({ appCode: 'canteen', label: '食堂端' }),
  )
  const { instance: cInst, token: cToken } = issuedCanteen.body as { instance: { instanceUid: string }; token: string }
  const canteenDenied = await request(
    app,
    'GET',
    '/api/client/v1/schools/s1/hr/roster',
    clientHeaders(cToken, cInst.instanceUid, { 'X-Client-App': 'canteen' }),
  )
  assert.equal(canteenDenied.status, 403)
  assert.equal((canteenDenied.body as { error: { code: string } }).error.code, 'app_not_allowed')

  // Cross-school access is blocked with 403 school_mismatch.
  const crossSchool = await request(app, 'GET', '/api/client/v1/schools/s2/hr/roster', instHeaders)
  assert.equal(crossSchool.status, 403)
  assert.equal((crossSchool.body as { error: { code: string } }).error.code, 'school_mismatch')

  // Tier A roster returns masked identity only, and blocks ?includeIdentity=1.
  const rosterTierA = await request(app, 'GET', '/api/client/v1/schools/s1/hr/roster', instHeaders)
  assert.equal(rosterTierA.status, 200)
  const rosterItems = (rosterTierA.body as { data: { total: number; items: Record<string, unknown>[] } }).data.items
  assert.equal(rosterItems.length, 1)
  assert.equal(rosterItems[0]?.personUid, person1)
  assert.equal(rosterItems[0]?.identityMasked, '110***********0017')
  assert.equal('identity' in rosterItems[0]!, false)

  const tierAPlainDenied = await request(app, 'GET', '/api/client/v1/schools/s1/hr/roster?includeIdentity=1', instHeaders)
  assert.equal(tierAPlainDenied.status, 403)

  // Tier B school_finance cannot request plaintext identity, while Tier B school_hr can.
  const finLogin = await request(app, 'POST', '/api/client/v1/auth/login', instHeaders, JSON.stringify({ loginName: 'fin1', password }))
  const finHeaders = clientHeaders((finLogin.body as { data: { token: string } }).data.token, pInst.instanceUid)
  const finPlainDenied = await request(app, 'GET', '/api/client/v1/schools/s1/hr/roster?includeIdentity=1', finHeaders)
  assert.equal(finPlainDenied.status, 403)

  const hrLogin = await request(app, 'POST', '/api/client/v1/auth/login', instHeaders, JSON.stringify({ loginName: 'hr1', password }))
  const hrClientHeaders = clientHeaders((hrLogin.body as { data: { token: string } }).data.token, pInst.instanceUid)
  const hrPlainOk = await request(app, 'GET', '/api/client/v1/schools/s1/hr/roster?includeIdentity=1', hrClientHeaders)
  assert.equal(hrPlainOk.status, 200)
  assert.equal((hrPlainOk.body as { data: { items: { identity: string }[] } }).data.items[0]?.identity, idOne)

  // Monotonic seq cursor pagination over s1's 4 events (excluding s2's event).
  const page1 = await request(app, 'GET', '/api/client/v1/schools/s1/hr/changes?sinceSeq=0&limit=2', instHeaders)
  assert.equal(page1.status, 200)
  const p1 = (page1.body as {
    data: { sinceSeq: number; nextSeq: number; hasMore: boolean; items: { seq: number; eventUid: string; eventType: string; version: number; payload: { values?: Record<string, unknown> } }[] }
  }).data
  assert.equal(p1.items.length, 2)
  assert.equal(p1.hasMore, true)
  assert.equal(p1.items[0]!.eventType, 'created')
  assert.equal(p1.items[0]!.payload.values?.['身份证号码'], '110***********0017')
  assert.equal(p1.items[1]!.eventType, 'created')
  assert.ok(p1.items[1]!.seq > p1.items[0]!.seq)

  const page2 = await request(app, 'GET', `/api/client/v1/schools/s1/hr/changes?sinceSeq=${p1.nextSeq}&limit=10`, hrClientHeaders)
  assert.equal(page2.status, 200)
  const p2 = (page2.body as {
    data: { hasMore: boolean; items: { seq: number; eventUid: string; eventType: string; version: number }[] }
  }).data
  assert.equal(p2.hasMore, false)
  assert.equal(p2.items.length, 2)
  assert.equal(p2.items[0]!.eventType, 'updated')
  assert.equal(p2.items[1]!.eventType, 'revoked')

  const targetEvent = p2.items[1]!

  // Event ack: Tier A denied, missing idempotency key denied, ID in note denied, wrong version 409, valid Tier B finance succeeds.
  const ackTierA = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...instHeaders, 'X-Idempotency-Key': 'ack-001' },
    JSON.stringify({ status: 'handled' }),
  )
  assert.equal(ackTierA.status, 401)

  const ackIdInNote = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...finHeaders, 'X-Idempotency-Key': 'ack-bad-note' },
    JSON.stringify({ status: 'handled', note: `已核对 ${idOne}` }),
  )
  assert.equal(ackIdInNote.status, 400)

  const ackBadVersion = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...finHeaders, 'X-Idempotency-Key': 'ack-bad-ver' },
    JSON.stringify({ status: 'handled', eventVersion: 99 }),
  )
  assert.equal(ackBadVersion.status, 409)

  const ackOk = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...finHeaders, 'X-Idempotency-Key': 'ack-001' },
    JSON.stringify({ status: 'needs_review', eventVersion: targetEvent.version, note: '已建复核待办', localRefNo: 'ARC-2026-01' }),
  )
  assert.equal(ackOk.status, 201)
  const ackUid = (ackOk.body as { data: { ack: { ackUid: string } } }).data.ack.ackUid
  assert.ok(ackUid.startsWith('cack-'))

  // Idempotent replay with identical key & payload returns exact same ackUid without creating a duplicate row.
  const ackReplay = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...finHeaders, 'X-Idempotency-Key': 'ack-001' },
    JSON.stringify({ status: 'needs_review', eventVersion: targetEvent.version, note: '已建复核待办', localRefNo: 'ARC-2026-01' }),
  )
  assert.equal(ackReplay.status, 201)
  assert.equal(ackReplay.headers.get('x-idempotency-replayed'), '1')
  assert.equal((ackReplay.body as { data: { ack: { ackUid: string } } }).data.ack.ackUid, ackUid)
  const ackCount = db.prepare('SELECT count(*) FROM hr_client_event_acks WHERE event_uid = ?').pluck().get(targetEvent.eventUid)
  assert.equal(ackCount, 1)

  // Same key with different payload -> 409 idempotency_mismatch.
  const ackConflict = await request(
    app,
    'POST',
    `/api/client/v1/schools/s1/hr/events/${targetEvent.eventUid}/ack`,
    { ...finHeaders, 'X-Idempotency-Key': 'ack-001' },
    JSON.stringify({ status: 'handled', eventVersion: targetEvent.version }),
  )
  assert.equal(ackConflict.status, 409)
  assert.equal((ackConflict.body as { error: { code: string } }).error.code, 'idempotency_mismatch')

  // Subsequent changes query attaches latestAck cleanly.
  const afterAck = await request(app, 'GET', `/api/client/v1/schools/s1/hr/changes?sinceSeq=${p1.nextSeq}&limit=10`, finHeaders)
  const ackedItem = (afterAck.body as { data: { items: { latestAck: { ackUid: string; status: string; localRefNo: string } | null }[] } }).data.items[1]!
  assert.equal(ackedItem.latestAck?.ackUid, ackUid)
  assert.equal(ackedItem.latestAck?.status, 'needs_review')
  assert.equal(ackedItem.latestAck?.localRefNo, 'ARC-2026-01')
})
