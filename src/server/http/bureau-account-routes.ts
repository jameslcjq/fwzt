import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { createDirectory, DirectoryError, type Authority } from '../admin/directory.js'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { readSessionCookie } from './auth-routes.js'

// 教育局账号 (2026-11-23): bureau_admin manages bureau-level (region) and district viewer accounts.
// Accounts that also hold platform or school posts are shown as read-only and left to the platform administrator.
export function createBureauAccountRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const directory = createDirectory(db, now)
  const authority: Authority = { kind: 'bureau' }
  const status = { not_found: 404, conflict: 409, invalid: 400, forbidden: 403 } as const
  const json = express.json({ limit: '16kb', inflate: false })

  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'bureau_account_admin_denied' })
    else {
      response.locals.accountUid = session.accountUid
      response.locals.accountName = session.displayName
      next()
    }
  }
  const writeGuard: RequestHandler = (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }
  const actor = (response: Response) => ({ accountUid: String(response.locals.accountUid), name: String(response.locals.accountName) })
  const handle = (work: (request: Request, response: Response) => unknown): RequestHandler => async (request, response, next) => {
    try { response.json(await work(request, response) ?? { ok: true }) } catch (error) {
      if (error instanceof DirectoryError) response.status(status[error.code]).json({ error: error.code, message: error.message })
      else next(error)
    }
  }
  const body = (request: Request) => (request.body ?? {}) as Record<string, unknown>
  const parseGrants = (request: Request) => {
    const raw = body(request).grants
    if (!Array.isArray(raw)) throw new DirectoryError('invalid', '请选择岗位')
    return raw.map(item => {
      if (!item || typeof item !== 'object') throw new DirectoryError('invalid', '岗位格式不正确')
      const entry = item as Record<string, unknown>
      const scope = String(entry.scope ?? '')
      if (scope !== 'region' && scope !== 'district') throw new DirectoryError('forbidden', '教育局管理员只能授予教育局本级或片区岗位')
      return {
        scope: scope as 'region' | 'district',
        role: String(entry.role ?? ''),
        ...(scope === 'district' ? { districtUid: typeof entry.districtUid === 'string' ? entry.districtUid : null } : {}),
      }
    })
  }
  const visible = (account: ReturnType<typeof directory.account>) => ({
    ...account,
    grants: account.grants.filter(grant => grant.scope === 'region' || grant.scope === 'district'),
    managedElsewhere: account.grants.some(grant => grant.scope !== 'region' && grant.scope !== 'district'),
  })
  const inBureau = (request: Request) => {
    const accountUid = String(request.params.accountUid)
    if (!directory.accountsOfBureau().some(item => item.accountUid === accountUid)) throw new DirectoryError('not_found', '这个账号不在教育局本级范围内')
    return accountUid
  }

  router.get('/', gate, handle(() => ({
    accounts: directory.accountsOfBureau().map(visible),
    districts: directory.listDistricts(),
  })))
  router.post('/', gate, writeGuard, json, handle((request, response) => directory.createAccount(authority,
    { loginName: body(request).loginName, displayName: body(request).displayName, grants: parseGrants(request) }, actor(response))))
  router.put('/:accountUid', gate, writeGuard, json, handle((request, response) => {
    const accountUid = inBureau(request)
    const input = body(request)
    return {
      account: visible(directory.updateAccount(authority, accountUid,
        { displayName: input.displayName, grants: input.grants === undefined ? undefined : parseGrants(request) }, actor(response))),
    }
  }))
  router.post('/:accountUid/reset-password', gate, writeGuard, handle((request, response) =>
    directory.resetPassword(authority, inBureau(request), actor(response))))
  router.put('/:accountUid/disabled', gate, writeGuard, json, handle((request, response) => {
    const disabled = body(request).disabled
    if (typeof disabled !== 'boolean') throw new DirectoryError('invalid', '请求内容不正确')
    directory.setDisabled(authority, inBureau(request), disabled, actor(response))
    return { ok: true }
  }))

  router.use(((error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const statusCode = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || statusCode === 400) { response.status(400).json({ error: 'invalid_body', message: '请求内容格式不正确' }); return }
    if (type === 'entity.too.large' || statusCode === 413) { response.status(413).json({ error: 'body_too_large', message: '提交内容过大' }); return }
    console.error('[bureau-accounts]', error instanceof Error ? error.message : String(error))
    response.status(500).json({ error: 'internal_error', message: '暂时无法办理，请稍后再试' })
  }) as ErrorRequestHandler)
  return router
}
