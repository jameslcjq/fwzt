import express, { type ErrorRequestHandler } from 'express'
import { join, resolve } from 'node:path'
import type { DesktopReportBinding } from '../bureau/desktop-report.js'
import type { PublicFormPreviewBinding } from '../bureau/public-form-preview.js'
import { registryReportModes } from '../bureau/school-registry.js'
import { configureBureauSupervision, type BureauSupervisionOptions } from '../bureau/supervision-rules.js'
import type { PlatformDatabase } from '../database.js'
import { createAuthRouter } from './auth-routes.js'
import { createBureauArchiveRouter } from './bureau-archive-routes.js'
import { createBureauCollectRouter } from './bureau-collect-routes.js'
import { createDesktopReportRouter } from './bureau-desktop-report-routes.js'
import { createPublicFormPreviewRouter } from './bureau-public-form-routes.js'
import { createBureauBackupRouter, createBureauSchoolRouter } from './bureau-school-routes.js'
import { createFundAdminRouter, createFundDesktopRouter, createFundPublicRouter } from './fund-routes.js'
import { createFormFieldRouter } from './form-field-routes.js'
import { createAccountRouter } from './account-routes.js'
import { createBureauAccountRouter } from './bureau-account-routes.js'
import { createSchoolAccountRouter, createSchoolStatsRouter } from './school-account-routes.js'
import { createClientV1Router } from './client-v1-routes.js'
import type { ClientAppCode } from '../client/gateway.js'
import { createViewerRouter } from './viewer-routes.js'
import { createHrSettingsRouter } from './hr-settings-routes.js'
import { createRegisterRouter } from './register-routes.js'
import { createFundService } from '../fund/service.js'
import { createHrPublicRouter, createHrRouter } from './hr-routes.js'
import { createPayrollLedgerRouter } from './payroll-routes.js'
import { createTimetableRouter } from './timetable-routes.js'
import { createLicenseClaimRouter } from './license-routes.js'
import { mountInvoices, type InvoiceOptions } from '../invoices/embed.js'
import { createReimbursementRouter } from './reimbursement-routes.js'
import { createIcbcPayrollRouter } from './icbc-payroll-routes.js'
import { createTravelIntegrationRouter, createTravelPublicRouter, createTravelRouter } from './travel-routes.js'
import type { TrustedKeys } from '../licensing/claims.js'
import type { PersonKeys } from '../people/person-import.js'
import type { createBackupService } from '../backup.js'
import { createArchiveImageService, type ArchiveImagesRuntimeOptions } from '../archive-images/service.js'

interface PlatformAppOptions {
  db: PlatformDatabase
  trustedOrigin: string
  sessionTtlMs: number
  now?: () => number
  webDirectory?: string
  bureauArchive?: boolean
  bureauCollect?: boolean
  bureauSchools?: boolean
  hr?: boolean
  travel?: boolean
  // D-06: where HR and travel attachments are stored; without it the attachment routes answer 404.
  attachmentDir?: string
  invoices?: InvoiceOptions
  fund?: { apiToken: string; schoolTokenSecret?: string; publicBaseUrl?: string }
  travelIntegrationToken?: string
  identityKeys?: PersonKeys
  licenseClaims?: TrustedKeys
  licenseEnforcement?: boolean
  licenseAdminUrl?: string | null
  licenseVerifyUrl?: string
  bureauRegistryAuth?: boolean
  bureauBackup?: ReturnType<typeof createBackupService>
  bureauDesktopReportBindings?: readonly DesktopReportBinding[]
  bureauPublicFormPreview?: readonly PublicFormPreviewBinding[]
  bureauSupervision?: BureauSupervisionOptions
  clientMinVersions?: Partial<Record<ClientAppCode, string>>
  clientUserTokenTtlMs?: number
  archiveImages?: ArchiveImagesRuntimeOptions
}

export function createPlatformApp(options: PlatformAppOptions) {
  const { db, trustedOrigin, sessionTtlMs, now = Date.now } = options
  if (typeof trustedOrigin !== 'string' || !URL.canParse(trustedOrigin)) {
    throw new Error('A canonical HTTPS origin is required')
  }
  const url = new URL(trustedOrigin)
  if (url.protocol !== 'https:' || url.origin !== trustedOrigin) {
    throw new Error('A canonical HTTPS origin is required')
  }
  if (!Number.isSafeInteger(sessionTtlMs) || sessionTtlMs <= 0) {
    throw new Error('A positive session lifetime is required')
  }
  const hasMigration = db.prepare<[number], { version: number }>(
    'SELECT version FROM migration_schema_migrations WHERE version = ?',
  )
  if (!hasMigration.get(2)) throw new Error('Platform HTTP authentication requires migration 002')
  const bureauArchive = options.bureauArchive === true
  const bureauCollect = options.bureauCollect === true
  if (bureauArchive && !hasMigration.get(3)) throw new Error('Bureau archive requires migration 003')
  if (bureauCollect && (db.readonly || !hasMigration.get(5))) throw new Error('Bureau collect requires a writable database with migration 005')
  if (options.bureauSchools === true && (db.readonly || !hasMigration.get(6))) {
    throw new Error('Bureau school management requires a writable database with migration 006')
  }
  if (options.bureauBackup !== undefined && db.readonly) throw new Error('Bureau backup requires a writable database')
  if (options.hr === true && (db.readonly || !hasMigration.get(10))) throw new Error('HR API requires a writable database with migration 010')
  if ((options.licenseClaims !== undefined || options.licenseEnforcement === true) && (db.readonly || !hasMigration.get(14))) {
    throw new Error('Licensing requires a writable database with migration 014')
  }
  if ((options.travel === true || options.travelIntegrationToken !== undefined) && (db.readonly || !hasMigration.get(15))) {
    throw new Error('Travel requires a writable database with migration 015')
  }
  if (options.travelIntegrationToken !== undefined && options.travelIntegrationToken.length < 24) throw new Error('The travel integration token must be at least 24 characters')
  if (options.fund !== undefined) {
    if (db.readonly || !hasMigration.get(13)) throw new Error('Fund collection requires a writable database with migration 013')
    if (options.fund.apiToken.length < 24) throw new Error('The fund API token must be at least 24 characters')
    if (options.fund.schoolTokenSecret !== undefined && options.fund.schoolTokenSecret.length < 32) throw new Error('The fund school token secret must be at least 32 characters')
  }
  const registryAuth = options.bureauRegistryAuth === true
  if (registryAuth && (db.readonly || !hasMigration.get(4) || !hasMigration.get(6) || (!db.memory && !hasMigration.get(5)))) {
    throw new Error('Registry key authentication requires a writable database with migrations 004, 005 and 006')
  }
  const desktopBindings = options.bureauDesktopReportBindings
  const publicFormPreview = options.bureauPublicFormPreview
  const hasDesktopReports = Boolean(hasMigration.get(4))
  if (desktopBindings !== undefined && !hasDesktopReports) throw new Error('Desktop reports require migration 004')
  if (publicFormPreview !== undefined) {
    if (db.readonly || !hasDesktopReports) throw new Error('Public form preview requires a writable database with migration 004')
    if (!db.memory && !hasMigration.get(5)) throw new Error('File-backed public form preview requires migration 005')
    if (publicFormPreview.some(form => desktopBindings?.some(desktop =>
      form.schoolUid === desktop.schoolUid || form.schoolCode === desktop.schoolCode || form.keyDigest === desktop.keyDigest))) {
      throw new Error('Public form preview and desktop report bindings cannot overlap')
    }
  }

  const app = express()
  app.disable('x-powered-by')
  const archiveImages = !db.readonly && hasMigration.get(47)
    ? createArchiveImageService(db, now, { ...(options.archiveImages ?? { enabled: false }), identityKeys: options.identityKeys })
    : undefined
  app.use('/api/platform/auth', createAuthRouter({ db, trustedOrigin, sessionTtlMs, now, bureauArchive, bureauCollect,
    bureauSchools: options.bureauSchools === true, bureauBackup: options.bureauBackup !== undefined, fundAdmin: options.fund !== undefined,
    licenseEnforcement: options.licenseEnforcement === true,
    licenseAdminUrl: options.licenseAdminUrl === undefined ? '/api/license/admin/center' : options.licenseAdminUrl }))
  if (bureauArchive) app.use('/api/platform/bureau/archive', createBureauArchiveRouter(db, now, hasDesktopReports, options.bureauSupervision, options.bureauSchools === true || registryAuth))
  const baseModes = configureBureauSupervision(options.bureauSupervision).schoolReportModes
  const reportModes = options.bureauSchools === true || registryAuth ? registryReportModes(db, baseModes) : baseModes
  if (bureauCollect) app.use('/api/collect', createBureauCollectRouter(db, trustedOrigin, now, reportModes))
  if (options.licenseClaims !== undefined) app.use('/api/platform/license', createLicenseClaimRouter(db, options.licenseClaims, now))
  if (options.hr === true) {
    if (!db.readonly && hasMigration.get(32)) {
      app.use('/api/schools/:schoolUid/timetable', createTimetableRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true }))
    }
    if (!db.readonly && hasMigration.get(37)) {
      app.use('/api/schools/:schoolUid/payroll-ledger', createPayrollLedgerRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true, identityKeys: options.identityKeys }))
    }
    app.use('/api/schools/:schoolUid', createHrRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true, identityKeys: options.identityKeys, attachmentDir: options.attachmentDir, archiveImages }))
    if (hasMigration.get(31)) {
      app.use('/api/public/hr', createHrPublicRouter(db, { now, identityKeys: options.identityKeys, licenseEnforcement: options.licenseEnforcement === true, archiveImages }))
    }
  }
  if (options.travel === true) {
    app.use('/api/schools/:schoolUid/travel', createTravelRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true, attachmentDir: options.attachmentDir }))
    app.use('/api/public/travel', createTravelPublicRouter(db, { now, licenseEnforcement: options.licenseEnforcement === true }))
  }
  if (options.travelIntegrationToken !== undefined) app.use('/api/integration', createTravelIntegrationRouter(db, options.travelIntegrationToken, now))
  if (options.fund !== undefined) {
    const fundOptions = { ...options.fund, licenseEnforcement: options.licenseEnforcement === true, trustedOrigin }
    const fund = createFundService(db, now, options.fund)
    app.use('/api/v1', createFundDesktopRouter(db, now, fund, fundOptions))
    app.use('/api/public/fund', createFundPublicRouter(db, now, fund, fundOptions))
    app.use('/api/platform/fund', createFundAdminRouter(db, now, fund, fundOptions))
  }
  if (options.invoices !== undefined) mountInvoices(app, db, options.invoices, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true })
  if (!db.readonly && hasMigration.get(39) && (options.travel === true || options.invoices !== undefined)) {
    app.use('/api/schools/:schoolUid/reimbursement', createReimbursementRouter(db, {
      db,
      now,
      trustedOrigin,
      licenseEnforcement: options.licenseEnforcement === true,
      attachmentDir: options.attachmentDir ?? options.invoices?.attachmentDir,
      legacyInvoiceDb: options.invoices?.db,
      legacyInvoiceAttachmentDir: options.invoices?.attachmentDir,
    }))
  }
  if (!db.readonly && hasMigration.get(50)) {
    app.use('/api/schools/:schoolUid/icbc-payroll', createIcbcPayrollRouter(db, {
      db,
      now,
      trustedOrigin,
      licenseEnforcement: options.licenseEnforcement === true,
      identityKeys: options.identityKeys,
      attachmentDir: options.attachmentDir ?? options.invoices?.attachmentDir,
    }))
  }
  if (options.bureauSchools === true) app.use('/api/platform/bureau/schools', createBureauSchoolRouter(db, trustedOrigin, now, options.invoices?.db))
  app.use('/api/platform/forms', createFormFieldRouter(db, trustedOrigin, now))
  app.use('/api/platform/accounts', createAccountRouter(db, trustedOrigin, now, options.invoices?.db))
  // 教育局账号: bureau_admin manages bureau-level and district viewer accounts (migration 027).
  if (!db.readonly && hasMigration.get(27)) app.use('/api/platform/bureau/accounts', createBureauAccountRouter(db, trustedOrigin, now))
  // 本校账号: a school administrator manages that school's accounts (migration 027).
  if (!db.readonly && hasMigration.get(27)) app.use('/api/schools/:schoolUid/accounts', createSchoolAccountRouter(db, { db, now, trustedOrigin }, options.invoices?.db, archiveImages))
  // The bureau's registers: export in the bureau layout and import into the HR master file (migration 028).
  if (options.hr === true && !db.readonly && hasMigration.get(28)) app.use('/api/schools/:schoolUid/registers', createRegisterRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true, identityKeys: options.identityKeys }))
  if (options.hr === true) app.use('/api/schools/:schoolUid/statistics', createSchoolStatsRouter(db, { db, now, trustedOrigin, licenseEnforcement: options.licenseEnforcement === true }))
  // Read-only cross-school views for bureau and district viewers and the administrators.
  app.use('/api/platform/view', createViewerRouter(db, now))
  // 人事设置: custom HR fields, 对照表 and region-wide terms (migration 028).
  if (!db.readonly && hasMigration.get(28)) app.use('/api/platform/hr-settings', createHrSettingsRouter(db, trustedOrigin, now))
  // Desktop Client Gateway v1 (migration 045): unified /api/client/v1/* endpoints for payroll / canteen / fund apps.
  if (!db.readonly && hasMigration.get(45)) {
    app.use('/api/client/v1', createClientV1Router({
      db,
      now,
      licenseEnforcement: options.licenseEnforcement === true,
      minClientVersions: options.clientMinVersions,
      userTokenTtlMs: options.clientUserTokenTtlMs,
      identityKeys: options.identityKeys,
      archiveImages,
      ...(options.licenseVerifyUrl ? { licenseVerifyUrl: options.licenseVerifyUrl } : {}),
    }))
  }
  if (options.bureauBackup !== undefined) app.use('/api/platform/bureau/backups', createBureauBackupRouter(db, options.bureauBackup, trustedOrigin, now))
  if (desktopBindings !== undefined || registryAuth) {
    app.use('/api/school-report', createDesktopReportRouter(db, desktopBindings ?? [], now, registryAuth))
  }
  if (publicFormPreview !== undefined || registryAuth) {
    app.use('/api/public-form', createPublicFormPreviewRouter(db, publicFormPreview ?? [], now, registryAuth))
  }
  if (options.webDirectory !== undefined) {
    const webDirectory = resolve(options.webDirectory)
    app.use('/assets', express.static(join(webDirectory, 'assets'), { immutable: true, maxAge: '1y', index: false }))
    // '/w/*' are the portal's own page addresses (see src/web/router.ts); they all load the same single-page app.
    const pages = ['/', '/w/*', ...(publicFormPreview === undefined && !registryAuth ? [] : ['/form/:schoolCode']), ...(options.hr === true ? ['/hr/self'] : []), ...(options.travel === true ? ['/travel/register'] : []), ...(options.fund !== undefined ? ['/fund/fill'] : [])]
    app.get(pages, (_request, response) => {
      response.set('Cache-Control', 'no-store').sendFile(join(webDirectory, 'index.html'))
    })
  }
  const fallbackErrorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || type === 'request.size.invalid' || type === 'request.aborted' || status === 400) {
      response.status(400).json({ error: 'invalid_body', message: '请求内容格式不正确' })
      return
    }
    if (type === 'entity.too.large' || status === 413) {
      response.status(413).json({ error: 'body_too_large', message: '提交内容过大' })
      return
    }
    if (type === 'charset.unsupported' || type === 'encoding.unsupported' || status === 415) {
      response.status(415).json({ error: 'unsupported_media_type', message: '不支持的请求类型' })
      return
    }
    console.error('[platform-error]', error instanceof Error ? error.message : String(error))
    response.status(500).json({ error: 'internal_error', message: '服务暂不可用，请稍后再试' })
  }
  app.use(fallbackErrorHandler)
  return app
}
