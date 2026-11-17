import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { assessmentGrades } from '../../shared/assessment.js'
import { AssessmentConflictError, AssessmentFinalizedError, createAssessments, type AssessmentInput } from '../people/assessments.js'
import { correctIdentity, IdentityCorrectionConflictError, isIdentityCorrectionInput } from '../people/identity-correction.js'
import { buildAssessmentRegister } from '../people/assessment-register.js'
import { buildBasicInfoRegister } from '../people/basic-info-register.js'
import ExcelJS from 'exceljs'
import { buildPersonnelSnapshot, createPayrollPublications } from '../people/payroll-publication.js'
import { definitions, recordKinds, type RecordKind } from '../../shared/profile-fields.js'
import { createProfileRecords, ProfileConflictError, type ProfileRecord, type RecordInput } from '../people/profile-records.js'
import { createEvidence, type EvidenceStatus } from '../people/evidence.js'
import { createAcademicTerms } from '../people/academic-terms.js'
import { createVerification } from '../people/verification.js'
import { createRegistrationBatches } from '../people/registration-import.js'
import type { PersonKeys } from '../people/person-import.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// School-scoped HR and payroll API for the school's own staff. Paths: /api/schools/:schoolUid/...
//   finance: payroll publication preview / publish / personnel snapshot       hr, finance, admin: people list
// Money-free and identity-free by default: the people list shows an identity number only to HR and admins.
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (error instanceof AssessmentFinalizedError) response.status(409).json({ error: 'finalized', message: error.message })
  else if (error instanceof IdentityCorrectionConflictError) response.status(409).json({ error: 'conflict', message: error.message })
  else if (error instanceof ProfileConflictError || error instanceof AssessmentConflictError) response.status(409).json({ error: 'conflict', message: error.message })
  else if (type === 'entity.too.large') response.status(413).json({ error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ error: 'invalid_body' })
  else if (error instanceof Error && /[一-龥]/.test(error.message)) response.status(400).json({ error: 'rejected', message: error.message })
  else response.status(500).json({ error: 'hr_unavailable' })
}

const maskIdentity = (value: unknown) => typeof value === 'string' && value.length === 18 ? value.slice(0, 3) + '*'.repeat(11) + value.slice(-4) : null

export function createHrRouter(db: PlatformDatabase, options: GateOptions & { identityKeys?: PersonKeys }) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const publications = createPayrollPublications(db)
  const access = (response: Response) => response.locals.access as SchoolAccess
  const json = express.json({ limit: '20mb', inflate: false })
  const requireJson = (request: Request, response: Response, next: () => void) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }

  router.post('/payroll/preview', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, json, (request, response) => {
    response.json(publications.preview(access(response).school, request.body?.package))
  })
  router.post('/payroll/publish', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, json, (request, response) => {
    const { school, accountUid } = access(response)
    const baseHash = request.body?.baseHash
    if (baseHash !== null && baseHash !== undefined && typeof baseHash !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(publications.publish(school, accountUid, request.body?.package, baseHash ?? null, options.now()))
  })
  router.get('/payroll/publications', gate.requireSchool(['school_finance', 'school_admin'], 'hr'), (request, response) => {
    const period = typeof request.query.period === 'string' ? request.query.period : undefined
    response.json(publications.publications(access(response).school, period).map(({ rows, ...rest }) => ({ ...rest, count: rows.length })))
  })
  router.post('/payroll/personnel-snapshot', gate.requireSchool(['school_finance', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb' }), (request, response) => {
    response.json(buildPersonnelSnapshot(db, access(response).school, String(request.body?.period ?? ''), options.now()))
  })

  router.get('/people', gate.requireSchool(['school_hr', 'school_finance', 'school_admin', 'school_academic'], 'hr'), (_request, response) => {
    const { school, roles } = access(response)
    const canSeeIdentity = roles.includes('school_hr') || roles.includes('school_admin')
    const rows = db.prepare<[string], { person_uid: string; name: string; values_json: string | null }>(`
      SELECT p.person_uid, p.name, b.values_json FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      LEFT JOIN hr_records b ON b.person_uid = p.person_uid AND b.kind = 'basic' ORDER BY p.name, p.person_uid`).all(school.schoolUid)
    response.json(rows.map(row => {
      const identity = row.values_json ? (JSON.parse(row.values_json) as Record<string, unknown>)['身份证号码'] : undefined
      return { personUid: row.person_uid, name: row.name, identity: canSeeIdentity ? (identity ?? null) : maskIdentity(identity) }
    }))
  })

  // Profile records. Read: HR, admin, academic, finance (identity shown only to HR and admins). Write: by the kind's department.
  const records = createProfileRecords(db, { keys: options.identityKeys })
  const evidence = hasPlatformMigration(db, 19) ? createEvidence(db, options.now) : null
  const academicTerms = hasPlatformMigration(db, 20) ? createAcademicTerms(db, options.now) : null
  const verification = hasPlatformMigration(db, 21) ? createVerification(db, options.now) : null
  const registrationBatches = hasPlatformMigration(db, 22) ? createRegistrationBatches(db, options.now) : null
  const readers = ['school_hr', 'school_admin', 'school_academic', 'school_finance']
  const writers = ['school_hr', 'school_admin', 'school_academic']
  const seesIdentity = (roles: string[]) => roles.includes('school_hr') || roles.includes('school_admin')
  const maskValues = (values: unknown, show: boolean) => {
    if (show || !values || typeof values !== 'object' || !('身份证号码' in values)) return values
    return { ...(values as Record<string, unknown>), 身份证号码: maskIdentity((values as Record<string, unknown>)['身份证号码']) }
  }
  const maskRecord = (record: ProfileRecord, show: boolean) => ({ ...record, values: maskValues(record.values, show) })
  const maskSnapshot = (snapshot: Record<string, unknown> | null, show: boolean) =>
    snapshot === null ? null : { ...snapshot, values: maskValues(snapshot.values, show) }

  router.get('/people/:personUid/records', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school, roles } = access(response)
    const found = records.list(school.schoolUid, String(request.params.personUid))
    if (!found) { response.status(404).json({ error: 'person_not_found' }); return }
    response.json(found.map(record => maskRecord(record, seesIdentity(roles))))
  })
  router.get('/records/:recordUid/versions', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school, roles } = access(response)
    const found = records.versions(school.schoolUid, String(request.params.recordUid))
    if (!found) { response.status(404).json({ error: 'record_not_found' }); return }
    const show = seesIdentity(roles)
    response.json(found.map(version => ({ ...version, before: maskSnapshot(version.before, show), after: maskSnapshot(version.after, show) })))
  })
  router.post('/people/:personUid/identity-correction', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const { school, roles, accountUid, accountName } = access(response)
    if (!options.identityKeys) { response.status(403).json({ error: 'rejected', message: '未配置证件号校验密钥，暂不能更正' }); return }
    const body = request.body as Record<string, unknown> | null
    const input = body && isIdentityCorrectionInput(body) ? { ...body, personUid: String(request.params.personUid) } : null
    if (!input) { response.status(400).json({ error: 'invalid_body' }); return }
    const requestUid = request.get('X-Request-Id') ?? null
    if (requestUid !== null && (requestUid.length < 8 || requestUid.length > 100)) { response.status(400).json({ error: 'invalid_body' }); return }
    const result = correctIdentity(db, options.identityKeys, school.schoolUid, { accountUid, name: accountName }, { ...input, requestUid }, options.now())
    response.json({ ...result, seesIdentity: roles.includes('school_hr') || roles.includes('school_admin') })
  })

  router.post('/records', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '64kb', inflate: false }), (request, response) => {
    const { school, roles, accountUid, accountName } = access(response)
    const body = request.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object' || typeof body.personUid !== 'string' || !Number.isSafeInteger(body.baseRevision) || (body.baseRevision as number) < 0 ||
        (body.recordUid !== undefined && (typeof body.recordUid !== 'string' || !body.recordUid.trim()))) {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const kind = body.kind
    if (typeof kind !== 'string' || !recordKinds.includes(kind as RecordKind)) { response.status(400).json({ error: 'rejected', message: '资料类型无效' }); return }
    const allowed = definitions[kind as RecordKind].department === 'academic' ? ['school_academic', 'school_admin'] : ['school_hr', 'school_admin']
    if (!allowed.some(role => roles.includes(role))) { response.status(403).json({ error: 'role_not_allowed' }); return }
    const requestUid = request.get('X-Request-Id')
    if (requestUid !== undefined && (requestUid.length < 8 || requestUid.length > 100)) { response.status(400).json({ error: 'invalid_body' }); return }
    const saved = records.write(school.schoolUid, { accountUid, name: accountName }, body as unknown as RecordInput, requestUid ?? null, options.now())
    response.json(maskRecord(saved, seesIdentity(roles)))
  })

  if (evidence) {
    router.get('/evidence', gate.requireSchool(readers, 'hr'), (request, response) => {
      response.json(evidence.list(access(response).school.schoolUid))
    })
    router.post('/evidence', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { docNumber?: unknown; title?: unknown; issuedBy?: unknown; issuedDate?: unknown; basis?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.docNumber !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.status(201).json(evidence.create(school.schoolUid, { accountUid, name: accountName }, body as unknown as Parameters<typeof evidence.create>[2]))
    })
    router.put('/evidence/:docNumber/status', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { status?: unknown } | null
      if (!body || body.status === undefined || (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'rejected' && body.status !== 'voided')) { response.status(400).json({ error: 'rejected', message: '审批状态无效' }); return }
      response.json(evidence.setStatus(school.schoolUid, String(request.params.docNumber), body.status as EvidenceStatus, { accountUid, name: accountName }))
    })
  }

  if (academicTerms) {
    router.get('/academic-terms', gate.requireSchool(readers, 'hr'), (request, response) => {
      response.json(academicTerms.list(access(response).school.schoolUid))
    })
    router.post('/academic-terms', gate.requireSchool(['school_hr', 'school_admin', 'school_academic'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { termName?: unknown; schoolYear?: unknown; startDate?: unknown; endDate?: unknown; active?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.termName !== 'string' || typeof body.schoolYear !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.status(201).json(academicTerms.create(school.schoolUid, { accountUid, name: accountName }, body as unknown as Parameters<typeof academicTerms.create>[2]))
    })
    router.put('/academic-terms/:termUid/active', gate.requireSchool(['school_hr', 'school_admin', 'school_academic'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { accountUid, accountName } = access(response)
      const body = request.body as { active?: unknown } | null
      if (!body || typeof body.active !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(academicTerms.setActive(String(request.params.termUid), body.active, { accountUid, name: accountName }))
    })
  }

  if (verification) {
    router.get('/verification', gate.requireSchool(['school_hr', 'school_admin', 'school_academic'], 'hr'), (request, response) => {
      response.json(verification.summary(access(response).school.schoolUid))
    })
    router.get('/records/:recordUid/verification-events', gate.requireSchool(readers, 'hr'), (request, response) => {
      response.json(verification.events(String(request.params.recordUid)))
    })
    router.post('/records/:recordUid/verify', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { status?: unknown; basis?: unknown } | null
      if (!body || body.status === undefined || (body.status !== '已核实' && body.status !== '待核实') || typeof body.basis !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(verification.flip(school.schoolUid, { name: accountName }, String(request.params.recordUid), body.status, body.basis))
    })
  }

  if (registrationBatches) {
    router.post('/registration-batches/preview', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '256kb', inflate: false }), (request, response) => {
      const { school } = access(response)
      const body = request.body as { form?: unknown; fileName?: unknown; rows?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.form !== 'string' || typeof body.fileName !== 'string' || !Array.isArray(body.rows)) { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(registrationBatches.preview(school.schoolUid, body as unknown as Parameters<typeof registrationBatches.preview>[1]))
    })
    router.post('/registration-batches/:batchUid/apply', gate.requireSchool(['school_hr', 'school_admin'], 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountName } = access(response)
      response.json(registrationBatches.apply(String(request.params.batchUid), school.schoolUid, { name: accountName }))
    })
  }

  // Annual assessment (年度考核): grades per person per year. Read: as records. Write: HR and admin. Present once migration 016 is applied.
  if (hasPlatformMigration(db, 16)) {
    const assessments = createAssessments(db, options.now)
    const assessWriters = ['school_hr', 'school_admin'] as const
    router.get('/assessments', gate.requireSchool(readers, 'hr'), (request, response) => {
      const year = Number(request.query.year)
      const result = assessments.list(access(response).school.schoolUid, year)
      response.json({ year, grades: assessmentGrades, rows: result.rows, summary: result.summary, settings: result.settings })
    })
    router.post('/assessments', gate.requireSchool(assessWriters, 'hr', true), requireJson, express.json({ limit: '256kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { year?: unknown; items?: unknown } | null
      if (!body || typeof body !== 'object' || !Array.isArray(body.items)) { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(assessments.save(school.schoolUid, { accountUid, name: accountName }, Number(body.year), body.items as AssessmentInput[]))
    })
    router.put('/assessments/settings', gate.requireSchool(assessWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { year?: unknown; requiredGrade?: unknown; excellentCap?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(assessments.updateSettings(school.schoolUid, { accountUid, name: accountName }, Number(body.year), {
        ...(typeof body.requiredGrade === 'string' ? { requiredGrade: body.requiredGrade } : {}),
        ...(typeof body.excellentCap === 'number' ? { excellentCap: body.excellentCap } : {}),
      }))
    })
    router.put('/assessments/finalize', gate.requireSchool(assessWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { year?: unknown; finalized?: unknown; reason?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.finalized !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(assessments.setFinalized(school.schoolUid, { accountUid, name: accountName }, Number(body.year), body.finalized, typeof body.reason === 'string' ? body.reason : undefined))
    })
    // The bureau's registration form (附件 4): pulled from the records the school already keeps, plus the settled grade.
    router.get('/assessments/register', gate.requireSchool(readers, 'hr'), async (request, response) => {
      const { school } = access(response)
      const year = Number(request.query.year)
      const register = buildAssessmentRegister(db, school.schoolUid, school.name, year, options.now)
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '统一门户'
      workbook.created = new Date()
      const sheet = workbook.addWorksheet('结果表')
      sheet.mergeCells(1, 1, 1, register.columns.length)
      sheet.getCell(1, 1).value = school.name + ' ' + year + ' 年度考核结果登记表'
      sheet.mergeCells(2, 2, 2, 12)
      sheet.getCell(2, 2).value = '单位（盖公章）：' + school.name
      sheet.getCell(2, 13).value = '填报日期：' + new Date().toISOString().slice(0, 10).replaceAll('-', ' 年 ') + ' 日'
      register.columns.forEach((column, index) => { sheet.getCell(3, index + 1).value = column.title })
      register.rows.forEach((row, rowIndex) => register.columns.forEach((column, index) => {
        const value = row[column.id]
        sheet.getCell(rowIndex + 4, index + 1).value = value === undefined ? '' : value
      }))
      const buffer = await workbook.xlsx.writeBuffer()
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', 'attachment; filename="' + encodeURIComponent(school.name + '-' + year + '年度考核结果登记表.xlsx') + '"')
      response.send(Buffer.from(buffer))
    })
    router.get('/people/basic-info-register', gate.requireSchool(readers, 'hr'), async (_request, response) => {
      const { school } = access(response)
      const register = buildBasicInfoRegister(db, school.schoolUid, school.name, options.now)
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '统一门户'
      workbook.created = new Date()
      const sheet = workbook.addWorksheet('在编教职工基本信息')
      sheet.mergeCells(1, 1, 1, register.columns.length)
      sheet.getCell(1, 1).value = school.name + ' 在编教职工基本信息登记表'
      register.columns.forEach((column, index) => { sheet.getCell(3, index + 1).value = column.title })
      register.rows.forEach((row, rowIndex) => register.columns.forEach((column, index) => {
        const value = row[column.id]
        sheet.getCell(rowIndex + 4, index + 1).value = value === undefined ? '' : value
      }))
      const buffer = await workbook.xlsx.writeBuffer()
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', 'attachment; filename="' + encodeURIComponent(school.name + '-在编教职工基本信息登记表.xlsx') + '"')
      response.send(Buffer.from(buffer))
    })
    router.get('/assessments/:assessmentUid/events', gate.requireSchool(readers, 'hr'), (request, response) => {
      const found = assessments.events(access(response).school.schoolUid, String(request.params.assessmentUid))
      if (found) response.json(found); else response.status(404).json({ error: 'record_not_found' })
    })
  }
  router.use(handleError)
  return router
}
