import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import type { PlatformDatabase } from '../database.js'
import { buildPersonnelSnapshot, createPayrollPublications } from '../people/payroll-publication.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// School-scoped HR and payroll API for the school's own staff. Paths: /api/schools/:schoolUid/...
//   finance: payroll publication preview / publish / personnel snapshot       hr, finance, admin: people list
// Money-free and identity-free by default: the people list shows an identity number only to HR and admins.
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large') response.status(413).json({ error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ error: 'invalid_body' })
  else if (error instanceof Error && /[一-龥]/.test(error.message)) response.status(400).json({ error: 'rejected', message: error.message })
  else response.status(500).json({ error: 'hr_unavailable' })
}

const maskIdentity = (value: unknown) => typeof value === 'string' && value.length === 18 ? value.slice(0, 3) + '*'.repeat(11) + value.slice(-4) : null

export function createHrRouter(db: PlatformDatabase, options: GateOptions) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const publications = createPayrollPublications(db)
  const access = (response: Response) => response.locals.access as SchoolAccess
  const json = express.json({ limit: '20mb', inflate: false })
  const requireJson = (request: Request, response: Response, next: () => void) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }

  router.post('/payroll/preview', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, json, (request, response) => {
    response.json(publications.preview(access(response).school, request.body?.package))
  })
  router.post('/payroll/publish', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, json, (request, response) => {
    const { school, accountUid } = access(response)
    const baseHash = request.body?.baseHash
    if (baseHash !== null && baseHash !== undefined && typeof baseHash !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(publications.publish(school, accountUid, request.body?.package, baseHash ?? null, options.now()))
  })
  router.get('/payroll/publications', gate.requireSchool(['school_finance', 'school_admin'], 'hr'), (request, response) => {
    const period = typeof request.query.period === 'string' ? request.query.period : undefined
    response.json(publications.publications(access(response).school, period).map(({ rows, ...rest }) => ({ ...rest, count: rows.length })))
  })
  router.post('/payroll/personnel-snapshot', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb' }), (request, response) => {
    response.json(buildPersonnelSnapshot(db, access(response).school, String(request.body?.period ?? ''), options.now()))
  })

  router.get('/people', gate.requireSchool(['school_hr', 'school_finance', 'school_admin', 'school_academic'], 'hr'), (_request, response) => {
    const { school, roles } = access(response)
    const canSeeIdentity = roles.includes('school_hr') || roles.includes('school_admin')
    const rows = db.prepare<[string], { person_uid: string; name: string; values_json: string | null }>(`
      SELECT p.person_uid, p.name, b.values_json FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      LEFT JOIN hr_records b ON b.person_uid = p.person_uid AND b.kind = 'basic' ORDER BY p.name, p.person_uid`).all(school.schoolUid)
    response.json(rows.map(row => {
      const identity = row.values_json ? (JSON.parse(row.values_json) as Record<string, unknown>)['身份证号码'] : undefined
      return { personUid: row.person_uid, name: row.name, identity: canSeeIdentity ? (identity ?? null) : maskIdentity(identity) }
    }))
  })
  router.use(handleError)
  return router
}
