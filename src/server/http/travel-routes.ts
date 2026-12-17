import { createHash, timingSafeEqual } from 'node:crypto'
import { mountAttachmentRoutes } from './attachment-routes.js'
import { hasPlatformMigration } from '../database.js'
import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import type { PlatformDatabase } from '../database.js'
import { activeModules, licenseGraceMs } from '../licensing/claims.js'
import { createTravelApplications } from '../travel/applications.js'
import { createTravelPolicySettings } from '../travel/policy-settings.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// Travel registration is registration-and-print only (no approval flow), exactly like the legacy service.
//   school staff   /api/schools/:schoolUid/travel/...    admin and finance of the school (view/edit/delete/QR; no web create; HR denied)
//   public by QR   /api/public/travel/...                no login; random slug, rate limited
//   desktop        /api/integration/applications...      token; legacy field names and numeric ids
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large') response.status(413).json({ error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ error: 'invalid_body' })
  else if (error instanceof Error && /[一-龥]/.test(error.message)) response.status(400).json({ error: 'rejected', message: error.message })
  else response.status(500).json({ error: 'travel_unavailable' })
}

const legacyStaff = ['school_admin', 'school_finance', 'school_travel']
const access = (response: Response) => response.locals.access as SchoolAccess
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const query = (request: Request, key: string) => typeof request.query[key] === 'string' ? request.query[key] as string : undefined

export function createTravelRouter(db: PlatformDatabase, options: GateOptions & { attachmentDir?: string }) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const travel = createTravelApplications(db, options.now)
  const travelPolicies = createTravelPolicySettings(db, options.now)
  const hasV40 = hasPlatformMigration(db, 40)
  const staff = hasV40 ? ['school_cashier', 'school_ledger', 'school_travel'] : (hasPlatformMigration(db, 38) ? ['school_travel'] : legacyStaff)
  const writers = staff
  const cashierOnly = hasV40 ? ['school_cashier', 'school_travel'] : writers
  if (hasPlatformMigration(db, 26)) {
    mountAttachmentRoutes(router, db, gate, { attachmentDir: options.attachmentDir, path: '/applications/:uid/attachments', param: 'uid',
      ownerType: 'travel_application', module: 'travel', readers: staff, writers: cashierOnly })
  }
  const json = [(request: Request, response: Response, next: () => void) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }, express.json({ limit: '256kb', inflate: false })]
  const settingsJson = [(request: Request, response: Response, next: () => void) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }, express.json({ limit: '6mb', inflate: false })]
  const notFound = (response: Response) => response.status(404).json({ error: 'application_not_found' })

  router.get('/applications', gate.requireSchool(staff, 'travel'), (request, response) => {
    response.json(travel.list(access(response).school.schoolUid, { month: query(request, 'month'), keyword: query(request, 'keyword'), status: query(request, 'status') }))
  })
  router.get('/applications/:uid', gate.requireSchool(staff, 'travel'), (request, response) => {
    const found = travel.detail(access(response).school.schoolUid, String(request.params.uid))
    if (found) response.json(found); else notFound(response)
  })
  router.post('/applications', gate.requireSchool(writers, 'travel', true), (_request, response) => {
    response.status(403).json({ error: 'web_create_disabled', message: '已取消网页端新增差旅登记，请使用教师扫码登记' })
  })
  router.put('/applications/:uid', gate.requireSchool(cashierOnly, 'travel', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    const saved = travel.update(access(response).school.schoolUid, String(request.params.uid), body, access(response).accountName)
    if (saved) response.json(saved); else notFound(response)
  })
  router.delete('/applications/:uid', gate.requireSchool(cashierOnly, 'travel', true), (request, response) => {
    if (travel.remove(access(response).school.schoolUid, String(request.params.uid))) response.json({ success: true }); else notFound(response)
  })
  router.post('/applications/preliminary-check', gate.requireSchool(cashierOnly, 'travel', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body || !Array.isArray(body.uids) || typeof body.checked !== 'boolean') {
      response.status(400).json({ error: 'invalid_body', message: '请勾选差旅记录并指明初审动作' })
      return
    }
    const { school, accountName } = access(response)
    response.json({ ok: true, ...travel.setPreliminaryCheck(school.schoolUid, body.uids.map(String), body.checked, accountName) })
  })

  router.get('/settings', gate.requireSchool(staff, 'travel'), (_request, response) => {
    const { school, readOnly } = access(response)
    response.json({ settings: travel.settings(school.schoolUid), qrSlug: travel.qrSlug(school.schoolUid, false, readOnly), policies: travelPolicies.list() })
  })
  router.put('/settings', gate.requireSchool(writers, 'travel', true), ...settingsJson, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    response.json({ settings: travel.saveSettings(access(response).school.schoolUid, body) })
  })
  router.post('/qr/reset', gate.requireSchool(cashierOnly, 'travel', true), (_request, response) => {
    response.json({ qrSlug: travel.qrSlug(access(response).school.schoolUid, true) })
  })
  router.use(handleError)
  return router
}

// A bounded in-memory limiter: prunes expired buckets and caps key count so forged traffic cannot leak memory or
// exhaust a county-wide bucket for unrelated schools.
function limiter(now: () => number, maxKeys = 4096) {
  const hits = new Map<string, { stamps: number[]; windowMs: number }>()
  let lastPrune = 0
  const prune = (time: number) => {
    for (const [k, entry] of hits) {
      const alive = entry.stamps.filter(stamp => time - stamp < entry.windowMs)
      if (alive.length) entry.stamps = alive
      else hits.delete(k)
    }
    lastPrune = time
  }
  return (key: string, limit: number, windowMs: number) => {
    const time = now()
    if (hits.size >= maxKeys || (hits.size > 256 && time - lastPrune >= 60_000)) prune(time)
    const existing = hits.get(key)
    const recent = (existing?.stamps ?? []).filter(stamp => time - stamp < windowMs)
    if (recent.length >= limit) {
      hits.set(key, { stamps: recent, windowMs })
      return false
    }
    if (!existing && hits.size >= maxKeys) {
      const oldest = hits.keys().next().value
      if (oldest !== undefined) hits.delete(oldest)
    }
    hits.set(key, { stamps: [...recent, time], windowMs })
    return true
  }
}

export function createTravelPublicRouter(db: PlatformDatabase, options: { now: () => number; licenseEnforcement?: boolean }) {
  const router = express.Router()
  const travel = createTravelApplications(db, options.now)
  const travelPolicies = createTravelPolicySettings(db, options.now)
  const allow = limiter(options.now)
  const hasLicensing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get())
  const activeSchoolName = db.prepare<[string], string>("SELECT name FROM org_schools WHERE school_uid = ? AND status = 'active'").pluck()
  const eligible = (schoolUid: string) => Boolean(activeSchoolName.get(schoolUid)) && (!options.licenseEnforcement || !hasLicensing() || activeModules(db, schoolUid, options.now(), licenseGraceMs).includes('travel'))

  router.get('/school', (request, response) => {
    response.set('Cache-Control', 'no-store')
    const uid = travel.schoolBySlug(query(request, 's') ?? '')
    const name = uid ? activeSchoolName.get(uid) : undefined
    if (!uid || !name) { response.status(404).json({ error: 'school_not_found' }); return }
    if (!eligible(uid)) { response.status(403).json({ error: 'school_unavailable', message: '该学校未开通或授权已过期，暂不能提交差旅登记' }); return }
    const policies = travelPolicies.list()
    response.json({ school_name: name, ...(policies.length ? { policies } : {}) })
  })
  router.post('/applications', express.json({ limit: '256kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    const forwarded = request.get('X-Forwarded-For')?.split(',')[0].trim()
    const client = forwarded || request.socket.remoteAddress || 'unknown'
    if (!allow('pub:ip:' + client, 10, 60_000)) { response.status(429).json({ error: 'too_many_requests', message: '提交过于频繁，请稍后再试' }); return }
    const body = object(request.body)
    const slug = typeof body?.school_slug === 'string' ? body.school_slug : ''
    const uid = body && travel.schoolBySlug(slug)
    if (!body || !uid || !eligible(uid)) { response.status(403).json({ error: 'school_unavailable', message: '该学校未开通或授权已过期，暂不能提交差旅登记' }); return }
    if (!allow('pub:school:' + uid, 120, 60_000)) { response.status(429).json({ error: 'too_many_requests', message: '本校提交过于频繁，请稍后再试' }); return }
    response.json(travel.create(uid, null, body, 'qr'))
  })
  router.use(handleError)
  return router
}

export function createTravelIntegrationRouter(db: PlatformDatabase, token: string, now: () => number) {
  const router = express.Router()
  const travel = createTravelApplications(db, now)
  const digest = (value: string) => createHash('sha256').update(value).digest()
  const expected = digest(token)
  const authorized = (request: Request) => {
    const header = /^Bearer\s+(.+)$/i.exec((request.get('Authorization') ?? '').trim())
    const provided = (header ? header[1] : request.get('X-Integration-Token') ?? '').trim()
    return provided !== '' && timingSafeEqual(digest(provided), expected)
  }
  const deny = (response: Response) => response.status(403).json({ success: false, error: '集成令牌无效或未配置' })
  const fail = (response: Response, error: unknown) => response.status(400).json({ success: false, error: error instanceof Error ? error.message : String(error) })

  const desktopRetired = () => hasPlatformMigration(db, 39)
  const retire = (response: Response) =>
    response.status(403).json({ success: false, error: '报账业务已迁至服务中台网页端办理，桌面软件不再拉取或删除差旅登记' })

  router.get('/applications', (request, response) => {
    if (!authorized(request)) { deny(response); return }
    if (desktopRetired()) { retire(response); return }
    response.set('Cache-Control', 'no-store')
    response.json({ success: true, data: travel.integrationList({ status: query(request, 'status'), month: query(request, 'month'), schoolCode: query(request, 'school_code'), keyword: query(request, 'keyword') }) })
  })
  router.post('/applications/:id/reimbursed', (request, response) => {
    if (!authorized(request)) { deny(response); return }
    if (desktopRetired()) { retire(response); return }
    fail(response, new Error('差旅已改为登记打印模式，不再标记报销状态'))
  })
  router.delete('/applications/:id', (request, response) => {
    if (!authorized(request)) { deny(response); return }
    if (desktopRetired()) { retire(response); return }
    try {
      const id = Number(request.params.id)
      response.json({ success: true, data: travel.integrationDelete(id, query(request, 'school_code') ?? '') })
    } catch (error) { fail(response, error) }
  })
  router.use(handleError)
  return router
}
