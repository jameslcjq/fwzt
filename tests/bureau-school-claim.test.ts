import assert from 'node:assert/strict'
import { generateKeyPairSync, pbkdf2Sync, randomBytes, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createBureauSchoolRegistry } from '../src/server/bureau/school-registry.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { applyLicenseClaim, claimSigningText, productModules, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

// D-54: registering a school for bureau reports claims the school a licence claim already opened (by finance code)
// instead of creating a second one, and a newly registered school keeps its finance code so a later claim links to it.
const regionUid = 'claim-registry-fixture'
const now = Date.parse('2026-11-17T00:00:00Z')
const keyPair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const salt = randomBytes(16).toString('hex')
const passwordHash = salt + ':' + pbkdf2Sync(randomBytes(8).toString('hex'), salt, 120_000, 32, 'sha256').toString('hex')

function claim(n: number, name: string, financeCode: string) {
  const payload: ClaimPayload = { v: 1, claimUid: 'claim-' + n, sequence: 1, regionUid, globalSchoolId: 'GS-' + n, school: { name, financeCode },
    modules: productModules.payroll.map(module => ({ module, validFrom: now, validUntil: now + 86_400_000 })),
    admin: { loginName: 'admin-' + n, displayName: '虚构管理员', passwordHash }, issuedAt: now }
  return { keyId: 'k1', payload, signature: sign(null, Buffer.from(claimSigningText(payload)), keyPair.privateKey).toString('base64url') }
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 25)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const count = () => db.prepare<[], number>('SELECT count(*) FROM org_schools').pluck().get()
  const codes = (schoolUid: string) => db.prepare<[string], { scheme: string; value: string }>(
    'SELECT scheme, value FROM org_school_identifiers WHERE school_uid = ? ORDER BY scheme').all(schoolUid).map(row => row.scheme + '=' + row.value)
  return { db, registry: createBureauSchoolRegistry(db, () => now), count, codes }
}

const base = { contactName: null, contactPhone: null, reportMode: 'api' as const }

test('registering by finance code claims the licence-opened school instead of creating a second one', t => {
  const { db, registry, count, codes } = setup(t)
  const opened = applyLicenseClaim(db, claim(1, '虚构申请学校', '200001'), trusted, now)
  assert.equal(count(), 1)
  assert.equal(registry.create({ ...base, schoolCode: 'B-1', schoolName: '名称不同', financeCode: '200001' }, 'tester').ok, false)
  const created = registry.create({ ...base, schoolCode: 'B-1', schoolName: '虚构申请学校', financeCode: '200001' }, 'tester')
  assert.ok(created.ok)
  assert.equal(count(), 1)
  assert.deepEqual(codes(opened.schoolUid), ['bureau_code=B-1', 'finance_code=200001', 'license_school_uid=GS-1'])
  const again = registry.create({ ...base, schoolCode: 'B-2', schoolName: '虚构申请学校', financeCode: '200001' }, 'tester')
  assert.deepEqual(again, { ok: false, failure: 'finance_code_taken' })
  assert.equal(count(), 1)
})

test('a school registered first keeps its finance code, so a later licence claim links to it', t => {
  const { db, registry, count, codes } = setup(t)
  const created = registry.create({ ...base, schoolCode: 'B-3', schoolName: '虚构先登记学校', financeCode: '200003' }, 'tester')
  assert.ok(created.ok)
  const linked = applyLicenseClaim(db, claim(3, '虚构先登记学校', '200003'), trusted, now)
  assert.deepEqual([linked.created, linked.linked, count()], [false, true, 1])
  assert.deepEqual(codes(linked.schoolUid), ['bureau_code=B-3', 'finance_code=200003', 'license_school_uid=GS-3'])
})

test('without a finance code registration behaves as before', t => {
  const { db, registry, count } = setup(t)
  registerSchool(db, { uid: 'listed', name: '虚构名单学校', sources: [], identifiers: [{ scheme: 'finance_code', value: '200004' }] })
  assert.ok(registry.create({ ...base, schoolCode: 'B-4', schoolName: '虚构名单学校' }, 'tester').ok)
  assert.equal(count(), 2)
})
