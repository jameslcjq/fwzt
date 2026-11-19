import express, { type RequestHandler } from 'express'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { createFormFields, FormFieldError, type FormFieldInput } from '../people/form-fields.js'
import { readSessionCookie } from './auth-routes.js'

// Form definitions (表格定义): the region administrator can add a field, rename one, add options, change order or disable it.
// No deployment is needed for those changes; every page and export reads this definition through the same resolver.
export function createFormFieldRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const fields = createFormFields(db, now)
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'form_admin_denied' })
    else { response.locals.accountUid = session.accountUid; response.locals.accountName = session.displayName; next() }
  }
  const writeGuard: RequestHandler = (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }
  const jsonBody: RequestHandler[] = [(request, response, next) => { if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' }); else next() }, express.json({ limit: '128kb', inflate: false })]

  const logFormEvent = (form: string, action: string, detail: Record<string, unknown>, actorName: string) => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'core_lookup_events'").get()) return
    db.prepare('INSERT INTO core_lookup_events (table_uid, action, detail_json, actor_name, occurred_at) VALUES (?, ?, ?, ?, ?)')
      .run('form_field:' + form, action, JSON.stringify(detail), actorName, now())
  }

  router.get('/:form', gate, (request, response) => {
    try { response.json(fields.list(String(request.params.form))) }
    catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '表格不正确' }) }
  })
  router.put('/:form', gate, writeGuard, ...jsonBody, (request, response) => {
    const body = request.body as { entries?: unknown } | null
    try {
      if (!body || typeof body !== 'object' || !Array.isArray(body.entries)) throw new FormFieldError('请提交表格定义内容')
      const form = String(request.params.form)
      const saved = fields.save(form, { accountUid: String(response.locals.accountUid), name: String(response.locals.accountName) }, body.entries as FormFieldInput[])
      logFormEvent(form, 'save', { entryCount: body.entries.length }, String(response.locals.accountName))
      response.json(saved)
    } catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '表格定义不正确' }) }
  })
  router.post('/new', gate, writeGuard, ...jsonBody, (request, response) => {
    const body = request.body as { form?: unknown; label?: unknown; columns?: unknown } | null
    try {
      if (!body || typeof body !== 'object') throw new FormFieldError('请提交新表格')
      const created = fields.createForm({ accountUid: String(response.locals.accountUid), name: String(response.locals.accountName) }, body as { form: string; label: string; columns: FormFieldInput[] })
      logFormEvent(String(body.form ?? ''), 'create', { label: String(body.label ?? '') }, String(response.locals.accountName))
      response.status(201).json(created)
    } catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '新表格不正确' }) }
  })
  return router
}
