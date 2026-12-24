import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import type { PlatformDatabase } from '../database.js'
import {
  createIcbcPayrollService,
  IcbcPayrollError,
  type IcbcBatchOptions,
  type InvalidCardImportRow,
  type WorkloadSourceInput,
} from '../people/icbc-payroll.js'
import type { PersonKeys } from '../people/person-import.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

const ICBC_ROLES = ['school_cashier', 'school_ledger', 'school_invoice', 'school_travel'] as const
const ICBC_MODULES = ['invoice', 'travel'] as const

const statusOf: Record<IcbcPayrollError['code'], number> = {
  invalid: 400,
  not_found: 404,
  conflict: 409,
  forbidden: 403,
}

function decodeBase64File(raw: unknown): Buffer {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new IcbcPayrollError('invalid', '缺少上传文件内容')
  }
  const clean = raw.includes(',') && raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw
  const buf = Buffer.from(clean.trim(), 'base64')
  if (!buf.length) throw new IcbcPayrollError('invalid', '上传文件内容为空')
  if (buf.length > 20 * 1024 * 1024) throw new IcbcPayrollError('invalid', '单个表格文件不能超过 20 MB')
  return buf
}

function contentDisposition(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}

export function createIcbcPayrollRouter(
  db: PlatformDatabase,
  options: GateOptions & { identityKeys?: PersonKeys; attachmentDir?: string },
) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const service = createIcbcPayrollService(db, {
    now: options.now,
    identityKeys: options.identityKeys,
    attachmentDir: options.attachmentDir,
  })

  const readGuard = gate.requireSchool(ICBC_ROLES, ICBC_MODULES, false, true)
  const writeGuard = gate.requireSchool(ICBC_ROLES, ICBC_MODULES, true)
  const jsonSmall = express.json({ limit: '256kb', inflate: false })
  const jsonUpload = express.json({ limit: '30mb', inflate: false })

  const access = (response: Response) => response.locals.access as SchoolAccess
  const actor = (response: Response) => ({ accountUid: access(response).accountUid, name: access(response).accountName })
  const handle = (work: (request: Request, response: Response) => unknown): RequestHandler => async (request, response, next) => {
    try {
      const result = await work(request, response)
      if (!response.headersSent) response.json(result ?? { ok: true })
    } catch (error) {
      if (error instanceof IcbcPayrollError) {
        response.status(statusOf[error.code]).json({ error: error.code, message: error.message })
      } else {
        next(error)
      }
    }
  }

  // ---- School settings (toggle printing《学校报销单》&《财务支出审核监督表》, default enabled) ----
  router.get('/settings', readGuard, handle((_request, response) => ({
    printFormsEnabled: service.getPrintFormsEnabled(access(response).school.schoolUid),
  })))

  router.put('/settings', writeGuard, jsonSmall, handle((request, response) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    if (typeof body.printFormsEnabled !== 'boolean') {
      throw new IcbcPayrollError('invalid', '请提供有效的打印开关值')
    }
    return {
      printFormsEnabled: service.setPrintFormsEnabled(access(response).school.schoolUid, body.printFormsEnabled),
    }
  }))

  // ---- Teacher ICBC bank card master ----
  router.get('/cards', readGuard, handle((request, response) => {
    const q = typeof request.query.q === 'string' ? request.query.q : undefined
    return { cards: service.listCards(access(response).school.schoolUid, q) }
  }))

  router.get('/cards/logs', readGuard, handle((request, response) => {
    const limit = typeof request.query.limit === 'string' ? Number(request.query.limit) : 200
    return { logs: service.listLogs(access(response).school.schoolUid, Number.isFinite(limit) ? limit : 200) }
  }))

  router.post('/cards', writeGuard, jsonSmall, handle((request, response) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return service.upsertCard(
      access(response).school.schoolUid,
      {
        teacherName: body.teacherName,
        cardNo: body.cardNo,
        identity: body.identity,
        remark: body.remark,
        allowSharedCard: body.allowSharedCard === true,
      },
      actor(response),
    )
  }))

  router.put('/cards/:cardUid', writeGuard, jsonSmall, handle((request, response) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    return service.upsertCard(
      access(response).school.schoolUid,
      {
        cardUid: String(request.params.cardUid),
        teacherName: body.teacherName,
        cardNo: body.cardNo,
        identity: body.identity,
        remark: body.remark,
        allowSharedCard: body.allowSharedCard === true,
      },
      actor(response),
    )
  }))

  router.post('/cards/import', writeGuard, jsonUpload, handle(async (request, response) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const fileName = typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : 'cards.xlsx'
    const buffer = decodeBase64File(body.fileBase64)
    return await service.importCards(access(response).school.schoolUid, fileName, buffer, actor(response))
  }))

  router.post('/cards/import-errors-xlsx', readGuard, jsonUpload, handle(async (request, response) => {
    const body = (request.body ?? {}) as { invalidRows?: unknown }
    if (!Array.isArray(body.invalidRows) || body.invalidRows.length === 0) {
      throw new IcbcPayrollError('invalid', '没有可导出的异常行')
    }
    const rows = body.invalidRows.slice(0, 5000) as InvalidCardImportRow[]
    const buf = await service.exportInvalidCardsXlsx(rows)
    response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    response.set('Content-Disposition', contentDisposition('待修正教职工银行卡.xlsx'))
    response.send(buf)
  }))

  router.get('/cards/export', readGuard, handle(async (_request, response) => {
    const buf = await service.exportCardsXlsx(access(response).school.schoolUid)
    response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    response.set('Content-Disposition', contentDisposition('教职工工行卡库.xlsx'))
    response.send(buf)
  }))

  // ---- Workload file smart inspection & column recalc ----
  router.post('/workloads/inspect', readGuard, jsonUpload, handle(async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const fileName = typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : 'workload.xlsx'
    const buffer = decodeBase64File(body.fileBase64)
    return await service.inspectWorkloadFile(fileName, buffer)
  }))

  router.post('/workloads/recalc', readGuard, jsonUpload, handle(async (request) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const fileName = typeof body.fileName === 'string' && body.fileName.trim() ? body.fileName.trim() : 'workload.xlsx'
    const buffer = decodeBase64File(body.fileBase64)
    const sheetName = typeof body.sheetName === 'string' ? body.sheetName : ''
    const nameCol = Number(body.nameCol)
    const amountCol = Number(body.amountCol)
    const identityCol = body.identityCol === null || body.identityCol === undefined || body.identityCol === ''
      ? null
      : Number(body.identityCol)
    return await service.recalcWorkloadFile(fileName, buffer, { sheetName, nameCol, amountCol, identityCol })
  }))

  // ---- Batch preview, generation, archive list & download ----
  router.post('/batches/preview', readGuard, jsonUpload, handle((request, response) => {
    const body = (request.body ?? {}) as { files?: unknown; options?: unknown }
    if (!Array.isArray(body.files) || body.files.length === 0) {
      throw new IcbcPayrollError('invalid', '请至少上传一份工作量表格')
    }
    const opts = (body.options ?? {}) as Partial<IcbcBatchOptions>
    return service.previewBatch(access(response).school.schoolUid, body.files as WorkloadSourceInput[], {
      batchTitle: typeof opts.batchTitle === 'string' ? opts.batchTitle : '',
      combineFiles: opts.combineFiles !== false,
      mergeByPerson: opts.mergeByPerson === true,
      dropZero: opts.dropZero !== false,
      remark: typeof opts.remark === 'string' ? opts.remark : '',
      ambiguousChoices: opts.ambiguousChoices && typeof opts.ambiguousChoices === 'object' ? opts.ambiguousChoices : {},
      formMeta: opts.formMeta,
    })
  }))

  router.post('/batches/generate', writeGuard, jsonUpload, handle((request, response) => {
    const body = (request.body ?? {}) as { files?: unknown; options?: unknown }
    if (!Array.isArray(body.files) || body.files.length === 0) {
      throw new IcbcPayrollError('invalid', '请至少上传一份工作量表格')
    }
    const opts = (body.options ?? {}) as Partial<IcbcBatchOptions>
    const result = service.generateBatch(
      access(response).school.schoolUid,
      body.files as WorkloadSourceInput[],
      {
        batchTitle: typeof opts.batchTitle === 'string' ? opts.batchTitle : '',
        combineFiles: opts.combineFiles !== false,
        mergeByPerson: opts.mergeByPerson === true,
        dropZero: opts.dropZero !== false,
        remark: typeof opts.remark === 'string' ? opts.remark : '',
        ambiguousChoices: opts.ambiguousChoices && typeof opts.ambiguousChoices === 'object' ? opts.ambiguousChoices : {},
        formMeta: opts.formMeta,
      },
      actor(response),
    )
    return {
      batch: result.batch,
      preview: result.preview,
      downloadFileName: result.downloadFileName,
      downloadMime: result.downloadMime,
      downloadBase64: result.downloadBuffer.toString('base64'),
    }
  }))

  router.get('/batches', readGuard, handle((request, response) => {
    const limit = typeof request.query.limit === 'string' ? Number(request.query.limit) : 50
    return { batches: service.listBatches(access(response).school.schoolUid, Number.isFinite(limit) ? limit : 50) }
  }))

  router.get('/batches/:batchUid/download', readGuard, handle((request, response) => {
    const file = service.readBatchDownload(access(response).school.schoolUid, String(request.params.batchUid))
    response.set('Content-Type', file.mime)
    response.set('Content-Disposition', contentDisposition(file.fileName))
    response.send(file.buffer)
  }))

  router.use(((error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const statusCode = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || statusCode === 400) {
      response.status(400).json({ error: 'invalid_body', message: '请求内容格式不正确' })
      return
    }
    if (type === 'entity.too.large' || statusCode === 413) {
      response.status(413).json({ error: 'body_too_large', message: '上传内容过大，请分批上传' })
      return
    }
    console.error('[icbc-payroll]', error instanceof Error ? error.message : String(error))
    response.status(500).json({ error: 'internal_error', message: '服务暂不可用，请稍后再试' })
  }) as ErrorRequestHandler)

  return router
}
