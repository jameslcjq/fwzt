import express, { type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createAssessments } from '../people/assessments.js'
import type { PersonKeys } from '../people/person-import.js'
import { createProfileRecords } from '../people/profile-records.js'
import { createRegisterImport, type ImportMode, type ImportPlan } from '../people/register-import.js'
import { exportRegister, RegisterReadError, registerForms, type PersonFile, type RegisterForm } from '../people/registers.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// The bureau's registers (附件1 在编教职工基本信息登记表, 附件4 年度考核结果登记表) as views of the HR master file:
// export in the bureau's layout, and import (preview, then apply). doc/人事档案对照表与导入导出方案-20261118.md §4–§5.
export function createRegisterRouter(db: PlatformDatabase, options: GateOptions & { identityKeys?: PersonKeys }) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const readers = ['school_hr', 'school_admin', 'school_academic', 'school_finance']
  const writers = ['school_hr', 'school_admin']
  const access = (response: Response) => response.locals.access as SchoolAccess
  const records = createProfileRecords(db, { keys: options.identityKeys })
  const importer = createRegisterImport(db, options.identityKeys, options.now)
  const formOf = (request: Request): RegisterForm | null => request.params.form === 'basicInfo' || request.params.form === 'assessment' ? request.params.form : null

  function peopleFiles(schoolUid: string, schoolName: string, form: RegisterForm, year: number): PersonFile[] {
    const ownership = hasPlatformMigration(db, 28) ? db.prepare<[string], string | null>('SELECT ownership FROM org_schools WHERE school_uid = ?').pluck().get(schoolUid) ?? null : null
    const term = db.prepare<[string], { termUid: string; startDate: string | null; endDate: string | null }>(
      'SELECT term_uid AS termUid, start_date AS startDate, end_date AS endDate FROM acad_terms WHERE school_uid = ? AND active = 1 ORDER BY school_year DESC, start_date DESC LIMIT 1').get(schoolUid) ?? null
    const file = (personUid: string, name: string, grade?: string | null): PersonFile => ({ personUid, name, schoolName, ownership, records: records.list(schoolUid, personUid) ?? [], grade, activeTerm: term })
    if (form === 'assessment') {
      return createAssessments(db, options.now).list(schoolUid, year).rows.map(row => file(row.personUid, row.name, row.gradeSaved ? row.grade : null))
    }
    // 在编教职工: everyone on the school's roll whose current employment is not marked 退休.
    return db.prepare<[string], { personUid: string; name: string }>(`SELECT p.person_uid AS personUid, p.name FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL ORDER BY p.name, p.person_uid`).all(schoolUid)
      .map(person => file(person.personUid, person.name))
      .filter(person => !person.records.some(record => record.kind === 'employment' && record.status !== 'voided' && !record.validTo && record.values.人员状态 === '退休'))
  }

  router.get('/:form/export', gate.requireSchool(readers, 'hr'), async (request, response, next) => {
    try {
      const form = formOf(request)
      if (!form) { response.status(404).json({ error: 'form_not_found' }); return }
      const { school } = access(response)
      const year = Number(request.query.year) || new Date(options.now()).getFullYear() - 1
      const buffer = await exportRegister(form, peopleFiles(school.schoolUid, school.name, form, year), school.name, year, db, options.now)
      const title = form === 'assessment' ? year + '年度考核结果登记表' : '在编教职工基本信息登记表'
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(school.name + '-' + title + '.xlsx'))
      response.send(buffer)
    } catch (error) { next(error) }
  })

  // What a register can import, for the page to offer the columns to update.
  router.get('/:form/columns', gate.requireSchool(writers, 'hr'), (request, response) => {
    const form = formOf(request)
    if (!form) { response.status(404).json({ error: 'form_not_found' }); return }
    response.json({ columns: registerForms[form].columns.filter(column => column.write && !column.identity).map(column => ({ id: column.id, title: column.header.join(' / ') })),
      hasIdentity: registerForms[form].columns.some(column => column.identity === 'identity') })
  })

  const readOptions = (request: Request) => {
    const mode: ImportMode = request.query.mode === 'update' ? 'update' : 'initial'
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
  const masked = (plan: ImportPlan) => ({ ...plan, rows: plan.rows.map(row => ({ ...row, changes: row.changes.map(change => ({ ...change,
    fields: change.fields.map(field => field.field === '身份证号码' ? { ...field, after: field.after.slice(0, 3) + '*'.repeat(11) + field.after.slice(-4) } : field) })) })) })
  const raw = express.raw({ type: () => true, limit: '10mb' })
  const guard: RequestHandler = (request, response, next) => {
    if (!formOf(request)) { response.status(404).json({ error: 'form_not_found' }); return }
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
