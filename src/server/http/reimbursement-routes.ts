import { createReadStream } from 'node:fs'
import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createReimbursementService } from '../reimbursement/service.js'
import {
  buildFiscalImportXlsx,
  exportBankAccountsXlsx,
  exportSubjectsXlsx,
  parseBankAccountSpreadsheet,
  parseSubjectSpreadsheet,
  validateFiscalImportTemplate,
} from '../reimbursement/spreadsheets.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

const access = (response: Response) => response.locals.access as SchoolAccess
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
const queryStr = (request: Request, key: string) =>
  typeof request.query[key] === 'string' ? (request.query[key] as string) : undefined

interface UploadedPartFile {
  name: string
  data: Buffer
}

async function readMultipartFiles(
  request: Request,
  maxFileBytes = 12 * 1024 * 1024,
  maxTotalBytes = 40 * 1024 * 1024,
): Promise<UploadedPartFile[]> {
  const contentType = request.get('content-type') ?? ''
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType)
  if (!boundaryMatch) {
    throw Object.assign(new Error('请通过文件上传表单提交文件'), { statusCode: 400 })
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2]
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxTotalBytes) {
      throw Object.assign(new Error(`单次上传文件总大小不能超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB`), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const body = Buffer.concat(chunks)
  const sep = Buffer.from('--' + boundary)
  const headerEndMarker = Buffer.from('\r\n\r\n')
  const files: UploadedPartFile[] = []
  let pos = body.indexOf(sep)
  while (pos !== -1) {
    const partStart = pos + sep.length
    if (body.subarray(partStart, partStart + 2).equals(Buffer.from('--'))) break
    const nextPos = body.indexOf(sep, partStart)
    if (nextPos === -1) break
    const rawPart = body.subarray(partStart + 2, nextPos - 2)
    const headerEnd = rawPart.indexOf(headerEndMarker)
    if (headerEnd !== -1) {
      const headers = rawPart.subarray(0, headerEnd).toString('utf8')
      const fileMatch = /filename="([^"]+)"/i.exec(headers)
      if (fileMatch) {
        const data = rawPart.subarray(headerEnd + 4)
        if (data.length > maxFileBytes) {
          throw Object.assign(
            new Error(`文件「${fileMatch[1]}」超过单文件 ${Math.round(maxFileBytes / 1024 / 1024)}MB 限制`),
            { statusCode: 413 },
          )
        }
        files.push({ name: fileMatch[1], data })
      }
    }
    pos = nextPos
  }
  if (!files.length) {
    throw Object.assign(new Error('未找到上传的文件'), { statusCode: 400 })
  }
  return files
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error)
    return
  }
  const statusCode = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number'
    ? error.statusCode
    : undefined
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large' || statusCode === 413) {
    response.status(413).json({ error: 'body_too_large', message: error instanceof Error ? error.message : '提交内容过大' })
  } else if (type === 'entity.parse.failed') {
    response.status(400).json({ error: 'invalid_body', message: '请求数据格式不正确' })
  } else if (error instanceof Error && (statusCode === 400 || /[一-龥]/.test(error.message))) {
    response.status(statusCode ?? 400).json({ error: 'rejected', message: error.message })
  } else {
    response.status(500).json({ error: 'reimbursement_unavailable', message: '报账服务暂不可用，请稍后再试' })
  }
}

export function createReimbursementRouter(
  db: PlatformDatabase,
  options: GateOptions & {
    attachmentDir?: string
    legacyInvoiceDb?: PlatformDatabase
    legacyInvoiceAttachmentDir?: string
  },
) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const service = createReimbursementService(db, {
    now: options.now,
    attachmentDir: options.attachmentDir,
    legacyInvoiceDb: options.legacyInvoiceDb,
    legacyInvoiceAttachmentDir: options.legacyInvoiceAttachmentDir,
  })

  const hasV40 = hasPlatformMigration(db, 40)
  const cashierCreateRoles = hasV40 ? (['school_cashier'] as const) : (['school_invoice'] as const)
  const invoiceEditRoles = hasV40 ? (['school_cashier', 'school_ledger'] as const) : (['school_invoice'] as const)
  const invoiceBatchRoles = hasV40 ? (['school_ledger'] as const) : (['school_invoice'] as const)
  const travelBatchRoles = hasV40 ? (['school_ledger'] as const) : (['school_travel'] as const)
  const subjectWriteRoles = hasV40 ? (['school_ledger'] as const) : (['school_invoice', 'school_travel'] as const)
  const batchManageRoles = hasV40 ? (['school_ledger'] as const) : (['school_invoice', 'school_travel'] as const)
  const sharedRoles = hasV40 ? (['school_cashier', 'school_ledger'] as const) : (['school_invoice', 'school_travel'] as const)
  const sharedModules = ['invoice', 'travel'] as const

  const json = [
    (request: Request, response: Response, next: () => void) => {
      if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
      else next()
    },
    express.json({ limit: '2mb', inflate: false }),
  ]

  const settingsJson = [
    (request: Request, response: Response, next: () => void) => {
      if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
      else next()
    },
    express.json({ limit: '6mb', inflate: false }),
  ]

  // ---- Bank Accounts (shared between invoice & travel) ----
  router.get('/bank-accounts', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const { school, readOnly } = access(response)
    const items = service.listBankAccounts(school.schoolUid, queryStr(request, 'q') ?? '', readOnly)
    response.json({ items })
  })

  router.get('/bank-accounts/export', gate.requireSchool(sharedRoles, sharedModules), async (_request, response, next) => {
    try {
      const { school, readOnly } = access(response)
      const items = service.listBankAccounts(school.schoolUid, '', readOnly)
      const xlsx = await exportBankAccountsXlsx(items)
      const filename = encodeURIComponent(`${school.name}_银行账号.xlsx`)
      response
        .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
        .send(xlsx)
    } catch (error) {
      next(error)
    }
  })

  router.post('/bank-accounts', gate.requireSchool(sharedRoles, sharedModules, true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    response.status(201).json(service.createBankAccount(access(response).school.schoolUid, body))
  })

  router.post('/bank-accounts/quick-fill', gate.requireSchool(sharedRoles, sharedModules, true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body || !Array.isArray(body.rows)) { response.status(400).json({ error: 'invalid_body' }); return }
    service.batchSaveMissingBanks(access(response).school.schoolUid, body.rows as never)
    response.json({ ok: true })
  })

  router.post('/bank-accounts/import', gate.requireSchool(sharedRoles, sharedModules, true), async (request, response, next) => {
    try {
      const [file] = await readMultipartFiles(request, 5 * 1024 * 1024, 6 * 1024 * 1024)
      const parsed = await parseBankAccountSpreadsheet(file.data, file.name)
      if (parsed.errors.length) {
        response.status(400).json({
          error: 'import_validation_failed',
          message: `表格校验未通过（共 ${parsed.errors.length} 处错误），整表未导入`,
          errors: parsed.errors,
        })
        return
      }
      const result = service.importBankAccounts(access(response).school.schoolUid, parsed.rows)
      response.json({ ...result, total: parsed.rows.length })
    } catch (error) {
      next(error)
    }
  })

  router.put('/bank-accounts/:uid', gate.requireSchool(sharedRoles, sharedModules, true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    const updated = service.updateBankAccount(access(response).school.schoolUid, String(request.params.uid), body)
    if (!updated) { response.status(404).json({ error: 'not_found', message: '该银行账号记录不存在' }); return }
    response.json(updated)
  })

  router.delete('/bank-accounts/:uid', gate.requireSchool(sharedRoles, sharedModules, true), (request, response) => {
    if (!service.deleteBankAccount(access(response).school.schoolUid, String(request.params.uid))) {
      response.status(404).json({ error: 'not_found', message: '该银行账号记录不存在' })
      return
    }
    response.json({ ok: true })
  })

  // ---- Account Subjects (shared between invoice & travel) ----
  router.get('/subjects', gate.requireSchool(sharedRoles, sharedModules), (_request, response) => {
    const { school, readOnly } = access(response)
    response.json({ items: service.listSubjects(school.schoolUid, readOnly) })
  })

  router.get('/subjects/export', gate.requireSchool(sharedRoles, sharedModules), async (_request, response, next) => {
    try {
      const { school, readOnly } = access(response)
      const items = service.listSubjects(school.schoolUid, readOnly)
      const xlsx = await exportSubjectsXlsx(items)
      const filename = encodeURIComponent(`${school.name}_记账科目.xlsx`)
      response
        .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
        .send(xlsx)
    } catch (error) {
      next(error)
    }
  })

  router.post('/subjects', gate.requireSchool(subjectWriteRoles, sharedModules, true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    response.status(201).json(service.createSubject(access(response).school.schoolUid, body))
  })

  router.post('/subjects/import', gate.requireSchool(subjectWriteRoles, sharedModules, true), async (request, response, next) => {
    try {
      const [file] = await readMultipartFiles(request, 5 * 1024 * 1024, 6 * 1024 * 1024)
      const parsed = await parseSubjectSpreadsheet(file.data, file.name)
      if (parsed.errors.length) {
        response.status(400).json({
          error: 'import_validation_failed',
          message: `表格校验未通过（共 ${parsed.errors.length} 处错误），整表未导入`,
          errors: parsed.errors,
        })
        return
      }
      const result = service.importSubjects(access(response).school.schoolUid, parsed.rows)
      response.json({ ...result, total: parsed.rows.length })
    } catch (error) {
      next(error)
    }
  })

  router.put('/subjects/:uid', gate.requireSchool(subjectWriteRoles, sharedModules, true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    const updated = service.updateSubject(access(response).school.schoolUid, String(request.params.uid), body)
    if (!updated) { response.status(404).json({ error: 'not_found', message: '该记账科目不存在' }); return }
    response.json(updated)
  })

  router.delete('/subjects/:uid', gate.requireSchool(subjectWriteRoles, sharedModules, true), (request, response) => {
    if (!service.deleteSubject(access(response).school.schoolUid, String(request.params.uid))) {
      response.status(404).json({ error: 'not_found', message: '该记账科目不存在' })
      return
    }
    response.json({ ok: true })
  })

  // ---- Invoices (cashier registers/uploads/deletes; ledger & cashier both view/edit; ledger executes reimbursement) ----
  router.get('/invoices', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const { school, roles, readOnly } = access(response)
    const rawStatus = queryStr(request, 'status')
    const status: 'pending' | 'archived' | 'all' =
      rawStatus === 'archived' || rawStatus === 'all' ? rawStatus : 'pending'
    if (!hasV40 && status !== 'archived' && !roles.includes('school_invoice')) {
      response.status(403).json({ error: 'role_not_allowed', message: '当前账号无「发票」岗位权限' })
      return
    }
    const items = service.listInvoices(school.schoolUid, {
      status,
      keyword: queryStr(request, 'q'),
      batchNo: queryStr(request, 'batchNo'),
      year: queryStr(request, 'year'),
      month: queryStr(request, 'month'),
      readOnly,
    })
    response.json({ items, total: items.length })
  })

  router.post('/invoices/sync-mobile', gate.requireSchool(cashierCreateRoles, 'invoice', true), (_request, response) => {
    const result = service.syncFromLegacyInvoiceDb(access(response).school.schoolUid)
    response.json(result)
  })

  router.post('/invoices', gate.requireSchool(cashierCreateRoles, 'invoice', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    const { school, accountUid } = access(response)
    response.status(201).json(service.createInvoice(school.schoolUid, accountUid, body))
  })

  router.post('/invoices/batch-entry', gate.requireSchool(cashierCreateRoles, 'invoice', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body || !Array.isArray(body.items)) { response.status(400).json({ error: 'invalid_body' }); return }
    const { school, accountUid } = access(response)
    const created = service.batchCreateInvoices(school.schoolUid, accountUid, body.items as Record<string, unknown>[])
    response.status(201).json({ items: created, count: created.length })
  })

  router.post('/invoices/upload', gate.requireSchool(cashierCreateRoles, 'invoice', true), async (request, response, next) => {
    try {
      const { school, accountUid } = access(response)
      const files = await readMultipartFiles(request, 12 * 1024 * 1024, 48 * 1024 * 1024)
      const results = []
      for (const file of files) {
        results.push(await service.uploadAndProcessInvoiceFile(school.schoolUid, accountUid, file.name, file.data))
      }
      response.json({ results })
    } catch (error) {
      next(error)
    }
  })

  router.get('/invoices/:uid', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const found = service.getInvoice(access(response).school.schoolUid, String(request.params.uid))
    if (!found) { response.status(404).json({ error: 'not_found', message: '发票记录不存在' }); return }
    response.json(found)
  })

  router.get('/invoices/:uid/duplicates', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    response.json(service.listSoftDuplicates(access(response).school.schoolUid, String(request.params.uid)))
  })

  router.get('/invoices/:uid/file', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const found = service.readInvoiceAttachment(access(response).school.schoolUid, String(request.params.uid))
    if (!found) { response.status(404).json({ error: 'attachment_not_found', message: '该发票暂无电子附件' }); return }
    const inline = found.mimeType === 'application/pdf' || found.mimeType.startsWith('image/')
    response
      .set('Content-Type', found.mimeType)
      .set('X-Content-Type-Options', 'nosniff')
      .set(
        'Content-Disposition',
        `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(found.fileName)}`,
      )
    createReadStream(found.filePath).pipe(response)
  })

  router.post('/invoices/:uid/file', gate.requireSchool(cashierCreateRoles, 'invoice', true), async (request, response, next) => {
    try {
      const [file] = await readMultipartFiles(request, 12 * 1024 * 1024, 15 * 1024 * 1024)
      const updated = service.attachInvoiceFile(access(response).school.schoolUid, String(request.params.uid), file.name, file.data)
      if (!updated) { response.status(404).json({ error: 'not_found', message: '发票记录不存在' }); return }
      response.json(updated)
    } catch (error) {
      next(error)
    }
  })

  router.put('/invoices/:uid', gate.requireSchool(invoiceEditRoles, 'invoice', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    const updated = service.updateInvoice(access(response).school.schoolUid, String(request.params.uid), body)
    if (!updated) { response.status(404).json({ error: 'not_found', message: '发票记录不存在' }); return }
    response.json(updated)
  })

  router.delete('/invoices/:uid', gate.requireSchool(cashierCreateRoles, 'invoice', true), (request, response) => {
    if (!service.deleteInvoice(access(response).school.schoolUid, String(request.params.uid))) {
      response.status(404).json({ error: 'not_found', message: '发票记录不存在' })
      return
    }
    response.json({ ok: true })
  })

  // ---- Batch Reimbursement Generation (Ledger role executes reimbursement) ----
  router.post('/batches/invoice/preview', gate.requireSchool(invoiceBatchRoles, 'invoice', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body || !Array.isArray(body.invoiceUids) || typeof body.date !== 'string') {
      response.status(400).json({ error: 'invalid_body', message: '请选择报账发票并填写报账日期' })
      return
    }
    const pkg = service.previewInvoicePackage(access(response).school.schoolUid, {
      invoiceUids: body.invoiceUids.map(String),
      date: body.date,
      overrides: (object(body.overrides) as never) ?? undefined,
    })
    response.json(pkg)
  })

  router.post('/batches/invoice/confirm', gate.requireSchool(invoiceBatchRoles, 'invoice', true), ...json, (request, response) => {
    const body = object(request.body)
    if (
      !body ||
      !Array.isArray(body.invoiceUids) ||
      typeof body.date !== 'string' ||
      typeof body.batchNo !== 'string' ||
      typeof body.expectedFingerprint !== 'string'
    ) {
      response.status(400).json({ error: 'invalid_body', message: '报账批次确认参数不完整' })
      return
    }
    const { school, accountUid } = access(response)
    const pkg = service.confirmInvoiceBatch(school.schoolUid, accountUid, {
      invoiceUids: body.invoiceUids.map(String),
      date: body.date,
      batchNo: body.batchNo,
      expectedFingerprint: body.expectedFingerprint,
      overrides: (object(body.overrides) as never) ?? undefined,
    })
    response.status(201).json(pkg)
  })

  router.post('/batches/travel/preview', gate.requireSchool(travelBatchRoles, 'travel', true), ...json, (request, response) => {
    const body = object(request.body)
    if (!body || !Array.isArray(body.applicationUids) || typeof body.date !== 'string') {
      response.status(400).json({ error: 'invalid_body', message: '请选择差旅登记并填写报账日期' })
      return
    }
    const { school, roles } = access(response)
    const pkg = service.previewTravelPackage(school.schoolUid, {
      applicationUids: body.applicationUids.map(String),
      date: body.date,
      subjectSelections: (object(body.subjectSelections) as Record<string, string> | null) ?? undefined,
      requirePreliminaryCheck: hasV40 && !roles.includes('school_cashier'),
    })
    response.json(pkg)
  })

  router.post('/batches/travel/confirm', gate.requireSchool(travelBatchRoles, 'travel', true), ...json, (request, response) => {
    const body = object(request.body)
    if (
      !body ||
      !Array.isArray(body.applicationUids) ||
      typeof body.date !== 'string' ||
      typeof body.batchNo !== 'string' ||
      typeof body.expectedFingerprint !== 'string'
    ) {
      response.status(400).json({ error: 'invalid_body', message: '差旅报账批次确认参数不完整' })
      return
    }
    const { school, accountUid, accountName, roles } = access(response)
    const pkg = service.confirmTravelBatch(school.schoolUid, accountUid, accountName, {
      applicationUids: body.applicationUids.map(String),
      date: body.date,
      batchNo: body.batchNo,
      expectedFingerprint: body.expectedFingerprint,
      subjectSelections: (object(body.subjectSelections) as Record<string, string> | null) ?? undefined,
      requirePreliminaryCheck: hasV40 && !roles.includes('school_cashier'),
    })
    response.status(201).json(pkg)
  })

  // ---- Archived Batches, Fiscal Import Excel Download & Batch Revert ----
  router.get('/batches', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const { school, readOnly } = access(response)
    const items = service.listBatches(school.schoolUid, {
      year: queryStr(request, 'year'),
      month: queryStr(request, 'month'),
      keyword: queryStr(request, 'q'),
      readOnly,
    })
    response.json({ items })
  })

  router.get('/batches/:batchNo', gate.requireSchool(sharedRoles, sharedModules), (request, response) => {
    const report = service.getBatchReport(access(response).school.schoolUid, String(request.params.batchNo))
    if (!report) { response.status(404).json({ error: 'not_found', message: '未找到该报账批次报表' }); return }
    response.json(report)
  })

  router.get('/batches/:batchNo/import-xlsx', gate.requireSchool(batchManageRoles, sharedModules), async (request, response, next) => {
    try {
      const schoolUid = access(response).school.schoolUid
      const batchNo = String(request.params.batchNo)
      const report = service.getBatchReport(schoolUid, batchNo)
      if (!report) { response.status(404).json({ error: 'not_found', message: '未找到该报账批次报表' }); return }
      const templateBuf = service.readFiscalImportTemplateBuffer(schoolUid)
      const xlsx = await buildFiscalImportXlsx(report.importRows || [], templateBuf)
      const filename = encodeURIComponent(`报账导入_${batchNo}.xlsx`)
      response
        .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
        .send(xlsx)
    } catch (error) {
      next(error)
    }
  })

  router.post('/batches/preview-import-xlsx', gate.requireSchool(batchManageRoles, sharedModules, false, true), ...json, async (request, response, next) => {
    try {
      const body = object(request.body)
      if (!body || !Array.isArray(body.importRows)) { response.status(400).json({ error: 'invalid_body' }); return }
      const schoolUid = access(response).school.schoolUid
      const batchNo = typeof body.batchNo === 'string' && body.batchNo.trim() ? body.batchNo.trim() : 'preview'
      const templateBuf = service.readFiscalImportTemplateBuffer(schoolUid)
      const xlsx = await buildFiscalImportXlsx(body.importRows as Record<string, unknown>[], templateBuf)
      const filename = encodeURIComponent(`报账导入_${batchNo}.xlsx`)
      response
        .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        .set('Content-Disposition', `attachment; filename*=UTF-8''${filename}`)
        .send(xlsx)
    } catch (error) {
      next(error)
    }
  })

  // ---- Official Fiscal Import Blank Template (.xlsx) ----
  router.get('/import-template', gate.requireSchool(sharedRoles, sharedModules), (_request, response) => {
    response.json(service.getFiscalImportTemplateInfo(access(response).school.schoolUid))
  })

  router.post('/import-template', gate.requireSchool(batchManageRoles, sharedModules, true), async (request, response, next) => {
    try {
      const [file] = await readMultipartFiles(request, 5 * 1024 * 1024, 6 * 1024 * 1024)
      const validated = await validateFiscalImportTemplate(file.data, file.name)
      const info = service.saveFiscalImportTemplate(access(response).school.schoolUid, file.name, validated.sheetName, file.data)
      response.json({ ...info, matchedHeaders: validated.matchedHeaders })
    } catch (error) {
      next(error)
    }
  })

  router.delete('/import-template', gate.requireSchool(batchManageRoles, sharedModules, true), (_request, response) => {
    service.deleteFiscalImportTemplate(access(response).school.schoolUid)
    response.json({ configured: false })
  })

  router.post('/batches/:batchNo/revert', gate.requireSchool(batchManageRoles, sharedModules, true), (request, response, next) => {
    const { school, roles } = access(response)
    const batchNo = String(request.params.batchNo)
    const report = service.getBatchReport(school.schoolUid, batchNo)
    if (!report) { response.status(404).json({ error: 'not_found', message: '未找到该报账批次' }); return }
    if (!hasV40) {
      if (report.sourceKind === 'invoice' && !roles.includes('school_invoice')) {
        response.status(403).json({ error: 'role_not_allowed', message: '撤销发票报账批次需要「发票」岗位权限' })
        return
      }
      if (report.sourceKind === 'travel' && !roles.includes('school_travel')) {
        response.status(403).json({ error: 'role_not_allowed', message: '撤销差旅报账批次需要「差旅」岗位权限' })
        return
      }
    }
    gate.requireSchool(batchManageRoles, report.sourceKind, true)(request, response, next)
  }, (request, response) => {
    const { school, accountName } = access(response)
    const result = service.revertBatch(school.schoolUid, String(request.params.batchNo), accountName)
    response.json({ ok: true, ...result })
  })

  // ---- School Print & Layout Settings ----
  router.get('/settings', gate.requireSchool(sharedRoles, sharedModules), (_request, response) => {
    response.json({ settings: service.getSettings(access(response).school.schoolUid) })
  })

  router.put('/settings', gate.requireSchool(batchManageRoles, sharedModules, true), ...settingsJson, (request, response) => {
    const body = object(request.body)
    if (!body) { response.status(400).json({ error: 'invalid_body' }); return }
    response.json({ settings: service.saveSettings(access(response).school.schoolUid, body) })
  })

  router.use(handleError)
  return router
}
