import { createHmac, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import express, { type Express, type Request, type RequestHandler } from 'express'
import type { PlatformDatabase } from '../database.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from '../http/school-access.js'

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

const bridgeRoles: Record<string, 'finance' | 'admin' | 'registrar'> = { school_finance: 'finance', school_admin: 'admin', school_hr: 'registrar' }

export function mountInvoices(app: Express, platformDb: PlatformDatabase, options: InvoiceOptions, gateOptions: GateOptions) {
  checkSecret('session secret', options.sessionSecret, 32)
  checkSecret('desktop token', options.desktopToken, 24)
  checkSecret('web bridge secret', options.webBridgeSecret, 32)
  if (!options.attachmentDir.trim()) throw new Error('The invoice attachment directory is required')

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const legacy = require(join(__dirname, '..', '..', '..', 'vendor', 'invoice-legacy', 'fpgl-invoice-sync.js')) as LegacyModule
  const gate = createSchoolGate(gateOptions)
  const accountNumber = platformDb.prepare<[string], number>('SELECT rowid FROM auth_accounts WHERE account_uid = ?').pluck()
  // Prepared lazily: the module creates its tables when its routes are registered.
  let unitExistsStatement: ReturnType<typeof options.db.prepare<[string], { one: number }>> | undefined
  const unitExists = (code: string) => (unitExistsStatement ??= options.db.prepare<[string], { one: number }>("SELECT 1 AS one FROM fpgl_units WHERE code = ? AND status = 'active'")).get(code)

  app.use('/api/fpgl', express.json({ limit: '2mb', inflate: false }))

  // Browser access: the platform session decides who the caller is; the client-supplied Authorization header is discarded.
  const bridge: RequestHandler = (request, response, next) => {
    delete request.headers.authorization
    const schoolUid = request.get('X-School-Uid') ?? ''
    if (!schoolUid) { response.status(400).json({ error: 'school_required' }); return }
    request.params = { ...request.params, schoolUid }
    gate.requireSchool(Object.keys(bridgeRoles), 'invoice', request.method !== 'GET' && request.method !== 'HEAD')(request, response, error => {
      if (error) { next(error); return }
      const access = response.locals.access as SchoolAccess
      const role = bridgeRoles[access.roles.find(item => bridgeRoles[item]) ?? '']
      const number = accountNumber.get(access.accountUid)
      if (!role || !number) { response.status(403).json({ error: 'role_not_allowed' }); return }
      // The module addresses a school through an invoice unit whose code is the school's finance code.
      if (!unitExists(access.school.code)) {
        const stamp = new Date(gateOptions.now()).toISOString()
        options.db.prepare("INSERT INTO fpgl_units (id, name, code, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)")
          .run('unit_' + randomUUID(), access.school.name, access.school.code, stamp, stamp)
      }
      const body = Buffer.from(JSON.stringify({ kind: 'invoice-web', sub: 'web:' + number, role, schoolCode: access.school.code, exp: Math.floor(Date.now() / 1000) + 30 })).toString('base64url')
      request.headers.authorization = 'Bearer ' + body + '.' + createHmac('sha256', options.webBridgeSecret).update(body).digest('base64url')
      next()
    })
  }
  app.use('/api/fpgl/web', bridge)

  legacy.registerFpglInvoiceSyncRoutes(app, options.db, {
    sessionSecret: options.sessionSecret, desktopToken: options.desktopToken, webBridgeSecret: options.webBridgeSecret, attachmentDir: options.attachmentDir,
    wechatAppId: options.wechatAppId ?? '', wechatAppSecret: options.wechatAppSecret ?? '', shulianyunAppCode: options.shulianyunAppCode ?? '',
    verifyOnCapture: options.verifyOnCapture ?? false, defaultTenantId: 'platform-default', defaultTenantName: '未指定单位', defaultTenantCode: 'DEFAULT',
    allowDesktopTenantOverride: true,
  })
}

export type { Request }
