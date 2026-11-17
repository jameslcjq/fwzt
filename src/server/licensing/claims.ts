import { createPublicKey, randomUUID, verify, type KeyObject } from 'node:crypto'
import { storeImportedAccount, readAccountByLoginName } from '../auth/accounts.js'
import { legacyPasswordAlgorithm } from '../auth/legacy-passwords.js'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'

// Receiving side of "the license service is the master switch". The license service signs an entitlement claim
// (Ed25519); the platform verifies it and opens the school: school record, modules, and a first administrator.
// The claim carries only a HASH of the administrator's initial password, which the license service shows to the
// school. The platform never learns, returns or logs that password, and never creates a second administrator.
export type ModuleName = 'hr' | 'academic' | 'verify' | 'travel' | 'invoice' | 'bureau_report' | 'fund'
export const moduleNames: readonly ModuleName[] = ['hr', 'academic', 'verify', 'travel', 'invoice', 'bureau_report', 'fund']

// What each product entitles. A web-only grant lists its modules explicitly instead.
export const productModules: Record<string, readonly ModuleName[]> = {
  payroll: ['hr', 'academic', 'verify', 'travel', 'invoice'],
  canteen: ['bureau_report'],
  fund: ['fund'],
}

export interface ClaimPayload {
  v: 1
  claimUid: string
  sequence: number
  regionUid: string
  globalSchoolId: string
  school: { name: string; financeCode?: string }
  modules: { module: ModuleName; validFrom: number; validUntil: number }[]
  admin?: { loginName: string; displayName: string; passwordHash: string }
  issuedAt: number
}

export interface SignedClaim { keyId: string; payload: ClaimPayload; signature: string }
export type TrustedKeys = ReadonlyMap<string, KeyObject>

export type ClaimRejection = 'bad-format' | 'unknown-key' | 'bad-signature' | 'wrong-region' | 'from-the-future' | 'stale' |
  'duplicate' | 'login-name-taken' | 'invalid-modules' | 'invalid-admin'
export class ClaimRejected extends Error { constructor(readonly reason: ClaimRejection) { super(reason) } }

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value
export const claimSigningText = (payload: ClaimPayload) => 'school-license-claim-v1\n' + JSON.stringify(canonical(payload))

export function trustedKeysFrom(entries: Record<string, string>): TrustedKeys {
  return new Map(Object.entries(entries).map(([keyId, pem]) => [keyId, createPublicKey(pem)]))
}

const text = (value: unknown, max = 200): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max
const time = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

function checkShape(claim: SignedClaim): void {
  const p = claim?.payload
  if (!claim || !text(claim.keyId) || !text(claim.signature, 400) || !p || typeof p !== 'object' || p.v !== 1 || !text(p.claimUid) ||
      !Number.isSafeInteger(p.sequence) || p.sequence < 1 || !text(p.regionUid) || !text(p.globalSchoolId) || !p.school || !text(p.school.name) ||
      (p.school.financeCode !== undefined && !text(p.school.financeCode, 32)) || !time(p.issuedAt) || !Array.isArray(p.modules)) {
    throw new ClaimRejected('bad-format')
  }
  const seen = new Set<string>()
  for (const entry of p.modules) {
    if (!entry || !moduleNames.includes(entry.module) || !time(entry.validFrom) || !time(entry.validUntil) || entry.validUntil <= entry.validFrom ||
        seen.has(entry.module)) throw new ClaimRejected('invalid-modules')
    seen.add(entry.module)
  }
  if (p.admin !== undefined && (!text(p.admin.loginName, 64) || !text(p.admin.displayName, 100) || legacyPasswordAlgorithm(p.admin.passwordHash) === null)) {
    throw new ClaimRejected('invalid-admin')
  }
}

const futureSkewMs = 10 * 60_000

export function applyLicenseClaim(db: PlatformDatabase, claim: SignedClaim, trusted: TrustedKeys, now: number) {
  checkShape(claim)
  const key = trusted.get(claim.keyId)
  if (!key) throw new ClaimRejected('unknown-key')
  const signature = Buffer.from(claim.signature, 'base64url')
  if (!verify(null, Buffer.from(claimSigningText(claim.payload)), key, signature)) throw new ClaimRejected('bad-signature')
  const p = claim.payload
  const region = readRegion(db)
  if (!region || region.uid !== p.regionUid) throw new ClaimRejected('wrong-region')
  if (p.issuedAt > now + futureSkewMs) throw new ClaimRejected('from-the-future')

  return db.transaction(() => {
    if (db.prepare('SELECT 1 FROM license_claims WHERE claim_uid = ?').get(p.claimUid)) throw new ClaimRejected('duplicate')
    const latest = db.prepare<[string], { sequence: number }>('SELECT max(sequence) AS sequence FROM license_claims WHERE global_school_id = ?').get(p.globalSchoolId)
    if (latest?.sequence != null && p.sequence <= latest.sequence) throw new ClaimRejected('stale')
    db.prepare(`INSERT INTO license_claims (claim_uid, global_school_id, sequence, key_id, payload_json, signature, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(p.claimUid, p.globalSchoolId, p.sequence, claim.keyId, JSON.stringify(canonical(p)), claim.signature, now)
    const event = db.prepare('INSERT INTO license_events (school_uid, claim_uid, action, detail, occurred_at) VALUES (?, ?, ?, ?, ?)')

    const byIdentifier = db.prepare<[string, string], string>('SELECT school_uid FROM org_school_identifiers WHERE scheme = ? AND value = ?').pluck()
    let schoolUid = byIdentifier.get('license_school_uid', p.globalSchoolId)
    let created = false
    let linked = false
    if (!schoolUid && p.school.financeCode) {
      schoolUid = byIdentifier.get('finance_code', p.school.financeCode)
      if (schoolUid) {
        db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'license_school_uid', ?)").run(schoolUid, p.globalSchoolId)
        event.run(schoolUid, p.claimUid, 'school_linked', JSON.stringify({ by: 'finance_code' }), now)
        linked = true
      }
    }
    if (!schoolUid) {
      schoolUid = randomUUID()
      db.prepare("INSERT INTO org_schools (school_uid, name, status) VALUES (?, ?, 'active')").run(schoolUid, p.school.name)
      db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'license_school_uid', ?)").run(schoolUid, p.globalSchoolId)
      if (p.school.financeCode) {
        db.prepare("INSERT OR IGNORE INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'finance_code', ?)").run(schoolUid, p.school.financeCode)
      }
      event.run(schoolUid, p.claimUid, 'school_created', JSON.stringify({ name: p.school.name }), now)
      created = true
    }
    // A school the region did not already list is opened but marked unverified until the vendor confirms it.
    if (!db.prepare('SELECT 1 FROM school_provisioning WHERE school_uid = ?').get(schoolUid)) {
      db.prepare('INSERT INTO school_provisioning (school_uid, verification, created_at) VALUES (?, ?, ?)')
        .run(schoolUid, created ? 'unverified' : 'verified', now)
    }

    const setModule = db.prepare(`INSERT INTO school_modules (school_uid, module, valid_from, valid_until, claim_uid) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, module) DO UPDATE SET valid_from = excluded.valid_from, valid_until = excluded.valid_until, claim_uid = excluded.claim_uid`)
    for (const entry of p.modules) {
      setModule.run(schoolUid, entry.module, entry.validFrom, entry.validUntil, p.claimUid)
      event.run(schoolUid, p.claimUid, 'module_set', JSON.stringify(entry), now)
    }

    let adminCreated = false
    const provisioning = db.prepare<[string], { admin: string | null }>('SELECT first_admin_account_uid AS admin FROM school_provisioning WHERE school_uid = ?').get(schoolUid)
    if (p.admin && provisioning && provisioning.admin === null) {
      if (readAccountByLoginName(db, p.admin.loginName)) throw new ClaimRejected('login-name-taken')
      const algorithm = legacyPasswordAlgorithm(p.admin.passwordHash)
      if (!algorithm) throw new ClaimRejected('invalid-admin')
      storeImportedAccount(db, { system: 'license', table: 'claims', id: p.claimUid + ':admin' },
        { loginName: p.admin.loginName, displayName: p.admin.displayName, passwordAlgorithm: algorithm, passwordHash: p.admin.passwordHash, disabled: 0, mustChangePassword: 1 },
        [{ scope: 'school', schoolUid, role: 'school_admin', validFrom: 0, validUntil: null }])
      const account = readAccountByLoginName(db, p.admin.loginName)
      db.prepare('UPDATE school_provisioning SET first_admin_account_uid = ? WHERE school_uid = ?').run(account?.accountUid ?? null, schoolUid)
      event.run(schoolUid, p.claimUid, 'admin_created', JSON.stringify({ login_name: p.admin.loginName }), now)
      adminCreated = true
    }
    return { schoolUid, created, linked, modules: p.modules.length, adminCreated }
  }).immediate()
}

// A module is usable only inside its validity window (plus an optional grace). Outside it the module is stopped,
// never deleted: data is kept and a later claim with a newer window restores access.
export function activeModules(db: PlatformDatabase, schoolUid: string, now: number, graceMs = 0): ModuleName[] {
  return db.prepare<[string, number, number, number], { module: ModuleName }>(
    'SELECT module FROM school_modules WHERE school_uid = ? AND valid_from <= ? AND valid_until + ? > ? ORDER BY module')
    .all(schoolUid, now, graceMs, now).map(row => row.module)
}

export const isModuleActive = (db: PlatformDatabase, schoolUid: string, module: ModuleName, now: number, graceMs = 0) =>
  activeModules(db, schoolUid, now, graceMs).includes(module)

// D-13 (user decision 2026-11-17): a module keeps working for 30 days after its window ends; after that the school can
// still read and export its own data in that module but cannot add or change anything until a renewal arrives.
export const licenseGraceMs = 30 * 86_400_000

export function expiredModules(db: PlatformDatabase, schoolUid: string, now: number, graceMs = licenseGraceMs): ModuleName[] {
  return db.prepare<[string, number, number, number], { module: ModuleName }>(
    'SELECT module FROM school_modules WHERE school_uid = ? AND valid_from <= ? AND valid_until + ? <= ? ORDER BY module')
    .all(schoolUid, now, graceMs, now).map(row => row.module)
}
