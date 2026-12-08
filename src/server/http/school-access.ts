import type { Request, RequestHandler } from 'express'
import { readSession } from '../auth/sessions.js'
import type { PlatformDatabase } from '../database.js'
import { activeModules, expiredModules, licenseGraceMs, type ModuleName } from '../licensing/claims.js'
import type { SchoolIdentity } from '../people/payroll-publication.js'
import { readSessionCookie } from './auth-routes.js'

// One gate for every school-scoped API: a signed-in session, a grant for THIS school with an allowed role, and (when
// licence enforcement is on) an active licensed module. Everything a handler needs is placed in response.locals.
export interface SchoolAccess {
  school: SchoolIdentity
  accountUid: string
  accountName: string
  roles: string[]
  // The module's licence has ended (past the grace period): only reading and exporting are allowed.
  readOnly: boolean
}

export interface GateOptions {
  db: PlatformDatabase
  now: () => number
  trustedOrigin: string
  licenseEnforcement?: boolean
  graceMs?: number
}

export function createSchoolGate(options: GateOptions) {
  const { db, now } = options
  const hasLicensing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get())
  const readSchool = db.prepare<[string], { name: string }>("SELECT name FROM org_schools WHERE school_uid = ? AND status <> 'inactive'")
  const readFinanceCode = db.prepare<[string], string>("SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1").pluck()

  function requireSchool(roles: readonly string[], module?: ModuleName | readonly ModuleName[], write = false, allowExpiredPost = false): RequestHandler {
    return (request, response, next) => {
      response.set('Cache-Control', 'no-store')
      if (write && request.get('Origin') !== options.trustedOrigin) { response.status(403).json({ error: 'origin_not_allowed' }); return }
      const token = readSessionCookie(request.headers.cookie)
      const session = token ? readSession(db, token, now()) : null
      if (!session) { response.status(401).json({ error: 'invalid_session' }); return }
      if (session.state === 'password-change-required') { response.status(403).json({ error: 'password_change_required' }); return }
      const schoolUid = String(request.params.schoolUid ?? '')
      const held = session.grants.filter(grant => grant.scope === 'school' && grant.schoolUid === schoolUid).map(grant => grant.role)
      if (!roles.some(role => held.includes(role))) { response.status(403).json({ error: 'role_not_allowed' }); return }
      const school = readSchool.get(schoolUid)
      if (!school) { response.status(404).json({ error: 'school_not_found' }); return }
      const code = readFinanceCode.get(schoolUid) ?? ''
      let readOnly = false
      const moduleList = module === undefined ? [] : Array.isArray(module) ? module : [module]
      if (moduleList.length > 0 && options.licenseEnforcement && hasLicensing()) {
        const grace = options.graceMs ?? licenseGraceMs
        const hasSingleMod = (target: ModuleName, list: readonly ModuleName[]) =>
          target === 'hr' ? list.some(m => m === 'hr' || m === 'academic' || m === 'verify') : list.includes(target)
        const hasMod = (list: readonly ModuleName[]) => moduleList.some(target => hasSingleMod(target, list))
        if (!hasMod(activeModules(db, schoolUid, now(), grace))) {
          const expired = hasMod(expiredModules(db, schoolUid, now(), grace))
          if (!expired) { response.status(403).json({ error: 'module_inactive' }); return }
          if (write || (!allowExpiredPost && request.method !== 'GET' && request.method !== 'HEAD')) {
            response.status(403).json({ error: 'module_expired', message: '授权已到期，只能查看和导出，续期后可继续办理' }); return
          }
          readOnly = true
        }
      }
      const access: SchoolAccess = { school: { schoolUid, code, name: school.name }, accountUid: session.accountUid, accountName: session.displayName, roles: held, readOnly }
      response.locals.access = access
      next()
    }
  }
  return { requireSchool }
}

export const accessOf = (request: Request & { res?: { locals: Record<string, unknown> } }): SchoolAccess =>
  request.res?.locals.access as SchoolAccess
