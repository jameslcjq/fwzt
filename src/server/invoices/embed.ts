import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { join } from 'node:path'
import express, { type Express, type Request, type RequestHandler } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from '../http/school-access.js'
import { expiredModules, isModuleActive, licenseGraceMs } from '../licensing/claims.js'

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

const legacyBridgeRoles: Record<string, 'finance' | 'admin' | 'registrar'> = { school_invoice: 'finance', school_finance: 'finance', school_admin: 'admin', school_hr: 'registrar' }
const strictBridgeRoles: Record<string, 'finance'> = { school_invoice: 'finance' }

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

  app.use('/api/fpgl', express.json({ limit: '2mb', inflate: false }))

  // Desktop authentication (constant-time token compare), licence enforcement for school-scoped requests, and unit alignment.
  const desktopGuard: RequestHandler = (request, response, next) => {
    const auth = String(request.headers.authorization ?? '')
    const token = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : ''
    const actualDigest = createHash('sha256').update(token).digest()
    if (!token || !timingSafeEqual(actualDigest, expectedDesktopDigest)) {
      response.status(401).json({ error: 'Invalid desktop token' })
      return
    }
    const rawId = request.headers['x-tenant-id']
    const rawCode = request.headers['x-tenant-code']
    const tenantId = typeof rawId === 'string' ? rawId.trim() : ''
    const tenantCode = typeof rawCode === 'string' ? rawCode.trim() : ''
    const resolvedCode = tenantCode || (tenantId ? findUnitById(tenantId)?.code ?? '' : '')
    const lic = checkSchoolInvoiceLicense(resolvedCode, request.method !== 'GET' && request.method !== 'HEAD')
    if (lic !== 'ok') {
      response.status(403).json({ error: lic, message: lic === 'module_expired' ? '本校发票模块授权已到期，当前仅可查看' : '本校尚未开通发票模块授权' })
      return
    }
    if (tenantId && tenantCode && !findUnitById(tenantId)) {
      const existing = findActiveUnitsByCode(tenantCode)
      if (existing.length === 1) request.headers['x-tenant-id'] = existing[0].id
    }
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

  legacy.registerFpglInvoiceSyncRoutes(app, options.db, {
    sessionSecret: options.sessionSecret, desktopToken: options.desktopToken, webBridgeSecret: options.webBridgeSecret, attachmentDir: options.attachmentDir,
    wechatAppId: options.wechatAppId ?? '', wechatAppSecret: options.wechatAppSecret ?? '', shulianyunAppCode: options.shulianyunAppCode ?? '',
    verifyOnCapture: options.verifyOnCapture ?? false, defaultTenantId: 'platform-default', defaultTenantName: '未指定单位', defaultTenantCode: 'DEFAULT',
    allowDesktopTenantOverride: true,
  })
}

export type { Request }
