import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import type { PersonKeys } from '../people/person-import.js'
import { createPayrollLedger, PayrollLedgerError } from '../people/payroll-ledger.js'
import { createPayrollAdjustments } from '../people/payroll-adjustments.js'
import { createPayrollAnnualReport } from '../people/payroll-annual-report.js'
import { buildGradePromotionReminders, createPayrollSettings, cstYear, cstYearMonth } from '../people/payroll-settings.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

const errorStatus = { invalid: 400, not_found: 404, conflict: 409 } as const

export function createPayrollLedgerRouter(
  db: PlatformDatabase,
  options: GateOptions & { identityKeys?: PersonKeys },
) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const ledger = createPayrollLedger(db, { now: options.now, identityKeys: options.identityKeys })
  const adjustments = hasPlatformMigration(db, 43)
    ? createPayrollAdjustments(db, { now: options.now, identityKeys: options.identityKeys })
    : null
  const annual = createPayrollAnnualReport(db, { now: options.now, identityKeys: options.identityKeys })
  const settings = createPayrollSettings(db, options.now)
  const access = (response: Response) => response.locals.access as SchoolAccess
  const actorOf = (response: Response) => {
    const a = access(response)
    return { accountUid: a.accountUid, name: a.accountName }
  }
  const jsonSmall = express.json({ limit: '256kb', inflate: false })
  const jsonLarge = express.json({ limit: '20mb', inflate: false })

  const handle = (work: (request: Request, response: Response) => Promise<unknown> | unknown): RequestHandler =>
    async (request, response, next) => {
      try {
        const result = await work(request, response)
        if (!response.headersSent) response.json(result ?? { ok: true })
      } catch (error) {
        if (error instanceof PayrollLedgerError) {
          response.status(errorStatus[error.code]).json({ error: error.code, message: error.message, ...(error.details?.length ? { errors: error.details } : {}) })
        } else {
          next(error)
        }
      }
    }

  const decodeUpload = (body: Record<string, unknown>) => {
    const fileName = typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : 'payroll.xlsx'
    const base64 = typeof body.dataBase64 === 'string' ? body.dataBase64.trim() : ''
    if (!base64) throw new PayrollLedgerError('invalid', '请先选择要导入的工资表文件')
    const buffer = Buffer.from(base64, 'base64')
    if (!buffer.length) throw new PayrollLedgerError('invalid', '上传文件内容为空')
    const period = typeof body.period === 'string' && body.period.trim() ? body.period.trim() : undefined
    return { fileName, buffer, period }
  }

  // ---- Finance-only monthly payroll ledger ----
  router.get('/periods', gate.requireSchool(['school_finance'], 'hr'), handle((_req, res) => ({
    periods: ledger.listPeriods(access(res).school.schoolUid),
  })))

  router.get('/periods/:period', gate.requireSchool(['school_finance'], 'hr'), handle((req, res) => {
    const detail = ledger.getPeriodDetail(access(res).school.schoolUid, String(req.params.period))
    if (!detail) throw new PayrollLedgerError('not_found', '该月份尚未建立工资台账')
    return detail
  }))

  router.post('/import/preview', gate.requireSchool(['school_finance'], 'hr', true), jsonLarge, handle(async (req, res) => {
    const { fileName, buffer, period } = decodeUpload((req.body ?? {}) as Record<string, unknown>)
    return ledger.previewImport(access(res).school, fileName, buffer, period)
  }))

  router.post('/import/commit', gate.requireSchool(['school_finance'], 'hr', true), jsonLarge, handle(async (req, res) => {
    const { fileName, buffer, period } = decodeUpload((req.body ?? {}) as Record<string, unknown>)
    return ledger.commitImport(access(res).school, actorOf(res), fileName, buffer, period)
  }))

  router.post('/carry-forward', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    return ledger.carryForward(
      access(res).school.schoolUid,
      actorOf(res),
      String(body.sourcePeriod ?? '').trim(),
      String(body.targetPeriod ?? '').trim(),
    )
  }))

  router.put('/periods/:period/rows/:rowUid', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const values = body.values
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new PayrollLedgerError('invalid', '缺少要修改的工资字段')
    }
    return ledger.updateRow(
      access(res).school.schoolUid,
      String(req.params.period),
      String(req.params.rowUid),
      actorOf(res),
      values as Record<string, unknown>,
    )
  }))

  router.delete('/periods/:period/rows/:rowUid', gate.requireSchool(['school_finance'], 'hr', true), handle((req, res) => {
    return ledger.deleteRow(access(res).school.schoolUid, String(req.params.period), String(req.params.rowUid), actorOf(res))
  }))

  router.put('/periods/:period/status', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
    const status = (req.body as { status?: unknown } | null)?.status
    if (status !== 'draft' && status !== 'published') throw new PayrollLedgerError('invalid', '发布状态无效')
    return ledger.setPeriodStatus(access(res).school.schoolUid, String(req.params.period), status, actorOf(res))
  }))

  // ---- Finance-only salary adjustment batches (migration 043) ----
  if (adjustments) {
    router.get('/adjustments', gate.requireSchool(['school_finance'], 'hr'), handle((_req, res) => ({
      batches: adjustments.listBatches(access(res).school.schoolUid),
    })))

    router.get('/adjustments/:batchUid', gate.requireSchool(['school_finance'], 'hr'), handle((req, res) => {
      const detail = adjustments.getBatchDetail(access(res).school.schoolUid, String(req.params.batchUid))
      if (!detail) throw new PayrollLedgerError('not_found', '未找到该工资变动批次')
      return detail
    }))

    router.post('/adjustments/import/preview', gate.requireSchool(['school_finance'], 'hr', true), jsonLarge, handle(async (req, res) => {
      const { fileName, buffer } = decodeUpload((req.body ?? {}) as Record<string, unknown>)
      return adjustments.previewImport(access(res).school.schoolUid, fileName, buffer)
    }))

    router.post('/adjustments/import/commit', gate.requireSchool(['school_finance'], 'hr', true), jsonLarge, handle(async (req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      const { fileName, buffer } = decodeUpload(body)
      return adjustments.commitImport(access(res).school.schoolUid, actorOf(res), {
        fileName,
        buffer,
        title: typeof body.title === 'string' ? body.title : undefined,
        effectivePeriod: typeof body.effectivePeriod === 'string' ? body.effectivePeriod : undefined,
        description: typeof body.description === 'string' ? body.description : undefined,
        includeSupplemental: typeof body.includeSupplemental === 'boolean' ? body.includeSupplemental : true,
      })
    }))

    router.put('/adjustments/:batchUid', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      return adjustments.updateBatchMeta(access(res).school.schoolUid, String(req.params.batchUid), actorOf(res), {
        title: body.title,
        description: body.description,
        effectivePeriod: body.effectivePeriod,
      })
    }))

    router.put('/adjustments/:batchUid/status', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
      const status = (req.body as { status?: unknown } | null)?.status
      if (status !== 'draft' && status !== 'published') throw new PayrollLedgerError('invalid', '发布状态无效')
      return adjustments.setBatchStatus(access(res).school.schoolUid, String(req.params.batchUid), status, actorOf(res))
    }))

    router.delete('/adjustments/:batchUid', gate.requireSchool(['school_finance'], 'hr', true), handle((req, res) => {
      return adjustments.deleteBatch(access(res).school.schoolUid, String(req.params.batchUid), actorOf(res))
    }))
  }

  // ---- Finance read-only HR roster (fields configured by bureau admin) ----
  router.get('/hr-roster', gate.requireSchool(['school_finance'], 'hr'), handle((_req, res) => {
    return ledger.financeHrRoster(access(res).school.schoolUid)
  }))

  // ---- Reconciliation (finance sees full view; HR sees status/level reconciliation with all amounts stripped) ----
  const reconcileRoles = hasPlatformMigration(db, 38) ? ['school_finance', 'school_hr'] : ['school_finance', 'school_hr', 'school_admin']
  router.get('/reconcile', gate.requireSchool(reconcileRoles, 'hr'), handle((req, res) => {
    const a = access(res)
    const hideAmounts = !a.roles.includes('school_finance')
    const period = typeof req.query.period === 'string' && req.query.period.trim() ? req.query.period.trim() : undefined
    return ledger.reconcile(a.school.schoolUid, period, hideAmounts)
  }))

  // ---- Technical post-level promotion reminders (within-tier only, HR & finance readable) ----
  router.get('/grade-promotions', gate.requireSchool(reconcileRoles, 'hr'), handle((req, res) => {
    const nowMs = options.now()
    const defaultYear = cstYear(nowMs)
    const yearParam = Number(req.query.year)
    const targetYear = Number.isInteger(yearParam) && yearParam >= 2000 && yearParam <= 2100 ? yearParam : defaultYear
    const currentYearMonth = cstYearMonth(nowMs)
    const rules = settings.getGradePromotionRules()
    return buildGradePromotionReminders(db, access(res).school.schoolUid, targetYear, currentYearMonth, rules)
  }))

  const parseYearParam = (raw: unknown): number => {
    const s = String(raw ?? '').trim()
    if (!/^\d{4}$/.test(s)) throw new PayrollLedgerError('invalid', '年度无效')
    const year = Number(s)
    if (year < 2000 || year > 2100) throw new PayrollLedgerError('invalid', '年度无效')
    return year
  }

  // ---- Finance-only annual payroll report (42 columns) ----
  router.get('/annual-reports', gate.requireSchool(['school_finance'], 'hr'), handle((_req, res) => ({
    reports: annual.listYears(access(res).school.schoolUid),
  })))

  router.get('/annual-reports/:year', gate.requireSchool(['school_finance'], 'hr'), handle((req, res) => {
    const year = parseYearParam(req.params.year)
    const report = annual.getReport(access(res).school.schoolUid, year)
    return { report }
  }))

  router.post('/annual-reports/generate', gate.requireSchool(['school_finance'], 'hr', true), jsonSmall, handle((req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>
    const report = annual.generate(access(res).school.schoolUid, actorOf(res), {
      year: Number(body.year),
      basePeriod: String(body.basePeriod ?? '').trim(),
      totalPerformance: Number(body.totalPerformance ?? 0),
      totalHeadTeacher: Number(body.totalHeadTeacher ?? 0),
      totalOvertime: Number(body.totalOvertime ?? 0),
      defaultCompulsoryEdu: body.defaultCompulsoryEdu === '否' ? '否' : '是',
    })
    return { report }
  }))

  router.put('/annual-reports/:year/rows', gate.requireSchool(['school_finance'], 'hr', true), jsonLarge, handle((req, res) => {
    const year = parseYearParam(req.params.year)
    const body = (req.body ?? {}) as Record<string, unknown>
    const report = annual.saveRows(access(res).school.schoolUid, year, actorOf(res), body.rows)
    return { report }
  }))

  router.get('/annual-reports/:year/export', gate.requireSchool(['school_finance'], 'hr'), handle(async (req, res) => {
    const year = parseYearParam(req.params.year)
    const school = access(res).school
    const report = annual.getReport(school.schoolUid, year)
    if (!report) throw new PayrollLedgerError('not_found', `${year} 年度工资年报尚未生成`)
    const buffer = await annual.exportWorkbook(school.name, report)
    const fileName = encodeURIComponent(`${school.name}-${year}年工资年报.xlsx`)
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.set('Content-Disposition', `attachment; filename*=UTF-8''${fileName}`)
    res.send(buffer)
  }))

  router.use(((error: { status?: number; type?: string } | null, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    if (error?.type === 'entity.too.large' || error?.status === 413) {
      response.status(413).json({ error: 'body_too_large', message: '上传文件或请求内容过大，请缩小后重试' })
      return
    }
    if (error?.type === 'entity.parse.failed' || error?.status === 400) {
      response.status(400).json({ error: 'invalid_body', message: '请求数据格式无效' })
      return
    }
    response.status(500).json({ error: 'payroll_unavailable', message: '工资服务暂时不可用，请稍后再试' })
  }) as ErrorRequestHandler)

  return router
}
