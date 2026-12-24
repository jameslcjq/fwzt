import { mountAttachmentRoutes } from './attachment-routes.js'
import { ArchiveImageError, type ArchiveImageService } from '../archive-images/service.js'
import { createCustomFields } from '../people/custom-fields.js'
import { BindingError, createPersonBindings } from '../people/person-bindings.js'
import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { assessmentGrades } from '../../shared/assessment.js'
import { AssessmentConflictError, AssessmentFinalizedError, createAssessments, type AssessmentInput } from '../people/assessments.js'
import { buildAssessmentRegister } from '../people/assessment-register.js'
import { chineseDate, styleRegisterSheet } from '../people/register-style.js'
import { buildBasicInfoRegister } from '../people/basic-info-register.js'
import ExcelJS from 'exceljs'
import { buildPersonnelSnapshot, createPayrollPublications } from '../people/payroll-publication.js'
import { createPayrollLedger } from '../people/payroll-ledger.js'
import { createPayrollAdjustments } from '../people/payroll-adjustments.js'
import { createIcbcPayrollService, IcbcPayrollError } from '../people/icbc-payroll.js'
import { definitions, recordKinds, type RecordKind } from '../../shared/profile-fields.js'
import { createProfileRecords, ProfileConflictError, type ProfileRecord, type RecordInput } from '../people/profile-records.js'
import { createEvidence, type EvidenceStatus } from '../people/evidence.js'
import { createAcademicTerms } from '../people/academic-terms.js'
import { createVerification } from '../people/verification.js'
import { createRegistrationBatches } from '../people/registration-import.js'
import { createHrSelfService } from '../people/self-service.js'
import { createCompletenessService, type CompletenessPreset, type CompletenessScope } from '../people/completeness.js'
import { decryptIdentityNumber } from '../people/identity-cipher.js'
import type { PersonKeys } from '../people/person-import.js'
import { activeModules, expiredModules, licenseGraceMs } from '../licensing/claims.js'
import { isSmartTimetableEnabled } from '../timetable/service.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

// School-scoped HR and payroll API for the school's own staff. Paths: /api/schools/:schoolUid/...
//   finance: payroll publication preview / publish / personnel snapshot       hr, finance, admin: people list
// Money-free and identity-free by default: the people list shows an identity number only to HR and admins.
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (error instanceof ArchiveImageError) response.status(error.statusCode).json({ error: error.code, message: error.message })
  else if (error instanceof AssessmentFinalizedError) response.status(409).json({ error: 'finalized', message: error.message })
  else if (error instanceof ProfileConflictError || error instanceof AssessmentConflictError) response.status(409).json({ error: 'conflict', message: error.message })
  else if (type === 'entity.too.large') response.status(413).json({ error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ error: 'invalid_body' })
  else if (error instanceof Error && /[一-龥]/.test(error.message)) response.status(400).json({ error: 'rejected', message: error.message })
  else response.status(500).json({ error: 'hr_unavailable' })
}

const maskIdentity = (value: unknown) => typeof value === 'string' && value.length === 18 ? value.slice(0, 3) + '*'.repeat(11) + value.slice(-4) : null

export function createHrRouter(
  db: PlatformDatabase,
  options: GateOptions & { identityKeys?: PersonKeys; attachmentDir?: string; archiveImages?: ArchiveImageService },
) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const publications = createPayrollPublications(db)
  const access = (response: Response) => response.locals.access as SchoolAccess
  const json = express.json({ limit: '20mb', inflate: false })
  const requireJson = (request: Request, response: Response, next: () => void) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }

  const strict = hasPlatformMigration(db, 38)
  const hasV41 = hasPlatformMigration(db, 41)
  const hrWriters = strict ? ['school_hr'] : ['school_hr', 'school_admin']
  const payrollStaff = strict ? ['school_finance'] : ['school_finance', 'school_admin']
  const readers = strict ? ['school_hr', 'school_academic', 'school_finance'] : ['school_hr', 'school_admin', 'school_academic', 'school_finance']
  const writers = strict ? ['school_hr', 'school_academic'] : ['school_hr', 'school_admin', 'school_academic']

  router.post('/payroll/preview', gate.requireSchool(payrollStaff, 'hr', true), requireJson, json, (request, response) => {
    response.json(publications.preview(access(response).school, request.body?.package))
  })
  router.post('/payroll/publish', gate.requireSchool(payrollStaff, 'hr', true), requireJson, json, (request, response) => {
    const { school, accountUid } = access(response)
    const baseHash = request.body?.baseHash
    if (baseHash !== null && baseHash !== undefined && typeof baseHash !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(publications.publish(school, accountUid, request.body?.package, baseHash ?? null, options.now()))
  })
  router.get('/payroll/publications', gate.requireSchool(payrollStaff, 'hr'), (request, response) => {
    const period = typeof request.query.period === 'string' ? request.query.period : undefined
    response.json(publications.publications(access(response).school, period).map(({ rows, ...rest }) => ({ ...rest, count: rows.length })))
  })
  router.post('/payroll/personnel-snapshot', gate.requireSchool(payrollStaff, 'hr', true), requireJson, express.json({ limit: '4kb' }), (request, response) => {
    response.json(buildPersonnelSnapshot(db, access(response).school, String(request.body?.period ?? ''), options.now()))
  })

  router.get('/people', gate.requireSchool(readers, 'hr'), (_request, response) => {
    const { school, roles } = access(response)
    const canSeeIdentity = roles.includes('school_hr') || (!strict && roles.includes('school_admin'))
    const rows = db.prepare<[string], { person_uid: string; name: string; identity_cipher: string; values_json: string | null }>(`
      SELECT p.person_uid, p.name, p.identity_cipher, b.values_json FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      LEFT JOIN hr_records b ON b.person_uid = p.person_uid AND b.school_uid = a.school_uid AND b.kind = 'basic' ORDER BY p.name, p.person_uid`).all(school.schoolUid)
    // The people list shows each person's current status (the newest employment record's 人员状态) so a school can tell
    // serving staff from the retired at a glance.
    const status = db.prepare<[string, string], string | null>(
      `SELECT json_extract(values_json, '$.人员状态') FROM hr_records
       WHERE school_uid = ? AND person_uid = ? AND kind = 'employment' AND status <> 'voided'
       ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END, CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END, coalesce(valid_from, '') DESC, revision DESC LIMIT 1`,
    ).pluck()
    response.json(rows.map(row => {
      let identity = row.values_json ? (JSON.parse(row.values_json) as Record<string, unknown>)['身份证号码'] : undefined
      if (!identity && options.identityKeys) {
        try {
          identity = decryptIdentityNumber(row.identity_cipher, options.identityKeys.encryptionKey)
        } catch (err) {
          console.error('[hr-people] identity decrypt failed for personUid=' + row.person_uid + ':', err instanceof Error ? err.message : String(err))
          identity = undefined
        }
      }
      return { personUid: row.person_uid, name: row.name, identity: canSeeIdentity ? (identity ?? null) : maskIdentity(identity), status: status.get(school.schoolUid, row.person_uid) ?? null }
    }))
  })

  // Profile records. Read: HR, admin, academic, finance (identity shown only to HR and admins). Write: by the kind's department.
  const records = createProfileRecords(db, { keys: options.identityKeys })
  const evidence = hasPlatformMigration(db, 19) ? createEvidence(db, options.now) : null
  const academicTerms = hasPlatformMigration(db, 20) ? createAcademicTerms(db, options.now) : null
  const verification = hasPlatformMigration(db, 21) ? createVerification(db, options.now) : null
  const registrationBatches = hasPlatformMigration(db, 22) ? createRegistrationBatches(db, options.now) : null
  const seesIdentity = (roles: string[]) => roles.includes('school_hr') || (!strict && roles.includes('school_admin'))
  const maskValues = (values: unknown, show: boolean) => {
    if (show || !values || typeof values !== 'object' || !('身份证号码' in values)) return values
    return { ...(values as Record<string, unknown>), 身份证号码: maskIdentity((values as Record<string, unknown>)['身份证号码']) }
  }
  const maskRecord = (record: ProfileRecord, show: boolean) => ({ ...record, values: maskValues(record.values, show) })
  const maskSnapshot = (snapshot: Record<string, unknown> | null, show: boolean) =>
    snapshot === null ? null : { ...snapshot, values: maskValues(snapshot.values, show) }

  if (hasPlatformMigration(db, 26)) {
    // D-17: HR or the administrator binds a school account to a person; the bound account reads its own payroll rows.
    const bindings = createPersonBindings(db, options.now)
    const bindingStatus = { account_not_in_school: 404, person_not_in_school: 404, person_taken: 409, not_bound: 409 } as const
    router.get('/person-bindings', gate.requireSchool(hrWriters, 'hr'), (_request, response) => {
      response.json(bindings.list(access(response).school.schoolUid))
    })
    router.put('/person-bindings/:accountUid', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb' }), (request, response) => {
      const personUid = (request.body as { personUid?: unknown } | null)?.personUid
      if (personUid !== null && (typeof personUid !== 'string' || !personUid)) { response.status(400).json({ error: 'invalid_body' }); return }
      const { school, accountUid, accountName } = access(response)
      try {
        response.json(bindings.set(school.schoolUid, String(request.params.accountUid), personUid, { accountUid, name: accountName }))
      } catch (error) {
        if (error instanceof BindingError) { response.status(bindingStatus[error.code]).json({ error: error.code, message: error.message }); return }
        throw error
      }
    })
    router.get('/my/payroll', gate.requireSchool(['teacher', 'school_hr', 'school_admin', 'school_academic', 'school_finance', 'school_travel', 'school_invoice', 'school_cashier', 'school_ledger', 'approver'], 'hr'), (_request, response) => {
      if (!options.identityKeys) { response.status(503).json({ error: 'identity_keys_unavailable', message: '本实例未加载地区密钥' }); return }
      const { school, accountUid } = access(response)
      const own = bindings.ownPayroll(school, accountUid, options.identityKeys, publications)
      if (!own) { response.status(404).json({ error: 'not_bound', message: '你的账号还没有和本校人员对应，请联系学校人事办理' }); return }
      if (hasPlatformMigration(db, 37)) {
        const bound = db.prepare<[string, string], { identity_digest: string }>(`
          SELECT p.identity_digest FROM auth_person_bindings b JOIN people_persons p ON p.person_uid = b.person_uid
          WHERE b.account_uid = ? AND b.school_uid = ?
        `).get(accountUid, school.schoolUid)
        if (bound) {
          const ledger = createPayrollLedger(db, { now: options.now, identityKeys: options.identityKeys })
          const ledgerPeriods = ledger.ownPublishedPayroll(school.schoolUid, bound.identity_digest)
          const covered = new Set(ledgerPeriods.map(p => p.period))
          const ledgerItems = ledgerPeriods.flatMap(p =>
            p.rows.map(r => ({
              period: p.period,
              publishedAt: p.publishedAt ?? '',
              category: r.category,
              batch: r.batch,
              values: r.values,
            })),
          )
          const merged = [
            ...ledgerItems,
            ...own.items.filter(item => !covered.has(item.period)),
          ].sort((a, b) => b.period.localeCompare(a.period))
          const adjustments = hasPlatformMigration(db, 43)
            ? createPayrollAdjustments(db, { now: options.now, identityKeys: options.identityKeys }).ownPublishedAdjustments(school.schoolUid, bound.identity_digest)
            : []
          response.json({ name: own.name, items: merged, adjustments })
          return
        }
      }
      response.json(own)
    })

    mountAttachmentRoutes(router, db, gate, { attachmentDir: options.attachmentDir, path: '/records/:recordUid/attachments', param: 'recordUid',
      ownerType: 'hr_record', module: 'hr', readers, writers: hrWriters })
  }

  // The region's custom fields (migration 028), so the record form can show them next to the built-in fields.
  router.get('/custom-fields', gate.requireSchool(readers, 'hr'), (_request, response) => {
    response.json({ fields: createCustomFields(db, options.now).list().filter(field => field.active).map(({ kind, name, type, options: choices, sortOrder, notes }) => ({ kind, name, type, options: choices, sortOrder, notes })) })
  })

  router.get('/people/:personUid/records', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school, roles } = access(response)
    const found = records.list(school.schoolUid, String(request.params.personUid))
    if (!found) { response.status(404).json({ error: 'person_not_found' }); return }
    response.json(found.map(record => maskRecord(record, seesIdentity(roles))))
  })
  router.post('/people/:personUid/identity', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { name?: unknown; identity?: unknown; reason?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(records.correctIdentity(school.schoolUid, { accountUid, name: accountName }, String(request.params.personUid), body, options.now()))
  })
  router.post('/people/:personUid/transfer-out', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { reason?: unknown; date?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(records.transferOut(school.schoolUid, { accountUid, name: accountName }, String(request.params.personUid), body, options.now()))
  })
  router.post('/people/:personUid/remove', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { reason?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(records.removePerson(school.schoolUid, { accountUid, name: accountName }, String(request.params.personUid), body, options.now()))
  })
  router.get('/records/:recordUid/versions', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school, roles } = access(response)
    const found = records.versions(school.schoolUid, String(request.params.recordUid))
    if (!found) { response.status(404).json({ error: 'record_not_found' }); return }
    const show = seesIdentity(roles)
    response.json(found.map(version => ({ ...version, before: maskSnapshot(version.before, show), after: maskSnapshot(version.after, show) })))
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
    const allowed = definitions[kind as RecordKind].department === 'academic'
      ? (hasV41 ? ['school_academic'] : (strict ? ['school_academic', 'school_hr'] : ['school_academic', 'school_admin']))
      : hrWriters
    if (!allowed.some(role => roles.includes(role))) { response.status(403).json({ error: 'role_not_allowed' }); return }
    if (kind === 'teaching' && body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
      const termUid = String((body.values as Record<string, unknown>).学期编号 ?? '').trim()
      if (termUid && isSmartTimetableEnabled(db, school.schoolUid, termUid)) {
        response.status(400).json({ error: 'rejected', message: '本校本学期已启用智能排课，任课情况由智能排课自动生成，请前往“智能排课”修改' })
        return
      }
    }
    const requestUid = request.get('X-Request-Id')
    if (requestUid !== undefined && (requestUid.length < 8 || requestUid.length > 100)) { response.status(400).json({ error: 'invalid_body' }); return }
    const saved = records.write(school.schoolUid, { accountUid, name: accountName }, body as unknown as RecordInput, requestUid ?? null, options.now())
    response.json(maskRecord(saved, seesIdentity(roles)))
  })

  if (evidence) {
    router.get('/evidence', gate.requireSchool(readers, 'hr'), (request, response) => {
      response.json(evidence.list(access(response).school.schoolUid))
    })
    router.post('/evidence', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { docNumber?: unknown; title?: unknown; issuedBy?: unknown; issuedDate?: unknown; basis?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.docNumber !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.status(201).json(evidence.create(school.schoolUid, { accountUid, name: accountName }, body as unknown as Parameters<typeof evidence.create>[2]))
    })
    router.put('/evidence/:docNumber/status', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { status?: unknown } | null
      if (!body || body.status === undefined || (body.status !== 'pending' && body.status !== 'approved' && body.status !== 'rejected' && body.status !== 'voided')) { response.status(400).json({ error: 'rejected', message: '审批状态无效' }); return }
      response.json(evidence.setStatus(school.schoolUid, String(request.params.docNumber), body.status as EvidenceStatus, { accountUid, name: accountName }))
    })
  }

  if (academicTerms) {
    router.get('/academic-terms', gate.requireSchool(readers, 'hr'), (request, response) => {
      const { school, readOnly } = access(response)
      response.json(academicTerms.list(school.schoolUid, readOnly))
    })
    router.post('/academic-terms', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { termName?: unknown; schoolYear?: unknown; startDate?: unknown; endDate?: unknown; active?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.termName !== 'string' || typeof body.schoolYear !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.status(201).json(academicTerms.create(school.schoolUid, { accountUid, name: accountName }, body as unknown as Parameters<typeof academicTerms.create>[2]))
    })
    router.put('/academic-terms/:termUid/active', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { active?: unknown } | null
      if (!body || typeof body.active !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(academicTerms.setActive(school.schoolUid, String(request.params.termUid), body.active, { accountUid, name: accountName }))
    })
  }

  if (verification) {
    router.get('/verification', gate.requireSchool(writers, 'hr'), (request, response) => {
      response.json(verification.summary(access(response).school.schoolUid))
    })
    router.get('/records/:recordUid/verification-events', gate.requireSchool(readers, 'hr'), (request, response) => {
      const list = verification.events(access(response).school.schoolUid, String(request.params.recordUid))
      if (!list) { response.status(404).json({ error: 'record_not_found' }); return }
      response.json(list)
    })
    router.post('/records/:recordUid/verify', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { status?: unknown; basis?: unknown } | null
      if (!body || body.status === undefined || (body.status !== '已核实' && body.status !== '待核实') || typeof body.basis !== 'string') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(verification.flip(school.schoolUid, { accountUid, name: accountName }, String(request.params.recordUid), body.status, body.basis))
    })
  }

  if (registrationBatches) {
    router.post('/registration-batches/preview', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '256kb', inflate: false }), (request, response) => {
      const { school } = access(response)
      const body = request.body as { form?: unknown; fileName?: unknown; rows?: unknown } | null
      if (!body || typeof body !== 'object' || typeof body.form !== 'string' || typeof body.fileName !== 'string' || !Array.isArray(body.rows)) { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(registrationBatches.preview(school.schoolUid, body as unknown as Parameters<typeof registrationBatches.preview>[1]))
    })
    router.post('/registration-batches/:batchUid/apply', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountName } = access(response)
      response.json(registrationBatches.apply(String(request.params.batchUid), school.schoolUid, { name: accountName }))
    })
  }

  // Annual assessment (年度考核): grades per person per year. Read: as records. Write: HR. Present once migration 016 is applied.
  if (hasPlatformMigration(db, 16)) {
    const assessments = createAssessments(db, options.now)
    const assessWriters = hrWriters
    router.get('/assessments', gate.requireSchool(readers, 'hr'), (request, response) => {
      const { school, readOnly } = access(response)
      const year = Number(request.query.year)
      const result = assessments.list(school.schoolUid, year, readOnly)
      response.json({ year, grades: assessmentGrades, rows: result.rows, summary: result.summary, settings: result.settings, years: assessments.listYears(school.schoolUid, year) })
    })
    router.get('/people/:personUid/assessments', gate.requireSchool(readers, 'hr'), (request, response) => {
      response.json({ assessments: assessments.byPerson(access(response).school.schoolUid, String(request.params.personUid)) })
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
    router.get('/assessments/register', gate.requireSchool(hrWriters, 'hr'), async (request, response) => {
      const { school, readOnly } = access(response)
      const year = Number(request.query.year)
      const register = buildAssessmentRegister(db, school.schoolUid, school.name, year, options.now, undefined, readOnly)
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '老九办公云平台'
      workbook.created = new Date()
      const sheet = workbook.addWorksheet('结果表')
      sheet.mergeCells(1, 1, 1, register.columns.length)
      sheet.getCell(1, 1).value = school.name + ' ' + year + ' 年度考核结果登记表'
      sheet.mergeCells(2, 2, 2, 12)
      sheet.getCell(2, 2).value = '单位（盖公章）：' + school.name
      sheet.getCell(2, 13).value = '填报日期：' + chineseDate(options.now())
      register.columns.forEach((column, index) => { sheet.getCell(3, index + 1).value = column.title })
      register.rows.forEach((row, rowIndex) => register.columns.forEach((column, index) => {
        const value = row[column.id]
        sheet.getCell(rowIndex + 4, index + 1).value = value === undefined ? '' : value
      }))
      styleRegisterSheet(sheet, { columns: register.columns.length, headerRow: 3, lastRow: register.rows.length + 3 })
      const buffer = await workbook.xlsx.writeBuffer()
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', 'attachment; filename="' + encodeURIComponent(school.name + '-' + year + '年度考核结果登记表.xlsx') + '"')
      response.send(Buffer.from(buffer))
    })
    router.get('/people/basic-info-register', gate.requireSchool(hrWriters, 'hr'), async (_request, response) => {
      const { school } = access(response)
      const register = buildBasicInfoRegister(db, school.schoolUid, school.name, options.now)
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '老九办公云平台'
      workbook.created = new Date()
      const sheet = workbook.addWorksheet('在编教职工基本信息')
      sheet.mergeCells(1, 1, 1, register.columns.length)
      sheet.getCell(1, 1).value = school.name + ' 在编教职工基本信息登记表'
      register.columns.forEach((column, index) => { sheet.getCell(3, index + 1).value = column.title })
      register.rows.forEach((row, rowIndex) => register.columns.forEach((column, index) => {
        const value = row[column.id]
        sheet.getCell(rowIndex + 4, index + 1).value = value === undefined ? '' : value
      }))
      styleRegisterSheet(sheet, { columns: register.columns.length, headerRow: 3, lastRow: register.rows.length + 3 })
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
  if (hasPlatformMigration(db, 31)) {
    const selfService = createHrSelfService(db, { now: options.now, keys: options.identityKeys })
    router.get('/self-service/settings', gate.requireSchool(readers, 'hr'), (_request, response) => {
      response.json(selfService.getSettings(access(response).school.schoolUid))
    })
    router.put('/self-service/settings', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const body = request.body as { enabled?: unknown; resetSlug?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(selfService.updateSettings(access(response).school.schoolUid, {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.resetSlug === 'boolean' ? { resetSlug: body.resetSlug } : {}),
      }))
    })
    router.get('/self-service/requests', gate.requireSchool(hrWriters, 'hr'), (request, response) => {
      const rawStatus = typeof request.query.status === 'string' ? request.query.status : undefined
      const status = rawStatus === 'pending' || rawStatus === 'approved' || rawStatus === 'rejected' ? rawStatus : undefined
      response.json({ requests: selfService.listRequests(access(response).school.schoolUid, status) })
    })
    router.post('/self-service/requests/approve-all', gate.requireSchool(hrWriters, 'hr', true), (_request, response) => {
      const { school, accountUid, accountName } = access(response)
      response.json(selfService.approveAllPending(school.schoolUid, { accountUid, name: accountName }))
    })
    router.post('/self-service/requests/:requestUid/approve', gate.requireSchool(hrWriters, 'hr', true), express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const note = typeof request.body?.note === 'string' ? request.body.note : undefined
      response.json(selfService.approveRequest(school.schoolUid, String(request.params.requestUid), { accountUid, name: accountName }, note))
    })
    router.post('/self-service/requests/:requestUid/reject', gate.requireSchool(hrWriters, 'hr', true), express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const note = typeof request.body?.note === 'string' ? request.body.note : undefined
      response.json({ request: selfService.rejectRequest(school.schoolUid, String(request.params.requestUid), { accountUid, name: accountName }, note) })
    })
    router.put('/people/:personUid/teaching', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '64kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { termUid?: unknown; items?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(selfService.savePersonTeaching(school.schoolUid, String(request.params.personUid), { accountUid, name: accountName }, body))
    })
    router.get('/teaching', gate.requireSchool(readers, 'hr'), (request, response) => {
      const termUid = typeof request.query.termUid === 'string' ? request.query.termUid : undefined
      response.json(selfService.listSchoolTeaching(access(response).school.schoolUid, termUid))
    })
    router.post('/teaching/copy-term', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as { fromTermUid?: unknown; toTermUid?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      response.json(selfService.copyTermTeaching(school.schoolUid, { accountUid, name: accountName }, body))
    })
    router.post('/teaching/import', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '5mb', inflate: false }), async (request, response, next) => {
      try {
        const { school, accountUid, accountName } = access(response)
        const body = request.body as { termUid?: unknown; rows?: unknown; dataBase64?: unknown } | null
        if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
        let rows: unknown = body.rows
        if (!Array.isArray(rows) && typeof body.dataBase64 === 'string' && body.dataBase64.trim()) {
          const buf = Buffer.from(body.dataBase64, 'base64')
          const wb = new ExcelJS.Workbook()
          await wb.xlsx.load(buf as unknown as ExcelJS.Buffer)
          const sheet = wb.worksheets[0]
          if (!sheet) throw new Error('Excel 文件中未找到工作表')
          let headerRowNo = 1
          const colNames: string[] = []
          for (let r = 1; r <= Math.min(10, sheet.rowCount); r++) {
            const texts: string[] = []
            sheet.getRow(r).eachCell({ includeEmpty: true }, (c, colNo) => {
              texts[colNo] = String(c.text ?? c.value ?? '').trim()
            })
            if (texts.some(t => t.includes('姓名')) && texts.some(t => t.includes('学科') || t.includes('班级'))) {
              headerRowNo = r
              for (let c = 1; c < texts.length; c++) colNames[c] = texts[c] ?? ''
              break
            }
          }
          if (colNames.length === 0) throw new Error('未识别出包含“姓名、年级、班级、任教学科、周课时”的表头行')
          const parsedRows: Record<string, unknown>[] = []
          let lastPersonName = ''
          for (let r = headerRowNo + 1; r <= sheet.rowCount; r++) {
            const row = sheet.getRow(r)
            const obj: Record<string, unknown> = {}
            for (let c = 1; c < colNames.length; c++) {
              const key = colNames[c]
              if (!key) continue
              const cell = row.getCell(c)
              obj[key] = String(cell.text ?? cell.value ?? '').trim()
            }
            const nameVal = String(obj.姓名 ?? obj.教师姓名 ?? obj.任课教师 ?? '').trim()
            if (nameVal) lastPersonName = nameVal
            else if (lastPersonName) obj.姓名 = lastPersonName
            parsedRows.push(obj)
          }
          rows = parsedRows
        }
        response.json(selfService.importSchoolTeaching(school.schoolUid, { accountUid, name: accountName }, { termUid: body.termUid, rows }))
      } catch (err) {
        next(err)
      }
    })
    router.get('/teaching/export', gate.requireSchool(readers, 'hr'), async (request, response) => {
      const { school } = access(response)
      const termUid = typeof request.query.termUid === 'string' ? request.query.termUid : undefined
      const data = selfService.listSchoolTeaching(school.schoolUid, termUid)
      const termName = data.term?.termName ?? '当前学期'
      const workbook = new ExcelJS.Workbook()
      workbook.creator = '老九办公云平台'
      workbook.created = new Date()
      const sheet = workbook.addWorksheet('任课情况表')
      const headers = ['序号', '姓名', '岗位类别', '是否班主任', '本学期总周课时', '年级', '班级', '任教学科', '该班周课时', '是否该班班主任']
      sheet.mergeCells(1, 1, 1, headers.length)
      sheet.getCell(1, 1).value = `${school.name} ${termName} 任课情况登记表`
      sheet.mergeCells(2, 1, 2, 7)
      sheet.getCell(2, 1).value = `单位（盖章）：${school.name}`
      sheet.mergeCells(2, 8, 2, headers.length)
      sheet.getCell(2, 8).value = `填报日期：${chineseDate(options.now())}`
      headers.forEach((h, i) => { sheet.getCell(3, i + 1).value = h })
      let rowNo = 4
      data.rows.forEach((person, idx) => {
        if (!person.items.length) {
          const vals = [idx + 1, person.name, person.postType, '否', 0, '—', '—', '未填报', '', '']
          vals.forEach((v, c) => { sheet.getCell(rowNo, c + 1).value = v })
          rowNo += 1
        } else {
          person.items.forEach((item: { 年级: string; 班级: string; 学科: string; 周课时: number; 是否班主任: string }, itemIdx: number) => {
            const vals = [
              itemIdx === 0 ? idx + 1 : '',
              person.name,
              person.postType,
              itemIdx === 0 ? (person.isHeadTeacher ? '是' : '否') : '',
              itemIdx === 0 ? person.totalHours : '',
              item.年级,
              item.班级,
              item.学科,
              item.周课时,
              item.是否班主任,
            ]
            vals.forEach((v, c) => { sheet.getCell(rowNo, c + 1).value = v })
            rowNo += 1
          })
        }
      })
      styleRegisterSheet(sheet, { columns: headers.length, headerRow: 3, lastRow: Math.max(3, rowNo - 1) })
      const buffer = await workbook.xlsx.writeBuffer()
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', `attachment; filename="${encodeURIComponent(school.name + '-' + termName + '-任课情况表.xlsx')}"`)
      response.send(Buffer.from(buffer))
    })
  }

  // HR archive completeness checker, school custom checklist config, single-field batch fill, and Excel export.
  const completeness = createCompletenessService(db, { now: options.now, keys: options.identityKeys })
  const parsePreset = (raw: unknown): CompletenessPreset =>
    raw === 'default' || raw === 'basicInfo' || raw === 'staffInfo' || raw === 'assessment' || raw === 'custom' || raw === 'school'
      ? raw
      : 'school'
  const parseScope = (raw: unknown): CompletenessScope | undefined =>
    raw === 'active' || raw === 'onDuty' || raw === 'offDuty' || raw === 'all' ? raw : undefined
  const parseFields = (raw: unknown): string[] | undefined =>
    typeof raw === 'string' && raw.trim() ? raw.split(',').map(s => s.trim()).filter(Boolean) : undefined

  router.get('/completeness', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school } = access(response)
    response.json(completeness.schoolReport(school.schoolUid, school.name, {
      preset: parsePreset(request.query.preset),
      scope: parseScope(request.query.scope),
      fields: parseFields(request.query.fields),
    }))
  })
  router.put('/completeness/config', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '32kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { fieldKeys?: unknown; excludeRetired?: unknown; reset?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const saved = completeness.saveSchoolConfig(school.schoolUid, { accountUid, name: accountName }, body)
    response.json({ config: saved })
  })
  router.post('/completeness/batch-fill', gate.requireSchool(hrWriters, 'hr', true), requireJson, express.json({ limit: '256kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { fieldKey?: unknown; basis?: unknown; items?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const result = completeness.batchFill(school.schoolUid, school.name, { accountUid, name: accountName }, body)
    response.json(result)
  })
  router.get('/completeness/export', gate.requireSchool(readers, 'hr'), async (request, response, next) => {
    try {
      const { school } = access(response)
      const report = completeness.schoolReport(school.schoolUid, school.name, {
        preset: parsePreset(request.query.preset),
        scope: parseScope(request.query.scope),
        fields: parseFields(request.query.fields),
      })
      const buffer = await completeness.exportSchoolExcel(report, school.name)
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(school.name + '-人事档案缺漏清单.xlsx'))
      response.send(buffer)
    } catch (error) { next(error) }
  })

  // Section 6: School web archive inspection pages (admin/finance/HR full-page Worker links + bound teacher masked view).
  const webArchiveAllow = createRateLimiter(options.now)
  const archiveViewRoles = ['school_admin', 'school_finance', 'school_hr'] as const
  const archiveSelfRoles = ['teacher', 'school_hr', 'school_admin', 'school_academic', 'school_finance', 'school_travel', 'school_invoice', 'school_cashier', 'school_ledger', 'approver'] as const

  router.get('/archive-images/pages', gate.requireSchool(archiveViewRoles, 'hr'), (request, response, next) => {
    try {
      if (!options.archiveImages || !options.archiveImages.platformEnabled) {
        response.status(404).json({ error: 'archive_images_disabled', message: '平台未开启档案查验图功能' })
        return
      }
      const { school } = access(response)
      const personUid = typeof request.query.personUid === 'string' && request.query.personUid.trim()
        ? request.query.personUid.trim()
        : undefined
      const includeRevoked = String(request.query.includeRevoked ?? '').trim() === '1'
      const limit = typeof request.query.limit === 'string' && /^\d+$/.test(request.query.limit) ? Number(request.query.limit) : 50
      const offset = typeof request.query.offset === 'string' && /^\d+$/.test(request.query.offset) ? Number(request.query.offset) : 0
      response.json(options.archiveImages.listSchoolPages(school.schoolUid, { personUid, includeRevoked, limit, offset }))
    } catch (err) {
      next(err)
    }
  })

  router.get('/archive-images/pages/:pageUid/view-url', gate.requireSchool(archiveViewRoles, 'hr'), (request, response, next) => {
    try {
      if (!options.archiveImages || !options.archiveImages.platformEnabled) {
        response.status(404).json({ error: 'archive_images_disabled', message: '平台未开启档案查验图功能' })
        return
      }
      const { school, accountUid } = access(response)
      if (!webArchiveAllow(`web-archive-view:${school.schoolUid}:${accountUid}`, 60, 60_000)) {
        response.status(429).json({ error: 'too_many_requests', message: '查图过于频繁，请稍后再试' })
        return
      }
      response.json(options.archiveImages.issueAdminViewUrl(school.schoolUid, String(request.params.pageUid ?? '')))
    } catch (err) {
      next(err)
    }
  })

  router.post('/archive-images/pages/:pageUid/revoke', gate.requireSchool(archiveViewRoles, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), async (request, response, next) => {
    try {
      if (!options.archiveImages || !options.archiveImages.platformEnabled) {
        response.status(404).json({ error: 'archive_images_disabled', message: '平台未开启档案查验图功能' })
        return
      }
      const { school, accountUid, accountName } = access(response)
      const reason = typeof request.body?.reason === 'string' ? request.body.reason : ''
      const result = await options.archiveImages.revokePage(
        school.schoolUid,
        String(request.params.pageUid ?? ''),
        reason,
        { accountUid, name: accountName },
      )
      response.json(result)
    } catch (err) {
      next(err)
    }
  })

  if (hasPlatformMigration(db, 26)) {
    router.get('/my/archive-images', gate.requireSchool(archiveSelfRoles, 'hr'), (_request, response, next) => {
      try {
        if (!options.archiveImages || !options.archiveImages.platformEnabled) {
          response.json({ enabled: false, items: [] })
          return
        }
        const { school, accountUid } = access(response)
        const bound = db.prepare<[string, string], { personUid: string; identityDigest: string }>(`
          SELECT b.person_uid AS personUid, p.identity_digest AS identityDigest
          FROM auth_person_bindings b
          JOIN people_persons p ON p.person_uid = b.person_uid
          WHERE b.account_uid = ? AND b.school_uid = ?
        `).get(accountUid, school.schoolUid)
        if (!bound) {
          response.status(404).json({ error: 'not_bound', message: '你的账号还没有和本校人员对应，请联系学校人事办理' })
          return
        }
        response.json(options.archiveImages.listTeacherPages(school.schoolUid, { personUid: bound.personUid, identityDigest: bound.identityDigest }))
      } catch (err) {
        next(err)
      }
    })

    router.get('/my/archive-images/:pageUid/image', gate.requireSchool(archiveSelfRoles, 'hr'), async (request, response, next) => {
      try {
        if (!options.archiveImages || !options.archiveImages.platformEnabled) {
          response.status(404).json({ error: 'archive_images_disabled', message: '平台未开启档案查验图功能' })
          return
        }
        const { school, accountUid } = access(response)
        if (!webArchiveAllow(`my-archive-mask:${school.schoolUid}:${accountUid}`, 20, 60_000)) {
          response.status(429).json({ error: 'too_many_requests', message: '查图过于频繁，请稍后再试' })
          return
        }
        const bound = db.prepare<[string, string], { personUid: string; personName: string; identityDigest: string }>(`
          SELECT b.person_uid AS personUid, p.name AS personName, p.identity_digest AS identityDigest
          FROM auth_person_bindings b
          JOIN people_persons p ON p.person_uid = b.person_uid
          WHERE b.account_uid = ? AND b.school_uid = ?
        `).get(accountUid, school.schoolUid)
        if (!bound) {
          response.status(404).json({ error: 'not_bound', message: '你的账号还没有和本校人员对应，请联系学校人事办理' })
          return
        }
        const rendered = await options.archiveImages.renderTeacherMaskedImage({
          schoolUid: school.schoolUid,
          personUid: bound.personUid,
          identityDigest: bound.identityDigest,
          pageUid: String(request.params.pageUid ?? ''),
          schoolName: school.name,
          personName: bound.personName,
        })
        response.set('Cache-Control', 'private, no-store')
        response.set('X-Content-Type-Options', 'nosniff')
        response.set('Content-Disposition', 'inline')
        response.type(rendered.contentType).send(rendered.buffer)
      } catch (err) {
        next(err)
      }
    })
  }

  router.use(handleError)
  return router
}

function createRateLimiter(now: () => number, maxKeys = 4096) {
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

export function createHrPublicRouter(
  db: PlatformDatabase,
  options: { now: () => number; identityKeys?: PersonKeys; licenseEnforcement?: boolean; archiveImages?: ArchiveImageService },
) {
  const router = express.Router()
  const selfService = createHrSelfService(db, { now: options.now, keys: options.identityKeys })
  const allow = createRateLimiter(options.now)
  const hasLicensing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get())
  const hasHrMod = (list: readonly string[]) => list.some(m => m === 'hr' || m === 'academic' || m === 'verify')
  const eligible = (schoolUid: string) => !options.licenseEnforcement || !hasLicensing() || hasHrMod(activeModules(db, schoolUid, options.now(), licenseGraceMs))
  const eligibleRead = (schoolUid: string) => eligible(schoolUid) || hasHrMod(expiredModules(db, schoolUid, options.now(), licenseGraceMs))

  const checkClientRate = (request: Request, response: Response) => {
    const forwarded = request.get('X-Forwarded-For')?.split(',')[0].trim()
    const client = forwarded || request.socket.remoteAddress || 'unknown'
    if (!allow('hr-pub:ip:' + client, 20, 60_000)) {
      response.status(429).json({ error: 'too_many_requests', message: '操作过于频繁，请稍后再试' })
      return false
    }
    return true
  }
  const checkSchoolRate = (schoolUid: string, response: Response) => {
    if (!allow('hr-pub:school:' + schoolUid, 240, 60_000)) {
      response.status(429).json({ error: 'too_many_requests', message: '本校当前访问过于频繁，请稍后再试' })
      return false
    }
    return true
  }

  // Per-person failure lockout to prevent brute-forcing 6-digit ID suffixes: 5 consecutive failures -> 15 min lock.
  const FAIL_WINDOW_MS = 15 * 60_000
  const FAIL_LOCK_MS = 15 * 60_000
  const FAIL_LIMIT = 5
  const personFailures = new Map<string, { stamps: number[]; lockedUntil: number }>()
  const lockKeyOf = (schoolUid: string, rawName: unknown) => {
    const clean = typeof rawName === 'string' ? rawName.trim() : ''
    return clean ? `${schoolUid}\0${clean}` : ''
  }
  const checkPersonLock = (schoolUid: string, rawName: unknown, response: Response): boolean => {
    const key = lockKeyOf(schoolUid, rawName)
    if (!key) return true
    const time = options.now()
    const entry = personFailures.get(key)
    if (entry && entry.lockedUntil > time) {
      response.status(429).json({ error: 'too_many_requests', message: '连续核验失败次数过多，请 15 分钟后再试' })
      return false
    }
    if (entry && entry.lockedUntil <= time && entry.stamps.every(s => time - s >= FAIL_WINDOW_MS)) {
      personFailures.delete(key)
    }
    return true
  }
  const recordPersonFailure = (schoolUid: string, rawName: unknown) => {
    const key = lockKeyOf(schoolUid, rawName)
    if (!key) return
    const time = options.now()
    if (personFailures.size >= 4096) {
      for (const [k, v] of personFailures) {
        if (v.lockedUntil <= time && v.stamps.every(s => time - s >= FAIL_WINDOW_MS)) personFailures.delete(k)
      }
      if (personFailures.size >= 4096) {
        const oldest = personFailures.keys().next().value
        if (oldest !== undefined) personFailures.delete(oldest)
      }
    }
    const existing = personFailures.get(key)
    const recent = (existing?.stamps ?? []).filter(s => time - s < FAIL_WINDOW_MS)
    recent.push(time)
    const lockedUntil = recent.length >= FAIL_LIMIT ? time + FAIL_LOCK_MS : 0
    personFailures.set(key, { stamps: recent, lockedUntil })
  }
  const clearPersonFailure = (schoolUid: string, rawName: unknown) => {
    const key = lockKeyOf(schoolUid, rawName)
    if (key) personFailures.delete(key)
  }
  const isVerifyFailure = (err: unknown) =>
    err instanceof Error && /姓名与身份证号码|请输入本人/.test(err.message)

  router.get('/school', (request, response) => {
    response.set('Cache-Control', 'no-store')
    const slug = typeof request.query.s === 'string' ? request.query.s : ''
    const school = selfService.schoolBySlug(slug)
    if (!school) { response.status(404).json({ error: 'school_not_found', message: '该校自助查询链接无效或已暂停' }); return }
    if (!eligibleRead(school.schoolUid)) { response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块未开通' }); return }
    response.json({ schoolName: school.schoolName })
  })

  router.post('/query', express.json({ limit: '16kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    if (!checkClientRate(request, response)) return
    const body = request.body as { slug?: unknown; name?: unknown; identity?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    const school = selfService.schoolBySlug(slug)
    if (!school || !eligibleRead(school.schoolUid)) {
      response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块未开通' })
      return
    }
    if (!checkSchoolRate(school.schoolUid, response)) return
    if (!checkPersonLock(school.schoolUid, body.name, response)) return
    try {
      const result = selfService.queryOwnProfile(slug, body.name, body.identity)
      clearPersonFailure(school.schoolUid, body.name)
      response.json(result)
    } catch (err) {
      if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
      throw err
    }
  })

  router.post('/requests', express.json({ limit: '64kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    if (!checkClientRate(request, response)) return
    const body = request.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    const school = selfService.schoolBySlug(slug)
    if (!school || !eligible(school.schoolUid)) {
      response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块授权已过期，暂不能提交修改' })
      return
    }
    if (!checkSchoolRate(school.schoolUid, response)) return
    if (!checkPersonLock(school.schoolUid, body.name, response)) return
    try {
      const created = selfService.submitRequest(slug, body.name, body.identity, {
        kind: body.kind,
        targetRecordUid: body.targetRecordUid,
        values: body.values,
        validFrom: body.validFrom,
        validTo: body.validTo,
      })
      clearPersonFailure(school.schoolUid, body.name)
      response.status(201).json({ request: created })
    } catch (err) {
      if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
      throw err
    }
  })

  router.post('/teaching', express.json({ limit: '64kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    if (!checkClientRate(request, response)) return
    const body = request.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    const school = selfService.schoolBySlug(slug)
    if (!school || !eligible(school.schoolUid)) {
      response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块授权已过期，暂不能提交任课信息' })
      return
    }
    if (!checkSchoolRate(school.schoolUid, response)) return
    if (!checkPersonLock(school.schoolUid, body.name, response)) return
    try {
      const result = selfService.submitTeaching(slug, body.name, body.identity, {
        termUid: body.termUid,
        items: body.items,
      })
      clearPersonFailure(school.schoolUid, body.name)
      response.status(201).json(result)
    } catch (err) {
      if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
      throw err
    }
  })

  // Teacher self-service payroll query: requires BOTH non-empty name and full 18-character identity number matching an active school member.
  router.post('/payroll', express.json({ limit: '16kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    if (!checkClientRate(request, response)) return
    const body = request.body as { slug?: unknown; name?: unknown; identity?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    const school = selfService.schoolBySlug(slug)
    if (!school || !eligibleRead(school.schoolUid)) {
      response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块未开通' })
      return
    }
    if (!checkSchoolRate(school.schoolUid, response)) return
    if (!checkPersonLock(school.schoolUid, body.name, response)) return
    if (!options.identityKeys) {
      response.status(503).json({ error: 'identity_keys_unavailable', message: '本实例未加载地区密钥，暂不支持工资查询' })
      return
    }
    let verified: ReturnType<typeof selfService.verifyTeacher>
    try {
      verified = selfService.verifyTeacher(slug, body.name, body.identity)
      clearPersonFailure(school.schoolUid, body.name)
    } catch (err) {
      if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
      throw err
    }
    const periods = hasPlatformMigration(db, 37)
      ? createPayrollLedger(db, { now: options.now, identityKeys: options.identityKeys }).ownPublishedPayroll(school.schoolUid, verified.identityDigest)
      : []
    const adjustments = hasPlatformMigration(db, 43)
      ? createPayrollAdjustments(db, { now: options.now, identityKeys: options.identityKeys }).ownPublishedAdjustments(school.schoolUid, verified.identityDigest)
      : []
    const bankCard = hasPlatformMigration(db, 50)
      ? createIcbcPayrollService(db, { now: options.now, identityKeys: options.identityKeys }).getSelfCard(school.schoolUid, verified)
      : null
    response.json({ schoolName: verified.schoolName, personName: verified.personName, periods, adjustments, bankCard })
  })

  // Teacher self-service ICBC debit card direct update (migration 050): verified via Name + full 18-digit ID,
  // server locks teacher name, validates card via Luhn/62/19-digit rules, saves immediately, and writes immutable log.
  router.post('/bank-card', express.json({ limit: '16kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    if (!checkClientRate(request, response)) return
    const body = request.body as { slug?: unknown; name?: unknown; identity?: unknown; cardNo?: unknown } | null
    if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
    const slug = typeof body.slug === 'string' ? body.slug : ''
    const school = selfService.schoolBySlug(slug)
    if (!school || !eligible(school.schoolUid)) {
      response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块授权已过期，暂不能更新银行卡' })
      return
    }
    if (!checkSchoolRate(school.schoolUid, response)) return
    if (!checkPersonLock(school.schoolUid, body.name, response)) return
    if (!options.identityKeys) {
      response.status(503).json({ error: 'identity_keys_unavailable', message: '本实例未加载地区密钥，暂不支持自助更新银行卡' })
      return
    }
    let verified: ReturnType<typeof selfService.verifyTeacher>
    try {
      verified = selfService.verifyTeacher(slug, body.name, body.identity)
      clearPersonFailure(school.schoolUid, body.name)
    } catch (err) {
      if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
      throw err
    }
    try {
      const updated = createIcbcPayrollService(db, { now: options.now, identityKeys: options.identityKeys })
        .updateSelfCard(school.schoolUid, verified, body.cardNo)
      response.json({
        schoolName: verified.schoolName,
        personName: verified.personName,
        bankCard: { cardNo: updated.cardNo, source: 'teacher_self', updatedAt: updated.updatedAt },
        warning: updated.warning,
        changed: updated.changed,
      })
    } catch (err) {
      if (err instanceof IcbcPayrollError) {
        response.status(err.code === 'conflict' ? 409 : 400).json({ error: err.code, message: err.message })
        return
      }
      throw err
    }
  })

  // Teacher self-service archive inspection pages list (spec §6.3): requires Name + full 18-digit ID.
  router.post('/archive-images', express.json({ limit: '16kb', inflate: false }), (request, response, next) => {
    try {
      response.set('Cache-Control', 'no-store')
      if (!checkClientRate(request, response)) return
      const body = request.body as { slug?: unknown; name?: unknown; identity?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      const slug = typeof body.slug === 'string' ? body.slug : ''
      const school = selfService.schoolBySlug(slug)
      if (!school || !eligibleRead(school.schoolUid)) {
        response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块未开通' })
        return
      }
      if (!checkSchoolRate(school.schoolUid, response)) return
      if (!checkPersonLock(school.schoolUid, body.name, response)) return
      if (!options.identityKeys) {
        response.status(503).json({ error: 'identity_keys_unavailable', message: '本实例未加载地区密钥，暂不支持查档' })
        return
      }
      let verified: ReturnType<typeof selfService.verifyTeacher>
      try {
        verified = selfService.verifyTeacher(slug, body.name, body.identity)
        clearPersonFailure(school.schoolUid, body.name)
      } catch (err) {
        if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
        throw err
      }
      if (!options.archiveImages || !options.archiveImages.platformEnabled) {
        response.json({ enabled: false, items: [] })
        return
      }
      const listed = options.archiveImages.listTeacherPages(school.schoolUid, {
        personUid: verified.personUid || null,
        identityDigest: verified.identityDigest,
      })
      response.json(listed)
    } catch (err) {
      next(err)
    }
  })

  // Teacher self-service in-memory whitelist pixel-masked JPEG stream (spec §6.3).
  router.post('/archive-images/:pageUid/image', express.json({ limit: '16kb', inflate: false }), async (request, response, next) => {
    try {
      response.set('Cache-Control', 'private, no-store')
      if (!checkClientRate(request, response)) return
      if (!options.archiveImages || !options.archiveImages.platformEnabled) {
        response.status(404).json({ error: 'archive_images_disabled', message: '平台未开启档案查验图功能' })
        return
      }
      const body = request.body as { slug?: unknown; name?: unknown; identity?: unknown } | null
      if (!body || typeof body !== 'object') { response.status(400).json({ error: 'invalid_body' }); return }
      const slug = typeof body.slug === 'string' ? body.slug : ''
      const school = selfService.schoolBySlug(slug)
      if (!school || !eligibleRead(school.schoolUid)) {
        response.status(403).json({ error: 'school_unavailable', message: '该学校自助服务未开启或模块未开通' })
        return
      }
      if (!checkSchoolRate(school.schoolUid, response)) return
      if (!checkPersonLock(school.schoolUid, body.name, response)) return
      if (!options.identityKeys) {
        response.status(503).json({ error: 'identity_keys_unavailable', message: '本实例未加载地区密钥，暂不支持查档' })
        return
      }
      let verified: ReturnType<typeof selfService.verifyTeacher>
      try {
        verified = selfService.verifyTeacher(slug, body.name, body.identity)
        clearPersonFailure(school.schoolUid, body.name)
      } catch (err) {
        if (isVerifyFailure(err)) recordPersonFailure(school.schoolUid, body.name)
        throw err
      }
      if (!allow(`hr-pub:archive-mask:${school.schoolUid}:${verified.personUid || verified.identityDigest}`, 12, 60_000)) {
        response.status(429).json({ error: 'too_many_requests', message: '查看查验图过于频繁，请稍后再试' })
        return
      }
      const rendered = await options.archiveImages.renderTeacherMaskedImage({
        schoolUid: school.schoolUid,
        personUid: verified.personUid || null,
        identityDigest: verified.identityDigest,
        pageUid: String(request.params.pageUid ?? ''),
        schoolName: verified.schoolName,
        personName: verified.personName,
      })
      response.set('Cache-Control', 'private, no-store')
      response.set('X-Content-Type-Options', 'nosniff')
      response.set('Content-Disposition', 'inline')
      response.type(rendered.contentType).send(rendered.buffer)
    } catch (err) {
      next(err)
    }
  })

  router.use(handleError)
  return router
}
