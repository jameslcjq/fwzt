import { createHash, randomBytes } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import {
  isTimestamp, readAccountByLoginName, readAccountGrants, replaceAccountCredential, type AccountGrant, type GrantScope,
} from './accounts.js'
import { hashNewPassword, isValidNewPassword, verifyLegacyPassword } from './legacy-passwords.js'

interface SessionHandle { token: string; expiresAt: number }
interface SessionIdentity { accountUid: string; loginName: string; displayName: string; mustChangePassword: number }

interface SessionState extends Omit<SessionIdentity, 'mustChangePassword'> {
  state: 'active' | 'password-change-required'
  grants: AccountGrant[]
}

type RequiredGrant = { scope: 'school'; schoolUid: string; role: string } |
  { scope: Exclude<GrantScope, 'school'>; role: string }

type PasswordChangeResult = 'changed' | 'invalid_session' | 'invalid_credentials' | 'invalid_new_password' | 'password_reused'

function digest(token: string): string | null {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) && token.length === 43
    ? createHash('sha256').update(token).digest('hex')
    : null
}

// Valid 60-char bcrypt (cost 12) dummy hash used when an account does not exist or is disabled,
// so failed logins execute a full hash verification and avoid fast-path username timing leaks.
const dummyBcryptHash = '$2a$12$000000000000000000000u0000000000000000000000000000000'
const sessionPruneIntervalMs = 3_600_000
const defaultRevokedRetentionMs = 7 * 86_400_000
const lastSessionPrune = new WeakMap<PlatformDatabase, number>()

export function pruneAuthSessions(db: PlatformDatabase, now: number, revokedRetentionMs = defaultRevokedRetentionMs): number {
  if (db.readonly || !isTimestamp(now)) return 0
  const revokedCutoff = Math.max(0, now - revokedRetentionMs)
  return db.prepare(`
    DELETE FROM auth_sessions
    WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)
  `).run(now, revokedCutoff).changes
}

export async function startSession(
  db: PlatformDatabase, loginName: string, password: string, now: number, ttlMs: number,
): Promise<SessionHandle | null> {
  const expiresAt = now + ttlMs
  if (!isTimestamp(now) || !isTimestamp(ttlMs) || ttlMs === 0 || !isTimestamp(expiresAt)) {
    throw new Error('Invalid session lifetime')
  }
  const previousPrune = lastSessionPrune.get(db)
  if (previousPrune === undefined || now - previousPrune >= sessionPruneIntervalMs) {
    lastSessionPrune.set(db, now)
    pruneAuthSessions(db, now)
  }
  if (typeof loginName !== 'string' || loginName.trim() === '') return null
  const account = readAccountByLoginName(db, loginName)
  if (!account || account.disabled) {
    await verifyLegacyPassword(password || 'dummy', 'bcrypt', dummyBcryptHash)
    return null
  }
  if (!await verifyLegacyPassword(password, account.passwordAlgorithm, account.passwordHash)) {
    return null
  }

  const token = randomBytes(32).toString('base64url')
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const result = db.prepare(`
    INSERT INTO auth_sessions (token_hash, account_uid, credential_version, issued_at, expires_at)
    SELECT ?, account_uid, credential_version, ?, ? FROM auth_accounts
    WHERE account_uid = ? AND disabled = 0 AND credential_version = ?
  `).run(tokenHash, now, expiresAt, account.accountUid, account.credentialVersion)
  return result.changes === 1 ? { token, expiresAt } : null
}

function readSessionIdentity(db: PlatformDatabase, tokenHash: string, now: number): SessionIdentity | undefined {
  if (!isTimestamp(now)) return undefined
  return db.prepare<[string, number, number], SessionIdentity>(`
    SELECT a.account_uid AS accountUid, a.login_name AS loginName, a.display_name AS displayName,
           a.must_change_password AS mustChangePassword
    FROM auth_sessions s JOIN auth_accounts a ON a.account_uid = s.account_uid
    WHERE s.token_hash = ? AND s.issued_at <= ? AND s.expires_at > ? AND s.revoked_at IS NULL
      AND a.disabled = 0 AND a.credential_version = s.credential_version
  `).get(tokenHash, now, now)
}

export function readSession(db: PlatformDatabase, token: string, now: number): SessionState | null {
  const tokenHash = digest(token)
  if (!tokenHash) return null
  return db.transaction((): SessionState | null => {
    const identity = readSessionIdentity(db, tokenHash, now)
    if (!identity) return null
    const { mustChangePassword, ...account } = identity
    if (mustChangePassword) return { ...account, state: 'password-change-required', grants: [] }
    return { ...account, state: 'active', grants: readAccountGrants(db, account.accountUid, now) }
  })()
}

export async function changeSessionPassword(
  db: PlatformDatabase, token: string, currentPassword: string, newPassword: string, now: () => number,
): Promise<PasswordChangeResult> {
  const tokenHash = digest(token)
  if (!tokenHash) return 'invalid_session'
  const identity = readSessionIdentity(db, tokenHash, now())
  if (!identity) return 'invalid_session'
  const account = readAccountByLoginName(db, identity.loginName)
  if (!account || account.accountUid !== identity.accountUid || account.disabled) return 'invalid_session'

  if (!isValidNewPassword(newPassword)) return 'invalid_new_password'
  const { passwordAlgorithm, passwordHash } = account
  if (!await verifyLegacyPassword(currentPassword, passwordAlgorithm, passwordHash)) return 'invalid_credentials'
  if (await verifyLegacyPassword(newPassword, passwordAlgorithm, passwordHash)) return 'password_reused'
  const replacement = await hashNewPassword(newPassword)

  return db.transaction((): PasswordChangeResult => {
    // The session's credential version must still match after hashing.
    const current = readSessionIdentity(db, tokenHash, now())
    if (current?.accountUid !== account.accountUid) return 'invalid_session'
    replaceAccountCredential(db, account.accountUid, replacement)
    return 'changed'
  }).immediate()
}

export function revokeSession(db: PlatformDatabase, token: string, now: number): boolean {
  const tokenHash = digest(token)
  if (!tokenHash || !isTimestamp(now)) return false
  return db.prepare(`
    UPDATE auth_sessions SET revoked_at = ?
    WHERE token_hash = ? AND revoked_at IS NULL AND issued_at <= ? AND expires_at > ?
  `).run(now, tokenHash, now, now).changes === 1
}

export function canUseSessionGrant(db: PlatformDatabase, token: string, required: RequiredGrant, now: number): boolean {
  const session = readSession(db, token, now)
  return session?.grants.some(grant => grant.scope === required.scope && grant.role === required.role &&
    (required.scope !== 'school' || grant.schoolUid === required.schoolUid)) ?? false
}
