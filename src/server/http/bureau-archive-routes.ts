import { Router, type ErrorRequestHandler, type NextFunction, type Response } from 'express'
import { readSession } from '../auth/sessions.js'
import { readBureauFinancialOverview } from '../bureau/financial-overview.js'
import { bureauMonthsEndingAt, readBureauMonthlyStatus, readBureauStatusMatrix } from '../bureau/monthly-status.js'
import { canReadBureauArchive, createBureauArchiveReader } from '../bureau/report-archive.js'
import { buildSchoolReportXlsx, buildUnreportedSchoolsXlsx } from '../bureau/report-xlsx.js'
import { readBureauSupervision } from '../bureau/supervision-overview.js'
import { registryReportModes } from '../bureau/school-registry.js'
import { configureBureauSupervision, type BureauSupervisionOptions } from '../bureau/supervision-rules.js'
import type { PlatformDatabase } from '../database.js'
import { readSessionCookie } from './auth-routes.js'

function isMonth(value: unknown): value is string {
  return typeof value === 'string' && value.length === 7 && /^\d{4}-(0[1-9]|1[0-2])$/.test(value)
}

function isReportUid(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && /^[a-f\d]{8}(-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(value)
}

function parseCursor(value: unknown) {
  if (typeof value !== 'string' || value.length !== 44 || value[7] !== ':') return null
  const month = value.slice(0, 7)
  const uid = value.slice(8)
  return isMonth(month) && isReportUid(uid) ? { month, uid } : null
}

function matrixSelection(month: unknown, months: unknown, defaultMonths = 12) {
  if (!isMonth(month)) return { error: 'invalid_month' }
  if (months !== undefined && (typeof months !== 'string' || !/^(?:[1-9]|1\d|2[0-4])$/.test(months))) {
    return { error: 'invalid_month_count' }
  }
  const range = bureauMonthsEndingAt(month, months === undefined ? defaultMonths : Number(months))
  return range ? { month, range } : { error: 'invalid_month_range' }
}

function sendWorkbook(response: Response, next: NextFunction, filename: string, workbook: Promise<Buffer>) {
  void workbook.then(buffer => response.attachment(filename).send(buffer)).catch(next)
}

const handleArchiveError: ErrorRequestHandler = (_error, _request, response, next) => {
  if (response.headersSent) {
    next(new Error('Archive response interrupted'))
    return
  }
  response.status(500).json({ error: 'archive_unavailable' })
}

export function createBureauArchiveRouter(db: PlatformDatabase, now: () => number, currentReportsAvailable = false,
  supervision?: BureauSupervisionOptions, registryModes = false) {
  const router = Router()
  const archive = createBureauArchiveReader(db)
  const current = currentReportsAvailable ? createBureauArchiveReader(db, 'current') : null
  const configured = configureBureauSupervision(supervision)
  const rules = { ...configured, schoolReportModes: registryModes ? registryReportModes(db, configured.schoolReportModes) : configured.schoolReportModes }
  router.use((request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const token = readSessionCookie(request.headers.cookie)
    const session = token ? readSession(db, token, now()) : null
    if (!session) {
      response.status(401).json({ error: 'invalid_session' })
      return
    }
    if (session.state !== 'active' || !canReadBureauArchive(session.grants)) {
      response.status(403).json({ error: 'archive_access_denied' })
      return
    }
    next()
  })
  router.use((request, response, next) => {
    const { view } = request.query
    if (view !== undefined && view !== 'archive' && view !== 'current') {
      response.status(400).json({ error: 'invalid_report_view' })
      return
    }
    if (view === 'current' && !current) {
      response.status(404).json({ error: 'current_reports_unavailable' })
      return
    }
    next()
  })
  router.get('/', (request, response) => {
    const { month, after } = request.query
    if (month !== undefined && !isMonth(month)) {
      response.status(400).json({ error: 'invalid_month' })
      return
    }
    const cursor = parseCursor(after)
    if (after !== undefined && (!cursor || (month !== undefined && cursor.month !== month))) {
      response.status(400).json({ error: 'invalid_cursor' })
      return
    }
    const reader = request.query.view === 'current' && current ? current : archive
    response.json({
      ...reader.list(month ?? null, cursor),
      ...(currentReportsAvailable ? { currentReportsAvailable: true } : {}),
    })
  })
  router.get('/monthly-status', (request, response) => {
    const { month } = request.query
    if (!isMonth(month)) {
      response.status(400).json({ error: 'invalid_month' })
      return
    }
    response.json(readBureauMonthlyStatus(db, month, request.query.view === 'current' ? 'current' : 'archive'))
  })
  router.get('/status-matrix', (request, response) => {
    const selection = matrixSelection(request.query.month, request.query.months)
    if ('error' in selection) {
      response.status(400).json({ error: selection.error })
      return
    }
    response.json({ selectedMonth: selection.month,
      ...readBureauStatusMatrix(db, selection.range, request.query.view === 'current' ? 'current' : 'archive') })
  })
  router.get('/status-matrix/unreported-export', (request, response, next) => {
    const selection = matrixSelection(request.query.month, request.query.months)
    if ('error' in selection) {
      response.status(400).json({ error: selection.error })
      return
    }
    const view = request.query.view === 'current' ? 'current' : 'archive'
    sendWorkbook(response, next, 'unreported-schools-' + selection.month + '.xlsx',
      buildUnreportedSchoolsXlsx(db, selection.month, selection.range, view, rules.schoolReportModes))
  })
  router.get('/financial-overview', (request, response) => {
    const { month } = request.query
    if (!isMonth(month)) {
      response.status(400).json({ error: 'invalid_month' })
      return
    }
    response.json(readBureauFinancialOverview(db, month, request.query.view === 'current' ? 'current' : 'archive'))
  })
  router.get('/supervision', (request, response) => {
    const selection = matrixSelection(request.query.month, request.query.months, 6)
    if ('error' in selection) {
      response.status(400).json({ error: selection.error })
      return
    }
    const view = request.query.view === 'current' ? 'current' : 'archive'
    response.json({ selectedMonth: selection.month, ...readBureauSupervision(db, selection.range, view, rules, now()) })
  })
  router.get('/:reportUid/export', (request, response, next) => {
    const { reportUid } = request.params
    const reader = request.query.view === 'current' && current ? current : archive
    const report = isReportUid(reportUid) ? reader.read(reportUid) : null
    if (!report) {
      response.status(404).json({ error: 'report_not_found' })
      return
    }
    const code = report.schoolCode.replace(/[^\p{L}\p{N}._-]+/gu, '_')
    sendWorkbook(response, next, code + '-' + report.month + '.xlsx', buildSchoolReportXlsx(report.original))
  })
  router.get('/:reportUid', (request, response) => {
    const { reportUid } = request.params
    const reader = request.query.view === 'current' && current ? current : archive
    const report = isReportUid(reportUid) ? reader.read(reportUid) : null
    if (!report) {
      response.status(404).json({ error: 'report_not_found' })
      return
    }
    response.json(report)
  })
  router.use(handleArchiveError)
  return router
}
