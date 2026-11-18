import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'
import {
  isRoleForScope, isTimestamp, readAccountByLoginName, readAccountBySource, readAccountGrants,
  storeImportedAccount, type AccountCredentials, type AccountGrant, type LegacySource,
} from './accounts.js'
import { legacyPasswordAlgorithm, type PasswordAlgorithm } from './legacy-passwords.js'

type GrantInput = ({ scope: 'school'; schoolSource: LegacySource } | { scope: 'region' | 'platform' }) & {
  role: string | null
  validFrom?: number
  validUntil?: number | null
}

export interface LegacyAccountInput {
  source: LegacySource
  loginName: string
  displayName: string
  passwordHash: string
  disabled: boolean
  mustChangePassword: boolean
  grants: GrantInput[]
}

interface AccountPackage { regionUid: string; rows: LegacyAccountInput[] }

type IssueCode = 'unsupported-password-format' | 'unknown-school' | 'unknown-role' | 'invalid-grant-scope' |
  'invalid-grant-period' | 'conflicting-grant-period' | 'source-conflict' |
  'login-name-conflict' | 'existing-account-differs'

interface Issue {
  code: IssueCode
  grantNumber?: number
  rowNumbers?: number[]
}

interface Candidate {
  input: LegacyAccountInput
  algorithm: PasswordAlgorithm | null
  accountUid: string | null
  grants: AccountGrant[]
  rowNumbers: number[]
  issues: Issue[]
}

function sourceKey(source: LegacySource): string {
  return JSON.stringify([source.system, source.table, source.id])
}

function nonemptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validSource(source: LegacySource): boolean {
  return !!source && nonemptyText(source.system) && nonemptyText(source.table) && nonemptyText(source.id)
}

function grantKey(grant: AccountGrant): string {
  return JSON.stringify([grant.scope, grant.schoolUid, grant.role])
}

function grantSignatures(grants: AccountGrant[]): string[] {
  return grants.map(grant => JSON.stringify([grantKey(grant), grant.validFrom, grant.validUntil])).sort()
}

function inputGrantSignatures(grants: GrantInput[]): string[] {
  return grants.map(grant => JSON.stringify(grant ? [
    grant.scope, grant.role,
    'schoolSource' in grant && grant.schoolSource != null ? sourceKey(grant.schoolSource) : null,
    grant.validFrom === undefined ? 0 : grant.validFrom, grant.validUntil ?? null,
  ] : null)).sort()
}

function matchesStored(db: PlatformDatabase, candidate: Candidate, stored: AccountCredentials): boolean {
  const input = candidate.input
  return stored.loginName === input.loginName && stored.displayName === input.displayName &&
    stored.passwordAlgorithm === candidate.algorithm && stored.passwordHash === input.passwordHash &&
    stored.disabled === Number(input.disabled) && stored.mustChangePassword === Number(input.mustChangePassword) &&
    JSON.stringify(grantSignatures(readAccountGrants(db, stored.accountUid))) === JSON.stringify(grantSignatures(candidate.grants))
}

function inspectAccount(db: PlatformDatabase, input: LegacyAccountInput, rowNumber: number): Candidate {
  if (!input || !validSource(input.source) || !nonemptyText(input.loginName) || !nonemptyText(input.displayName) ||
      typeof input.disabled !== 'boolean' || typeof input.mustChangePassword !== 'boolean' || !Array.isArray(input.grants)) {
    throw new Error('Invalid account metadata at row ' + rowNumber)
  }
  const algorithm = legacyPasswordAlgorithm(input.passwordHash)
  const issues: Issue[] = []
  if (!algorithm) issues.push({ code: 'unsupported-password-format' })
  if (input.grants.length === 0) issues.push({ code: 'unknown-role' })

  const grants = new Map<string, AccountGrant>()
  const schoolBySource = db.prepare<[string, string, string], string>(`
    SELECT target_uid FROM migration_school_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?
  `).pluck()
  for (const [index, grant] of input.grants.entries()) {
    const grantNumber = index + 1
    if (!grant || !isRoleForScope(grant.scope, grant.role)) {
      issues.push({ code: 'unknown-role', grantNumber })
      continue
    }
    let schoolUid: string | null = null
    // District grants name a 片区, which a legacy account package cannot carry; they are given in 学校与账号 instead.
    if ((grant.scope as string) === 'district') {
      issues.push({ code: 'invalid-grant-scope', grantNumber })
      continue
    }
    if (grant.scope === 'school') {
      const source = grant.schoolSource
      schoolUid = validSource(source) ? schoolBySource.get(source.system, source.table, source.id) ?? null : null
      if (!schoolUid) {
        issues.push({ code: 'unknown-school', grantNumber })
        continue
      }
    } else if ('schoolSource' in grant && grant.schoolSource != null) {
      issues.push({ code: 'invalid-grant-scope', grantNumber })
      continue
    }
    const validFrom = grant.validFrom === undefined ? 0 : grant.validFrom
    const validUntil = grant.validUntil === undefined ? null : grant.validUntil
    if (!isTimestamp(validFrom) || (validUntil !== null && (!isTimestamp(validUntil) || validUntil <= validFrom))) {
      issues.push({ code: 'invalid-grant-period', grantNumber })
      continue
    }

    const resolved = { scope: grant.scope, role: grant.role, schoolUid, validFrom, validUntil }
    const key = grantKey(resolved)
    const earlier = grants.get(key)
    if (earlier && (earlier.validFrom !== validFrom || earlier.validUntil !== validUntil)) {
      issues.push({ code: 'conflicting-grant-period', grantNumber })
    } else {
      grants.set(key, resolved)
    }
  }

  return { input, algorithm, issues, grants: [...grants.values()], accountUid: null, rowNumbers: [rowNumber] }
}

function identifyConflicts(index: Map<string, Candidate[]>, code: IssueCode): void {
  for (const candidates of index.values()) {
    if (candidates.length < 2) continue
    const rowNumbers = candidates.flatMap(candidate => candidate.rowNumbers).sort((a, b) => a - b)
    for (const candidate of candidates) candidate.issues.push({ code, rowNumbers })
  }
}

function group(index: Map<string, Candidate[]>, key: string, candidate: Candidate): void {
  const values = index.get(key)
  if (values) values.push(candidate)
  else index.set(key, [candidate])
}

function inspectPackage(db: PlatformDatabase, input: AccountPackage): Candidate[] {
  const region = readRegion(db)
  if (!region || !input || input.regionUid !== region.uid) throw new Error('Account package region does not match the database')
  if (!Array.isArray(input.rows)) throw new Error('Account package rows must be an array')

  const unique = new Map<string, Candidate>()
  const bySource = new Map<string, Candidate[]>()
  const byLoginName = new Map<string, Candidate[]>()
  for (const [index, row] of input.rows.entries()) {
    const candidate = inspectAccount(db, row, index + 1)
    const source = sourceKey(row.source)
    const signature = JSON.stringify([
      source, row.loginName, row.displayName, row.passwordHash, row.disabled, row.mustChangePassword,
      inputGrantSignatures(row.grants),
    ])
    const same = unique.get(signature)
    if (same) {
      same.rowNumbers.push(index + 1)
      continue
    }
    unique.set(signature, candidate)
    group(bySource, source, candidate)
    group(byLoginName, row.loginName, candidate)
  }

  identifyConflicts(bySource, 'source-conflict')
  identifyConflicts(byLoginName, 'login-name-conflict')
  for (const candidate of unique.values()) {
    const original = readAccountBySource(db, candidate.input.source)
    const login = readAccountByLoginName(db, candidate.input.loginName)
    candidate.accountUid = original?.accountUid ?? null
    if (login && login.accountUid !== candidate.accountUid) candidate.issues.push({ code: 'login-name-conflict' })
    if (original && !matchesStored(db, candidate, original)) candidate.issues.push({ code: 'existing-account-differs' })
  }
  return [...unique.values()]
}

export function buildAccountImportPreview(db: PlatformDatabase, input: AccountPackage) {
  return db.transaction(() => {
    const candidates = inspectPackage(db, input)
    return {
      regionUid: input.regionUid,
      duplicateRows: input.rows.length - candidates.length,
      records: candidates.map(({ input, algorithm, grants, rowNumbers, accountUid, issues }) => ({
        source: { system: input.source.system, table: input.source.table, id: input.source.id },
        loginName: input.loginName, algorithm, grants, rowNumbers, accountUid, issues,
        status: issues.length > 0 ? 'needs-review' as const : accountUid ? 'existing' as const : 'ready' as const,
      })),
    }
  })()
}

export function importAccounts(db: PlatformDatabase, input: AccountPackage) {
  return db.transaction(() => {
    const candidates = inspectPackage(db, input)
    if (candidates.some(candidate => candidate.issues.length > 0)) throw new Error('Account package requires review')
    let inserted = 0
    for (const { input, accountUid, algorithm, grants } of candidates) {
      if (accountUid) continue
      if (!algorithm) throw new Error('Account credential algorithm missing after review')
      storeImportedAccount(db, input.source, {
        loginName: input.loginName,
        displayName: input.displayName,
        passwordAlgorithm: algorithm,
        passwordHash: input.passwordHash,
        disabled: Number(input.disabled),
        mustChangePassword: Number(input.mustChangePassword),
      }, grants)
      inserted += 1
    }
    return { inserted, alreadyPresent: candidates.length - inserted }
  }).immediate()
}
