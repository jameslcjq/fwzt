import express, { type ErrorRequestHandler, type RequestHandler } from 'express'
import type { AccountGrant } from '../auth/accounts.js'
import { readSession } from '../auth/sessions.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { canViewSchools, schoolOverview, viewableSchools } from '../admin/overview.js'
import { readSessionCookie } from './auth-routes.js'
import { mountStatRoutes } from './stats-routes.js'

// Read-only cross-school views for 教育局浏览员, 片区浏览员 and the administrators (2026-11-18). Every route only reads.
export function createViewerRouter(db: PlatformDatabase, now: () => number) {
  const router = express.Router()
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canViewSchools(session.grants)) response.status(403).json({ error: 'viewer_denied' })
    else { response.locals.grants = session.grants; next() }
  }
  router.use(gate)
  const allowed = (response: Parameters<RequestHandler>[1]) => viewableSchools(db, response.locals.grants as AccountGrant[])

  // The districts the account can choose between: all of them for region-wide viewers, otherwise its own.
  router.get('/districts', (_request, response) => {
    if (!hasPlatformMigration(db, 27)) { response.json({ districts: [] }); return }
    const grants = response.locals.grants as AccountGrant[]
    const all = db.prepare<[], { districtUid: string; name: string }>('SELECT district_uid AS districtUid, name FROM org_districts ORDER BY name').all()
    const scoped = allowed(response)
    const own = new Set(grants.filter(grant => grant.scope === 'district').map(grant => grant.districtUid))
    response.json({ districts: scoped === null ? all : all.filter(item => own.has(item.districtUid)), regionWide: scoped === null })
  })
  router.get('/overview', (request, response) => {
    const district = typeof request.query.districtUid === 'string' && request.query.districtUid ? request.query.districtUid : null
    const schools = schoolOverview(db, allowed(response), district)
    const total = { schools: schools.length, people: 0, byStatus: {} as Record<string, number>, established: { yes: 0, no: 0, unknown: 0 }, accounts: 0 }
    for (const school of schools) {
      total.people += school.people
      total.accounts += school.accounts
      for (const [key, value] of Object.entries(school.byStatus)) total.byStatus[key] = (total.byStatus[key] ?? 0) + value
      total.established.yes += school.established.yes
      total.established.no += school.established.no
      total.established.unknown += school.established.unknown
    }
    response.json({ total, schools })
  })
  // 统计分析 across the schools this viewer may see; ?districtUid= or ?schoolUid= narrows it.
  mountStatRoutes(router, db, now, (request, response) => {
    const scoped = allowed(response)
    let schools = schoolOverview(db, scoped, typeof request.query.districtUid === 'string' && request.query.districtUid ? request.query.districtUid : null).map(school => school.schoolUid)
    if (typeof request.query.schoolUid === 'string' && request.query.schoolUid) schools = schools.filter(uid => uid === request.query.schoolUid)
    return { schoolUids: schools, multiSchool: schools.length > 1 }
  })
  // Unexpected failures answer in JSON without internals; never Express's default HTML page with a stack trace.
  const failed: ErrorRequestHandler = (_error, _request, response, next) => {
    if (response.headersSent) { next(_error); return }
    response.status(500).json({ error: 'internal_error', message: '暂时无法读取，请稍后再试' })
  }
  router.use(failed)
  return router
}
