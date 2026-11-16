import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import type { SchoolSource } from '../schools.js'
import { legacyPasswordAlgorithm, type PasswordAlgorithm } from './legacy-passwords.js'

export type LegacySource = SchoolSource
export type GrantScope = 'school' | 'region' | 'platform'

const rolesByScope: Record<GrantScope, readonly string[]> = {
  school: ['school_admin', 'approver', 'school_hr', 'school_academic', 'school_finance', 'teacher'],
  region: ['bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator'],
  platform: ['platform_admin'],
}

export interface AccountGrant {
  scope: GrantScope
  schoolUid: string | null
  role: string
  validFrom: number
  validUntil: number | null
}

export interface AccountCredentials {
  accountUid: string
  loginName: string
  displayName: string
  passwordAlgorithm: PasswordAlgorithm
  passwordHash: string
  disabled: number
  mustChangePassword: number
  credentialVersion: number
}

export function isTimestamp(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

export function isRoleForScope(scope: GrantScope, role: unknown): role is string {
  return typeof role === 'string' && Object.hasOwn(rolesByScope, scope) && rolesByScope[scope].includes(role)
}

const credentialColumns = `
  a.account_uid AS accountUid, a.login_name AS loginName, a.display_name AS displayName,
  a.password_algorithm AS passwordAlgorithm, a.password_hash AS passwordHash,
  a.disabled, a.must_change_password AS mustChangePassword, a.credential_version AS credentialVersion
`

export function readAccountByLoginName(db: PlatformDatabase, loginName: string): AccountCredentials | undefined {
  return db.prepare<[string], AccountCredentials>('SELECT ' + credentialColumns + ' FROM auth_accounts a WHERE a.login_name = ?')
    .get(loginName)
}

export function readAccountBySource(db: PlatformDatabase, source: LegacySource): AccountCredentials | undefined {
  return db.prepare<[string, string, string], AccountCredentials>('SELECT ' + credentialColumns + `
    FROM migration_account_id_map m JOIN auth_accounts a ON a.account_uid = m.target_uid
    WHERE m.source_system = ? AND m.source_table = ? AND m.source_id = ?
  `).get(source.system, source.table, source.id)
}

export function readAccountGrants(db: PlatformDatabase, accountUid: string, asOf?: number): AccountGrant[] {
  const select = `
    SELECT m.scope, m.school_uid AS schoolUid, m.role, m.valid_from AS validFrom, m.valid_until AS validUntil
    FROM auth_memberships m WHERE m.account_uid = ?
  `
  const order = ' ORDER BY m.scope, m.school_uid, m.role'
  if (asOf === undefined) return db.prepare<[string], AccountGrant>(select + order).all(accountUid)
  return db.prepare<[string, number, number], AccountGrant>(select + `
    AND m.valid_from <= ? AND (m.valid_until IS NULL OR m.valid_until > ?)
    AND (m.scope <> 'school' OR EXISTS (
      SELECT 1 FROM org_schools s WHERE s.school_uid = m.school_uid AND s.status <> 'inactive'
    ))
  ` + order).all(accountUid, asOf, asOf)
}

type ImportedAccount = Omit<AccountCredentials, 'accountUid' | 'credentialVersion'>

export function storeImportedAccount(
  db: PlatformDatabase, source: LegacySource, account: ImportedAccount, grants: readonly AccountGrant[],
): void {
  db.transaction(() => {
    const accountUid = randomUUID()
    db.prepare(`
      INSERT INTO auth_accounts (
        account_uid, login_name, display_name, password_algorithm, password_hash, disabled, must_change_password
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(accountUid, account.loginName, account.displayName, account.passwordAlgorithm,
      account.passwordHash, account.disabled, account.mustChangePassword)
    db.prepare(`
      INSERT INTO migration_account_id_map (source_system, source_table, source_id, target_uid) VALUES (?, ?, ?, ?)
    `).run(source.system, source.table, source.id, accountUid)
    const insert = db.prepare(`
      INSERT INTO auth_memberships (account_uid, scope, school_uid, role, valid_from, valid_until)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    for (const grant of grants) {
      insert.run(accountUid, grant.scope, grant.schoolUid, grant.role, grant.validFrom, grant.validUntil)
    }
  }).immediate()
}

export function replaceAccountCredential(db: PlatformDatabase, accountUid: string, passwordHash: string): void {
  const algorithm = legacyPasswordAlgorithm(passwordHash)
  if (!algorithm) throw new Error('Unrecognized replacement credential format')
  const result = db.prepare(`
    UPDATE auth_accounts
    SET password_algorithm = ?, password_hash = ?, must_change_password = 0, credential_version = credential_version + 1
    WHERE account_uid = ?
  `).run(algorithm, passwordHash, accountUid)
  if (result.changes !== 1) throw new Error('No account found for credential replacement')
}

export function setAccountDisabled(db: PlatformDatabase, accountUid: string, disabled: boolean): boolean {
  return db.prepare(`
    UPDATE auth_accounts SET disabled = ?, credential_version = credential_version + 1
    WHERE account_uid = ? AND disabled <> ?
  `).run(Number(disabled), accountUid, Number(disabled)).changes === 1
}
