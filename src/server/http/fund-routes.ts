import ExcelJS from 'exceljs'
import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { controlFields, controlSections, schoolStageParts } from '../fund/fields.js'
import type { FundSchool, FundService } from '../fund/service.js'
import { validateSubmission } from '../fund/validation.js'
import { isModuleActive, licenseGraceMs } from '../licensing/claims.js'
import { readSessionCookie } from './auth-routes.js'

// Fund annual report collection.
//   desktop   /api/v1/*                   operator token or per-school token (legacy paths and field names)
//   public    /api/public/fund/*          schools fill their key figures, no login (as before), rate limited per school
//   region    /api/platform/fund/*        region administrator: progress, collection flags, merge groups, roster
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large') response.status(413).json({ ok: false, error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ ok: false, error: 'invalid_body' })
  else if (error instanceof Error && /[一-龥]/.test(error.message)) response.status(400).json({ ok: false, message: error.message })
  else response.status(500).json({ ok: false, error: 'fund_unavailable' })
}

const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const jsonBody = (limit: string): RequestHandler[] => [
  (request, response, next) => { if (!request.is('application/json')) response.status(415).json({ ok: false, error: 'unsupported_media_type' }); else next() },
  express.json({ limit, inflate: false }),
]

export interface FundRouteOptions { apiToken?: string; schoolTokenSecret?: string; licenseEnforcement: boolean; trustedOrigin: string; publicBaseUrl?: string }

export function createFundDesktopRouter(db: PlatformDatabase, now: () => number, service: FundService, options: FundRouteOptions) {
  const router = express.Router()
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next() })
  const requireToken: RequestHandler = (request, response, next) => {
    if (!options.apiToken) { response.status(503).json({ ok: false, message: '服务端未配置接口令牌' }); return }
    const header = String(request.headers.authorization ?? '')
    const scope = service.readToken((header.startsWith('Bearer ') ? header.slice(7) : '') || String(request.headers['x-api-token'] ?? ''))
    if (!scope) { response.status(401).json({ ok: false, message: '接口令牌无效' }); return }
    response.locals.scope = scope
    next()
  }
  const operatorOnly: RequestHandler = (_request, response, next) => {
    if (response.locals.scope?.role === 'operator') next(); else response.status(403).json({ ok: false, message: '该接口仅限经办令牌' })
  }
  const scopeOf = (response: Response) => response.locals.scope as NonNullable<ReturnType<FundService['readToken']>>
  const baseOrigin = (options.publicBaseUrl || options.trustedOrigin || '').replace(/\/+$/, '')
  const fillUrl = baseOrigin + '/fund/fill'

  // The roster can only be updated here, never created, reactivated or deactivated (the roster itself is maintained by the region administrator).
  router.post('/schools/sync', requireToken, operatorOnly, ...jsonBody('2mb'), (request, response) => {
    const body = object(request.body) ?? {}
    let result
    try { result = service.syncRoster(body.schools, { allowCreate: false, allowReactivate: false }) } catch (error) { response.status(400).json({ ok: false, message: error instanceof Error ? error.message : '名单不正确' }); return }
    if (result.schools.length === 0) {
      response.status(409).json({ ok: false, message: '推送名单与服务器当前年度名单无匹配，请先由地区管理员维护名单', ignoredCount: result.ignoredUnitNames.length, ignoredUnitNames: result.ignoredUnitNames })
      return
    }
    response.json({ ok: true, year: result.year, count: result.schools.length, deactivated: 0, ignoredCount: result.ignoredUnitNames.length, ignoredUnitNames: result.ignoredUnitNames,
      schools: result.schools.map(school => ({ unitName: school.unit_name, schoolId: school.uid, fillCode: school.fill_code, schoolCode: school.school_code, stage: school.stage || '未分类', url: fillUrl, mergeCenter: school.merge_center, isCenter: Boolean(school.is_center) })) })
  })

  router.post('/submissions', requireToken, ...jsonBody('2mb'), (request, response) => {
    const year = service.collectionYear()
    const body = object(request.body) ?? {}
    const items = Array.isArray(body.submissions) ? body.submissions : body.unitName || body.unit_name ? [body] : []
    if (items.length === 0) { response.status(400).json({ ok: false, message: '缺少提交数据' }); return }
    const results: Record<string, unknown>[] = []
    for (const raw of items) {
      const item = object(raw) ?? {}
      const unitName = String(item.unitName ?? item.unit_name ?? '').trim()
      if (!unitName) { results.push({ unitName, ok: false, message: '缺少单位名称' }); continue }
      if (!service.allows(scopeOf(response), unitName)) { results.push({ unitName, ok: false, message: '当前令牌只能回传本单位数据' }); continue }
      const school = service.activeByName(year, unitName)
      if (!school) { results.push({ unitName, ok: false, message: '该单位不在服务器当前年度名单中' }); continue }
      if (school.collect_enabled !== 1) { results.push({ unitName, ok: false, message: '该单位未标注采集，请先由地区管理员标注' }); continue }
      if (options.licenseEnforcement && school.school_uid && !isModuleActive(db, school.school_uid, 'fund', now(), licenseGraceMs)) {
        results.push({ unitName, ok: false, message: '该单位经费年报模块授权未开通或已到期' })
        continue
      }
      const filler = object(item.filler) ?? {}
      const result = validateSubmission({ ...(object(item.controls) ?? {}), filler_name: item.filler_name || filler.name || item.fillerName || '桌面代填',
        filler_phone: item.filler_phone || filler.phone || item.fillerPhone || '00000000000', note: item.note || '' }, { stage: school.stage, scope: school.collect_scope === 'people' ? 'people' : 'full' })
      if (!result.ok) { results.push({ unitName, ok: false, message: Object.values(result.errors)[0] || '数据校验失败', errors: result.errors }); continue }
      const saved = service.insertSubmission(school, result.controls, result.meta, 'desktop')
      results.push({ unitName, ok: true, version: saved.version, submissionId: saved.submissionId })
    }
    const saved = results.filter(item => item.ok).length
    response.json({ ok: saved > 0, year, saved, failed: results.length - saved, cursor: service.cursor(year), results })
  })

  router.get('/submissions', requireToken, (request, response) => {
    const year = service.collectionYear()
    const mode = String(request.query.mode ?? request.query.view ?? '').toLowerCase()
    const raw = ['raw', 'detail', 'details'].includes(mode)
    const since = typeof request.query.since === 'string' && request.query.since ? request.query.since : null
    const sinceId = typeof request.query.sinceId === 'string' && request.query.sinceId ? Number(request.query.sinceId) : null
    const scope = scopeOf(response)
    let submissions: Record<string, unknown>[]
    if (scope.role === 'school' && !raw) {
      const ownSchool = service.activeByName(year, scope.unitName)
      if (ownSchool && ownSchool.merge_center && ownSchool.is_center !== 1) {
        // Non-center branch member: return its own latest submission rather than an empty list when merged under center.
        submissions = service.listLatest(year, { raw: true, since, sinceId })
          .filter(item => service.allows(scope, String(item.unitName)))
      } else {
        // Center or standalone school: keep merged totals for center while redacting other member units' personal phone numbers.
        submissions = service.listLatest(year, { raw: false, since, sinceId })
          .filter(item => service.allows(scope, String(item.unitName)))
          .map(item => {
            const rec = item as Record<string, unknown>
            if (rec.aggregated !== true || !Array.isArray(rec.members)) return rec
            const members = (rec.members as Record<string, unknown>[]).map(member => {
              if (service.allows(scope, String(member.unitName ?? ''))) return member
              const filler = object(member.filler)
              return { ...member, filler: { name: filler?.name ?? null, phone: null } }
            })
            const ownMember = members.find(member => service.allows(scope, String(member.unitName ?? '')))
            const topFiller = object(rec.filler)
            const safeTopFiller = ownMember ? ownMember.filler : { name: topFiller?.name ?? null, phone: null }
            return { ...rec, filler: safeTopFiller, members }
          })
      }
    } else {
      submissions = service.listLatest(year, { raw, since, sinceId }).filter(item => service.allows(scope, String(item.unitName)))
    }
    response.json({ ok: true, year, since, sinceId, cursor: service.cursor(year), mode: raw ? 'raw' : 'merged', count: submissions.length, submissions })
  })

  router.get('/school-tokens', requireToken, operatorOnly, (_request, response) => {
    const year = service.collectionYear()
    const tokens = service.listSchools(year).map(school => ({ unitName: school.unit_name, token: service.issueSchoolToken(school.unit_name) }))
    response.json({ ok: true, year, count: tokens.length, tokens })
  })
  router.use(handleError)
  return router
}

export function createFundPublicRouter(db: PlatformDatabase, now: () => number, service: FundService, options: FundRouteOptions) {
  const router = express.Router()
  router.use((_request, response, next) => { response.set('Cache-Control', 'no-store'); next() })
  const attempts = new Map<string, number[]>()
  const windowMs = 15 * 60 * 1000
  // Per school, not per address: several schools often share one outgoing address and must not block each other.
  function allow(key: string): boolean {
    const time = now()
    const recent = (attempts.get(key) ?? []).filter(item => time - item < windowMs)
    if (recent.length >= 30) { attempts.set(key, recent); return false }
    attempts.set(key, [...recent, time])
    if (attempts.size > 20_000) for (const [other, list] of attempts) if (!list.some(item => time - item < windowMs)) attempts.delete(other)
    return true
  }
  // A school linked to a platform school needs its fund licence when enforcement is on; unlinked roster entries fill as before.
  const collectable = (school: FundSchool | null | undefined): school is FundSchool => Boolean(school) && school!.year === service.collectionYear() && school!.active === 1 && school!.collect_enabled === 1
    && !(options.licenseEnforcement && school!.school_uid && !isModuleActive(db, school!.school_uid, 'fund', now(), licenseGraceMs))

  router.get('/form', (_request, response) => {
    const year = service.collectionYear()
    response.json({ year, sections: controlSections, fields: controlFields, stages: schoolStageParts,
      schools: service.listSchools(year, { collectableOnly: true }).filter(collectable).map(school => ({ schoolId: school.uid, unitName: school.unit_name, stage: school.stage, scope: school.collect_scope, lastVersion: service.latestVersion(school.uid) })) })
  })
  router.post('/submissions', ...jsonBody('64kb'), (request, response) => {
    const body = object(request.body) ?? {}
    const school = service.byUid(String(body.school_id ?? ''))
    if (!allow('s:' + String(body.school_id ?? '').slice(0, 80))) { response.status(429).json({ error: 'too_many_attempts', message: '该校提交过于频繁，请 15 分钟后重试' }); return }
    if (!collectable(school)) { response.status(400).json({ error: 'school_not_collectable', message: '请选择在册且已标注采集的学校' }); return }
    const result = validateSubmission(body, { stage: school.stage, scope: school.collect_scope === 'people' ? 'people' : 'full' })
    if (!result.ok) { response.status(400).json({ error: 'validation_failed', errors: result.errors }); return }
    const saved = service.insertSubmission(school, result.controls, result.meta, 'web')
    response.status(201).json({ ok: true, unitName: school.unit_name, version: saved.version })
  })
  router.use(handleError)
  return router
}

export function createFundAdminRouter(db: PlatformDatabase, now: () => number, service: FundService, options: FundRouteOptions) {
  const router = express.Router()
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'fund_admin_denied' })
    else if (request.method !== 'GET' && request.get('Origin') !== options.trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }
  router.use(gate)
  router.get('/schools', (_request, response) => {
    const year = service.collectionYear()
    const rows = service.progress(year, { includeInactive: true })
    const collecting = rows.filter(school => school.active === 1 && school.collect_enabled === 1)
    response.json({ year, total: collecting.length, filled: collecting.filter(school => school.latest).length,
      schools: rows.map(school => ({ uid: school.uid, unitName: school.unit_name, stage: school.stage, schoolCode: school.school_code, mergeCenter: school.merge_center, isCenter: Boolean(school.is_center),
        active: school.active === 1, collectEnabled: school.collect_enabled === 1, collectScope: school.collect_scope, version: school.latest?.version ?? 0, submittedAt: school.latest?.created_at ?? null, token: school.token })) })
  })
  // D-43: the list of switched-on schools that have not filled yet, as a workbook the administrator can send round.
  // Read-only; there is no automatic reminder.
  router.get('/schools/unfilled-export', async (_request, response, next) => {
    try {
      const year = service.collectionYear()
      const unfilled = service.progress(year).filter(school => school.collect_enabled === 1 && !school.latest)
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '老九办公云平台'
      workbook.created = new Date(now())
      const sheet = workbook.addWorksheet('未填报')
      sheet.addRow([year + ' 年度经费年报未填报学校（' + unfilled.length + ' 家）'])
      sheet.addRow(['单位', '学段', '合并关系', '采集范围'])
      for (const school of unfilled) {
        sheet.addRow([school.unit_name, school.stage ?? '',
          school.merge_center ? (school.is_center ? '中心园' : '成员 → ' + school.merge_center) : '独立',
          school.collect_scope === 'people' ? '仅人员' : '全部'])
      }
      sheet.columns.forEach(column => { column.width = 24 })
      const buffer = await workbook.xlsx.writeBuffer()
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(year + '年度经费年报未填报学校.xlsx'))
      response.send(Buffer.from(buffer))
    } catch (error) { next(error) }
  })
  router.put('/schools/:uid/collect', ...jsonBody('4kb'), (request, response) => {
    const body = object(request.body) ?? {}
    if (typeof body.enabled !== 'boolean' || (body.scope !== undefined && body.scope !== 'full' && body.scope !== 'people')) { response.status(400).json({ error: 'invalid_body' }); return }
    try {
      const saved = service.setCollect(String(request.params.uid), { enabled: body.enabled, scope: body.scope as 'full' | 'people' | undefined })
      if (saved) response.json({ ok: true }); else response.status(404).json({ error: 'school_not_found' })
    } catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '设置不正确' }) }
  })
  router.put('/schools/:uid/active', ...jsonBody('4kb'), (request, response) => {
    const body = object(request.body) ?? {}
    if (typeof body.active !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
    const saved = service.setActive(String(request.params.uid), body.active)
    if (saved) response.json({ ok: true, active: saved.active === 1 }); else response.status(404).json({ error: 'school_not_found' })
  })
  router.put('/schools/:uid/merge', ...jsonBody('4kb'), (request, response) => {
    const body = object(request.body) ?? {}
    if ((body.mergeCenter !== null && typeof body.mergeCenter !== 'string') || typeof body.isCenter !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
    try {
      const saved = service.setMerge(String(request.params.uid), { mergeCenter: body.mergeCenter as string | null, isCenter: body.isCenter })
      if (saved) response.json({ ok: true }); else response.status(404).json({ error: 'school_not_found' })
    } catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '设置不正确' }) }
  })
  // Roster maintenance: creates and updates entries of the current collection year; never deactivates.
  router.post('/roster', ...jsonBody('2mb'), (request, response) => {
    const body = object(request.body) ?? {}
    try {
      const result = service.syncRoster(body.schools, { allowCreate: true, allowReactivate: true })
      response.json({ ok: true, year: result.year, count: result.schools.length })
    } catch (error) { response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '名单不正确' }) }
  })
  router.use(handleError)
  return router
}

export type { Request }
