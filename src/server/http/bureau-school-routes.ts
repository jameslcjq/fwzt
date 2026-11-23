import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { readSession } from '../auth/sessions.js'
import { BackupBusyError, createBackupService } from '../backup.js'
import {
  canManageBureauSchools, createBureauSchoolRegistry, isPlatformAdmin, type CreateSchoolInput, type RegistryFailure, type RegistryResult, type UpdateSchoolInput,
} from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { readSessionCookie } from './auth-routes.js'

const failureStatus: Record<RegistryFailure, number> = {
  not_found: 404, code_exists: 409, in_trash: 409, name_mismatch: 409, report_mode_locked: 409, finance_code_taken: 409,
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 400 || status === 413 || status === 415) response.status(status).json({ error: 'invalid_body' })
  else response.status(500).json({ error: 'school_management_unavailable' })
}

function createAdminGate(db: PlatformDatabase, now: () => number) {
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'school_admin_denied' })
    else { response.locals.accountUid = session.accountUid; next() }
  }
  return gate
}

function writeGuard(trustedOrigin: string): RequestHandler {
  return (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }
}

const jsonBody: RequestHandler[] = [
  (request, response, next) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  },
  express.json({ limit: '4kb', inflate: false }),
]

type Body = Record<string, unknown>
const isBody = (value: unknown): value is Body => value !== null && typeof value === 'object' && !Array.isArray(value)

function text(value: unknown, max: number): string | undefined | null {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null
}

function readCreate(body: unknown): CreateSchoolInput | null {
  if (!isBody(body)) return null
  const schoolCode = text(body.school_code, 32)
  const schoolName = text(body.school_name, 100)
  const contactName = text(body.contact_name, 50)
  const contactPhone = text(body.contact_phone, 30)
  const mode = body.report_mode === undefined ? 'api' : body.report_mode
  const financeCode = body.finance_code === undefined || body.finance_code === '' ? undefined : text(body.finance_code, 32)
  if (!schoolCode || !schoolName || contactName === null || contactPhone === null || (mode !== 'api' && mode !== 'form') || financeCode === null) return null
  return { schoolCode, schoolName, contactName, contactPhone, reportMode: mode, ...(financeCode ? { financeCode } : {}) }
}

function optionalNullableText(value: unknown, max: number): { ok: true; value: string | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (value === null) return { ok: true, value: null }
  if (typeof value !== 'string') return { ok: false }
  const trimmed = value.trim()
  if (!trimmed) return { ok: true, value: null }
  return trimmed.length <= max ? { ok: true, value: trimmed } : { ok: false }
}

function readUpdate(body: unknown): UpdateSchoolInput | null {
  if (!isBody(body)) return null
  const schoolName = text(body.school_name, 100)
  const contactName = optionalNullableText(body.contact_name, 50)
  const contactPhone = optionalNullableText(body.contact_phone, 30)
  const { report_mode: mode, status } = body
  if (schoolName === null || !contactName.ok || !contactPhone.ok) return null
  if (mode !== undefined && mode !== 'api' && mode !== 'form') return null
  if (status !== undefined && status !== 'active' && status !== 'disabled') return null
  return { schoolName, contactName: contactName.value, contactPhone: contactPhone.value, reportMode: mode, status }
}

function reply<T>(response: Response, result: RegistryResult<T>, ok: (value: T) => unknown, okStatus = 200) {
  if (result.ok) response.status(okStatus).json(ok(result.value))
  else response.status(failureStatus[result.failure]).json({ error: result.failure })
}

export function createBureauSchoolRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number, invoiceDb?: PlatformDatabase) {
  const router = express.Router()
  const registry = createBureauSchoolRegistry(db, now, invoiceDb)
  const gate = createAdminGate(db, now)
  const write = writeGuard(trustedOrigin)
  const actor = (response: Response) => String(response.locals.accountUid)
  const code = (request: Request) => request.params.schoolCode

  router.get('/', gate, (_request, response) => { response.json(registry.list(false)) })
  router.get('/trash', gate, (_request, response) => { response.json(registry.list(true)) })

  router.post('/', write, gate, ...jsonBody, (request, response) => {
    const input = readCreate(request.body)
    if (!input) { response.status(400).json({ error: 'invalid_body' }); return }
    reply(response, registry.create(input, actor(response)), value => ({ ...value.school, api_key: value.apiKey }), 201)
  })
  router.put('/:schoolCode', write, gate, ...jsonBody, (request, response) => {
    const patch = readUpdate(request.body)
    if (!patch) { response.status(400).json({ error: 'invalid_body' }); return }
    reply(response, registry.update(code(request), patch, actor(response)), school => school)
  })
  router.post('/:schoolCode/reset-key', write, gate, (request, response) => {
    reply(response, registry.resetKey(code(request), actor(response)), value => ({ api_key: value.apiKey }))
  })
  router.delete('/:schoolCode', write, gate, (request, response) => {
    reply(response, registry.update(code(request), { status: 'disabled' }, actor(response)), () => ({ success: true }))
  })
  router.post('/:schoolCode/trash', write, gate, (request, response) => {
    reply(response, registry.trash(code(request), actor(response)), () => ({ success: true }))
  })
  router.post('/:schoolCode/restore', write, gate, (request, response) => {
    reply(response, registry.restore(code(request), actor(response)), () => ({ success: true }))
  })
  // Irreversible: the caller must repeat the school code. Archived reports are retained (see registry.purge).
  router.delete('/:schoolCode/purge', write, gate, ...jsonBody, (request, response) => {
    if (!isBody(request.body) || request.body.confirm_school_code !== code(request)) {
      response.status(400).json({ error: 'confirmation_required' })
      return
    }
    reply(response, registry.purge(code(request), actor(response)), value => ({ success: true, retained_reports: value.retainedReports }))
  })
  router.use(handleError)
  return router
}

export function createBureauBackupRouter(db: PlatformDatabase, backup: ReturnType<typeof createBackupService>,
  trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!isPlatformAdmin(session.grants)) response.status(403).json({ error: 'school_admin_denied' })
    else { response.locals.accountUid = session.accountUid; next() }
  }
  router.get('/status', gate, (_request, response) => { response.json(backup.status()) })
  router.post('/run', writeGuard(trustedOrigin), gate, (_request, response) => {
    try {
      const file = backup.runNow('manual')
      response.json({ success: true, backup: file, status: backup.status() })
    } catch (error) {
      if (error instanceof BackupBusyError) response.status(409).json({ error: 'backup_running' })
      else response.status(500).json({ error: 'backup_failed' })
    }
  })
  router.use(handleError)
  return router
}
