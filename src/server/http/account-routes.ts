import { randomBytes } from 'node:crypto'
import express, { type RequestHandler } from 'express'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { buildAccountImportPreview, importAccounts } from '../auth/account-preview.js'
import { isRoleForScope, readAccountByLoginName, setAccountDisabled, storeImportedAccount } from '../auth/accounts.js'
import { hashNewPassword } from '../auth/legacy-passwords.js'
import type { AccountGrant } from '../auth/accounts.js'
import {
  listPlatformSchools, readVerificationEvents, schoolVerificationAvailable, setSchoolVerification,
} from '../licensing/school-verification.js'
import { readRegion } from '../regions.js'
import { readSessionCookie } from './auth-routes.js'

// 20 characters from a 56-symbol alphabet without look-alikes (0/O/o, 1/l/I); rejection sampling keeps it uniform.
const passwordAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'
function initialPassword() {
  let result = ''
  while (result.length < 20) {
    for (const byte of randomBytes(32)) if (byte < 224 && result.length < 20) result += passwordAlphabet[byte % 56]
  }
  return result
}

// Platform-administrator account management: list accounts, adjust school grants, disable accounts.
// Reuses the existing account import preview validation; the UI never shows credential material.
export function createAccountRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'account_admin_denied' })
    else {
      response.locals.accountUid = session.accountUid
      response.locals.accountName = session.displayName
      response.locals.vendor = session.grants.some(grant => grant.scope === 'platform' && grant.role === 'platform_admin')
      next()
    }
  }
  // Confirming an unverified school is the vendor's decision (plan 3.3), so only the platform administrator may do it.
  const vendorOnly: RequestHandler = (_request, response, next) => {
    if (response.locals.vendor === true) next()
    else response.status(403).json({ error: 'vendor_only' })
  }
  const writeGuard: RequestHandler = (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }

  router.get('/', gate, (_request, response) => {
    const rows = db.prepare<[], { accountUid: string; loginName: string; displayName: string; disabled: number; mustChangePassword: number; schoolUid: string | null; scope: string; role: string }>(`
      SELECT a.account_uid AS accountUid, a.login_name AS loginName, a.display_name AS displayName,
             a.disabled, a.must_change_password AS mustChangePassword, m.school_uid AS schoolUid, m.scope, m.role
      FROM auth_accounts a
      LEFT JOIN auth_memberships m ON m.account_uid = a.account_uid
      ORDER BY a.login_name, m.scope, m.school_uid, m.role`).all()
    const accounts = new Map<string, { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: { scope: string; schoolUid: string | null; role: string }[] }>()
    for (const row of rows) {
      let account = accounts.get(row.accountUid)
      if (!account) { account = { accountUid: row.accountUid, loginName: row.loginName, displayName: row.displayName, disabled: Boolean(row.disabled), mustChangePassword: Boolean(row.mustChangePassword), grants: [] }; accounts.set(row.accountUid, account) }
      if (row.scope) account.grants.push({ scope: row.scope, schoolUid: row.schoolUid, role: row.role })
    }
    response.json({ accounts: [...accounts.values()] })
  })

  router.put('/:accountUid/disabled', gate, writeGuard, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const disabled = (request.body as { disabled?: unknown } | null)?.disabled
    if (typeof disabled !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
    const target = String(request.params.accountUid)
    if (disabled) {
      // D-56: an administrator cannot lock themselves out, and the last enabled platform administrator is never disabled
      // (with the self check this only matters if a disabled administrator still held a session; kept as a second guard).
      if (target === response.locals.accountUid) { response.status(409).json({ error: 'self', message: '不能禁用自己的账号' }); return }
      const isPlatformAdmin = (uid: string) => Boolean(db.prepare(
        "SELECT 1 FROM auth_memberships WHERE account_uid = ? AND scope = 'platform' AND role = 'platform_admin'").get(uid))
      if (isPlatformAdmin(target)) {
        if (response.locals.vendor !== true) { response.status(403).json({ error: 'vendor_only', message: '只有平台管理员能禁用平台管理员' }); return }
        const others = db.prepare<[string], { n: number }>(`SELECT count(DISTINCT a.account_uid) AS n FROM auth_accounts a
          JOIN auth_memberships m ON m.account_uid = a.account_uid AND m.scope = 'platform' AND m.role = 'platform_admin'
          WHERE a.disabled = 0 AND a.account_uid <> ?`).get(target)?.n ?? 0
        if (others === 0) { response.status(409).json({ error: 'last_platform_admin', message: '不能禁用最后一个平台管理员' }); return }
      }
    }
    response.json({ ok: setAccountDisabled(db, target, disabled) })
  })

  router.get('/preview', gate, (request, response) => {
    const region = readRegion(db)
    const rows = JSON.parse(String(request.query.rows ?? '[]')) as unknown as Parameters<typeof buildAccountImportPreview>[1]['rows']
    if (!region || !Array.isArray(rows) || rows.length === 0) { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(buildAccountImportPreview(db, { regionUid: region.uid, rows }))
  })

  router.post('/import', gate, writeGuard, express.json({ limit: '1mb', inflate: false }), (request, response) => {
    const region = readRegion(db)
    const rows = (request.body as { rows?: unknown } | null)?.rows
    if (!region || !Array.isArray(rows) || rows.length === 0) { response.status(400).json({ error: 'invalid_body' }); return }
    try {
      const preview = buildAccountImportPreview(db, { regionUid: region.uid, rows: rows as Parameters<typeof buildAccountImportPreview>[1]['rows'] })
      if (preview.records.some(record => record.status === 'needs-review')) { response.status(409).json({ error: 'conflict', message: '账号预览需要先核对' }); return }
      response.json(importAccounts(db, { regionUid: region.uid, rows: rows as Parameters<typeof importAccounts>[1]['rows'] }))
    } catch (error) {
      response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '账号导入不正确' })
    }
  })

  router.get('/schools', gate, (_request, response) => {
    response.json({ schools: listPlatformSchools(db), canVerify: response.locals.vendor === true && schoolVerificationAvailable(db) })
  })

  router.get('/schools/:schoolUid/verification-events', gate, (request, response) => {
    if (!schoolVerificationAvailable(db)) { response.status(404).json({ error: 'not_available' }); return }
    response.json({ events: readVerificationEvents(db, String(request.params.schoolUid)) })
  })

  router.put('/schools/:schoolUid/verification', gate, vendorOnly, writeGuard, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    if (!schoolVerificationAvailable(db)) { response.status(404).json({ error: 'not_available' }); return }
    const body = request.body as { verification?: unknown; reason?: unknown } | null
    if (!body || (body.verification !== 'verified' && body.verification !== 'unverified') || typeof body.reason !== 'string') {
      response.status(400).json({ error: 'invalid_body' }); return
    }
    const result = setSchoolVerification(db, { schoolUid: String(request.params.schoolUid), verification: body.verification, reason: body.reason,
      actorAccountUid: String(response.locals.accountUid), actorName: String(response.locals.accountName), now: now() })
    if (result.ok) { response.json({ ok: true }); return }
    const messages = { not_found: '找不到这所学校', not_provisioned: '这所学校不是由授权开通的，无需确认', unchanged: '状态没有变化', invalid_reason: '请填写 1 到 200 字的依据' }
    response.status(result.failure === 'not_found' ? 404 : result.failure === 'invalid_reason' ? 400 : 409)
      .json({ error: result.failure, message: messages[result.failure] })
  })

  // A school account created here gets a server-generated initial password that is shown once and must be changed at first sign-in.
  router.post('/school-accounts', gate, writeGuard, express.json({ limit: '4kb', inflate: false }), async (request, response, next) => {
    try {
      const body = request.body as { loginName?: unknown; displayName?: unknown; schoolUid?: unknown; roles?: unknown } | null
      const loginName = typeof body?.loginName === 'string' ? body.loginName.trim() : ''
      const displayName = typeof body?.displayName === 'string' && body.displayName.trim() ? body.displayName.trim() : loginName
      const schoolUid = typeof body?.schoolUid === 'string' ? body.schoolUid : ''
      const roles = Array.isArray(body?.roles) ? [...new Set(body.roles)] : []
      if (!/^[A-Za-z0-9._-]{3,64}$/.test(loginName) || displayName.length > 64 || !schoolUid || roles.length === 0 ||
          !roles.every(role => isRoleForScope('school', role))) {
        response.status(400).json({ error: 'invalid_body', message: '登录名为 3 到 64 位字母、数字或 ._-，并至少选择一个岗位' }); return
      }
      if (!db.prepare("SELECT 1 FROM org_schools WHERE school_uid = ? AND status <> 'inactive'").get(schoolUid)) {
        response.status(400).json({ error: 'unknown_school', message: '找不到这所学校或学校已停用' }); return
      }
      if (readAccountByLoginName(db, loginName)) { response.status(409).json({ error: 'login_taken', message: '登录名已被使用' }); return }
      const password = initialPassword()
      const passwordHash = await hashNewPassword(password)
      const grants: AccountGrant[] = (roles as string[]).map(role => ({ scope: 'school', schoolUid, role, validFrom: now(), validUntil: null }))
      try {
        storeImportedAccount(db, { system: 'platform', table: 'auth_accounts', id: loginName },
          { loginName, displayName, passwordAlgorithm: 'bcrypt', passwordHash, disabled: 0, mustChangePassword: 1 }, grants)
      } catch (error) {
        // A concurrent request may have taken the login name between the check and the insert.
        if (readAccountByLoginName(db, loginName)) { response.status(409).json({ error: 'login_taken', message: '登录名已被使用' }); return }
        throw error
      }
      response.status(201).json({ loginName, initialPassword: password })
    } catch (error) { next(error) }
  })

  // Server-generated temporary passwords, following the authorization service rule.
  router.post('/temporary-password', gate, writeGuard, express.json({ limit: '4kb', inflate: false }), (_request, response) => {
    response.json({ password: randomBytes(18).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 16) })
  })

  return router
}
