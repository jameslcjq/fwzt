import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, pbkdf2Sync, sign, type KeyObject } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import {
  activeModules, applyLicenseClaim, claimSigningText, ClaimRejected, isModuleActive, productModules, trustedKeysFrom,
  type ClaimPayload, type ClaimRejection, type SignedClaim,
} from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const regionUid = 'licensing-fixture'
const now = Date.parse('2026-11-17T00:00:00Z')
const day = 86_400_000
const keyPair = generateKeyPairSync('ed25519')
const otherPair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ 'k1': keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })

const initialPassword = randomBytes(12).toString('hex')
const salt = randomBytes(16).toString('hex')
const passwordHash = salt + ':' + pbkdf2Sync(initialPassword, salt, 120_000, 32, 'sha256').toString('hex')

function payload(overrides: Partial<ClaimPayload> = {}): ClaimPayload {
  return { v: 1, claimUid: 'claim-1', sequence: 1, regionUid, globalSchoolId: 'GS-0001', school: { name: '虚构申请学校', financeCode: '100001' },
    modules: productModules.payroll.map(module => ({ module, validFrom: now, validUntil: now + 365 * day })),
    admin: { loginName: 'gs0001-admin', displayName: '虚构管理员', passwordHash }, issuedAt: now, ...overrides }
}

function signed(body: ClaimPayload, key: KeyObject = keyPair.privateKey, keyId = 'k1'): SignedClaim {
  return { keyId, payload: body, signature: sign(null, Buffer.from(claimSigningText(body)), key).toString('base64url') }
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 14)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  return { db, count: (table: string) => db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n }
}

const rejection = (action: () => unknown): ClaimRejection | undefined => {
  try { action() } catch (error) { if (error instanceof ClaimRejected) return error.reason; throw error }
  return undefined
}

test('a valid claim opens an unlisted school with its modules and one administrator who must change the password', async t => {
  const { db, count } = setup(t)
  const result = applyLicenseClaim(db, signed(payload()), trusted, now)
  assert.deepEqual([result.created, result.linked, result.modules, result.adminCreated], [true, false, 5, true])
  assert.deepEqual(activeModules(db, result.schoolUid, now), ['academic', 'hr', 'invoice', 'travel', 'verify'])
  assert.equal(db.prepare<[], { verification: string }>('SELECT verification FROM school_provisioning').get()?.verification, 'unverified')
  const account = db.prepare<[], { must_change_password: number; password_hash: string }>("SELECT must_change_password, password_hash FROM auth_accounts WHERE login_name = 'gs0001-admin'").get()
  assert.equal(account?.must_change_password, 1)
  assert.equal(account?.password_hash, passwordHash)
  assert.equal(db.prepare<[], { role: string }>('SELECT role FROM auth_memberships').get()?.role, 'school_admin')
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM license_claims').all()).includes(initialPassword), false)
  assert.deepEqual(db.prepare<[], { action: string }>('SELECT action FROM license_events ORDER BY event_id').all().map(row => row.action),
    ['school_created', 'module_set', 'module_set', 'module_set', 'module_set', 'module_set', 'admin_created'])
  assert.equal(count('license_claims'), 1)
  const session = await startSession(db, 'gs0001-admin', initialPassword, now, 60_000)
  assert.ok(session)
})

test('a school already listed by the region is linked by finance code and is not marked unverified', t => {
  const { db } = setup(t)
  registerSchool(db, { uid: 'listed', name: '名单中的学校', sources: [], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const result = applyLicenseClaim(db, signed(payload()), trusted, now)
  assert.deepEqual([result.schoolUid, result.created, result.linked], ['listed', false, true])
  assert.equal(db.prepare<[], { name: string }>("SELECT name FROM org_schools WHERE school_uid = 'listed'").get()?.name, '名单中的学校')
  assert.equal(db.prepare<[], { verification: string }>('SELECT verification FROM school_provisioning').get()?.verification, 'verified')
  assert.equal(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM org_schools").get()?.n, 1)
})

test('a later claim extends modules and never creates or resets an administrator', t => {
  const { db, count } = setup(t)
  const first = applyLicenseClaim(db, signed(payload()), trusted, now)
  const other = { loginName: 'attacker-admin', displayName: '冒名者', passwordHash }
  const renewed = applyLicenseClaim(db, signed(payload({ claimUid: 'claim-2', sequence: 2, admin: other,
    modules: [{ module: 'hr', validFrom: now, validUntil: now + 730 * day }] })), trusted, now + day)
  assert.deepEqual([renewed.schoolUid, renewed.adminCreated, renewed.created], [first.schoolUid, false, false])
  assert.equal(count('auth_accounts'), 1)
  assert.equal(db.prepare<[], { valid_until: number }>("SELECT valid_until FROM school_modules WHERE module = 'hr'").get()?.valid_until, now + 730 * day)
  assert.equal(count('school_modules'), 5)
})

test('expiry stops a module without deleting anything and a newer claim restores it', t => {
  const { db, count } = setup(t)
  const { schoolUid } = applyLicenseClaim(db, signed(payload()), trusted, now)
  const expired = now + 366 * day
  assert.deepEqual(activeModules(db, schoolUid, expired), [])
  assert.equal(isModuleActive(db, schoolUid, 'hr', expired), false)
  assert.equal(isModuleActive(db, schoolUid, 'hr', expired, 2 * day), true)
  assert.equal(isModuleActive(db, schoolUid, 'hr', now - 1), false)
  assert.equal(count('school_modules'), 5)
  applyLicenseClaim(db, signed(payload({ claimUid: 'claim-3', sequence: 2, admin: undefined,
    modules: [{ module: 'hr', validFrom: expired, validUntil: expired + 365 * day }] })), trusted, expired)
  assert.deepEqual(activeModules(db, schoolUid, expired + day), ['hr'])
})

test('forged, mis-keyed, wrong-region, replayed, stale and malformed claims are rejected without any change', t => {
  const { db, count } = setup(t)
  const reasons = {
    forged: rejection(() => applyLicenseClaim(db, signed(payload(), otherPair.privateKey), trusted, now)),
    unknownKey: rejection(() => applyLicenseClaim(db, signed(payload(), keyPair.privateKey, 'nope'), trusted, now)),
    tampered: rejection(() => applyLicenseClaim(db, { ...signed(payload()), payload: payload({ school: { name: '被改名' } }) }, trusted, now)),
    wrongRegion: rejection(() => applyLicenseClaim(db, signed(payload({ regionUid: 'other-region' })), trusted, now)),
    future: rejection(() => applyLicenseClaim(db, signed(payload({ issuedAt: now + 3_600_000 })), trusted, now)),
    badModules: rejection(() => applyLicenseClaim(db, signed(payload({ modules: [{ module: 'hr', validFrom: now, validUntil: now }] })), trusted, now)),
    unknownModule: rejection(() => applyLicenseClaim(db, signed(payload({ modules: [{ module: 'x' as never, validFrom: 0, validUntil: 5 }] })), trusted, now)),
    badAdmin: rejection(() => applyLicenseClaim(db, signed(payload({ admin: { loginName: 'a', displayName: 'b', passwordHash: 'plain' } })), trusted, now)),
    garbage: rejection(() => applyLicenseClaim(db, { keyId: 'k1', payload: {} as never, signature: 'x' }, trusted, now)),
  }
  assert.deepEqual(reasons, { forged: 'bad-signature', unknownKey: 'unknown-key', tampered: 'bad-signature', wrongRegion: 'wrong-region', future: 'from-the-future',
    badModules: 'invalid-modules', unknownModule: 'invalid-modules', badAdmin: 'invalid-admin', garbage: 'bad-format' })
  assert.deepEqual([count('license_claims'), count('org_schools'), count('auth_accounts')], [0, 0, 0])
  applyLicenseClaim(db, signed(payload()), trusted, now)
  assert.equal(rejection(() => applyLicenseClaim(db, signed(payload()), trusted, now)), 'duplicate')
  assert.equal(rejection(() => applyLicenseClaim(db, signed(payload({ claimUid: 'older', sequence: 1 })), trusted, now)), 'stale')
  assert.deepEqual([count('license_claims'), count('org_schools')], [1, 1])
})

test('a taken login name rejects the whole claim and rolls everything back', t => {
  const { db, count } = setup(t)
  applyLicenseClaim(db, signed(payload()), trusted, now)
  const second = payload({ claimUid: 'claim-b', globalSchoolId: 'GS-0002', school: { name: '另一所虚构学校' } })
  assert.equal(rejection(() => applyLicenseClaim(db, signed(second), trusted, now)), 'login-name-taken')
  assert.deepEqual([count('org_schools'), count('license_claims'), count('school_modules')], [1, 1, 5])
  assert.throws(() => db.prepare("UPDATE license_claims SET key_id = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM license_events').run(), /immutable/)
})

test('P2-3: claim trims fields, reactivates inactive school, blocks conflicting same-name financeCode, and validates loginName', t => {
  const { db } = setup(t)
  // Inactive school linked by financeCode is restored to active on valid claim
  registerSchool(db, { uid: 'inactive-1', name: '停用恢复学校', sources: [], identifiers: [{ scheme: 'finance_code', value: '200001' }] })
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'inactive-1'").run()
  const res = applyLicenseClaim(db, signed(payload({
    claimUid: 'claim-trim',
    globalSchoolId: ' GS-2001 ',
    school: { name: ' 停用恢复学校 ', financeCode: ' 200001 ' },
    admin: { loginName: ' gs2001-admin ', displayName: ' 虚构校管 ', passwordHash },
  })), trusted, now)
  assert.equal(res.schoolUid, 'inactive-1')
  assert.equal(db.prepare<[], string>("SELECT status FROM org_schools WHERE school_uid = 'inactive-1'").pluck().get(), 'active')
  assert.equal(db.prepare<[], string>("SELECT login_name FROM auth_accounts WHERE login_name = 'gs2001-admin'").pluck().get(), 'gs2001-admin')

  // Same trimmed school name with a conflicting financeCode is rejected with school-conflict instead of creating a duplicate school
  const conflict = rejection(() => applyLicenseClaim(db, signed(payload({
    claimUid: 'claim-conflict',
    globalSchoolId: 'GS-2002',
    school: { name: '停用恢复学校', financeCode: '200099' },
    admin: { loginName: 'gs2002-admin', displayName: '虚构校管二', passwordHash },
  })), trusted, now))
  assert.equal(conflict, 'school-conflict')

  // Invalid loginName (whitespace inside or 1-char) is rejected with invalid-admin
  assert.equal(rejection(() => applyLicenseClaim(db, signed(payload({
    claimUid: 'claim-bad-login-1',
    globalSchoolId: 'GS-2003',
    school: { name: '新学校三', financeCode: '200003' },
    admin: { loginName: 'a', displayName: '短名', passwordHash },
  })), trusted, now)), 'invalid-admin')
  assert.equal(rejection(() => applyLicenseClaim(db, signed(payload({
    claimUid: 'claim-bad-login-2',
    globalSchoolId: 'GS-2004',
    school: { name: '新学校四', financeCode: '200004' },
    admin: { loginName: 'bad login', displayName: '含空格', passwordHash },
  })), trusted, now)), 'invalid-admin')
})
