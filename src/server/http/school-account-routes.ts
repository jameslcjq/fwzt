import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { createDirectory, DirectoryError, type Authority } from '../admin/directory.js'
import { ArchiveImageError, type ArchiveImageService } from '../archive-images/service.js'
import { ClientGatewayError, createClientGateway } from '../client/gateway.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'
import { mountStatRoutes } from './stats-routes.js'

// 本校账号 (2026-11-18): a school's own administrator manages the accounts of that school — adds people, changes their
// school posts, resets passwords, disables accounts. An account that also holds a post elsewhere (another school, the
// bureau, the platform) is shown but left to the bureau or platform administrator. Needs migration 027.
export function createSchoolAccountRouter(
  db: PlatformDatabase,
  options: GateOptions,
  invoiceDb?: PlatformDatabase,
  archiveImages?: ArchiveImageService,
) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const directory = createDirectory(db, options.now, invoiceDb)
  const clientInstancesEnabled = hasPlatformMigration(db, 45)
  const clientGateway = clientInstancesEnabled ? createClientGateway(db, options.now) : null
  const phoneBindingsEnabled = Boolean(invoiceDb && hasPlatformMigration(db, 42))
  const phoneFor = phoneBindingsEnabled
    ? db.prepare<[string, string], { phone: string }>('SELECT phone FROM auth_invoice_mobile_phones WHERE account_uid = ? AND school_uid = ?')
    : undefined
  const status = { not_found: 404, conflict: 409, invalid: 400, forbidden: 403 } as const
  const json = express.json({ limit: '16kb', inflate: false })
  const access = (response: Response) => response.locals.access as SchoolAccess
  const authority = (response: Response): Authority => ({ kind: 'school', schoolUid: access(response).school.schoolUid })
  const actor = (response: Response) => ({ accountUid: access(response).accountUid, name: access(response).accountName })
  const handle = (work: (request: Request, response: Response) => unknown): RequestHandler => async (request, response, next) => {
    try { response.json(await work(request, response) ?? { ok: true }) } catch (error) {
      if (error instanceof DirectoryError || error instanceof ClientGatewayError) {
        response.status(status[error.code]).json({ error: error.code, message: error.message })
      } else if (error instanceof ArchiveImageError) {
        response.status(error.statusCode).json({ error: error.code, message: error.message })
      } else next(error)
    }
  }
  const body = (request: Request) => (request.body ?? {}) as Record<string, unknown>
  // Only this school's posts can be named; the school comes from the address, never from the request body.
  const schoolGrants = (request: Request, response: Response) => {
    const roles = body(request).roles
    if (!Array.isArray(roles)) throw new DirectoryError('invalid', '请选择岗位')
    return roles.map(role => ({ scope: 'school' as const, role: String(role), schoolUid: access(response).school.schoolUid }))
  }
  // Every account on the list is in this school, but an account's posts at other schools are not shown.
  const visible = (response: Response, account: ReturnType<typeof directory.account>) => {
    const schoolUid = access(response).school.schoolUid
    return { ...account, grants: account.grants.filter(grant => grant.scope === 'school' && grant.schoolUid === schoolUid),
      managedElsewhere: account.grants.some(grant => grant.scope !== 'school' || grant.schoolUid !== schoolUid),
      invoiceMobilePhone: account.grants.every(grant => grant.scope === 'school' && grant.schoolUid === schoolUid)
        ? phoneFor?.get(account.accountUid, schoolUid)?.phone ?? '' : '' }
  }
  const admin = gate.requireSchool(['school_admin'])
  const adminWrite = gate.requireSchool(['school_admin'], undefined, true)
  const inSchool = (request: Request, response: Response) => {
    const accountUid = String(request.params.accountUid)
    if (!directory.accountsOfSchool(access(response).school.schoolUid).some(item => item.accountUid === accountUid)) throw new DirectoryError('not_found', '这个账号不在本校')
    return accountUid
  }

  router.get('/', admin, handle((_request, response) => {
    const schoolUid = access(response).school.schoolUid
    return {
      accounts: directory.accountsOfSchool(schoolUid).map(item => visible(response, item)),
      roleSplits: directory.roleSplitsStatus(schoolUid),
      financeSeparation: directory.financeSeparationStatus(schoolUid),
      phoneBindingsEnabled,
      clientInstancesEnabled,
      archiveImages: archiveImages
        ? archiveImages.getSchoolSettings(schoolUid)
        : { platformEnabled: false, enabled: false, teacherSelfViewEnabled: false, updatedAt: null, updatedByName: '' },
    }
  }))
  router.get('/archive-image-settings', admin, handle((_request, response) => {
    const schoolUid = access(response).school.schoolUid
    if (!archiveImages || !archiveImages.platformEnabled) {
      throw new ArchiveImageError('archive_images_disabled', '平台未开启档案查验图功能', 404)
    }
    return archiveImages.getSchoolSettings(schoolUid)
  }))
  router.put('/archive-image-settings', adminWrite, json, handle((request, response) => {
    const schoolUid = access(response).school.schoolUid
    if (!archiveImages || !archiveImages.platformEnabled) {
      throw new ArchiveImageError('archive_images_disabled', '平台未开启档案查验图功能', 404)
    }
    const input = body(request)
    if (typeof input.enabled !== 'boolean') {
      throw new DirectoryError('invalid', '请提供有效的开关状态（enabled）')
    }
    if (input.teacherSelfViewEnabled !== undefined && typeof input.teacherSelfViewEnabled !== 'boolean') {
      throw new DirectoryError('invalid', '请提供有效的教师自助看图开关（teacherSelfViewEnabled）')
    }
    return archiveImages.updateSchoolSettings(
      schoolUid,
      { enabled: input.enabled, teacherSelfViewEnabled: input.teacherSelfViewEnabled },
      actor(response),
    )
  }))
  if (clientGateway) {
    router.get('/client-instances', admin, handle((_request, response) => ({
      instances: clientGateway.listInstances(access(response).school.schoolUid),
    })))
    router.post('/client-instances', adminWrite, json, handle((request, response) => {
      const input = body(request)
      return clientGateway.issueInstance(
        access(response).school.schoolUid,
        { appCode: input.appCode, label: input.label },
        actor(response),
      )
    }))
    router.post('/client-instances/:instanceUid/rotate-token', adminWrite, handle((request, response) =>
      clientGateway.rotateInstanceToken(
        access(response).school.schoolUid,
        String(request.params.instanceUid),
        actor(response),
      )))
    router.post('/client-instances/:instanceUid/revoke', adminWrite, handle((request, response) =>
      clientGateway.revokeInstance(
        access(response).school.schoolUid,
        String(request.params.instanceUid),
        actor(response),
      )))
    router.post('/client-instances/:instanceUid/restore', adminWrite, handle((request, response) =>
      clientGateway.restoreInstance(
        access(response).school.schoolUid,
        String(request.params.instanceUid),
        actor(response),
      )))
  }
  router.put('/:accountUid/invoice-mobile-phone', adminWrite, json, handle((request, response) => {
    if (!phoneBindingsEnabled || !invoiceDb) throw new DirectoryError('not_found', '扫码手机号绑定未启用')
    const accountUid = inSchool(request, response)
    const schoolUid = access(response).school.schoolUid
    const account = visible(response, directory.account(accountUid))
    const input = body(request).phone
    if (typeof input !== 'string' || (input.trim() && !/^1[3-9][0-9]{9}$/.test(input.trim()))) {
      throw new DirectoryError('invalid', '请输入 11 位手机号')
    }
    const phone = input.trim()
    if (account.managedElsewhere || (phone && (account.disabled || !account.grants.some(grant => grant.role === 'school_cashier')))) {
      throw new DirectoryError('forbidden', '只能为本校启用的现金岗账号绑定手机号')
    }
    const prior = phoneFor?.get(accountUid, schoolUid)
    if ((prior?.phone ?? '') === phone) return { ok: true }
    if (phone && (db.prepare('SELECT 1 FROM auth_accounts WHERE login_name = ? AND account_uid <> ?').get(phone, accountUid)
      || db.prepare('SELECT 1 FROM auth_invoice_mobile_phones WHERE phone = ?').get(phone)
      || (phone !== account.loginName && invoiceDb.prepare('SELECT 1 FROM fpgl_mobile_accounts WHERE username = ?').get(phone)))) {
      throw new DirectoryError('conflict', '该手机号已被其他账号使用')
    }
    const operator = actor(response)
    db.transaction(() => {
      if (phone) {
        db.prepare(`INSERT INTO auth_invoice_mobile_phones (account_uid, school_uid, phone) VALUES (?, ?, ?)
          ON CONFLICT(account_uid) DO UPDATE SET school_uid = excluded.school_uid, phone = excluded.phone`).run(accountUid, schoolUid, phone)
      } else {
        db.prepare('DELETE FROM auth_invoice_mobile_phones WHERE account_uid = ?').run(accountUid)
      }
      db.prepare(`INSERT INTO audit_admin_events
        (target_type, target_uid, action, detail_json, actor_account_uid, actor_name, occurred_at)
        VALUES ('account', ?, ?, '{}', ?, ?, ?)`)
        .run(accountUid, phone ? 'bind_invoice_mobile_phone' : 'unbind_invoice_mobile_phone', operator.accountUid, operator.name, options.now())
    })()
    return { ok: true }
  }))
  router.put('/role-splits/:key', adminWrite, json, handle((request, response) => {
    const separated = body(request).separated
    if (typeof separated !== 'boolean') throw new DirectoryError('invalid', '请求内容不正确')
    return directory.setRoleSplit(access(response).school.schoolUid, String(request.params.key), separated, actor(response))
  }))
  router.put('/finance-separation', adminWrite, json, handle((request, response) => {
    const separated = body(request).separated
    if (typeof separated !== 'boolean') throw new DirectoryError('invalid', '请求内容不正确')
    return directory.setFinanceSeparation(access(response).school.schoolUid, separated, actor(response))
  }))
  router.post('/', adminWrite, json, handle((request, response) => directory.createAccount(authority(response),
    { loginName: body(request).loginName, displayName: body(request).displayName, grants: schoolGrants(request, response) }, actor(response))))
  router.put('/:accountUid', adminWrite, json, handle((request, response) => {
    const accountUid = inSchool(request, response)
    const input = body(request)
    return { account: visible(response, directory.updateAccount(authority(response), accountUid,
      { displayName: input.displayName, grants: input.roles === undefined ? undefined : schoolGrants(request, response) }, actor(response))) }
  }))
  router.post('/:accountUid/reset-password', adminWrite, handle((request, response) => directory.resetPassword(authority(response), inSchool(request, response), actor(response))))
  router.put('/:accountUid/disabled', adminWrite, json, handle((request, response) => {
    const disabled = body(request).disabled
    if (typeof disabled !== 'boolean') throw new DirectoryError('invalid', '请求内容不正确')
    directory.setDisabled(authority(response), inSchool(request, response), disabled, actor(response))
    return { ok: true }
  }))
  router.use(((error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const statusCode = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || statusCode === 400) { response.status(400).json({ error: 'invalid_body', message: '请求内容格式不正确' }); return }
    if (type === 'entity.too.large' || statusCode === 413) { response.status(413).json({ error: 'body_too_large', message: '提交内容过大' }); return }
    console.error('[school-accounts]', error instanceof Error ? error.message : String(error))
    response.status(500).json({ error: 'internal_error', message: '暂时无法办理，请稍后再试' })
  }) as ErrorRequestHandler)
  return router
}

// 统计分析 for one school: the school's own HR, academic, finance staff and administrator (module hr).
export function createSchoolStatsRouter(db: PlatformDatabase, options: GateOptions) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const statsRoles = hasPlatformMigration(db, 38) ? ['school_hr'] : ['school_hr', 'school_admin', 'school_academic', 'school_finance']
  router.use(gate.requireSchool(statsRoles, 'hr', false, true))
  mountStatRoutes(router, db, options.now, (_request, response) => ({ schoolUids: [(response.locals.access as SchoolAccess).school.schoolUid], multiSchool: false }))
  router.use(((error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const statusCode = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || statusCode === 400) { response.status(400).json({ error: 'invalid_body', message: '请求内容格式不正确' }); return }
    if (type === 'entity.too.large' || statusCode === 413) { response.status(413).json({ error: 'body_too_large', message: '提交内容过大' }); return }
    console.error('[school-stats]', error instanceof Error ? error.message : String(error))
    response.status(500).json({ error: 'internal_error', message: '暂时无法读取，请稍后再试' })
  }) as ErrorRequestHandler)
  return router
}
