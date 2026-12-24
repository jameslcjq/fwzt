import { randomBytes, randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { definitions, type DatePrecision, type RecordKind } from '../../shared/profile-fields.js'
import { createAcademicTerms, currentActiveTerm } from './academic-terms.js'
import { createAssessments } from './assessments.js'
import { createCustomFields } from './custom-fields.js'
import { identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import { createProfileRecords, type Actor, type ProfileRecord } from './profile-records.js'
import { createCompletenessService } from './completeness.js'
import { createPayrollAdjustments } from './payroll-adjustments.js'
import { createIcbcPayrollService } from './icbc-payroll.js'
import { validateRecord } from './profile-rules.js'
import { getPublishedTeacherTimetable, isSmartTimetableEnabled } from '../timetable/service.js'

export const selfServiceEditableKinds = ['basic', 'education', 'title', 'credential', 'registration', 'experience'] as const
export type SelfServiceEditableKind = (typeof selfServiceEditableKinds)[number]

export interface SelfServiceLinkSettings {
  slug: string
  enabled: boolean
  updatedAt: string
}

export interface ChangeRequest {
  requestUid: string
  schoolUid: string
  personUid: string
  personName: string
  kind: SelfServiceEditableKind
  targetRecordUid: string | null
  baseRevision: number
  before: Record<string, string | number | null> | null
  after: Record<string, string | number | null>
  validFrom: string | null
  validTo: string | null
  datePrecision: DatePrecision
  status: 'pending' | 'approved' | 'rejected'
  submittedAt: string
  reviewedByAccountUid: string | null
  reviewedByName: string | null
  reviewedAt: string | null
  reviewNote: string | null
}

interface LinkRow {
  school_uid: string
  slug: string
  enabled: number
  updated_at: string
}

interface RequestRow {
  request_uid: string
  school_uid: string
  person_uid: string
  person_name: string
  kind: SelfServiceEditableKind
  target_record_uid: string | null
  base_revision: number
  before_json: string | null
  after_json: string
  valid_from: string | null
  valid_to: string | null
  date_precision: DatePrecision
  status: 'pending' | 'approved' | 'rejected'
  submitted_at: string
  reviewed_by_account_uid: string | null
  reviewed_by_name: string | null
  reviewed_at: string | null
  review_note: string | null
}

const decodeRequest = (row: RequestRow): ChangeRequest => ({
  requestUid: row.request_uid,
  schoolUid: row.school_uid,
  personUid: row.person_uid,
  personName: row.person_name,
  kind: row.kind,
  targetRecordUid: row.target_record_uid,
  baseRevision: row.base_revision,
  before: row.before_json === null ? null : JSON.parse(row.before_json) as Record<string, string | number | null>,
  after: JSON.parse(row.after_json) as Record<string, string | number | null>,
  validFrom: row.valid_from,
  validTo: row.valid_to,
  datePrecision: row.date_precision,
  status: row.status,
  submittedAt: row.submitted_at,
  reviewedByAccountUid: row.reviewed_by_account_uid,
  reviewedByName: row.reviewed_by_name,
  reviewedAt: row.reviewed_at,
  reviewNote: row.review_note,
})

function parseFlexibleDate(raw: unknown): { value: string | null; precision: DatePrecision } {
  if (raw === null || raw === undefined) return { value: null, precision: 'unknown' }
  const text = String(raw).trim()
  if (!text) return { value: null, precision: 'unknown' }
  const match = /^(\d{4})(?:\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?\s*月?)?$/.exec(text)
  if (!match) throw new Error('日期格式无效，请写成 2024-09-01、2024-09 或 2024')
  const [, year, month, day] = match
  if (day) return { value: `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, precision: 'day' }
  if (month) return { value: `${year}-${month.padStart(2, '0')}`, precision: 'month' }
  return { value: year, precision: 'year' }
}

function alignPeriod(rawFrom: unknown, rawTo: unknown): { validFrom: string | null; validTo: string | null; datePrecision: DatePrecision } {
  const from = parseFlexibleDate(rawFrom)
  const to = parseFlexibleDate(rawTo)
  if (!from.value && to.value) throw new Error('填写结束日期时必须同时填写开始日期')
  if (!from.value) return { validFrom: null, validTo: null, datePrecision: 'unknown' }
  if (!to.value || from.precision === to.precision) {
    return { validFrom: from.value, validTo: to.value, datePrecision: from.precision }
  }
  // Align mixed precision (e.g. 2018-09 and 2022-07-01) to day or month so validateRecord accepts the pair.
  const toDay = (val: string, prec: DatePrecision) => prec === 'year' ? `${val}-01-01` : prec === 'month' ? `${val}-01` : val
  return { validFrom: toDay(from.value, from.precision), validTo: toDay(to.value, to.precision), datePrecision: 'day' }
}

const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const identityAllowedKeys = new Set(['身份证号码', '证书号码', '证书号'])

export function createHrSelfService(db: PlatformDatabase, options: { now?: () => number; keys?: PersonKeys } = {}) {
  const now = options.now ?? Date.now
  const customFields = createCustomFields(db, now)
  const profileRecords = createProfileRecords(db, { keys: options.keys })

  const selectLink = db.prepare<[string], LinkRow>('SELECT * FROM hr_self_service_links WHERE school_uid = ?')
  const selectBySlug = db.prepare<[string], { school_uid: string; name: string; enabled: number }>(`
    SELECT l.school_uid, s.name, l.enabled
    FROM hr_self_service_links l
    JOIN org_schools s ON s.school_uid = l.school_uid
    WHERE l.slug = ? AND s.status = 'active'
  `)

  function getSettings(schoolUid: string): SelfServiceLinkSettings {
    const existing = selectLink.get(schoolUid)
    if (existing) {
      return { slug: existing.slug, enabled: existing.enabled === 1, updatedAt: existing.updated_at }
    }
    const slug = randomBytes(16).toString('hex')
    const updatedAt = new Date(now()).toISOString()
    db.prepare('INSERT INTO hr_self_service_links (school_uid, slug, enabled, updated_at) VALUES (?, ?, 1, ?) ON CONFLICT(school_uid) DO NOTHING')
      .run(schoolUid, slug, updatedAt)
    const saved = selectLink.get(schoolUid)!
    return { slug: saved.slug, enabled: saved.enabled === 1, updatedAt: saved.updated_at }
  }

  function updateSettings(schoolUid: string, input: { enabled?: boolean; resetSlug?: boolean }): SelfServiceLinkSettings {
    const current = getSettings(schoolUid)
    const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : current.enabled
    const nextSlug = input.resetSlug === true ? randomBytes(16).toString('hex') : current.slug
    const updatedAt = new Date(now()).toISOString()
    db.prepare('UPDATE hr_self_service_links SET slug = ?, enabled = ?, updated_at = ? WHERE school_uid = ?')
      .run(nextSlug, nextEnabled ? 1 : 0, updatedAt, schoolUid)
    return { slug: nextSlug, enabled: nextEnabled, updatedAt }
  }

  function schoolBySlug(slug: string): { schoolUid: string; schoolName: string } | null {
    const clean = typeof slug === 'string' ? slug.trim() : ''
    if (clean.length < 16) return null
    const row = selectBySlug.get(clean)
    if (!row || row.enabled !== 1) return null
    return { schoolUid: row.school_uid, schoolName: row.name }
  }

  const maskIdentity = (full: string) =>
    full.length === 18 ? `${full.slice(0, 6)}********${full.slice(14)}` : '********'

  const maskValuesIdentity = (values: Record<string, string | number | null> | null) => {
    if (!values || typeof values.身份证号码 !== 'string' || !values.身份证号码) return values
    return { ...values, 身份证号码: maskIdentity(values.身份证号码) }
  }

  function verifyTeacher(slug: string, rawName: unknown, rawIdentity: unknown) {
    const school = schoolBySlug(slug)
    if (!school) throw new Error('该校自助查询链接无效或已暂停')
    if (!options.keys) throw new Error('本实例未加载地区密钥，暂不支持身份证核验')
    const inputName = typeof rawName === 'string' ? rawName.trim() : ''
    if (!inputName) throw new Error('请输入本人姓名')
    const normalizedFull = normalizeIdentityNumber(rawIdentity)
    if (!normalizedFull.ok) throw new Error('请输入本人完整 18 位身份证号码')
    const digest = identityNumberDigest(normalizedFull.value, options.keys.digestKey)
    const person = db.prepare<[string, string], { person_uid: string; name: string; identity_digest: string }>(`
      SELECT p.person_uid, p.name, p.identity_digest
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      WHERE p.identity_digest = ?
    `).get(school.schoolUid, digest)
    if (person) {
      if (person.name !== inputName) {
        throw new Error('姓名与身份证号码不匹配，请核对后重试')
      }
      return {
        schoolUid: school.schoolUid,
        schoolName: school.schoolName,
        personUid: person.person_uid,
        personName: person.name,
        identity: normalizedFull.value,
        maskedIdentity: maskIdentity(normalizedFull.value),
        identityDigest: person.identity_digest,
        payrollOnly: false,
      }
    }

    // Departed staff (valid_until IS NOT NULL) remain blocked from the former school's self-service page.
    const departed = db.prepare<[string, string], { found: number }>(`
      SELECT 1 AS found
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NOT NULL
      WHERE p.identity_digest = ?
      LIMIT 1
    `).get(school.schoolUid, digest)
    if (departed) {
      throw new Error('姓名与身份证号码不匹配，请核对后重试')
    }

    // Fallback: if HR has not initialized this person yet, allow read-only payroll/adjustment lookup when both
    // name and full 18-digit ID digest match a PUBLISHED payroll or salary adjustment row of this school.
    let publishedName: string | null = null
    if (hasPlatformMigration(db, 43)) {
      const adjRow = db.prepare<[string, string, string], { person_name: string }>(`
        SELECT r.person_name
        FROM fin_payroll_adjustment_rows r
        JOIN fin_payroll_adjustment_batches b ON b.batch_uid = r.batch_uid
        WHERE r.school_uid = ? AND r.identity_hmac = ? AND r.person_name = ? AND b.status = 'published'
        LIMIT 1
      `).get(school.schoolUid, digest, inputName)
      if (adjRow) publishedName = adjRow.person_name
    }
    if (!publishedName && hasPlatformMigration(db, 37)) {
      const payRow = db.prepare<[string, string, string], { person_name: string }>(`
        SELECT r.person_name
        FROM fin_payroll_rows r
        JOIN fin_payroll_periods p ON p.period_uid = r.period_uid
        WHERE r.school_uid = ? AND r.identity_hmac = ? AND r.person_name = ? AND p.status = 'published'
        LIMIT 1
      `).get(school.schoolUid, digest, inputName)
      if (payRow) publishedName = payRow.person_name
    }
    if (!publishedName && hasPlatformMigration(db, 48)) {
      const archRow = db.prepare<[string, string, string], { person_name: string }>(`
        SELECT r.person_name
        FROM hr_archive_page_rows r
        JOIN hr_archive_pages p ON p.page_uid = r.page_uid
        WHERE r.school_uid = ? AND r.identity_hmac = ? AND r.person_name = ?
          AND r.status = 'active' AND p.status = 'active'
          AND (p.page_kind = 'personal' OR (p.page_kind = 'collective' AND p.reviewed = 1 AND p.mask_layout_json IS NOT NULL))
        LIMIT 1
      `).get(school.schoolUid, digest, inputName)
      if (archRow) publishedName = archRow.person_name
    }
    if (!publishedName && hasPlatformMigration(db, 50)) {
      const cardRow = db.prepare<[string, string, string], { teacher_name: string }>(`
        SELECT teacher_name
        FROM fin_teacher_bank_cards
        WHERE school_uid = ? AND identity_hmac = ? AND teacher_name = ?
        LIMIT 1
      `).get(school.schoolUid, digest, inputName)
      if (cardRow) publishedName = cardRow.teacher_name
    }
    if (!publishedName) {
      throw new Error('姓名与身份证号码不匹配，请核对后重试')
    }
    return {
      schoolUid: school.schoolUid,
      schoolName: school.schoolName,
      personUid: '',
      personName: publishedName,
      identity: normalizedFull.value,
      maskedIdentity: maskIdentity(normalizedFull.value),
      identityDigest: digest,
      payrollOnly: true,
    }
  }

  function queryOwnProfile(slug: string, rawName: unknown, rawIdentity: unknown) {
    const verified = verifyTeacher(slug, rawName, rawIdentity)
    const publishedAdjustmentCount = hasPlatformMigration(db, 43)
      ? createPayrollAdjustments(db, { now, identityKeys: options.keys }).countPublishedAdjustments(verified.schoolUid, verified.identityDigest)
      : 0
    const bankCard = hasPlatformMigration(db, 50)
      ? createIcbcPayrollService(db, { now, identityKeys: options.keys }).getSelfCard(verified.schoolUid, verified)
      : null
    if (verified.payrollOnly) {
      return {
        schoolName: verified.schoolName,
        personUid: '',
        name: verified.personName,
        identity: verified.maskedIdentity,
        payrollOnly: true,
        records: [],
        requests: [],
        assessments: [],
        activeTerm: null,
        terms: [],
        customFields: [],
        smartTimetableEnabled: false,
        myTimetable: null,
        missingItems: [],
        completenessSummary: {
          applicableCount: 0,
          missingCount: 0,
          selfEditableMissingCount: 0,
        },
        publishedAdjustmentCount,
        bankCard,
      }
    }
    const records = (profileRecords.list(verified.schoolUid, verified.personUid) ?? [])
      .filter(r => r.status !== 'voided')
    const requests = db.prepare<[string, string], RequestRow>(
      'SELECT * FROM hr_change_requests WHERE school_uid = ? AND person_uid = ? ORDER BY submitted_at DESC, request_uid DESC',
    ).all(verified.schoolUid, verified.personUid).map(decodeRequest)
    const activeCustomFields = customFields.list().filter(f => f.active).map(({ kind, name, type, options: choices, sortOrder, notes }) => ({
      kind, name, type, options: choices, sortOrder, notes,
    }))
    const assessments = hasPlatformMigration(db, 16)
      ? createAssessments(db, now).byPerson(verified.schoolUid, verified.personUid)
      : []
    const activeTerm = hasPlatformMigration(db, 20)
      ? currentActiveTerm(db, verified.schoolUid, now())
      : null
    const terms = hasPlatformMigration(db, 20)
      ? createAcademicTerms(db, now).list(verified.schoolUid).filter(t => t.active)
      : []
    const smartTimetableEnabled = activeTerm
      ? isSmartTimetableEnabled(db, verified.schoolUid, activeTerm.termUid)
      : false
    const myTimetable = activeTerm
      ? getPublishedTeacherTimetable(db, verified.schoolUid, verified.personUid, activeTerm.termUid, now)
      : null
    const pendingKinds = new Set(requests.filter(r => r.status === 'pending').map(r => r.kind))
    const completenessEval = createCompletenessService(db, { now }).evaluateForSelfService(
      verified.schoolUid,
      records,
      pendingKinds,
    )
    const maskedRecords = records.map(r =>
      r.kind === 'basic' ? { ...r, values: maskValuesIdentity(r.values) ?? r.values } : r,
    )
    const maskedRequests = requests.map(req =>
      req.kind === 'basic'
        ? { ...req, before: maskValuesIdentity(req.before), after: maskValuesIdentity(req.after) ?? req.after }
        : req,
    )
    return {
      schoolName: verified.schoolName,
      personUid: verified.personUid,
      name: verified.personName,
      identity: verified.maskedIdentity,
      payrollOnly: false,
      records: maskedRecords,
      requests: maskedRequests,
      assessments,
      activeTerm,
      terms,
      customFields: activeCustomFields,
      smartTimetableEnabled,
      myTimetable,
      missingItems: completenessEval.missingItems,
      completenessSummary: {
        applicableCount: completenessEval.applicableCount,
        missingCount: completenessEval.missingCount,
        selfEditableMissingCount: completenessEval.selfEditableMissingCount,
      },
      publishedAdjustmentCount,
      bankCard,
    }
  }

  function submitRequest(
    slug: string,
    rawName: unknown,
    rawIdentity: unknown,
    input: {
      kind?: unknown
      targetRecordUid?: unknown
      values?: unknown
      validFrom?: unknown
      validTo?: unknown
    },
  ): ChangeRequest {
    const verified = verifyTeacher(slug, rawName, rawIdentity)
    if (verified.payrollOnly) {
      throw new Error('您的人事档案尚未由学校人事建档，当前仅支持查询已发布的工资与变动明细')
    }
    const kind = typeof input.kind === 'string' ? input.kind : ''
    if (!selfServiceEditableKinds.includes(kind as SelfServiceEditableKind)) {
      throw new Error('该类别由学校人事或教务统一核定，不支持自助修改')
    }
    const typedKind = kind as SelfServiceEditableKind
    if (!input.values || typeof input.values !== 'object' || Array.isArray(input.values)) {
      throw new Error('请填写修改内容')
    }
    const rawValues = { ...(input.values as Record<string, unknown>) }
    const allRecords = (profileRecords.list(verified.schoolUid, verified.personUid) ?? []).filter(r => r.status !== 'voided')

    let existing: ProfileRecord | null = null
    if (typedKind === 'basic') {
      existing = allRecords.find(r => r.kind === 'basic') ?? null
      if (rawValues.姓名 !== undefined && String(rawValues.姓名).trim() !== '' && String(rawValues.姓名).trim() !== verified.personName) {
        throw new Error('姓名不可自助修改，如需更正请联系学校人事')
      }
      if (rawValues.身份证号码 !== undefined) {
        const submittedId = String(rawValues.身份证号码).trim()
        if (submittedId !== '' && submittedId !== verified.identity && submittedId !== verified.maskedIdentity) {
          throw new Error('身份证号码不可自助修改，如需更正请联系学校人事')
        }
      }
    } else if (typeof input.targetRecordUid === 'string' && input.targetRecordUid.trim() !== '') {
      const targetUid = input.targetRecordUid.trim()
      existing = allRecords.find(r => r.recordUid === targetUid && r.kind === typedKind) ?? null
      if (!existing) throw new Error('要修改的原档案记录不存在或已作废')
    }

    // Prepare merged/defaulted values so teachers don't have to fill internal HR management fields.
    const mergedValues: Record<string, string | number | null> = existing ? { ...existing.values } : {}
    const allowedFields = new Set([
      ...definitions[typedKind as RecordKind].fields,
      ...customFields.rulesFor(typedKind).map(f => f.name),
    ])
    for (const [k, v] of Object.entries(rawValues)) {
      if (!allowedFields.has(k)) continue
      if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) {
        delete mergedValues[k]
      } else {
        mergedValues[k] = typeof v === 'string' ? v.trim() : (v as number)
      }
    }

    if (typedKind === 'basic') {
      mergedValues.姓名 = verified.personName
      mergedValues.身份证号码 = verified.identity
      if (existing?.values.财政单位编码 && !mergedValues.财政单位编码) mergedValues.财政单位编码 = existing.values.财政单位编码
      if (existing?.values.单位名称 && !mergedValues.单位名称) mergedValues.单位名称 = existing.values.单位名称
    }
    if (typedKind === 'education') {
      if (!mergedValues.取得状态) mergedValues.取得状态 = '已取得'
      mergedValues.核实状态 = '待核实'
    } else if (typedKind === 'credential') {
      if (!mergedValues.证书状态) mergedValues.证书状态 = '有效'
      mergedValues.核实状态 = '待核实'
    } else if (typedKind === 'experience') {
      mergedValues.核实状态 = '待核实'
    } else if (typedKind === 'title' || typedKind === 'registration') {
      if (!mergedValues.依据) mergedValues.依据 = '教师本人自助提交'
    }

    let validFrom: string | null = existing?.validFrom ?? null
    let validTo: string | null = existing?.validTo ?? null
    let datePrecision: DatePrecision = existing?.datePrecision ?? 'unknown'
    if (typedKind === 'experience' || typedKind === 'registration') {
      const aligned = alignPeriod(
        input.validFrom !== undefined ? input.validFrom : existing?.validFrom,
        input.validTo !== undefined ? input.validTo : existing?.validTo,
      )
      if (typedKind === 'experience' && !aligned.validFrom) throw new Error('请填写工作履历的开始日期')
      if (typedKind === 'registration' && !aligned.validFrom) throw new Error('请填写资格注册的生效日期')
      validFrom = aligned.validFrom
      validTo = aligned.validTo
      datePrecision = aligned.datePrecision
    }

    const validationStatus = typedKind === 'registration' && datePrecision !== 'day' ? 'draft' : 'confirmed'
    const validated = validateRecord(
      {
        kind: typedKind,
        values: mergedValues,
        attachments: [],
        status: validationStatus,
        datePrecision,
        validFrom,
        validTo,
        basis: '教师本人自助提交',
      },
      customFields.rulesFor(typedKind),
    )

    for (const [key, value] of Object.entries(validated.values)) {
      const allowed = (typedKind === 'basic' && key === '身份证号码')
        || (typedKind === 'credential' && key === '证书号码')
        || (typedKind === 'education' && key === '证书号')
      if (!allowed && typeof value === 'string' && suspectedIdentity.test(value)) {
        throw new Error(key + '中不能包含疑似身份证号码')
      }
    }

    if (typedKind === 'registration') {
      const hasCredential = allRecords.some(r => r.kind === 'credential' && r.recordUid === validated.values.资格记录号)
      if (!hasCredential) throw new Error('请选择本人有效的教师资格证')
    }

    if (existing) {
      const ignoreKeys = new Set(['核实状态', '依据'])
      const allKeys = new Set([...Object.keys(existing.values), ...Object.keys(validated.values)])
      const valuesChanged = [...allKeys].some(k => !ignoreKeys.has(k) && String(existing.values[k] ?? '') !== String(validated.values[k] ?? ''))
      const datesChanged = (existing.validFrom ?? null) !== (validated.validFrom ?? null) || (existing.validTo ?? null) !== (validated.validTo ?? null)
      if (!valuesChanged && !datesChanged) {
        throw new Error('未检测到任何修改内容')
      }
    }

    const submittedAt = new Date(now()).toISOString()
    const targetRecordUid = existing?.recordUid ?? null
    const baseRevision = existing?.revision ?? 0
    const beforeJson = existing ? JSON.stringify(existing.values) : null
    const afterJson = JSON.stringify(validated.values)

    return db.transaction(() => {
      // If there's already a pending request for this exact targetRecordUid (or basic info), update it in place.
      const existingPending = targetRecordUid
        ? db.prepare<[string, string, string], RequestRow>(
          "SELECT * FROM hr_change_requests WHERE school_uid = ? AND person_uid = ? AND target_record_uid = ? AND status = 'pending'",
        ).get(verified.schoolUid, verified.personUid, targetRecordUid)
        : typedKind === 'basic'
          ? db.prepare<[string, string], RequestRow>(
            "SELECT * FROM hr_change_requests WHERE school_uid = ? AND person_uid = ? AND kind = 'basic' AND status = 'pending'",
          ).get(verified.schoolUid, verified.personUid)
          : undefined

      if (existingPending) {
        db.prepare(`
          UPDATE hr_change_requests
          SET base_revision = ?, before_json = ?, after_json = ?, valid_from = ?, valid_to = ?, date_precision = ?, submitted_at = ?
          WHERE request_uid = ?
        `).run(baseRevision, beforeJson, afterJson, validated.validFrom, validated.validTo, validated.datePrecision, submittedAt, existingPending.request_uid)
        const updated = db.prepare<[string], RequestRow>('SELECT * FROM hr_change_requests WHERE request_uid = ?').get(existingPending.request_uid)!
        return decodeRequest(updated)
      }

      const requestUid = randomUUID()
      db.prepare(`
        INSERT INTO hr_change_requests (
          request_uid, school_uid, person_uid, person_name, kind, target_record_uid, base_revision,
          before_json, after_json, valid_from, valid_to, date_precision, status, submitted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        requestUid,
        verified.schoolUid,
        verified.personUid,
        verified.personName,
        typedKind,
        targetRecordUid,
        baseRevision,
        beforeJson,
        afterJson,
        validated.validFrom,
        validated.validTo,
        validated.datePrecision,
        submittedAt,
      )
      const created = db.prepare<[string], RequestRow>('SELECT * FROM hr_change_requests WHERE request_uid = ?').get(requestUid)!
      return decodeRequest(created)
    }).immediate()
  }

  function listRequests(schoolUid: string, status?: 'pending' | 'approved' | 'rejected'): ChangeRequest[] {
    if (status) {
      return db.prepare<[string, string], RequestRow>(
        'SELECT * FROM hr_change_requests WHERE school_uid = ? AND status = ? ORDER BY submitted_at DESC, request_uid DESC',
      ).all(schoolUid, status).map(decodeRequest)
    }
    return db.prepare<[string], RequestRow>(
      'SELECT * FROM hr_change_requests WHERE school_uid = ? ORDER BY CASE status WHEN \'pending\' THEN 0 ELSE 1 END, submitted_at DESC, request_uid DESC',
    ).all(schoolUid).map(decodeRequest)
  }

  function approveRequest(schoolUid: string, requestUid: string, actor: Actor, note?: string): { request: ChangeRequest; record: ProfileRecord } {
    return db.transaction(() => {
      const row = db.prepare<[string, string], RequestRow>(
        'SELECT * FROM hr_change_requests WHERE request_uid = ? AND school_uid = ?',
      ).get(requestUid, schoolUid)
      if (!row) throw new Error('修改申请不存在')
      if (row.status !== 'pending') throw new Error('该申请已处理，不能重复确认')

      const allRecordsWithVoided = profileRecords.list(schoolUid, row.person_uid) ?? []
      const allRecords = allRecordsWithVoided.filter(r => r.status !== 'voided')
      let target: ProfileRecord | null = null
      if (row.kind === 'basic') {
        target = allRecords.find(r => r.kind === 'basic') ?? null
      } else if (row.target_record_uid) {
        const rawTarget = allRecordsWithVoided.find(r => r.recordUid === row.target_record_uid && r.kind === row.kind)
        if (rawTarget && rawTarget.status === 'voided') {
          throw new Error('该申请对应的原档案记录已被作废，请驳回后由教师重新核对提交')
        }
        target = rawTarget ?? null
        if (!target) {
          throw new Error('该申请对应的原档案记录已不存在，请驳回后由教师重新核对提交')
        }
      }

      const proposedAfter = JSON.parse(row.after_json) as Record<string, string | number | null>
      const proposedBefore = row.before_json ? JSON.parse(row.before_json) as Record<string, string | number | null> : null
      let finalValues: Record<string, string | number | null> = { ...proposedAfter }

      if (target && proposedBefore) {
        // Merge the teacher's diff onto the latest target values so concurrent HR edits on other fields are preserved.
        finalValues = { ...target.values }
        for (const key of new Set([...Object.keys(proposedBefore), ...Object.keys(proposedAfter)])) {
          if (String(proposedBefore[key] ?? '') !== String(proposedAfter[key] ?? '')) {
            if (proposedAfter[key] === undefined || proposedAfter[key] === null || proposedAfter[key] === '') {
              delete finalValues[key]
            } else {
              finalValues[key] = proposedAfter[key]
            }
          }
        }
      }

      if (definitions[row.kind].fields.includes('核实状态')) {
        finalValues.核实状态 = '已核实'
      }

      // Preserve HR's newer validFrom/validTo/datePrecision if target was concurrently modified and the request carries no dates.
      const keepTargetDates = Boolean(
        target
        && target.revision !== row.base_revision
        && row.valid_from === null
        && row.valid_to === null
        && (target.validFrom !== null || target.validTo !== null),
      )
      const finalDatePrecision = keepTargetDates ? target!.datePrecision : row.date_precision
      const finalValidFrom = keepTargetDates ? target!.validFrom : row.valid_from
      const finalValidTo = keepTargetDates ? target!.validTo : row.valid_to

      const writeStatus = row.kind === 'registration' && finalDatePrecision !== 'day' ? 'draft' : 'confirmed'
      const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null
      if (cleanNote && suspectedIdentity.test(cleanNote)) throw new Error('审核备注中不能包含疑似身份证号码')

      const basis = cleanNote ? `教师本人自助提交，人事确认采纳（${cleanNote}）` : '教师本人自助提交，人事确认采纳'
      const saved = profileRecords.write(
        schoolUid,
        actor,
        {
          kind: row.kind,
          personUid: row.person_uid,
          recordUid: target?.recordUid,
          baseRevision: target?.revision ?? 0,
          values: finalValues,
          status: writeStatus,
          datePrecision: finalDatePrecision,
          validFrom: finalValidFrom,
          validTo: finalValidTo,
          basis,
        },
        'self-approve-' + row.request_uid,
        now(),
      )

      const reviewedAt = new Date(now()).toISOString()
      db.prepare(`
        UPDATE hr_change_requests
        SET status = 'approved', reviewed_by_account_uid = ?, reviewed_by_name = ?, reviewed_at = ?, review_note = ?
        WHERE request_uid = ?
      `).run(actor.accountUid, actor.name, reviewedAt, cleanNote, row.request_uid)

      const updated = db.prepare<[string], RequestRow>('SELECT * FROM hr_change_requests WHERE request_uid = ?').get(row.request_uid)!
      return { request: decodeRequest(updated), record: saved }
    }).immediate()
  }

  function approveAllPending(schoolUid: string, actor: Actor): { approvedCount: number; failedCount: number; failures: { requestUid: string; personName: string; message: string }[] } {
    const pending = db.prepare<[string], RequestRow>(
      "SELECT * FROM hr_change_requests WHERE school_uid = ? AND status = 'pending' ORDER BY submitted_at ASC, request_uid ASC",
    ).all(schoolUid)
    let approvedCount = 0
    const failures: { requestUid: string; personName: string; message: string }[] = []
    for (const row of pending) {
      try {
        approveRequest(schoolUid, row.request_uid, actor)
        approvedCount += 1
      } catch (err) {
        failures.push({
          requestUid: row.request_uid,
          personName: row.person_name,
          message: err instanceof Error ? err.message : '采纳失败',
        })
      }
    }
    return { approvedCount, failedCount: failures.length, failures }
  }

  function rejectRequest(schoolUid: string, requestUid: string, actor: Actor, note?: string): ChangeRequest {
    const row = db.prepare<[string, string], RequestRow>(
      'SELECT * FROM hr_change_requests WHERE request_uid = ? AND school_uid = ?',
    ).get(requestUid, schoolUid)
    if (!row) throw new Error('修改申请不存在')
    if (row.status !== 'pending') throw new Error('该申请已处理')
    const cleanNote = typeof note === 'string' && note.trim() ? note.trim() : null
    if (cleanNote && suspectedIdentity.test(cleanNote)) throw new Error('驳回原因中不能包含疑似身份证号码')
    const reviewedAt = new Date(now()).toISOString()
    db.prepare(`
      UPDATE hr_change_requests
      SET status = 'rejected', reviewed_by_account_uid = ?, reviewed_by_name = ?, reviewed_at = ?, review_note = ?
      WHERE request_uid = ?
    `).run(actor.accountUid, actor.name, reviewedAt, cleanNote, row.request_uid)
    const updated = db.prepare<[string], RequestRow>('SELECT * FROM hr_change_requests WHERE request_uid = ?').get(row.request_uid)!
    return decodeRequest(updated)
  }

  interface TeachingItemInput {
    recordUid?: unknown
    年级?: unknown
    班级?: unknown
    学科?: unknown
    周课时?: unknown
    是否班主任?: unknown
  }

  function normalizeTeachingItems(rawItems: unknown, allowEmpty: boolean) {
    if (!Array.isArray(rawItems)) throw new Error('请填写任课明细列表')
    if (!allowEmpty && rawItems.length === 0) throw new Error('请至少添加一条任课记录')
    if (rawItems.length > 40) throw new Error('单学期任课记录不能超过 40 条')
    const seen = new Set<string>()
    return rawItems.map((raw, idx) => {
      if (!raw || typeof raw !== 'object') throw new Error(`第 ${idx + 1} 条任课记录格式无效`)
      const item = raw as TeachingItemInput
      const grade = typeof item.年级 === 'string' ? item.年级.trim() : ''
      const rawClass = typeof item.班级 === 'string' ? item.班级.trim() : ''
      const subject = typeof item.学科 === 'string' ? item.学科.trim() : ''
      const hours = Number(item.周课时)
      const head = item.是否班主任 === '是' ? '是' : '否'
      if (!grade) throw new Error(`第 ${idx + 1} 条任课请选择或填写年级`)
      if (!rawClass) throw new Error(`第 ${idx + 1} 条任课请选择或填写班级`)
      if (!subject) throw new Error(`第 ${idx + 1} 条任课请选择或填写学科`)
      if (!Number.isFinite(hours) || hours <= 0 || hours > 60) throw new Error(`第 ${idx + 1} 条任课的周课时须为 1～60 之间的数字`)
      if (suspectedIdentity.test(grade) || suspectedIdentity.test(rawClass) || suspectedIdentity.test(subject)) {
        throw new Error(`第 ${idx + 1} 条任课中不能包含疑似身份证号码`)
      }
      // Normalize class so e.g. '1' becomes '1班' unless it already ends with '班' or '组' or '年级'
      const cls = /[班组级]$/.test(rawClass) ? rawClass : `${rawClass}班`
      const key = `${grade}||${cls}||${subject}`
      if (seen.has(key)) throw new Error(`第 ${idx + 1} 条任课重复：${grade}${cls} ${subject}`)
      seen.add(key)
      const recordUid = typeof item.recordUid === 'string' && item.recordUid.trim() ? item.recordUid.trim() : undefined
      return { recordUid, 年级: grade, 班级: cls, 学科: subject, 周课时: hours, 是否班主任: head }
    })
  }

  // Teacher submits their current-term multi-class teaching records directly into hr_records (auto-saved without queue).
  // Once submitted for the active term, further self-service edits for that term are locked; corrections are done by HR.
  function submitTeaching(
    slug: string,
    rawName: unknown,
    rawIdentity: unknown,
    input: { termUid?: unknown; items?: unknown },
  ) {
    const verified = verifyTeacher(slug, rawName, rawIdentity)
    if (verified.payrollOnly) {
      throw new Error('您的人事档案尚未由学校人事建档，当前仅支持查询已发布的工资与变动明细')
    }
    const activeTerm = currentActiveTerm(db, verified.schoolUid, now())
    if (!activeTerm) throw new Error('本校尚未启用当前教务学期')
    const termService = createAcademicTerms(db, now)
    const requestedTermUid = typeof input.termUid === 'string' && input.termUid.trim() ? input.termUid.trim() : activeTerm.termUid
    const term = termService.usable(verified.schoolUid, requestedTermUid)
    if (!term || term.termUid !== activeTerm.termUid) {
      throw new Error('仅支持填报当前学期（' + activeTerm.termName + '）的任课情况')
    }
    if (isSmartTimetableEnabled(db, verified.schoolUid, term.termUid)) {
      throw new Error('本校本学期已启用智能排课，任课情况由智能排课自动生成，无需自助填报')
    }

    const items = normalizeTeachingItems(input.items, false)
    const existingRecords = (profileRecords.list(verified.schoolUid, verified.personUid) ?? [])
      .filter(r => r.kind === 'teaching' && r.status !== 'voided' && r.values.学期编号 === term.termUid)
    if (existingRecords.length > 0) {
      throw new Error('您本学期（' + term.termName + '）的任课信息已入库锁定；如核对发现有误，请联系学校人事修改')
    }

    const hasDates = Boolean(term.startDate && term.endDate)
    return db.transaction(() => {
      const saved: ProfileRecord[] = []
      for (const item of items) {
        const rec = profileRecords.write(
          verified.schoolUid,
          { accountUid: null, name: verified.personName + '（教师自助填报）' },
          {
            kind: 'teaching',
            personUid: verified.personUid,
            baseRevision: 0,
            values: {
              学期编号: term.termUid,
              任教学校: verified.schoolName,
              年级: item.年级,
              班级: item.班级,
              学科: item.学科,
              周课时: item.周课时,
              是否班主任: item.是否班主任,
              核实状态: '已核实',
            },
            status: hasDates ? 'confirmed' : 'draft',
            datePrecision: hasDates ? 'day' : 'unknown',
            validFrom: hasDates ? term.startDate : null,
            validTo: hasDates ? term.endDate : null,
            basis: '教师本人自助填报本学期任课（直接入库）',
          },
          null,
          now(),
        )
        saved.push(rec)
      }
      return { term, savedCount: saved.length, records: saved }
    }).immediate()
  }

  // HR / Academic / Admin manages a teacher's multi-class teaching records for a term in the backend (add/edit/delete/unlock).
  function savePersonTeaching(
    schoolUid: string,
    personUid: string,
    actor: Actor,
    input: { termUid?: unknown; items?: unknown },
  ) {
    const school = db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
    if (!school) throw new Error('学校不存在')
    const activeTerm = currentActiveTerm(db, schoolUid, now())
    const termService = createAcademicTerms(db, now)
    const targetTermUid = typeof input.termUid === 'string' && input.termUid.trim()
      ? input.termUid.trim()
      : activeTerm?.termUid ?? ''
    const term = termService.usable(schoolUid, targetTermUid)
    if (!term) throw new Error('请选择有效的教务学期')
    if (isSmartTimetableEnabled(db, schoolUid, term.termUid)) {
      throw new Error('本校本学期已启用智能排课，任课情况由智能排课自动生成；请前往“智能排课”修改，或停用智能排课后再手工维护')
    }

    const items = normalizeTeachingItems(input.items, true)
    const hasDates = Boolean(term.startDate && term.endDate)

    return db.transaction(() => {
      const existing = (profileRecords.list(schoolUid, personUid) ?? [])
        .filter(r => r.kind === 'teaching' && r.status !== 'voided' && r.values.学期编号 === term.termUid)
      const keptUids = new Set(items.map(i => i.recordUid).filter((u): u is string => Boolean(u)))

      // Void any existing teaching record of that term that HR removed
      for (const old of existing) {
        if (!keptUids.has(old.recordUid)) {
          profileRecords.write(
            schoolUid,
            actor,
            {
              kind: 'teaching',
              personUid,
              recordUid: old.recordUid,
              baseRevision: old.revision,
              values: old.values,
              status: 'voided',
              datePrecision: old.datePrecision,
              validFrom: old.validFrom,
              validTo: old.validTo,
              basis: '人事修改/删除本学期任课记录',
            },
            null,
            now(),
          )
        }
      }

      const saved: ProfileRecord[] = []
      for (const item of items) {
        const old = item.recordUid ? existing.find(r => r.recordUid === item.recordUid) : undefined
        const nextValues = {
          学期编号: term.termUid,
          任教学校: school.name,
          年级: item.年级,
          班级: item.班级,
          学科: item.学科,
          周课时: item.周课时,
          是否班主任: item.是否班主任,
          核实状态: '已核实',
        }
        if (
          old &&
          old.values.年级 === nextValues.年级 &&
          old.values.班级 === nextValues.班级 &&
          old.values.学科 === nextValues.学科 &&
          Number(old.values.周课时) === nextValues.周课时 &&
          old.values.是否班主任 === nextValues.是否班主任
        ) {
          saved.push(old)
          continue
        }
        const rec = profileRecords.write(
          schoolUid,
          actor,
          {
            kind: 'teaching',
            personUid,
            recordUid: old?.recordUid,
            baseRevision: old?.revision ?? 0,
            values: nextValues,
            status: hasDates ? 'confirmed' : 'draft',
            datePrecision: hasDates ? 'day' : 'unknown',
            validFrom: hasDates ? term.startDate : null,
            validTo: hasDates ? term.endDate : null,
            basis: old ? '人事修改本学期任课安排' : '人事新增本学期任课安排',
          },
          null,
          now(),
        )
        saved.push(rec)
      }
      return { term, savedCount: saved.length, records: saved }
    }).immediate()
  }

  const pinyinCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true })

  function listSchoolTeaching(schoolUid: string, requestedTermUid?: string) {
    const activeTerm = currentActiveTerm(db, schoolUid, now())
    const allTerms = createAcademicTerms(db, now).list(schoolUid).filter(t => t.active)
    const targetTermUid = requestedTermUid && allTerms.some(t => t.termUid === requestedTermUid)
      ? requestedTermUid
      : activeTerm?.termUid ?? allTerms[0]?.termUid ?? ''
    const currentTerm = allTerms.find(t => t.termUid === targetTermUid) ?? activeTerm ?? null

    // Count how many people have teaching records in each term so the term switcher pills can show badge counts
    const termCounts = new Map<string, { teachers: number; records: number }>()
    const allTeachingRows = db.prepare<[string], { person_uid: string; values_json: string; record_uid: string }>(
      "SELECT person_uid, values_json, record_uid FROM hr_records WHERE school_uid = ? AND kind = 'teaching' AND status <> 'voided' ORDER BY valid_from, record_uid",
    ).all(schoolUid)

    const byTermPerson = new Map<string, Map<string, { recordUid: string; 年级: string; 班级: string; 学科: string; 周课时: number; 是否班主任: '是' | '否' }[]>>()
    for (const row of allTeachingRows) {
      const vals = JSON.parse(row.values_json) as Record<string, unknown>
      const tUid = String(vals.学期编号 ?? '')
      if (!tUid) continue
      let pMap = byTermPerson.get(tUid)
      if (!pMap) { pMap = new Map(); byTermPerson.set(tUid, pMap) }
      let items = pMap.get(row.person_uid)
      if (!items) { items = []; pMap.set(row.person_uid, items) }
      items.push({
        recordUid: row.record_uid,
        年级: String(vals.年级 ?? ''),
        班级: String(vals.班级 ?? ''),
        学科: String(vals.学科 ?? ''),
        周课时: Number(vals.周课时) || 0,
        是否班主任: vals.是否班主任 === '是' ? '是' : '否',
      })
    }
    for (const [tUid, pMap] of byTermPerson.entries()) {
      let recCount = 0
      for (const list of pMap.values()) recCount += list.length
      termCounts.set(tUid, { teachers: pMap.size, records: recCount })
    }

    const people = db.prepare<[string], { person_uid: string; name: string }>(`
      SELECT p.person_uid, p.name
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    `).all(schoolUid)

    const empRows = db.prepare<[string], { person_uid: string; values_json: string; revision: number }>(
      `SELECT person_uid, values_json, revision FROM hr_records
       WHERE school_uid = ? AND kind = 'employment' AND status <> 'voided'
       ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END, CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END, coalesce(valid_from, '') DESC, revision DESC`,
    ).all(schoolUid)
    const empByPerson = new Map<string, { status: string; postType: string }>()
    for (const r of empRows) {
      if (!empByPerson.has(r.person_uid)) {
        const vals = JSON.parse(r.values_json) as Record<string, unknown>
        empByPerson.set(r.person_uid, {
          status: String(vals.人员状态 ?? ''),
          postType: String(vals.岗位类别 ?? ''),
        })
      }
    }

    const activeTermMap = byTermPerson.get(targetTermUid) ?? new Map()
    const rows = people
      .filter(p => {
        const emp = empByPerson.get(p.person_uid)
        const isRetired = emp?.status.includes('退休') ?? false
        return !isRetired || activeTermMap.has(p.person_uid)
      })
      .sort((a, b) => pinyinCollator.compare(a.name, b.name) || a.person_uid.localeCompare(b.person_uid))
      .map(p => {
        const emp = empByPerson.get(p.person_uid)
        const items = activeTermMap.get(p.person_uid) ?? []
        const totalHours = items.reduce((sum: number, i: { 周课时: number }) => sum + i.周课时, 0)
        const isHeadTeacher = items.some((i: { 是否班主任: string }) => i.是否班主任 === '是')
        return {
          personUid: p.person_uid,
          name: p.name,
          status: emp?.status || '在岗',
          postType: emp?.postType || '教学岗',
          retired: emp?.status.includes('退休') ?? false,
          items,
          totalHours,
          isHeadTeacher,
          filled: items.length > 0,
        }
      })

    const filledStaff = rows.filter(r => r.filled).length
    const headTeacherCount = rows.filter(r => r.isHeadTeacher).length
    const totalWeeklyHours = rows.reduce((sum, r) => sum + r.totalHours, 0)

    const terms = allTerms.map(t => ({
      ...t,
      isDefault: t.termUid === activeTerm?.termUid,
      teacherCount: termCounts.get(t.termUid)?.teachers ?? 0,
      recordCount: termCounts.get(t.termUid)?.records ?? 0,
      smartTimetableEnabled: isSmartTimetableEnabled(db, schoolUid, t.termUid),
    }))

    return {
      term: currentTerm,
      terms,
      rows,
      smartTimetableEnabled: isSmartTimetableEnabled(db, schoolUid, targetTermUid),
      summary: {
        totalStaff: rows.length,
        filledStaff,
        unfilledStaff: rows.length - filledStaff,
        headTeacherCount,
        totalWeeklyHours,
      },
    }
  }

  function importSchoolTeaching(
    schoolUid: string,
    actor: Actor,
    input: { termUid?: unknown; rows?: unknown },
  ) {
    const activeTerm = currentActiveTerm(db, schoolUid, now())
    const termService = createAcademicTerms(db, now)
    const targetTermUid = typeof input.termUid === 'string' && input.termUid.trim()
      ? input.termUid.trim()
      : activeTerm?.termUid ?? ''
    const term = termService.usable(schoolUid, targetTermUid)
    if (!term) throw new Error('请选择有效的教务学期')
    if (isSmartTimetableEnabled(db, schoolUid, term.termUid)) {
      throw new Error('本校本学期已启用智能排课，任课情况由智能排课自动生成，无需导入')
    }
    if (!Array.isArray(input.rows) || input.rows.length === 0) {
      throw new Error('导入的任课表格中没有有效数据行')
    }

    const currentData = listSchoolTeaching(schoolUid, term.termUid)
    const byName = new Map<string, string[]>()
    for (const r of currentData.rows) {
      const list = byName.get(r.name) ?? []
      list.push(r.personUid)
      byName.set(r.name, list)
    }

    const grouped = new Map<string, { 年级: string; 班级: string; 学科: string; 周课时: number; 是否班主任: '是' | '否' }[]>()
    const skippedNames: string[] = []
    const ambiguousNames: string[] = []

    for (let i = 0; i < input.rows.length; i++) {
      const raw = input.rows[i] as Record<string, unknown> | null
      if (!raw || typeof raw !== 'object') continue
      const name = String(raw.姓名 ?? raw.教师姓名 ?? raw.任课教师 ?? '').trim()
      const explicitUid = typeof raw.personUid === 'string' ? raw.personUid.trim() : ''
      const grade = String(raw.年级 ?? '').trim()
      const cls = String(raw.班级 ?? '').trim()
      const subject = String(raw.任教学科 ?? raw.学科 ?? '').trim()
      const hours = Number(raw.该班周课时 ?? raw.周课时 ?? 0)
      const headRaw = String(raw.是否该班班主任 ?? raw.是否班主任 ?? raw.班主任 ?? '否').trim()
      if (!name || !grade || !cls || !subject || subject === '未填报' || grade === '—' || hours <= 0) continue

      const matches = byName.get(name)
      if (!matches || matches.length === 0) {
        if (!skippedNames.includes(name)) skippedNames.push(name)
        continue
      }
      let personUid: string
      if (matches.length > 1) {
        if (explicitUid && matches.includes(explicitUid)) {
          personUid = explicitUid
        } else {
          if (!ambiguousNames.includes(name)) ambiguousNames.push(name)
          continue
        }
      } else {
        personUid = matches[0]!
      }
      const list = grouped.get(personUid) ?? []
      list.push({
        年级: grade,
        班级: /[班组级]$/.test(cls) ? cls : `${cls}班`,
        学科: subject,
        周课时: hours,
        是否班主任: headRaw === '是' || headRaw === '班主任' ? '是' : '否',
      })
      grouped.set(personUid, list)
    }

    if (ambiguousNames.length > 0) {
      throw new Error(`本校存在同名教师（${ambiguousNames.slice(0, 6).join('、')}），不能按姓名自动导入，请在“任课安排”页面分别手工维护`)
    }

    if (grouped.size === 0) {
      throw new Error(
        skippedNames.length
          ? `未匹配到本校在册教师（未匹配姓名：${skippedNames.slice(0, 6).join('、')}）`
          : '表格中未识别出有效的“姓名、年级、班级、任教学科、周课时”数据行',
      )
    }

    return db.transaction(() => {
      let importedTeachers = 0
      let importedRecords = 0
      for (const [personUid, items] of grouped.entries()) {
        savePersonTeaching(schoolUid, personUid, actor, {
          termUid: term.termUid,
          items,
        })
        importedTeachers += 1
        importedRecords += items.length
      }
      return {
        term,
        importedTeachers,
        importedRecords,
        skippedNames,
      }
    }).immediate()
  }

  function copyTermTeaching(
    schoolUid: string,
    actor: Actor,
    input: { fromTermUid?: unknown; toTermUid?: unknown },
  ) {
    const fromUid = typeof input.fromTermUid === 'string' ? input.fromTermUid.trim() : ''
    const toUid = typeof input.toTermUid === 'string' ? input.toTermUid.trim() : ''
    if (!fromUid || !toUid || fromUid === toUid) throw new Error('请选择不同的源学期和目标学期')
    const termService = createAcademicTerms(db, now)
    const fromTerm = termService.usable(schoolUid, fromUid)
    const toTerm = termService.usable(schoolUid, toUid)
    if (!fromTerm || !toTerm) throw new Error('所选教务学期无效或未启用')
    if (isSmartTimetableEnabled(db, schoolUid, toTerm.termUid)) {
      throw new Error('目标学期已启用智能排课，任课情况由智能排课自动生成，无需复制')
    }

    const sourceData = listSchoolTeaching(schoolUid, fromUid)
    const targetData = listSchoolTeaching(schoolUid, toUid)
    const alreadyFilled = new Set(targetData.rows.filter(r => r.filled).map(r => r.personUid))

    return db.transaction(() => {
      let copiedTeachers = 0
      let copiedRecords = 0
      for (const row of sourceData.rows) {
        if (!row.items.length || row.retired || alreadyFilled.has(row.personUid)) continue
        savePersonTeaching(schoolUid, row.personUid, actor, {
          termUid: toUid,
          items: row.items.map((i: { 年级: string; 班级: string; 学科: string; 周课时: number; 是否班主任: '是' | '否' }) => ({
            年级: i.年级,
            班级: i.班级,
            学科: i.学科,
            周课时: i.周课时,
            是否班主任: i.是否班主任,
          })),
        })
        copiedTeachers += 1
        copiedRecords += row.items.length
      }
      return { copiedTeachers, copiedRecords }
    }).immediate()
  }

  return {
    getSettings,
    updateSettings,
    schoolBySlug,
    verifyTeacher,
    queryOwnProfile,
    submitRequest,
    submitTeaching,
    savePersonTeaching,
    listSchoolTeaching,
    importSchoolTeaching,
    copyTermTeaching,
    listRequests,
    approveRequest,
    approveAllPending,
    rejectRequest,
  }
}
