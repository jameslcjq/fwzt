import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readAccountByLoginName, readAccountGrants } from '../auth/accounts.js'
import { verifyLegacyPassword } from '../auth/legacy-passwords.js'
import type { PlatformDatabase } from '../database.js'
import type { ModuleName } from '../licensing/claims.js'

// Desktop Client Gateway v1 core (migration 045):
// - Manages per-school desktop instances and opaque high-entropy Bearer tokens (SHA-256 hash stored only; no JWT).
// - Tier A ('instance'): long-lived device token issued by school_admin, rotatable and revocable at any time.
// - Tier B ('user'): short-lived user session token bound to an active instance and the account's credential_version.
// - Narrowed desktop scope per 2026-12-15 decision: payroll -> 'hr' only (invoice/travel remain web-only).

export type ClientAppCode = 'payroll' | 'canteen' | 'fund'
export type ClientTokenTier = 'instance' | 'user'

export const clientAppCodes: readonly ClientAppCode[] = ['payroll', 'canteen', 'fund']

export const clientAppModule: Record<ClientAppCode, ModuleName> = {
  payroll: 'hr',
  canteen: 'bureau_report',
  fund: 'fund',
}

export const defaultMinClientVersions: Record<ClientAppCode, string> = {
  payroll: '1.0.0',
  canteen: '1.0.0',
  fund: '1.0.0',
}

export interface ClientInstanceInfo {
  instanceUid: string
  schoolUid: string
  appCode: ClientAppCode
  label: string
  status: 'active' | 'revoked'
  lastSeenAt: number | null
  lastClientVersion: string | null
  createdByName: string
  createdAt: number
  revokedAt: number | null
  revokedByName: string | null
  activeTokenCount: number
}

export interface ClientPrincipal {
  tokenUid: string
  tokenHash: string
  instanceUid: string
  schoolUid: string
  schoolName: string
  financeCode: string
  appCode: ClientAppCode
  tier: ClientTokenTier
  accountUid: string | null
  loginName: string | null
  displayName: string | null
  roles: string[]
  expiresAt: number | null
}

export type VerifyTokenResult =
  | { ok: true; principal: ClientPrincipal }
  | { ok: false; reason: 'token_invalid' | 'token_revoked' | 'token_expired' | 'instance_revoked' | 'school_inactive' | 'password_change_required' | 'role_not_allowed' }

export type ClientLoginResult =
  | {
    ok: true
    token: string
    expiresAt: number
    account: { accountUid: string; loginName: string; displayName: string; roles: string[] }
  }
  | { ok: false; code: 'invalid_credentials' | 'password_change_required' | 'role_not_allowed' | 'instance_revoked' }

export type IdempotencyCheckResult =
  | { hit: false }
  | { hit: true; match: true; statusCode: number; responseBody: unknown }
  | { hit: true; match: false }

export class ClientGatewayError extends Error {
  constructor(
    readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden',
    message: string,
    readonly clientErrorCode?: string,
  ) {
    super(message)
  }
}

export interface ClientActor {
  accountUid: string
  name: string
}

const tokenPrefix = 'ptk_'
const tokenPattern = /^ptk_[A-Za-z0-9_-]{43}$/
const semverPattern = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const dummyBcryptHash = '$2a$12$000000000000000000000u0000000000000000000000000000000'
const idempotencyPruneIntervalMs = 3_600_000
const defaultIdempotencyRetentionMs = 7 * 86_400_000
const lastIdempotencyPrune = new WeakMap<PlatformDatabase, number>()

export function isClientAppCode(value: unknown): value is ClientAppCode {
  return typeof value === 'string' && (clientAppCodes as readonly string[]).includes(value)
}

export function generateClientToken(): { raw: string; hash: string } {
  const raw = tokenPrefix + randomBytes(32).toString('base64url')
  const hash = createHash('sha256').update(raw).digest('hex')
  return { raw, hash }
}

export function hashClientToken(rawToken: string): string | null {
  if (typeof rawToken !== 'string' || !tokenPattern.test(rawToken)) return null
  return createHash('sha256').update(rawToken).digest('hex')
}

export function parseSemver(version: string): [number, number, number] | null {
  if (typeof version !== 'string') return null
  const match = semverPattern.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemver(a: string, b: string): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i]! - pb[i]!
  }
  return 0
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .filter(key => record[key] !== undefined)
        .sort()
        .map(key => [key, canonicalValue(record[key])]),
    )
  }
  return value
}

export function hashClientRequest(method: string, path: string, body: unknown): string {
  const payload = JSON.stringify({
    method: method.toUpperCase(),
    path,
    body: body === undefined ? null : canonicalValue(body),
  })
  return createHash('sha256').update(payload).digest('hex')
}

interface RawInstanceRow {
  instanceUid: string
  schoolUid: string
  appCode: ClientAppCode
  label: string
  status: 'active' | 'revoked'
  lastSeenAt: number | null
  lastClientVersion: string | null
  createdByName: string
  createdAt: number
  revokedAt: number | null
  revokedByName: string | null
  activeTokenCount: number
}

interface RawTokenVerifyRow {
  tokenUid: string
  tokenHash: string
  instanceUid: string
  schoolUid: string
  schoolName: string
  schoolStatus: string
  appCode: ClientAppCode
  tier: ClientTokenTier
  accountUid: string | null
  tokenCredentialVersion: number | null
  expiresAt: number | null
  tokenRevokedAt: number | null
  instanceStatus: 'active' | 'revoked'
  instanceCreatedByName: string
  accountLoginName: string | null
  accountDisplayName: string | null
  accountDisabled: number | null
  accountMustChangePassword: number | null
  accountCredentialVersion: number | null
}

export function createClientGateway(db: PlatformDatabase, now: () => number) {
  const readSchool = db.prepare<[string], { schoolUid: string; name: string; status: string }>(
    'SELECT school_uid AS schoolUid, name, status FROM org_schools WHERE school_uid = ?',
  )
  const readFinanceCode = db.prepare<[string], string>(
    "SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1",
  ).pluck()
  const writeAudit = db.prepare(`
    INSERT INTO audit_admin_events
      (target_type, target_uid, action, detail_json, actor_account_uid, actor_name, occurred_at)
    VALUES ('school', ?, ?, ?, ?, ?, ?)
  `)

  const readInstance = db.prepare<[number, string, string], RawInstanceRow>(`
    SELECT i.instance_uid AS instanceUid, i.school_uid AS schoolUid, i.app_code AS appCode, i.label, i.status,
           i.last_seen_at AS lastSeenAt, i.last_client_version AS lastClientVersion,
           i.created_by_name AS createdByName, i.created_at AS createdAt,
           i.revoked_at AS revokedAt, i.revoked_by_name AS revokedByName,
           (SELECT count(*) FROM auth_client_tokens t
            WHERE t.instance_uid = i.instance_uid AND t.revoked_at IS NULL
              AND (t.expires_at IS NULL OR t.expires_at > ?)) AS activeTokenCount
    FROM auth_client_instances i
    WHERE i.school_uid = ? AND i.instance_uid = ?
  `)

  const listInstancesStmt = db.prepare<[number, string], RawInstanceRow>(`
    SELECT i.instance_uid AS instanceUid, i.school_uid AS schoolUid, i.app_code AS appCode, i.label, i.status,
           i.last_seen_at AS lastSeenAt, i.last_client_version AS lastClientVersion,
           i.created_by_name AS createdByName, i.created_at AS createdAt,
           i.revoked_at AS revokedAt, i.revoked_by_name AS revokedByName,
           (SELECT count(*) FROM auth_client_tokens t
            WHERE t.instance_uid = i.instance_uid AND t.revoked_at IS NULL
              AND (t.expires_at IS NULL OR t.expires_at > ?)) AS activeTokenCount
    FROM auth_client_instances i
    WHERE i.school_uid = ?
    ORDER BY CASE i.status WHEN 'active' THEN 0 ELSE 1 END, i.created_at DESC
  `)

  const verifyStmt = db.prepare<[string], RawTokenVerifyRow>(`
    SELECT t.token_uid AS tokenUid, t.token_hash AS tokenHash, t.instance_uid AS instanceUid,
           t.school_uid AS schoolUid, s.name AS schoolName, s.status AS schoolStatus,
           t.app_code AS appCode, t.tier, t.account_uid AS accountUid,
           t.credential_version AS tokenCredentialVersion, t.expires_at AS expiresAt,
           t.revoked_at AS tokenRevokedAt, i.status AS instanceStatus, i.created_by_name AS instanceCreatedByName,
           a.login_name AS accountLoginName, a.display_name AS accountDisplayName,
           a.disabled AS accountDisabled, a.must_change_password AS accountMustChangePassword,
           a.credential_version AS accountCredentialVersion
    FROM auth_client_tokens t
    JOIN auth_client_instances i ON i.instance_uid = t.instance_uid
    JOIN org_schools s ON s.school_uid = t.school_uid
    LEFT JOIN auth_accounts a ON a.account_uid = t.account_uid
    WHERE t.token_hash = ?
  `)

  function listInstances(schoolUid: string): ClientInstanceInfo[] {
    return listInstancesStmt.all(now(), schoolUid)
  }

  function issueInstance(
    schoolUid: string,
    input: { appCode: unknown; label: unknown },
    actor: ClientActor,
  ): { instance: ClientInstanceInfo; token: string } {
    if (!isClientAppCode(input.appCode)) {
      throw new ClientGatewayError('invalid', '请选择正确的客户端类型（payroll / canteen / fund）')
    }
    const label = typeof input.label === 'string' ? input.label.trim() : ''
    if (!label || label.length > 80) {
      throw new ClientGatewayError('invalid', '请填写 1 到 80 字的终端备注名称')
    }
    const school = readSchool.get(schoolUid)
    if (!school || school.status === 'inactive') {
      throw new ClientGatewayError('not_found', '学校不存在或已停用')
    }

    const ts = now()
    const instanceUid = 'ci-' + randomUUID()
    const tokenUid = 'ct-' + randomUUID()
    const { raw, hash } = generateClientToken()
    const appCode = input.appCode

    db.transaction(() => {
      db.prepare(`
        INSERT INTO auth_client_instances
          (instance_uid, school_uid, app_code, label, status, created_by_account_uid, created_by_name, created_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
      `).run(instanceUid, schoolUid, appCode, label, actor.accountUid, actor.name, ts)

      db.prepare(`
        INSERT INTO auth_client_tokens
          (token_uid, instance_uid, school_uid, app_code, tier, account_uid, credential_version, token_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, 'instance', NULL, NULL, ?, NULL, ?)
      `).run(tokenUid, instanceUid, schoolUid, appCode, hash, ts)

      writeAudit.run(
        schoolUid,
        'client_instance_issued',
        JSON.stringify({ instanceUid, appCode, label }),
        actor.accountUid,
        actor.name,
        ts,
      )
    }).immediate()

    const instance = readInstance.get(ts, schoolUid, instanceUid)
    if (!instance) throw new Error('Failed to load newly issued client instance')
    return { instance, token: raw }
  }

  function rotateInstanceToken(
    schoolUid: string,
    instanceUid: string,
    actor: ClientActor,
  ): { instance: ClientInstanceInfo; token: string } {
    const ts = now()
    const existing = readInstance.get(ts, schoolUid, instanceUid)
    if (!existing) throw new ClientGatewayError('not_found', '未找到该客户端实例')
    if (existing.status !== 'active') throw new ClientGatewayError('conflict', '该客户端实例已吊销，请重新新建实例')

    const tokenUid = 'ct-' + randomUUID()
    const { raw, hash } = generateClientToken()

    db.transaction(() => {
      db.prepare(`
        UPDATE auth_client_tokens
        SET revoked_at = ?
        WHERE instance_uid = ? AND tier = 'instance' AND revoked_at IS NULL
      `).run(ts, instanceUid)

      db.prepare(`
        INSERT INTO auth_client_tokens
          (token_uid, instance_uid, school_uid, app_code, tier, account_uid, credential_version, token_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, 'instance', NULL, NULL, ?, NULL, ?)
      `).run(tokenUid, instanceUid, schoolUid, existing.appCode, hash, ts)

      writeAudit.run(
        schoolUid,
        'client_instance_token_rotated',
        JSON.stringify({ instanceUid, appCode: existing.appCode, label: existing.label }),
        actor.accountUid,
        actor.name,
        ts,
      )
    }).immediate()

    const instance = readInstance.get(ts, schoolUid, instanceUid)
    if (!instance) throw new Error('Failed to reload rotated client instance')
    return { instance, token: raw }
  }

  function revokeInstance(
    schoolUid: string,
    instanceUid: string,
    actor: ClientActor,
  ): { instance: ClientInstanceInfo } {
    const ts = now()
    const existing = readInstance.get(ts, schoolUid, instanceUid)
    if (!existing) throw new ClientGatewayError('not_found', '未找到该客户端实例')
    if (existing.status === 'revoked') return { instance: existing }

    db.transaction(() => {
      db.prepare(`
        UPDATE auth_client_instances
        SET status = 'revoked', revoked_at = ?, revoked_by_account_uid = ?, revoked_by_name = ?
        WHERE instance_uid = ? AND school_uid = ?
      `).run(ts, actor.accountUid, actor.name, instanceUid, schoolUid)

      db.prepare(`
        UPDATE auth_client_tokens
        SET revoked_at = ?
        WHERE instance_uid = ? AND revoked_at IS NULL
      `).run(ts, instanceUid)

      writeAudit.run(
        schoolUid,
        'client_instance_revoked',
        JSON.stringify({ instanceUid, appCode: existing.appCode, label: existing.label }),
        actor.accountUid,
        actor.name,
        ts,
      )
    }).immediate()

    const instance = readInstance.get(ts, schoolUid, instanceUid)
    if (!instance) throw new Error('Failed to reload revoked client instance')
    return { instance }
  }

  function restoreInstance(
    schoolUid: string,
    instanceUid: string,
    actor: ClientActor,
  ): { instance: ClientInstanceInfo } {
    const ts = now()
    const existing = readInstance.get(ts, schoolUid, instanceUid)
    if (!existing) throw new ClientGatewayError('not_found', '未找到该客户端实例')
    if (existing.status === 'active') return { instance: existing }

    db.transaction(() => {
      db.prepare(`
        UPDATE auth_client_instances
        SET status = 'active', revoked_at = NULL, revoked_by_account_uid = NULL, revoked_by_name = NULL
        WHERE instance_uid = ? AND school_uid = ?
      `).run(instanceUid, schoolUid)

      writeAudit.run(
        schoolUid,
        'client_instance_restored',
        JSON.stringify({ instanceUid, appCode: existing.appCode, label: existing.label }),
        actor.accountUid,
        actor.name,
        ts,
      )
    }).immediate()

    const instance = readInstance.get(ts, schoolUid, instanceUid)
    if (!instance) throw new Error('Failed to reload restored client instance')
    return { instance }
  }

  const hasInstanceTokenStmt = db.prepare<[string], { hit: number }>(
    "SELECT 1 AS hit FROM auth_client_tokens WHERE instance_uid = ? AND tier = 'instance' LIMIT 1",
  )

  function verifyBearerToken(rawToken: string): VerifyTokenResult {
    const tokenHash = hashClientToken(rawToken)
    if (!tokenHash) return { ok: false, reason: 'token_invalid' }
    const ts = now()
    const row = verifyStmt.get(tokenHash)
    if (!row) return { ok: false, reason: 'token_invalid' }
    if (row.instanceStatus !== 'active') return { ok: false, reason: 'instance_revoked' }
    if (row.schoolStatus === 'inactive') return { ok: false, reason: 'school_inactive' }
    if (row.tokenRevokedAt !== null) return { ok: false, reason: 'token_revoked' }
    if (row.expiresAt !== null && row.expiresAt <= ts) return { ok: false, reason: 'token_expired' }

    let roles: string[] = []
    if (row.tier === 'user') {
      if (
        !row.accountUid ||
        row.accountDisabled !== 0 ||
        row.accountCredentialVersion === null ||
        row.accountCredentialVersion !== row.tokenCredentialVersion
      ) {
        return { ok: false, reason: 'token_revoked' }
      }
      const isPureLicenseAutoBound = row.instanceCreatedByName === '软件授权自动绑定'
        && !hasInstanceTokenStmt.get(row.instanceUid)
      if (row.accountMustChangePassword === 1 && !isPureLicenseAutoBound) {
        return { ok: false, reason: 'password_change_required' }
      }
      roles = readAccountGrants(db, row.accountUid, ts)
        .filter(grant => grant.scope === 'school' && grant.schoolUid === row.schoolUid)
        .map(grant => grant.role)
      if (roles.length === 0) return { ok: false, reason: 'role_not_allowed' }
    }

    const financeCode = readFinanceCode.get(row.schoolUid) ?? ''
    return {
      ok: true,
      principal: {
        tokenUid: row.tokenUid,
        tokenHash: row.tokenHash,
        instanceUid: row.instanceUid,
        schoolUid: row.schoolUid,
        schoolName: row.schoolName,
        financeCode,
        appCode: row.appCode,
        tier: row.tier,
        accountUid: row.accountUid,
        loginName: row.accountLoginName,
        displayName: row.accountDisplayName,
        roles,
        expiresAt: row.expiresAt,
      },
    }
  }

  function touchInstanceUsage(instanceUid: string, tokenUid: string, clientVersion: string): void {
    if (db.readonly) return
    const ts = now()
    db.prepare(`
      UPDATE auth_client_instances
      SET last_seen_at = ?, last_client_version = ?
      WHERE instance_uid = ?
    `).run(ts, clientVersion, instanceUid)
    db.prepare(`
      UPDATE auth_client_tokens
      SET last_used_at = ?
      WHERE token_uid = ?
    `).run(ts, tokenUid)
  }

  async function loginUserToken(
    input: {
      instanceUid: string
      schoolUid: string
      appCode: ClientAppCode
      loginName: string
      password: string
    },
    ttlMs = 12 * 3_600_000,
  ): Promise<ClientLoginResult> {
    const loginName = typeof input.loginName === 'string' ? input.loginName.trim() : ''
    const password = typeof input.password === 'string' ? input.password : ''
    if (!loginName || !password) {
      await verifyLegacyPassword(password || 'dummy', 'bcrypt', dummyBcryptHash)
      return { ok: false, code: 'invalid_credentials' }
    }
    const account = readAccountByLoginName(db, loginName)
    if (!account || account.disabled) {
      await verifyLegacyPassword(password || 'dummy', 'bcrypt', dummyBcryptHash)
      return { ok: false, code: 'invalid_credentials' }
    }
    if (!await verifyLegacyPassword(password, account.passwordAlgorithm, account.passwordHash)) {
      return { ok: false, code: 'invalid_credentials' }
    }
    if (account.mustChangePassword) {
      return { ok: false, code: 'password_change_required' }
    }

    const ts = now()
    const roles = readAccountGrants(db, account.accountUid, ts)
      .filter(grant => grant.scope === 'school' && grant.schoolUid === input.schoolUid)
      .map(grant => grant.role)
    if (roles.length === 0) {
      return { ok: false, code: 'role_not_allowed' }
    }

    const tokenUid = 'ct-' + randomUUID()
    const { raw, hash } = generateClientToken()
    const expiresAt = ts + ttlMs

    const inserted = db.transaction((): boolean => {
      const inst = db.prepare<[string, string, string], { status: string }>(
        'SELECT status FROM auth_client_instances WHERE instance_uid = ? AND school_uid = ? AND app_code = ?',
      ).get(input.instanceUid, input.schoolUid, input.appCode)
      if (!inst || inst.status !== 'active') return false

      const res = db.prepare(`
        INSERT INTO auth_client_tokens
          (token_uid, instance_uid, school_uid, app_code, tier, account_uid, credential_version, token_hash, expires_at, created_at)
        SELECT ?, ?, ?, ?, 'user', account_uid, credential_version, ?, ?, ?
        FROM auth_accounts
        WHERE account_uid = ? AND disabled = 0 AND credential_version = ?
      `).run(
        tokenUid,
        input.instanceUid,
        input.schoolUid,
        input.appCode,
        hash,
        expiresAt,
        ts,
        account.accountUid,
        account.credentialVersion,
      )
      return res.changes === 1
    }).immediate()

    if (!inserted) return { ok: false, code: 'instance_revoked' }
    return {
      ok: true,
      token: raw,
      expiresAt,
      account: {
        accountUid: account.accountUid,
        loginName: account.loginName,
        displayName: account.displayName,
        roles,
      },
    }
  }

  function revokeTokenByHash(tokenHash: string): boolean {
    if (db.readonly) return false
    return db.prepare(`
      UPDATE auth_client_tokens
      SET revoked_at = ?
      WHERE token_hash = ? AND revoked_at IS NULL
    `).run(now(), tokenHash).changes === 1
  }

  function pruneIdempotency(retentionMs = defaultIdempotencyRetentionMs): number {
    if (db.readonly) return 0
    const ts = now()
    const previous = lastIdempotencyPrune.get(db)
    if (previous !== undefined && ts - previous < idempotencyPruneIntervalMs) return 0
    lastIdempotencyPrune.set(db, ts)
    const cutoff = Math.max(0, ts - retentionMs)
    return db.prepare('DELETE FROM core_client_idempotency WHERE created_at <= ?').run(cutoff).changes
  }

  function checkIdempotency(
    schoolUid: string,
    appCode: ClientAppCode,
    key: string,
    requestHash: string,
  ): IdempotencyCheckResult {
    pruneIdempotency()
    const row = db.prepare<[string, string, string], { requestHash: string; statusCode: number; responseJson: string }>(`
      SELECT request_hash AS requestHash, status_code AS statusCode, response_json AS responseJson
      FROM core_client_idempotency
      WHERE school_uid = ? AND app_code = ? AND idempotency_key = ?
    `).get(schoolUid, appCode, key)
    if (!row) return { hit: false }
    if (row.requestHash !== requestHash) return { hit: true, match: false }
    return {
      hit: true,
      match: true,
      statusCode: row.statusCode,
      responseBody: JSON.parse(row.responseJson),
    }
  }

  function saveIdempotency(
    schoolUid: string,
    appCode: ClientAppCode,
    key: string,
    requestHash: string,
    statusCode: number,
    responseBody: unknown,
  ): void {
    if (db.readonly) return
    db.prepare(`
      INSERT OR IGNORE INTO core_client_idempotency
        (school_uid, app_code, idempotency_key, request_hash, status_code, response_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(schoolUid, appCode, key, requestHash, statusCode, JSON.stringify(responseBody), now())
  }

  function issueLicenseSession(
    input: {
      schoolUid: string
      appCode: ClientAppCode
      deviceLabel: string
      deviceIdPrefix?: string
    },
    ttlMs = 12 * 3_600_000,
  ): {
    instanceUid: string
    token: string
    expiresAt: number
    account: { accountUid: string; loginName: string; displayName: string; roles: string[] }
  } {
    const school = readSchool.get(input.schoolUid)
    if (!school || school.status === 'inactive') {
      throw new ClientGatewayError('not_found', '学校不存在或已停用')
    }
    const cleanDevicePrefix = typeof input.deviceIdPrefix === 'string'
      ? input.deviceIdPrefix.trim().replace(/[^a-zA-Z0-9]/g, '').slice(0, 16)
      : ''
    const rawBase = (input.deviceLabel || 'desktop').trim()
    const label = cleanDevicePrefix && rawBase.endsWith('-' + cleanDevicePrefix)
      ? ('授权终端:' + rawBase.slice(0, Math.max(1, 74 - cleanDevicePrefix.length)) + '-' + cleanDevicePrefix).slice(0, 80)
      : ('授权终端:' + rawBase).slice(0, 80)
    const ts = now()

    const candidate = db.prepare<[string, number, number], {
      accountUid: string
      loginName: string
      displayName: string
      credentialVersion: number
    }>(`
      SELECT a.account_uid AS accountUid, a.login_name AS loginName,
             a.display_name AS displayName, a.credential_version AS credentialVersion
      FROM auth_accounts a
      JOIN auth_memberships m ON m.account_uid = a.account_uid
      WHERE m.scope = 'school'
        AND m.school_uid = ?
        AND m.valid_from <= ?
        AND (m.valid_until IS NULL OR m.valid_until > ?)
        AND m.role IN ('school_finance', 'school_hr', 'school_admin')
        AND a.disabled = 0
      ORDER BY a.must_change_password ASC,
        CASE m.role
          WHEN 'school_finance' THEN 0
          WHEN 'school_hr' THEN 1
          WHEN 'school_admin' THEN 2
          ELSE 3
        END, a.rowid ASC
      LIMIT 1
    `).get(input.schoolUid, ts, ts)

    if (!candidate) {
      throw new ClientGatewayError(
        'forbidden',
        '本校尚无启用的财务/人事/管理员账号，请先联系管理员在服务中台开通本校账号',
      )
    }

    const roles = readAccountGrants(db, candidate.accountUid, ts)
      .filter(grant => grant.scope === 'school' && grant.schoolUid === input.schoolUid)
      .map(grant => grant.role)
    if (roles.length === 0) {
      throw new ClientGatewayError('forbidden', '本校授权代理账号缺少有效岗位权限')
    }

    const { raw, hash } = generateClientToken()
    const expiresAt = ts + ttlMs

    const instanceUid = db.transaction((): string => {
      const existingInst = db.prepare<[string, string, string, string, string], { instanceUid: string; status: 'active' | 'revoked' }>(`
        SELECT instance_uid AS instanceUid, status
        FROM auth_client_instances
        WHERE school_uid = ? AND app_code = ?
          AND (label = ? OR (? <> '' AND label LIKE '授权终端:%-' || ?))
        ORDER BY created_at DESC, rowid DESC LIMIT 1
      `).get(input.schoolUid, input.appCode, label, cleanDevicePrefix, cleanDevicePrefix)

      if (existingInst?.status === 'revoked') {
        throw new ClientGatewayError(
          'forbidden',
          '该终端接入授权已被学校管理员吊销，请联系学校管理员在「本校账号 → 桌面客户端接入」恢复启用',
          'instance_revoked',
        )
      }

      let activeInstanceUid = existingInst?.instanceUid
      if (!activeInstanceUid) {
        activeInstanceUid = 'ci-' + randomUUID()
        db.prepare(`
          INSERT INTO auth_client_instances
            (instance_uid, school_uid, app_code, label, status, created_by_account_uid, created_by_name, created_at)
          VALUES (?, ?, ?, ?, 'active', ?, ?, ?)
        `).run(activeInstanceUid, input.schoolUid, input.appCode, label, candidate.accountUid, '软件授权自动绑定', ts)
      }

      const tokenUid = 'ct-' + randomUUID()
      db.prepare(`
        INSERT INTO auth_client_tokens
          (token_uid, instance_uid, school_uid, app_code, tier, account_uid, credential_version, token_hash, expires_at, created_at)
        VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, ?)
      `).run(
        tokenUid,
        activeInstanceUid,
        input.schoolUid,
        input.appCode,
        candidate.accountUid,
        candidate.credentialVersion,
        hash,
        expiresAt,
        ts,
      )

      writeAudit.run(
        input.schoolUid,
        'client_license_session_issued',
        JSON.stringify({ instanceUid: activeInstanceUid, appCode: input.appCode, label }),
        candidate.accountUid,
        candidate.displayName,
        ts,
      )
      return activeInstanceUid
    }).immediate()

    return {
      instanceUid,
      token: raw,
      expiresAt,
      account: {
        accountUid: candidate.accountUid,
        loginName: candidate.loginName,
        displayName: candidate.displayName,
        roles,
      },
    }
  }

  return {
    listInstances,
    issueInstance,
    rotateInstanceToken,
    revokeInstance,
    restoreInstance,
    verifyBearerToken,
    touchInstanceUsage,
    loginUserToken,
    issueLicenseSession,
    revokeTokenByHash,
    checkIdempotency,
    saveIdempotency,
  }
}
