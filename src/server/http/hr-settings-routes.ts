import { randomUUID } from 'node:crypto'
import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { createLookups, LookupError } from '../admin/lookups.js'
import { createCustomFields, CustomFieldError } from '../people/custom-fields.js'
import { createPayrollSettings, PayrollSettingError } from '../people/payroll-settings.js'
import { financeHrFieldCatalog } from '../../shared/payroll.js'
import { readSessionCookie } from './auth-routes.js'
import { createTravelPolicySettings, TravelPolicyError } from '../travel/policy-settings.js'

// 人事设置 for the platform and bureau administrators (2026-11-18): the region's custom HR fields (A9), the 对照表 (Q7),
// and the region's 学期, created for every school at once so imports can file 任教安排 under a term (Q6).
export function createHrSettingsRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const fields = createCustomFields(db, now)
  const lookups = createLookups(db, now)
  const payrollSettings = createPayrollSettings(db, now)
  const travelPolicies = createTravelPolicySettings(db, now)
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'hr_settings_denied' })
    else if (request.method !== 'GET' && request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else { response.locals.accountUid = session.accountUid; response.locals.accountName = session.displayName; next() }
  }
  router.use(gate)
  const json = express.json({ limit: '2mb', inflate: false })
  const actor = (response: Response) => String(response.locals.accountName)
  const status = { invalid: 400, conflict: 409, not_found: 404, in_use: 409 } as const
  const handle = (work: (request: Request, response: Response) => unknown): RequestHandler => (request, response, next) => {
    try { response.json(work(request, response) ?? { ok: true }) } catch (error) {
      if (error instanceof TravelPolicyError) response.status(400).json({ error: 'invalid', message: error.message })
      else if (error instanceof CustomFieldError || error instanceof LookupError || error instanceof PayrollSettingError) response.status(status[error.code]).json({ error: error.code, message: error.message })
      else next(error)
    }
  }
  const body = (request: Request) => (request.body ?? {}) as Record<string, unknown>

  router.get('/travel-policies', handle(() => ({ policies: travelPolicies.list() })))
  router.post('/travel-policies', json, handle((request, response) => ({ policies: travelPolicies.add(body(request), {
    uid: String(response.locals.accountUid), name: actor(response),
  }) })))

  const logSettingEvent = (target: string, action: string, detail: Record<string, unknown>, actorName: string) => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'core_lookup_events'").get()) return
    db.prepare('INSERT INTO core_lookup_events (table_uid, action, detail_json, actor_name, occurred_at) VALUES (?, ?, ?, ?, ?)')
      .run(target, action, JSON.stringify(detail), actorName, now())
  }

  router.get('/custom-fields', handle(() => ({ fields: fields.list() })))
  router.post('/custom-fields', json, handle((request, response) => {
    const input = body(request)
    const created = fields.create({
      kind: input.kind, name: input.name, type: input.type, options: input.options,
      lookupTableUid: input.lookupTableUid, lookupKeyColumn: input.lookupKeyColumn, lookupExportColumns: input.lookupExportColumns,
      notes: input.notes, sortOrder: input.sortOrder,
    }, actor(response))
    logSettingEvent('custom_field:' + created.fieldUid, 'create', { kind: created.kind, name: created.name, type: created.type }, actor(response))
    return created
  }))
  router.put('/custom-fields/:uid', json, handle((request, response) => {
    const uid = String(request.params.uid)
    const updated = fields.update(uid, body(request), actor(response))
    logSettingEvent('custom_field:' + uid, 'update', { kind: updated.kind, name: updated.name, active: updated.active }, actor(response))
    return updated
  }))
  router.delete('/custom-fields/:uid', handle((request, response) => {
    const uid = String(request.params.uid)
    const result = fields.remove(uid)
    logSettingEvent('custom_field:' + uid, 'delete', {}, actor(response))
    return result
  }))

  router.get('/lookups', handle(() => ({ tables: lookups.tables() })))
  router.get('/lookups/:uid', handle(request => {
    const uid = String(request.params.uid)
    const table = lookups.tables().find(item => item.tableUid === uid)
    if (!table) throw new LookupError('not_found', '对照表不存在')
    return { table, rows: lookups.rows(uid) }
  }))
  router.post('/lookups', json, handle((request, response) => {
    const input = body(request)
    return { tableUid: lookups.create({ name: input.name, kind: input.kind, columns: input.columns, description: input.description }, actor(response)) }
  }))
  router.put('/lookups/:uid/rows', json, handle((request, response) => ({ rows: lookups.replaceRows(String(request.params.uid), body(request).rows, actor(response)) })))
  router.get('/lookups/:uid/versions', handle(request => ({ versions: lookups.listVersions(String(request.params.uid)) })))
  router.post('/lookups/:uid/versions', json, handle((request, response) => {
    const input = body(request)
    return {
      version: lookups.saveVersion(String(request.params.uid), {
        effectiveFrom: input.effectiveFrom,
        effectiveTo: input.effectiveTo,
        policyDoc: input.policyDoc,
        rows: input.rows,
      }, actor(response)),
    }
  }))
  router.delete('/lookups/:uid/versions/:versionUid', handle((request, response) => {
    lookups.deleteVersion(String(request.params.uid), String(request.params.versionUid), actor(response))
    return { ok: true }
  }))
  router.delete('/lookups/:uid', handle((request, response) => lookups.remove(String(request.params.uid), actor(response))))
  router.post('/lookups-import-desktop', json, handle((request, response) => ({ imported: lookups.importDesktopSeeds(request.body, actor(response)) })))

  // Finance-visible HR fields and technical grade promotion reminder rules (migration 037).
  router.get('/finance-hr-fields', handle(() => ({
    catalog: financeHrFieldCatalog,
    selected: payrollSettings.getFinanceVisibleHrFields(),
  })))
  router.put('/finance-hr-fields', json, handle((request, response) => {
    const selected = payrollSettings.setFinanceVisibleHrFields(body(request).fields, {
      accountUid: String(response.locals.accountUid ?? '') || null,
      name: actor(response),
    })
    return { catalog: financeHrFieldCatalog, selected }
  }))

  router.get('/grade-promotion-rules', handle(() => ({
    rules: payrollSettings.getGradePromotionRules(),
  })))
  router.put('/grade-promotion-rules', json, handle((request, response) => {
    const rules = payrollSettings.setGradePromotionRules(body(request).rules, {
      accountUid: String(response.locals.accountUid ?? '') || null,
      name: actor(response),
    })
    return { rules }
  }))

  // Region-wide terms: the same 学年 + 学期 in every active school. Existing ones are left as they are.
  router.get('/terms', handle(() => ({ terms: db.prepare<[], { schoolYear: string; termName: string; schools: number; active: number }>(`
    SELECT school_year AS schoolYear, term_name AS termName, count(*) AS schools, sum(active) AS active FROM acad_terms GROUP BY school_year, term_name ORDER BY school_year DESC, term_name`).all(),
    schools: db.prepare<[], number>("SELECT count(*) FROM org_schools WHERE status <> 'inactive'").pluck().get() ?? 0 })))
  router.post('/terms', json, handle((request, response) => {
    const input = body(request)
    const schoolYear = typeof input.schoolYear === 'string' ? input.schoolYear.trim() : ''
    const termName = typeof input.termName === 'string' ? input.termName.trim() : ''
    const date = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null
    const startDate = date(input.startDate)
    const endDate = date(input.endDate)
    if (!/^\d{4}-\d{4}$/.test(schoolYear) || !termName || termName.length > 30) throw new LookupError('invalid', '学年写成 2025-2026，学期名称 1 到 30 个字')
    if (startDate && endDate && endDate <= startDate) throw new LookupError('invalid', '结束日期须晚于开始日期')
    const stamp = new Date(now()).toISOString()
    const schools = db.prepare<[], string>("SELECT school_uid FROM org_schools WHERE status <> 'inactive'").pluck().all()
    let created = 0
    db.transaction(() => {
      const insert = db.prepare(`INSERT OR IGNORE INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`)
      for (const schoolUid of schools) created += insert.run('term-' + randomUUID(), schoolUid, termName, schoolYear, startDate, endDate,
        response.locals.accountUid, actor(response), response.locals.accountUid, actor(response), stamp, stamp).changes
    }).immediate()
    return { created, schools: schools.length }
  }))

  router.use(((_error, _request, response, next) => {
    if (response.headersSent) { next(_error); return }
    response.status(500).json({ error: 'internal_error', message: '暂时无法办理，请稍后再试' })
  }) as ErrorRequestHandler)
  return router
}
