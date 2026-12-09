import { createHash, createHmac, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import express, { type Express, type Request, type RequestHandler } from 'express'
import { readSession, revokeSession, startSession } from '../auth/sessions.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from '../http/school-access.js'
import { expiredModules, isModuleActive, licenseGraceMs } from '../licensing/claims.js'
import { importPayeesIntoDirectory, parsePayeeImportFile, readMultipartSingleFile } from './payee-import.js'

// Invoices: the legacy invoice module (vendor/invoice-legacy, byte-identical to the one running in production) is mounted
// as it is, so the mobile mini-program and desktop protocols stay exactly compatible. It keeps its own SQLite file
// (tables fpgl_*), written only by this process. Decision D-36: replaced by native fin_* tables later, not now.
//   /api/fpgl/mp/*       mini-program (its own account sessions)         unchanged
//   /api/fpgl/desktop/*  payroll desktop (shared desktop token)          unchanged
//   /api/fpgl/web/*      school staff in the browser: the platform session is checked here (school, role, licensed module),
//                        then a 30 second bridge token is issued in-process, which is what the module expects.
export interface InvoiceOptions {
  db: PlatformDatabase
  sessionSecret: string
  desktopToken: string
  webBridgeSecret: string
  attachmentDir: string
  wechatAppId?: string
  wechatAppSecret?: string
  shulianyunAppCode?: string
  verifyOnCapture?: boolean
}

interface LegacyModule {
  registerFpglInvoiceSyncRoutes(app: Express, db: PlatformDatabase, options: Record<string, unknown>): void
}

// The legacy module falls back to development secrets when none are given; the platform never allows that.
const devDefaults = new Set(['dev-session-secret', 'dev-desktop-token'])

function checkSecret(name: string, value: unknown, length: number) {
  if (typeof value !== 'string' || value.length < length || devDefaults.has(value)) throw new Error(`The invoice ${name} must be at least ${length} characters and not a development default`)
}

const legacyBridgeRoles: Record<string, 'finance' | 'admin' | 'registrar'> = { school_invoice: 'finance', school_finance: 'finance', school_admin: 'admin', school_hr: 'registrar', school_cashier: 'finance', school_ledger: 'finance' }
const strictBridgeRoles: Record<string, 'finance'> = { school_invoice: 'finance', school_cashier: 'finance', school_ledger: 'finance' }

export function mountInvoices(app: Express, platformDb: PlatformDatabase, options: InvoiceOptions, gateOptions: GateOptions) {
  checkSecret('session secret', options.sessionSecret, 32)
  checkSecret('desktop token', options.desktopToken, 24)
  checkSecret('web bridge secret', options.webBridgeSecret, 32)
  if (!options.attachmentDir.trim()) throw new Error('The invoice attachment directory is required')

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const legacy = require(join(__dirname, '..', '..', '..', 'vendor', 'invoice-legacy', 'fpgl-invoice-sync.js')) as LegacyModule
  const gate = createSchoolGate(gateOptions)
  const bridgeRoles: Record<string, 'finance' | 'admin' | 'registrar'> = hasPlatformMigration(platformDb, 38) ? strictBridgeRoles : legacyBridgeRoles
  const fallbackRowid = platformDb.prepare<[string], number>('SELECT rowid FROM auth_accounts WHERE account_uid = ?').pluck()
  function actorNumber(accountUid: string): number | undefined {
    if (!hasPlatformMigration(platformDb, 29) || platformDb.readonly) return fallbackRowid.get(accountUid)
    const existing = platformDb.prepare<[string], number>('SELECT actor_no FROM auth_invoice_actors WHERE account_uid = ?').pluck().get(accountUid)
    if (existing) return existing
    return platformDb.transaction(() => {
      const again = platformDb.prepare<[string], number>('SELECT actor_no FROM auth_invoice_actors WHERE account_uid = ?').pluck().get(accountUid)
      if (again) return again
      if (!platformDb.prepare('SELECT 1 FROM auth_accounts WHERE account_uid = ?').get(accountUid)) return undefined
      const legacyId = platformDb.prepare<[string], string>(
        "SELECT source_id FROM migration_account_id_map WHERE target_uid = ? AND source_system = 'travel' AND source_table = 'users' ORDER BY source_id LIMIT 1",
      ).pluck().get(accountUid)
      let assigned: number | undefined
      if (legacyId && /^[1-9][0-9]*$/.test(legacyId)) {
        const candidate = Number(legacyId)
        const taken = platformDb.prepare<[number], number>('SELECT 1 FROM auth_invoice_actors WHERE actor_no = ?').pluck().get(candidate)
        if (!taken) assigned = candidate
      }
      if (!assigned) {
        const maxStored = platformDb.prepare<[], number | null>('SELECT max(actor_no) FROM auth_invoice_actors').pluck().get() ?? 0
        assigned = Math.max(maxStored, 100000) + 1
      }
      platformDb.prepare('INSERT INTO auth_invoice_actors (account_uid, actor_no) VALUES (?, ?)').run(accountUid, assigned)
      return assigned
    }).immediate()
  }
  const financeCodeOf = platformDb.prepare<[string], string>(
    "SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1",
  ).pluck()
  // Prepared lazily: the module creates its tables when its routes are registered.
  let unitByCodeStmt: ReturnType<typeof options.db.prepare<[string], { id: string; name: string }>> | undefined
  let unitByNameStmt: ReturnType<typeof options.db.prepare<[string], { id: string; code: string }>> | undefined
  let unitByIdStmt: ReturnType<typeof options.db.prepare<[string], { id: string; code: string | null }>> | undefined
  let activeUnitsByCodeStmt: ReturnType<typeof options.db.prepare<[string], { id: string }>> | undefined
  let captureSyncStateStmt: ReturnType<typeof options.db.prepare<[string, string], { status: string | null; desktop_invoice_id: string | null }>> | undefined
  const findUnitByCode = (code: string) => (unitByCodeStmt ??= options.db.prepare<[string], { id: string; name: string }>("SELECT id, name FROM fpgl_units WHERE code = ? AND status = 'active'")).get(code)
  const findUnitByName = (name: string) => (unitByNameStmt ??= options.db.prepare<[string], { id: string; code: string }>("SELECT id, code FROM fpgl_units WHERE name = ? AND status = 'active'")).get(name)
  const findUnitById = (id: string) => (unitByIdStmt ??= options.db.prepare<[string], { id: string; code: string | null }>('SELECT id, code FROM fpgl_units WHERE id = ?')).get(id)
  const findActiveUnitsByCode = (code: string) => (activeUnitsByCodeStmt ??= options.db.prepare<[string], { id: string }>("SELECT id FROM fpgl_units WHERE code = ? AND status = 'active'")).all(code)
  const isCaptureDesktopSynced = (captureId: string, tenantId: string): boolean => {
    const row = (captureSyncStateStmt ??= options.db.prepare<[string, string], { status: string | null; desktop_invoice_id: string | null }>(
      'SELECT status, desktop_invoice_id FROM fpgl_invoice_captures WHERE id = ? AND tenant_id = ?',
    )).get(captureId, tenantId)
    return Boolean(row && (row.status === 'imported' || (row.desktop_invoice_id && row.desktop_invoice_id.trim() !== '')))
  }

  const schoolByFinanceCode = platformDb.prepare<[string], string>(
    "SELECT i.school_uid FROM org_school_identifiers i JOIN org_schools s ON s.school_uid = i.school_uid WHERE i.scheme = 'finance_code' AND i.value = ? AND s.status = 'active'",
  ).pluck()
  const hasLicensing = hasPlatformMigration(platformDb, 14)
  const expectedDesktopDigest = createHash('sha256').update(options.desktopToken).digest()

  // Bounded rate limiter for /api/fpgl/mp/session & /password to guard against brute-force guessing.
  const mpHits = new Map<string, number[]>()
  let mpLastPrune = 0
  const allowMp = (key: string, limit: number, windowMs: number) => {
    const t = gateOptions.now()
    if (mpHits.size >= 4096 || (mpHits.size > 256 && t - mpLastPrune >= 60_000)) {
      for (const [k, stamps] of mpHits) {
        const alive = stamps.filter(s => t - s < windowMs)
        if (alive.length) mpHits.set(k, alive)
        else mpHits.delete(k)
      }
      mpLastPrune = t
    }
    const recent = (mpHits.get(key) ?? []).filter(s => t - s < windowMs)
    if (recent.length >= limit) { mpHits.set(key, recent); return false }
    if (!mpHits.has(key) && mpHits.size >= 4096) {
      const oldest = mpHits.keys().next().value
      if (oldest !== undefined) mpHits.delete(oldest)
    }
    mpHits.set(key, [...recent, t])
    return true
  }

  const checkSchoolInvoiceLicense = (financeCode: string | null | undefined, write: boolean): 'ok' | 'module_inactive' | 'module_expired' => {
    if (!gateOptions.licenseEnforcement || !hasLicensing || !financeCode) return 'ok'
    const schoolUid = schoolByFinanceCode.get(financeCode)
    if (!schoolUid) return 'ok'
    const t = gateOptions.now()
    if (isModuleActive(platformDb, schoolUid, 'invoice', t, licenseGraceMs)) return 'ok'
    const expired = expiredModules(platformDb, schoolUid, t, licenseGraceMs).includes('invoice')
    if (expired && !write) return 'ok'
    return expired ? 'module_expired' : 'module_inactive'
  }

  const DESKTOP_SESSION_TTL_MS = 30 * 86_400_000
  const desktopFinanceRoles = new Set(['school_cashier', 'school_ledger', 'school_invoice', 'school_finance'])
  const activeSchoolByUid = platformDb.prepare<[string], { school_uid: string; name: string }>(
    "SELECT school_uid, name FROM org_schools WHERE school_uid = ? AND status = 'active'",
  )

  type ResolvedDesktopSchool = { schoolUid: string; schoolName: string; financeCode: string }
  function resolveDesktopFinanceSchool(
    grants: ReadonlyArray<{ scope: string; schoolUid: string | null; role: string }>,
    requestedCode: string,
  ): { ok: true; school: ResolvedDesktopSchool } | { ok: false; error: string; message: string } {
    const seen = new Set<string>()
    const schools: ResolvedDesktopSchool[] = []
    for (const grant of grants) {
      if (grant.scope !== 'school' || !grant.schoolUid || !desktopFinanceRoles.has(grant.role)) continue
      if (seen.has(grant.schoolUid)) continue
      seen.add(grant.schoolUid)
      const school = activeSchoolByUid.get(grant.schoolUid)
      if (!school) continue
      const financeCode = financeCodeOf.get(school.school_uid) ?? ''
      if (!/^\d{6}$/.test(financeCode)) continue
      schools.push({ schoolUid: school.school_uid, schoolName: school.name, financeCode })
    }
    if (!schools.length) {
      return { ok: false, error: 'role_not_allowed', message: '该账号没有有效的学校财务或发票管理权限（或所属学校未配置 6 位财政编码）' }
    }
    const cleanCode = requestedCode.trim()
    if (cleanCode) {
      const matched = schools.find(item => item.financeCode === cleanCode)
      if (!matched) {
        return { ok: false, error: 'school_mismatch', message: `该账号无权访问当前单位（${cleanCode}）` }
      }
      return { ok: true, school: matched }
    }
    if (schools.length > 1) {
      return { ok: false, error: 'school_required', message: '该账号关联多个学校，请先在客户端「单位设置」中填写 6 位单位代码后再配对' }
    }
    return { ok: true, school: schools[0] }
  }

  app.use('/api/fpgl', express.json({ limit: '2mb', inflate: false }))

  // Desktop pairing via unified school finance/invoice account (loginName + password -> 30-day auth_sessions token).
  app.post('/api/fpgl/desktop/session', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const forwarded = request.get('X-Forwarded-For')?.split(',')[0].trim()
    const client = forwarded || request.socket.remoteAddress || 'unknown'
    const loginName = String(request.body?.loginName ?? request.body?.username ?? request.body?.account ?? '').trim()
    const password = String(request.body?.password ?? '')
    const unitCode = String(request.body?.unitCode ?? request.headers['x-tenant-code'] ?? '').trim()
    if (!allowMp('desktop:ip:' + client, 15, 60_000) || (loginName && !allowMp('desktop:acct:' + loginName.toLowerCase(), 10, 60_000))) {
      response.status(429).json({ error: 'rate_limited', message: '登录尝试过于频繁，请稍后再试' })
      return
    }
    if (!loginName || !password) {
      response.status(400).json({ error: 'credentials_required', message: '请输入登录名和密码' })
      return
    }
    const now = gateOptions.now()
    const started = await startSession(platformDb, loginName, password, now, DESKTOP_SESSION_TTL_MS)
    if (!started) {
      response.status(401).json({ error: 'invalid_credentials', message: '账号或密码错误，或账号已停用' })
      return
    }
    const state = readSession(platformDb, started.token, now)
    if (!state) {
      revokeSession(platformDb, started.token, now)
      response.status(401).json({ error: 'invalid_credentials', message: '账号会话不可用' })
      return
    }
    if (state.state === 'password-change-required') {
      revokeSession(platformDb, started.token, now)
      response.status(403).json({ error: 'password_change_required', message: '该账号需先在网页端修改初始密码后再配对桌面端' })
      return
    }
    const resolved = resolveDesktopFinanceSchool(state.grants, unitCode)
    if (!resolved.ok) {
      revokeSession(platformDb, started.token, now)
      response.status(403).json({ error: resolved.error, message: resolved.message })
      return
    }
    const lic = checkSchoolInvoiceLicense(resolved.school.financeCode, false)
    if (lic !== 'ok') {
      revokeSession(platformDb, started.token, now)
      response.status(403).json({ error: lic, message: lic === 'module_expired' ? '本校发票模块授权已到期，当前仅可查看' : '本校尚未开通发票模块授权' })
      return
    }
    response.json({
      token: started.token,
      expiresAt: started.expiresAt,
      loginName: state.loginName,
      displayName: state.displayName,
      schoolUid: resolved.school.schoolUid,
      schoolCode: resolved.school.financeCode,
      schoolName: resolved.school.schoolName,
    })
  })

  app.delete('/api/fpgl/desktop/session', (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const auth = String(request.headers.authorization ?? '')
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    if (token) revokeSession(platformDb, token, gateOptions.now())
    response.json({ ok: true })
  })

  // Desktop authentication: supports both unified school finance/invoice session tokens (bound to that school)
  // and the legacy shared desktop token (constant-time compare), plus licence enforcement and unit alignment.
  const desktopGuard: RequestHandler = (request, response, next) => {
    const auth = String(request.headers.authorization ?? '')
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    if (!token) {
      response.status(401).json({ error: 'Invalid desktop token' })
      return
    }
    if (hasPlatformMigration(platformDb, 39)) {
      response.status(403).json({
        error: 'desktop_reimbursement_retired',
        message: '报账业务已迁至服务中台网页端办理，桌面软件不再拉取或同步发票',
      })
      return
    }
    const actualDigest = createHash('sha256').update(token).digest()
    const isStaticDesktopToken = timingSafeEqual(actualDigest, expectedDesktopDigest)
    const rawId = request.headers['x-tenant-id']
    const rawCode = request.headers['x-tenant-code']
    const tenantId = typeof rawId === 'string' ? rawId.trim() : ''
    const tenantCode = typeof rawCode === 'string' ? rawCode.trim() : ''
    const isWrite = request.method !== 'GET' && request.method !== 'HEAD'

    if (isStaticDesktopToken) {
      const resolvedCode = tenantCode || (tenantId ? findUnitById(tenantId)?.code ?? '' : '')
      const lic = checkSchoolInvoiceLicense(resolvedCode, isWrite)
      if (lic !== 'ok') {
        response.status(403).json({ error: lic, message: lic === 'module_expired' ? '本校发票模块授权已到期，当前仅可查看' : '本校尚未开通发票模块授权' })
        return
      }
      if (tenantId && tenantCode && !findUnitById(tenantId)) {
        const existing = findActiveUnitsByCode(tenantCode)
        if (existing.length === 1) request.headers['x-tenant-id'] = existing[0].id
      }
      next()
      return
    }

    const session = readSession(platformDb, token, gateOptions.now())
    if (!session || session.state !== 'active') {
      response.status(401).json({ error: 'Invalid desktop token' })
      return
    }
    const resolved = resolveDesktopFinanceSchool(session.grants, tenantCode)
    if (!resolved.ok) {
      response.status(403).json({ error: resolved.error, message: resolved.message })
      return
    }
    const lic = checkSchoolInvoiceLicense(resolved.school.financeCode, isWrite)
    if (lic !== 'ok') {
      response.status(403).json({ error: lic, message: lic === 'module_expired' ? '本校发票模块授权已到期，当前仅可查看' : '本校尚未开通发票模块授权' })
      return
    }
    const existingByCode = findActiveUnitsByCode(resolved.school.financeCode)
    const boundTenantId = existingByCode.length === 1 ? existingByCode[0].id : ('unt_' + resolved.school.financeCode)
    request.headers.authorization = 'Bearer ' + options.desktopToken
    request.headers['x-tenant-id'] = boundTenantId
    request.headers['x-tenant-code'] = resolved.school.financeCode
    request.headers['x-tenant-name'] = encodeURIComponent(resolved.school.schoolName)
    next()
  }
  app.use('/api/fpgl/desktop', desktopGuard)

  // Mini-program login/password rate limit and per-school licence check.
  const mpAuthRateLimit: RequestHandler = (request, response, next) => {
    const forwarded = request.get('X-Forwarded-For')?.split(',')[0].trim()
    const client = forwarded || request.socket.remoteAddress || 'unknown'
    const acct = String(request.body?.account ?? request.body?.username ?? '').trim().toLowerCase()
    if (!allowMp('mp:ip:' + client, 15, 60_000) || (acct && !allowMp('mp:acct:' + acct, 10, 60_000))) {
      response.status(429).json({ error: '操作过于频繁，请稍后再试' })
      return
    }
    next()
  }
  app.post('/api/fpgl/mp/session', mpAuthRateLimit)
  const invoicePhoneAccount = hasPlatformMigration(platformDb, 42)
    ? platformDb.prepare<[string], { accountUid: string; loginName: string; schoolUid: string }>(`
      SELECT a.account_uid AS accountUid, a.login_name AS loginName, p.school_uid AS schoolUid
      FROM auth_invoice_mobile_phones p JOIN auth_accounts a USING (account_uid)
      WHERE p.phone = ? AND NOT EXISTS (
        SELECT 1 FROM auth_accounts other WHERE other.login_name = p.phone AND other.account_uid <> a.account_uid
      )
    `)
    : undefined
  // Allow unified school finance/invoice accounts to log directly into the mini-program without modifying the mini-program:
  // verify against platform auth_accounts, sync a matching fpgl_mobile_accounts mirror + unit bindings, then delegate to legacy.
  app.post('/api/fpgl/mp/session', async (request, response, next) => {
    try {
      const submittedName = String(request.body?.account ?? request.body?.username ?? '').trim()
      const password = String(request.body?.password ?? '')
      if (!submittedName || !password) { next(); return }
      const binding = invoicePhoneAccount?.get(submittedName)
      const loginName = binding?.loginName ?? submittedName
      const rejectLogin = () => {
        if (binding) response.status(401).json({ error: '账号或密码错误' })
        else next()
      }
      const now = gateOptions.now()
      const started = await startSession(platformDb, loginName, password, now, 60_000)
      if (!started) { rejectLogin(); return }
      const state = readSession(platformDb, started.token, now)
      revokeSession(platformDb, started.token, now)
      if (!state || state.state !== 'active') { rejectLogin(); return }
      if (binding && (state.accountUid !== binding.accountUid
        || invoicePhoneAccount?.get(submittedName)?.schoolUid !== binding.schoolUid
        || state.grants.some(grant => grant.scope !== 'school' || grant.schoolUid !== binding.schoolUid))) {
        rejectLogin()
        return
      }

      const seen = new Set<string>()
      const schools: ResolvedDesktopSchool[] = []
      for (const grant of state.grants) {
        if (grant.scope !== 'school' || !grant.schoolUid || !desktopFinanceRoles.has(grant.role)) continue
        if (binding && grant.role !== 'school_cashier') continue
        if (seen.has(grant.schoolUid)) continue
        seen.add(grant.schoolUid)
        const school = activeSchoolByUid.get(grant.schoolUid)
        if (!school) continue
        const financeCode = financeCodeOf.get(school.school_uid) ?? ''
        if (!/^\d{6}$/.test(financeCode)) continue
        if (checkSchoolInvoiceLicense(financeCode, false) !== 'ok') continue
        schools.push({ schoolUid: school.school_uid, schoolName: school.name, financeCode })
      }
      if (!schools.length) { rejectLogin(); return }

      const normalizedUser = loginName.toLowerCase()
      const stamp = new Date(now).toISOString()
      const salt = randomBytes(16).toString('base64url')
      const derived = pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('base64url')
      const legacyHash = `pbkdf2_sha256$120000$${salt}$${derived}`
      const displayName = (state.displayName || loginName).slice(0, 80)

      const existingAcct = options.db.prepare<[string], { id: string }>(
        'SELECT id FROM fpgl_mobile_accounts WHERE username = ?',
      ).get(normalizedUser)
      let accountId = existingAcct?.id
      if (accountId) {
        options.db.prepare(
          "UPDATE fpgl_mobile_accounts SET password_hash = ?, display_name = ?, status = 'active', updated_at = ? WHERE id = ?",
        ).run(legacyHash, displayName, stamp, accountId)
      } else {
        accountId = 'acct_' + randomUUID().replace(/-/g, '').slice(0, 16)
        options.db.prepare(
          "INSERT INTO fpgl_mobile_accounts (id, username, password_hash, display_name, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
        ).run(accountId, normalizedUser, legacyHash, displayName, stamp, stamp)
      }

      for (const school of schools) {
        let unitId = findUnitByCode(school.financeCode)?.id
        if (!unitId) {
          const preferredId = 'unt_' + school.financeCode
          unitId = findUnitById(preferredId) ? 'unit_' + randomUUID() : preferredId
          options.db.prepare("INSERT INTO fpgl_units (id, name, code, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
            .run(unitId, school.schoolName, school.financeCode, stamp, stamp)
        }
        options.db.prepare(
          "INSERT OR IGNORE INTO fpgl_mobile_account_units (id, account_id, tenant_id, role, status, created_at, updated_at) VALUES (?, ?, ?, 'owner', 'active', ?, ?)",
        ).run('mau_' + randomUUID().replace(/-/g, '').slice(0, 16), accountId, unitId, stamp, stamp)
        options.db.prepare(
          "UPDATE fpgl_mobile_account_units SET role = 'owner', status = 'active', updated_at = ? WHERE account_id = ? AND tenant_id = ?",
        ).run(stamp, accountId, unitId)
      }
      if (binding) request.body = { ...request.body, account: loginName }
      next()
    } catch (error) {
      next(error)
    }
  })
  app.post('/api/fpgl/mp/password', mpAuthRateLimit)
  app.use('/api/fpgl/mp', (request, response, next) => {
    const rawTenant = typeof request.query?.tenant_id === 'string' ? request.query.tenant_id.trim()
      : typeof request.body?.tenant_id === 'string' ? request.body.tenant_id.trim() : ''
    if (rawTenant) {
      const unitCode = findUnitById(rawTenant)?.code ?? null
      const lic = checkSchoolInvoiceLicense(unitCode, request.method !== 'GET' && request.method !== 'HEAD')
      if (lic !== 'ok') {
        response.status(403).json({ error: lic, message: lic === 'module_expired' ? '本校发票模块授权已到期，当前仅可查看' : '本校尚未开通发票模块授权' })
        return
      }
    }
    next()
  })

  // Browser access: the platform session decides who the caller is; the client-supplied Authorization header is discarded.
  const bridge: RequestHandler = (request, response, next) => {
    delete request.headers.authorization
    const schoolUid = request.get('X-School-Uid') ?? ''
    if (!schoolUid) { response.status(400).json({ error: 'school_required' }); return }
    request.params = { ...request.params, schoolUid }
    gate.requireSchool(Object.keys(bridgeRoles), 'invoice', request.method !== 'GET' && request.method !== 'HEAD')(request, response, error => {
      if (error) { next(error); return }
      const access = response.locals.access as SchoolAccess
      const financeCode = financeCodeOf.get(access.school.schoolUid) ?? ''
      if (!/^\d{6}$/.test(financeCode)) {
        response.status(400).json({ error: 'finance_code_required', message: '本校尚未配置 6 位财政编码，请先由管理员在“学校与账号”中补填财政编码' })
        return
      }
      const role = bridgeRoles[access.roles.find(item => bridgeRoles[item]) ?? '']
      const number = actorNumber(access.accountUid)
      if (!role || !number) { response.status(403).json({ error: 'role_not_allowed' }); return }
      // The module addresses a school through an invoice unit whose code is the school's 6-digit finance code.
      // Use the desktop client's deterministic unt_<6-digit-code> ID when creating a new unit so web-first and
      // desktop-first flows converge on the exact same fpgl_units row.
      const stamp = new Date(gateOptions.now()).toISOString()
      if (!access.readOnly) {
        const byCode = findUnitByCode(financeCode)
        if (byCode) {
          if (byCode.name !== access.school.name) {
            options.db.prepare('UPDATE fpgl_units SET name = ?, updated_at = ? WHERE id = ?').run(access.school.name, stamp, byCode.id)
          }
        } else {
          const byName = findUnitByName(access.school.name)
          if (byName) {
            options.db.prepare('UPDATE fpgl_units SET code = ?, updated_at = ? WHERE id = ?').run(financeCode, stamp, byName.id)
          } else {
            const preferredId = 'unt_' + financeCode
            const unitId = findUnitById(preferredId) ? 'unit_' + randomUUID() : preferredId
            options.db.prepare("INSERT INTO fpgl_units (id, name, code, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
              .run(unitId, access.school.name, financeCode, stamp, stamp)
          }
        }
      }
      const body = Buffer.from(JSON.stringify({ kind: 'invoice-web', sub: 'web:' + number, role, schoolCode: financeCode, exp: Math.floor(Date.now() / 1000) + 30 })).toString('base64url')
      request.headers.authorization = 'Bearer ' + body + '.' + createHmac('sha256', options.webBridgeSecret).update(body).digest('base64url')
      next()
    })
  }
  app.use('/api/fpgl/web', bridge)

  // Once an invoice has been synced/imported into the desktop client, lock web edits and attachment uploads (read-only on web).
  const tenantIdForRequest = (response: express.Response): string | null => {
    const access = response.locals.access as SchoolAccess | undefined
    if (!access) return null
    const financeCode = financeCodeOf.get(access.school.schoolUid) ?? ''
    if (!financeCode) return null
    return findUnitByCode(financeCode)?.id ?? null
  }
  const blockIfDesktopSynced: RequestHandler = (request, response, next) => {
    const captureId = String(request.params.id ?? '').trim()
    const tenantId = tenantIdForRequest(response)
    if (captureId && tenantId && isCaptureDesktopSynced(captureId, tenantId)) {
      response.status(409).json({
        error: '该发票已同步入账至电脑端，网页端已锁定为只读，不能再修改或上传附件。',
        code: 'desktop_synced_locked',
      })
      return
    }
    next()
  }
  app.post('/api/fpgl/web/invoices/:id/workflow', blockIfDesktopSynced)
  app.post('/api/fpgl/web/invoices/:id/attachments', blockIfDesktopSynced)
  app.post('/api/fpgl/web/invoices/excel-apply', (request, response, next) => {
    const tenantId = tenantIdForRequest(response)
    const rows = Array.isArray(request.body?.rows) ? request.body.rows as { id?: unknown }[] : []
    if (tenantId && rows.some(row => typeof row?.id === 'string' && isCaptureDesktopSynced(row.id, tenantId))) {
      response.status(409).json({
        error: '批次中包含已同步入账至电脑端的发票，已锁定为只读，整批未修改。',
        code: 'desktop_synced_locked',
      })
      return
    }
    next()
  })

  app.get('/api/fpgl/web/payees', (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const tenantId = tenantIdForRequest(response)
    if (!tenantId) { response.json({ items: [] }); return }
    const q = String(request.query.q ?? '').trim()
    if (q.length > 120) { response.status(400).json({ error: '查询内容过长' }); return }
    const rows = options.db.prepare<[string], { source_uid: string; payee_name: string; payee_bank: string; payee_account: string; state: string; merged_into: string | null }>(
      "SELECT source_uid, payee_name, payee_bank, payee_account, state, merged_into FROM fpgl_payee_directory WHERE tenant_id = ? AND state = 'active' AND merged_into IS NULL ORDER BY payee_name, source_uid",
    ).all(tenantId)
    const lower = q.toLowerCase()
    const items = q
      ? rows.filter(row => row.payee_name.toLowerCase().includes(lower) || row.payee_bank.toLowerCase().includes(lower) || row.payee_account.toLowerCase().includes(lower)).slice(0, 50)
      : rows.slice(0, 100)
    response.json({ items })
  })

  app.post('/api/fpgl/web/payee-management/import', async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    const tenantId = tenantIdForRequest(response)
    if (!tenantId) { response.status(400).json({ error: '本校尚未建立发票单位记录' }); return }
    const access = response.locals.access as SchoolAccess | undefined
    if (access?.readOnly) { response.status(403).json({ error: '发票模块已到期只读，不能导入收款账户' }); return }
    try {
      const file = await readMultipartSingleFile(request)
      const rows = await parsePayeeImportFile(file)
      const summary = importPayeesIntoDirectory(options.db, tenantId, rows)
      response.json(summary)
    } catch (error) {
      const status = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number' ? error.statusCode : 500
      response.status(status).json({ error: error instanceof Error ? error.message : '导入收款账户失败' })
    }
  })

  // Legacy desktop clients (without registration=1/workflow=1) expect mini-program capture fields:
  // seller_name / reimburser_name, total_amount, account_subject, verify_result.salerBank, and remark.
  // Adapt web-registered captures on the fly so existing desktop installations can pull them without upgrading.
  app.get('/api/fpgl/desktop/invoice-captures/pull', (request, response, next) => {
    const wantsNewProtocol = request.query.registration === '1' || request.query.workflow === '1'
    if (wantsNewProtocol) { next(); return }
    request.query.registration = '1'
    request.query.workflow = '1'
    const originalJson = response.json.bind(response)
    response.json = ((payload: unknown) => {
      if (payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)) {
        const items = (payload as { items: Record<string, unknown>[] }).items.map(item => {
          const workflow = item.workflow && typeof item.workflow === 'object'
            ? item.workflow as { finance?: Record<string, unknown> | null }
            : null
          const finance = workflow?.finance && typeof workflow.finance === 'object' ? workflow.finance : null
          const isWebOrProcessed = Boolean(item.payee_type || finance)
          if (!isWebOrProcessed) {
            const { workflow: _drop, ...plain } = item
            return plain
          }
          const merged: Record<string, unknown> = { ...item, ...(finance ?? {}) }
          const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
          const payeeType = str(merged.payee_type)
          const payeeName = str(merged.payee_name)
          const reimburserName = str(merged.reimburser_name)
          const payeeBank = str(merged.payee_bank)
          const payeeAccount = str(merged.payee_account)
          const sellerName = str(merged.seller_name)
          const baseRemark = str(merged.remark)
          const webNotes = str(merged.notes)
          const combinedRemark = webNotes
            ? (baseRemark ? (baseRemark.includes(webNotes) ? baseRemark : `${baseRemark}\n备注：${webNotes}`) : `备注：${webNotes}`)
            : (baseRemark || null)
          const existingVerify = item.verify_result && typeof item.verify_result === 'object'
            ? item.verify_result as Record<string, unknown>
            : null
          const salerBankText = [payeeBank, payeeAccount].filter(Boolean).join(' ')
          const nextVerify = salerBankText && !existingVerify?.salerBank
            ? { ...(existingVerify ?? {}), salerBank: salerBankText }
            : item.verify_result
          const nextAmount = merged.pay_amount !== null && merged.pay_amount !== undefined && merged.pay_amount !== ''
            ? merged.pay_amount
            : merged.total_amount
          const { workflow: _drop, ...rest } = item
          return {
            ...rest,
            seller_name: payeeType === 'advance' ? (sellerName || null) : (sellerName || payeeName || null),
            reimburser_name: payeeType === 'advance' ? (reimburserName || payeeName || null) : (reimburserName || null),
            total_amount: nextAmount ?? null,
            pay_amount: nextAmount ?? null,
            account_subject: str(merged.account_subject) || item.account_subject || null,
            remark: combinedRemark,
            verify_result: nextVerify ?? null,
          }
        })
        return originalJson({ ...(payload as Record<string, unknown>), items })
      }
      return originalJson(payload)
    }) as typeof response.json
    next()
  })

  legacy.registerFpglInvoiceSyncRoutes(app, options.db, {
    sessionSecret: options.sessionSecret, desktopToken: options.desktopToken, webBridgeSecret: options.webBridgeSecret, attachmentDir: options.attachmentDir,
    wechatAppId: options.wechatAppId ?? '', wechatAppSecret: options.wechatAppSecret ?? '', shulianyunAppCode: options.shulianyunAppCode ?? '',
    verifyOnCapture: options.verifyOnCapture ?? false, defaultTenantId: 'platform-default', defaultTenantName: '未指定单位', defaultTenantCode: 'DEFAULT',
    allowDesktopTenantOverride: true,
  })
}

export type { Request }
