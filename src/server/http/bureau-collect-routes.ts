import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { readSession } from '../auth/sessions.js'
import { canCollectBureauForms, createBureauFormStore, readPublicFormInput, type BureauFormSchool } from '../bureau/public-form-preview.js'
import { activeBureauSchool } from '../bureau/report-read-source.js'
import type { ReportModeLookup } from '../bureau/supervision-rules.js'
import type { PlatformDatabase } from '../database.js'
import { readSessionCookie } from './auth-routes.js'

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 400 || status === 413 || status === 415) response.status(status).json({ error: 'invalid_body' })
  else response.status(500).json({ error: 'collect_unavailable' })
}

export function createBureauCollectRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number,
  modes: ReportModeLookup) {
  const router = express.Router()
  const forms = createBureauFormStore(db, now)
  const mappedSchools = db.prepare<[], BureauFormSchool>(`
    SELECT s.school_uid AS schoolUid, min(i.value) AS schoolCode, s.name AS schoolName
    FROM org_schools s JOIN org_school_identifiers i ON i.school_uid = s.school_uid
    WHERE i.scheme = 'bureau_code' AND ${activeBureauSchool(db)}
    GROUP BY s.school_uid ORDER BY schoolCode
  `)
  const schoolByCode = db.prepare<[string], BureauFormSchool>(`
    SELECT s.school_uid AS schoolUid, i.value AS schoolCode, s.name AS schoolName
    FROM org_schools s JOIN org_school_identifiers i ON i.school_uid = s.school_uid
    WHERE i.scheme = 'bureau_code' AND i.value = ? AND ${activeBureauSchool(db)}
  `)
  const auth: RequestHandler = (request, response, next) => {
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canCollectBureauForms(session.grants)) response.status(403).json({ error: 'collect_access_denied' })
    else next()
  }
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next() })
  router.get('/form-schools/list', auth, (_request, response) => {
    response.json(mappedSchools.all().filter(school => modes.get(school.schoolUid) === 'form').map(school => ({
      school_code: school.schoolCode, school_name: school.schoolName, report_mode: 'form',
    })))
  })
  function scope(request: Request, response: Response) {
    const { month, schoolCode } = request.params
    if (month.length !== 7 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      response.status(400).json({ error: 'invalid_month' })
      return null
    }
    const school = schoolByCode.get(schoolCode)
    const mode = school && modes.get(school.schoolUid)
    if (school && mode === 'form') return { school, month }
    if (mode === 'api' && request.method === 'PUT') response.status(400).json({ error: 'software_school' })
    else response.status(404).json({ error: 'form_school_not_found' })
    return null
  }
  router.get('/:schoolCode/:month', auth, (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const result = forms.read(target.school, target.month)
    if (result.status === 'software') response.status(409).json({ error: 'software_report_conflict' })
    else response.json({ exists: result.data !== null, data: result.data })
  })
  router.put('/:schoolCode/:month', (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }, express.json({ limit: '8kb', inflate: false }), auth, (request, response) => {
    const target = scope(request, response)
    if (!target) return
    const input = readPublicFormInput(request.body)
    if (!input) { response.status(400).json({ error: 'invalid_body' }); return }
    const result = db.transaction(() => {
      const status = forms.write(target.school, target.month, input)
      return status === 'saved' ? forms.read(target.school, target.month) : { status }
    }).immediate()
    if (result.status === 'software') response.status(409).json({ error: 'software_report_conflict' })
    else if (result.status === 'historical') response.status(409).json({ error: 'historical_report_conflict' })
    else if (result.status === 'form' && 'data' in result && result.data !== null) response.json({ success: true, report: result.data })
    else throw new Error('Saved bureau form could not be read back')
  })
  router.use(handleError)
  return router
}
