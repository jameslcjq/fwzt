import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { currentActiveTerm } from '../people/academic-terms.js'
import { createAssessments } from '../people/assessments.js'
import type { PersonKeys } from '../people/person-import.js'
import { createProfileRecords } from '../people/profile-records.js'
import { createRegisterImport, type BatchInitPlan, type BatchInputFile, type ImportMode, type ImportPlan, type PlannedRow } from '../people/register-import.js'
import { buildRegisterView, detectRegisterForm, exportRegister, listWorkbookSheets, readRegister, registerFormLabels, RegisterReadError, resolveRegisterColumns, type PersonFile, type RegisterForm } from '../people/registers.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// The bureau's registers (附件1 在编教职工基本信息登记表, 附件4 年度考核结果登记表) as views of the HR master file:
// export in the bureau's layout, and import (preview, then apply). doc/人事档案对照表与导入导出方案-20261118.md §4–§5.
export function createRegisterRouter(db: PlatformDatabase, options: GateOptions & { identityKeys?: PersonKeys }) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const strict = hasPlatformMigration(db, 38)
  const readers = strict ? ['school_hr', 'school_academic', 'school_finance'] : ['school_hr', 'school_admin', 'school_academic', 'school_finance']
  const writers = strict ? ['school_hr'] : ['school_hr', 'school_admin']
  const masterViewers = strict ? ['school_hr', 'school_academic'] : ['school_hr', 'school_admin', 'school_academic']
  const maskIdentityText = (raw: string) => {
    const clean = raw.trim()
    if (!clean) return ''
    return clean.length >= 10 ? clean.slice(0, 6) + '********' + clean.slice(-4) : '********'
  }
  const maskPhoneText = (raw: string) => {
    const clean = raw.trim()
    if (!clean) return ''
    return clean.length >= 7 ? clean.slice(0, 3) + '****' + clean.slice(-4) : '****'
  }
  const access = (response: Response) => response.locals.access as SchoolAccess
  const records = createProfileRecords(db, { keys: options.identityKeys })
  const importer = createRegisterImport(db, options.identityKeys, options.now)
  const formOf = (request: Request): RegisterForm | null =>
    request.params.form === 'master' || request.params.form === 'basicInfo' || request.params.form === 'staffInfo' || request.params.form === 'payrollRoster' || request.params.form === 'assessment' ? request.params.form : null

  function peopleFiles(schoolUid: string, schoolName: string, form: RegisterForm, year: number, readOnly = false): PersonFile[] {
    const ownership = hasPlatformMigration(db, 28) ? db.prepare<[string], string | null>('SELECT ownership FROM org_schools WHERE school_uid = ?').pluck().get(schoolUid) ?? null : null
    const term = currentActiveTerm(db, schoolUid, options.now())
    const file = (personUid: string, name: string, grade?: string | null): PersonFile => ({ personUid, name, schoolName, ownership, records: records.list(schoolUid, personUid) ?? [], grade, activeTerm: term })
    if (form === 'assessment') {
      return createAssessments(db, options.now).list(schoolUid, year, readOnly).rows.map(row => file(row.personUid, row.name, row.gradeSaved ? row.grade : null))
    }
    const allPeople = db.prepare<[string], { personUid: string; name: string }>(`SELECT p.person_uid AS personUid, p.name FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL ORDER BY p.name, p.person_uid`).all(schoolUid)
      .map(person => file(person.personUid, person.name))
    if (form === 'master') return allPeople
    // 在编教职工: everyone on the school's roll whose current employment is not marked 退休.
    const currentEmp = (recs: PersonFile['records']) =>
      [...recs.filter(r => r.kind === 'employment' && r.status !== 'voided')].sort((a, b) =>
        (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)
        || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0)
        || String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? ''))
        || b.revision - a.revision,
      )[0]
    return allPeople.filter(person => !String(currentEmp(person.records)?.values.人员状态 ?? '').includes('退休'))
  }

  router.get('/status', gate.requireSchool(readers, 'hr'), (_request, response) => {
    const { school } = access(response)
    const peopleCount = db.prepare<[string], number>(
      'SELECT count(*) FROM people_school_affiliations WHERE school_uid = ? AND valid_until IS NULL',
    ).pluck().get(school.schoolUid) ?? 0
    const importedForms = hasPlatformMigration(db, 22)
      ? db.prepare<[string], string>(
          "SELECT DISTINCT form FROM hr_registration_batches WHERE school_uid = ? AND status = 'applied'",
        ).pluck().all(school.schoolUid)
      : []
    const onboardingForms = ['basicInfo', 'assessment', 'payrollRoster']
    const initialized = peopleCount > 0 && (importedForms.includes('batchInit') || onboardingForms.every(f => importedForms.includes(f)))
    response.json({ peopleCount, importedForms, initialized })
  })

  router.get('/:form/view', gate.requireSchool(masterViewers, 'hr'), (request, response) => {
    const form = formOf(request)
    if (!form) { response.status(404).json({ error: 'form_not_found' }); return }
    const { school, roles, readOnly } = access(response)
    const isHrWriter = writers.some(role => roles.includes(role))
    if (form !== 'master' && !isHrWriter) {
      response.status(403).json({ error: 'role_not_allowed' })
      return
    }
    const year = Number(request.query.year) || new Date(options.now()).getFullYear() - 1
    const view = buildRegisterView(form, peopleFiles(school.schoolUid, school.name, form, year, readOnly), school.name, year, db, options.now)
    if (!isHrWriter) {
      // Pure school_academic can open the HR master sheet (for teaching management) without viewing raw ID/phone/address.
      view.rows = view.rows.map(row => ({
        ...row,
        cells: {
          ...row.cells,
          ...(row.cells.identity !== undefined ? { identity: maskIdentityText(row.cells.identity) } : {}),
          ...(row.cells.phone !== undefined ? { phone: maskPhoneText(row.cells.phone) } : {}),
          ...(row.cells.address !== undefined ? { address: row.cells.address ? '***' : '' } : {}),
        },
      }))
    }
    response.json(view)
  })

  router.get('/:form/export', gate.requireSchool(writers, 'hr'), async (request, response, next) => {
    try {
      const form = formOf(request)
      if (!form) { response.status(404).json({ error: 'form_not_found' }); return }
      const { school, readOnly } = access(response)
      const year = Number(request.query.year) || new Date(options.now()).getFullYear() - 1
      const rawCols = typeof request.query.columns === 'string' && request.query.columns.trim()
        ? request.query.columns.split(',').map(c => c.trim()).filter(Boolean)
        : undefined
      const buffer = await exportRegister(form, peopleFiles(school.schoolUid, school.name, form, year, readOnly), school.name, year, db, options.now, rawCols ? { columns: rawCols } : undefined)
      const title = form === 'assessment' ? year + '年度考核结果登记表' : form === 'staffInfo' ? '事业单位工作人员信息表' : form === 'master' ? '人事档案总表' : form === 'payrollRoster' ? '在职人员工资花名册' : '在编教职工基本信息登记表'
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(school.name + '-' + title + '.xlsx'))
      response.send(buffer)
    } catch (error) { next(error) }
  })

  // What a register can import (columns) and export with selectable fields (exportColumns, with 姓名 & 身份证号码 mandatory).
  router.get('/:form/columns', gate.requireSchool(readers, 'hr'), (request, response) => {
    const form = formOf(request)
    if (!form) { response.status(404).json({ error: 'form_not_found' }); return }
    const cols = resolveRegisterColumns(db, form, options.now)
    response.json({
      columns: cols.filter(column => column.write && !column.identity).map(column => ({ id: column.id, title: column.header.join(' / ') })),
      exportColumns: cols.filter(column => column.id !== 'seq').map(column => ({
        id: column.id,
        group: column.header.length > 1 ? column.header[0] : '基本信息',
        title: column.header.join(' / '),
        leaf: column.header.at(-1) ?? column.id,
        required: Boolean(column.identity),
      })),
      hasIdentity: cols.some(column => column.identity === 'identity'),
    })
  })

  const readOptions = (request: Request) => {
    const mode: ImportMode = request.query.mode === 'update' ? 'update' : request.query.mode === 'supplement' ? 'supplement' : 'initial'
    const columns = typeof request.query.columns === 'string' && request.query.columns ? request.query.columns.split(',') : []
    let resolutions: Record<string, string> = {}
    if (typeof request.query.resolutions === 'string' && request.query.resolutions) {
      try { resolutions = JSON.parse(request.query.resolutions) as Record<string, string> } catch { resolutions = {} }
    }
    let fileName = '导入文件.xlsx'
    try { fileName = decodeURIComponent(request.get('X-File-Name') ?? '') || fileName } catch { fileName = '导入文件.xlsx' }
    return { mode, columns, resolutions, fileName }
  }
  // Identity numbers are shown only masked in the preview, whoever looks at it.
  const maskRows = (rows: PlannedRow[]) => rows.map(row => ({ ...row, changes: row.changes.map(change => ({ ...change,
    fields: change.fields.map(field => field.field === '身份证号码' ? { ...field, after: field.after.slice(0, 3) + '*'.repeat(11) + field.after.slice(-4) } : field) })) }))
  const masked = (plan: ImportPlan) => ({ ...plan, rows: maskRows(plan.rows) })
  const maskedBatch = (plan: BatchInitPlan) => ({ ...plan, rows: maskRows(plan.rows) })
  const raw = express.raw({ type: () => true, limit: '10mb' })
  const jsonLarge = express.json({ limit: '25mb' })

  const parseBatchFiles = (request: Request): BatchInputFile[] | null => {
    const rawFiles = request.body && typeof request.body === 'object' && 'files' in request.body ? (request.body as { files?: unknown }).files : undefined
    if (!Array.isArray(rawFiles) || !rawFiles.length || rawFiles.length > 5) return null
    const out: BatchInputFile[] = []
    for (const item of rawFiles) {
      if (!item || typeof item !== 'object') return null
      const fileName = typeof (item as { fileName?: unknown }).fileName === 'string' && (item as { fileName: string }).fileName.trim()
        ? (item as { fileName: string }).fileName.trim().slice(0, 200)
        : '未命名.xlsx'
      const b64 = (item as { dataBase64?: unknown }).dataBase64
      if (typeof b64 !== 'string' || !b64) return null
      const data = Buffer.from(b64, 'base64')
      if (!data.length) return null
      const rawSheet = (item as { sheetName?: unknown }).sheetName
      const sheetName = typeof rawSheet === 'string' && rawSheet.trim() ? rawSheet.slice(0, 120) : undefined
      out.push({ fileName, data, ...(sheetName ? { sheetName } : {}) })
    }
    return out
  }

  router.post('/workbook-sheets', gate.requireSchool(writers, 'hr', true), raw, async (request, response, next) => {
    try {
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        response.status(400).json({ error: 'invalid_body', message: '请选择有效的 Excel 文件' })
        return
      }
      const sheets = await listWorkbookSheets(request.body)
      response.json({ sheets })
    } catch (error) {
      if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message })
      else next(error)
    }
  })

  router.post('/init-preview', gate.requireSchool(writers, 'hr', true), jsonLarge, async (request, response, next) => {
    try {
      const files = parseBatchFiles(request)
      if (!files) { response.status(400).json({ error: 'invalid_body', message: '请选择要导入的表格文件（1～3 份）' }); return }
      response.json(maskedBatch(await importer.planBatchInit(access(response).school.schoolUid, files)))
    } catch (error) {
      if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message })
      else next(error)
    }
  })

  router.post('/init-apply', gate.requireSchool(writers, 'hr', true), jsonLarge, async (request, response, next) => {
    try {
      const files = parseBatchFiles(request)
      if (!files) { response.status(400).json({ error: 'invalid_body', message: '请选择要导入的表格文件（1～3 份）' }); return }
      const { school, accountUid, accountName } = access(response)
      response.json(await importer.applyBatchInit(school.schoolUid, files, { accountUid, name: accountName }))
    } catch (error) {
      if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message })
      else next(error)
    }
  })

  router.post('/detect-columns', gate.requireSchool(writers, 'hr', true), raw, async (request, response, next) => {
    try {
      if (!Buffer.isBuffer(request.body) || !request.body.length) {
        response.status(400).json({ error: 'invalid_body', message: '请选择要用于批量更新的表格文件' })
        return
      }
      const form = await detectRegisterForm(request.body)
      if (form === 'staffInfo') {
        response.status(400).json({ error: 'export_only', message: '《事业单位工作人员信息表》仅用于导出，不支持导入更新' })
        return
      }
      const cols = resolveRegisterColumns(db, form, options.now)
      const read = await readRegister(form, request.body, cols)
      response.json({
        form,
        label: registerFormLabels[form],
        hasIdentity: read.found.includes('identity'),
        rowCount: read.rows.length,
        columns: cols
          .filter(c => c.write && !c.identity && read.found.includes(c.id))
          .map(c => ({ id: c.id, title: c.header.join(' / ') })),
      })
    } catch (error) {
      if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message })
      else next(error)
    }
  })
  const guard: RequestHandler = (request, response, next) => {
    const f = formOf(request)
    if (!f) { response.status(404).json({ error: 'form_not_found' }); return }
    if (f === 'staffInfo') { response.status(400).json({ error: 'export_only', message: '事业单位工作人员信息表（附件2）仅用于导出，不支持导入' }); return }
    if (!Buffer.isBuffer(request.body) || !request.body.length) { response.status(400).json({ error: 'invalid_body', message: '请选择要导入的表格文件' }); return }
    next()
  }
  router.post('/:form/import-preview', gate.requireSchool(writers, 'hr', true), raw, guard, async (request, response, next) => {
    try { response.json(masked(await importer.plan(access(response).school.schoolUid, formOf(request) as RegisterForm, request.body as Buffer, readOptions(request)))) }
    catch (error) { if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message }); else next(error) }
  })
  router.post('/:form/import-apply', gate.requireSchool(writers, 'hr', true), raw, guard, async (request, response, next) => {
    try {
      const { school, accountUid, accountName } = access(response)
      response.json(await importer.apply(school.schoolUid, formOf(request) as RegisterForm, request.body as Buffer, readOptions(request), { accountUid, name: accountName }))
    } catch (error) { if (error instanceof RegisterReadError) response.status(400).json({ error: 'rejected', message: error.message }); else next(error) }
  })
  router.use(((error, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    response.status(500).json({ error: 'internal_error', message: error instanceof Error && /[一-龥]/.test(error.message) ? error.message : '暂时无法办理，请稍后再试' })
  }) as ErrorRequestHandler)
  return router
}
