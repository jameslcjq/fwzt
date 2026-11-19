import { randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createAcademicTerms, currentActiveTerm } from '../people/academic-terms.js'
import { createProfileRecords, type Actor } from '../people/profile-records.js'
import { styleRegisterSheet } from '../people/register-style.js'
import { localText } from '../travel/applications.js'
import { selfCheckTimetable } from './self-check.js'
import { evaluateCandidateSlots, findPlanConflicts, scoreTimetableCells } from './solver.js'
import {
  defaultPeriods,
  type CandidateSlotEvaluation,
  type FixedSlotItem,
  type PeriodSlotConfig,
  type RoomCapacityItem,
  type SubjectRuleItem,
  type TeacherRulesConfig,
  type TeachingAssignmentItem,
  type TimetableCell,
  type TimetableConfig,
  type TimetableGroupsConfig,
  type WeekMode,
  type WeekType,
} from './types.js'
import { runSolveTimetableInWorker } from './worker.js'

const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const dayNames = ['', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']
const pinyinCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true })

const gradeOrderList = [
  '小班', '中班', '大班',
  '一年级', '二年级', '三年级', '四年级', '五年级', '六年级',
  '七年级', '八年级', '九年级',
  '高一', '高二', '高三',
]

export function compareGradeClass(
  a: { gradeName: string; className: string },
  b: { gradeName: string; className: string },
): number {
  const ga = gradeOrderList.indexOf(a.gradeName)
  const gb = gradeOrderList.indexOf(b.gradeName)
  if (ga !== gb) {
    if (ga >= 0 && gb >= 0) return ga - gb
    if (ga >= 0) return -1
    if (gb >= 0) return 1
  }
  const gc = pinyinCollator.compare(a.gradeName, b.gradeName)
  if (gc !== 0) return gc
  return pinyinCollator.compare(a.className, b.className)
}

export function isSmartTimetableEnabled(db: PlatformDatabase, schoolUid: string, termUid: string): boolean {
  if (!hasPlatformMigration(db, 32)) return false
  if (!termUid) return false
  const row = db.prepare<[string, string], { enabled: number }>(
    'SELECT enabled FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
  ).get(schoolUid, termUid)
  return row?.enabled === 1
}

export interface PublishedTeacherTimetable {
  termUid: string
  termName: string
  planUid: string
  planName: string
  daysPerWeek: number
  periods: PeriodSlotConfig[]
  cells: TimetableCell[]
}

export function getPublishedTeacherTimetable(
  db: PlatformDatabase,
  schoolUid: string,
  personUid: string,
  requestedTermUid?: string,
  now: () => number = Date.now,
): PublishedTeacherTimetable | null {
  if (!hasPlatformMigration(db, 32)) return null
  const activeTerm = currentActiveTerm(db, schoolUid, now())
  const termUid = requestedTermUid || activeTerm?.termUid || ''
  if (!termUid) return null
  const termRow = db.prepare<[string, string], { term_name: string }>(
    'SELECT term_name FROM acad_terms WHERE school_uid = ? AND term_uid = ?',
  ).get(schoolUid, termUid)
  if (!termRow) return null

  const plan = db.prepare<[string, string], { plan_uid: string; plan_name: string }>(
    'SELECT plan_uid, plan_name FROM acad_timetable_plans WHERE school_uid = ? AND term_uid = ? AND is_published = 1 ORDER BY updated_at DESC LIMIT 1',
  ).get(schoolUid, termUid)
  if (!plan) return null

  const cfg = db.prepare<[string, string], { days_per_week: number; periods_json: string }>(
    'SELECT days_per_week, periods_json FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
  ).get(schoolUid, termUid)

  const cellRows = db.prepare<[string, string], {
    cell_uid: string
    grade_name: string
    class_name: string
    subject_name: string
    person_uid: string | null
    teacher_name: string
    day_of_week: number
    period_no: number
    week_type: WeekType
    locked: number
    remark: string | null
  }>(
    'SELECT cell_uid, grade_name, class_name, subject_name, person_uid, teacher_name, day_of_week, period_no, week_type, locked, remark FROM acad_timetable_cells WHERE plan_uid = ? AND person_uid = ? ORDER BY day_of_week, period_no',
  ).all(plan.plan_uid, personUid)

  return {
    termUid,
    termName: termRow.term_name,
    planUid: plan.plan_uid,
    planName: plan.plan_name,
    daysPerWeek: cfg?.days_per_week ?? 5,
    periods: cfg ? (JSON.parse(cfg.periods_json) as PeriodSlotConfig[]) : defaultPeriods(),
    cells: cellRows.map(r => ({
      cellUid: r.cell_uid,
      gradeName: r.grade_name,
      className: r.class_name,
      subjectName: r.subject_name,
      personUid: r.person_uid,
      teacherName: r.teacher_name,
      dayOfWeek: r.day_of_week,
      periodNo: r.period_no,
      weekType: r.week_type,
      locked: r.locked === 1,
      remark: r.remark,
    })),
  }
}

interface ConfigRow {
  config_uid: string
  school_uid: string
  term_uid: string
  enabled: number
  days_per_week: number
  week_mode: WeekMode
  periods_json: string
  assignments_json: string
  subject_rules_json: string
  teacher_rules_json: string
  fixed_slots_json: string
  groups_json: string
  room_caps_json: string
  updated_at: string
}

interface PlanRow {
  plan_uid: string
  school_uid: string
  term_uid: string
  plan_name: string
  is_published: number
  b_score: number
  c_score: number
  total_lessons: number
  assigned_count: number
  elapsed_ms: number
  violations_json: string
  created_by_name: string | null
  created_at: string
  updated_at: string
}

export interface TimetablePlanSummary {
  planUid: string
  schoolUid: string
  termUid: string
  planName: string
  isPublished: boolean
  bScore: number
  cScore: number
  totalLessons: number
  assignedCount: number
  elapsedMs: number
  violations: string[]
  createdByName: string | null
  createdAt: string
  updatedAt: string
}

export function createTimetableService(db: PlatformDatabase, now: () => number = Date.now) {
  const profileRecords = createProfileRecords(db)
  const termService = createAcademicTerms(db, now)

  function decodeConfig(row: ConfigRow): TimetableConfig {
    return {
      configUid: row.config_uid,
      schoolUid: row.school_uid,
      termUid: row.term_uid,
      enabled: row.enabled === 1,
      daysPerWeek: row.days_per_week,
      weekMode: row.week_mode,
      periods: JSON.parse(row.periods_json) as PeriodSlotConfig[],
      assignments: JSON.parse(row.assignments_json) as TeachingAssignmentItem[],
      subjectRules: JSON.parse(row.subject_rules_json) as SubjectRuleItem[],
      teacherRules: JSON.parse(row.teacher_rules_json) as TeacherRulesConfig,
      fixedSlots: JSON.parse(row.fixed_slots_json) as FixedSlotItem[],
      groups: JSON.parse(row.groups_json) as TimetableGroupsConfig,
      roomCaps: JSON.parse(row.room_caps_json) as RoomCapacityItem[],
      updatedAt: row.updated_at,
    }
  }

  function decodePlan(row: PlanRow): TimetablePlanSummary {
    return {
      planUid: row.plan_uid,
      schoolUid: row.school_uid,
      termUid: row.term_uid,
      planName: row.plan_name,
      isPublished: row.is_published === 1,
      bScore: row.b_score,
      cScore: row.c_score,
      totalLessons: row.total_lessons,
      assignedCount: row.assigned_count,
      elapsedMs: row.elapsed_ms,
      violations: JSON.parse(row.violations_json) as string[],
      createdByName: row.created_by_name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function listActiveTeachers(schoolUid: string) {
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

    const specialtyByPerson = new Map<string, string>()
    if (hasPlatformMigration(db, 34)) {
      const specRows = db.prepare<[string], { person_uid: string; subject_name: string }>(
        'SELECT person_uid, subject_name FROM acad_subject_specialties WHERE school_uid = ?',
      ).all(schoolUid)
      for (const s of specRows) specialtyByPerson.set(s.person_uid, s.subject_name)
    }

    return people
      .filter(p => !(empByPerson.get(p.person_uid)?.status.includes('退休') ?? false))
      .sort((a, b) => pinyinCollator.compare(a.name, b.name) || a.person_uid.localeCompare(b.person_uid))
      .map(p => ({
        personUid: p.person_uid,
        name: p.name,
        postType: empByPerson.get(p.person_uid)?.postType || '教学岗',
        specialtySubject: specialtyByPerson.get(p.person_uid) ?? null,
      }))
  }

  function readTeachingRecordsAsAssignments(schoolUid: string, termUid: string): TeachingAssignmentItem[] {
    const teachers = new Map(listActiveTeachers(schoolUid).map(t => [t.personUid, t.name]))
    const rows = db.prepare<[string], { person_uid: string; values_json: string }>(
      "SELECT person_uid, values_json FROM hr_records WHERE school_uid = ? AND kind = 'teaching' AND status <> 'voided' ORDER BY valid_from, record_uid",
    ).all(schoolUid)

    const result: TeachingAssignmentItem[] = []
    const seen = new Set<string>()
    for (const r of rows) {
      const vals = JSON.parse(r.values_json) as Record<string, unknown>
      if (String(vals.学期编号 ?? '') !== termUid) continue
      const gradeName = String(vals.年级 ?? '').trim()
      const className = String(vals.班级 ?? '').trim()
      const subjectName = String(vals.学科 ?? '').trim()
      const weeklyHours = Number(vals.周课时) || 0
      if (!gradeName || !className || !subjectName || weeklyHours <= 0) continue
      const key = `${gradeName}||${className}||${subjectName}`
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        gradeName,
        className,
        subjectName,
        personUid: r.person_uid,
        teacherName: teachers.get(r.person_uid) ?? '',
        weeklyHours,
        isHeadTeacher: vals.是否班主任 === '是',
      })
    }
    return result.sort((a, b) => compareGradeClass(a, b) || pinyinCollator.compare(a.subjectName, b.subjectName))
  }

  const termOwnedBySchool = db.prepare<[string, string], { one: number }>(
    'SELECT 1 AS one FROM acad_terms WHERE term_uid = ? AND school_uid = ?',
  )
  const personAffiliatedInSchool = db.prepare<[string, string], { one: number }>(
    'SELECT 1 AS one FROM people_school_affiliations WHERE school_uid = ? AND person_uid = ? LIMIT 1',
  )

  function assertTermOwned(schoolUid: string, termUid: string) {
    if (!termUid || !termOwnedBySchool.get(termUid, schoolUid)) {
      throw new Error('所选教务学期不属于本校')
    }
  }

  function getOrInitConfig(schoolUid: string, termUid: string, readOnly = false): TimetableConfig {
    assertTermOwned(schoolUid, termUid)
    const existing = db.prepare<[string, string], ConfigRow>(
      'SELECT * FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
    ).get(schoolUid, termUid)
    if (existing) return decodeConfig(existing)

    const initialAssignments = readTeachingRecordsAsAssignments(schoolUid, termUid)
    const configUid = 'ttcfg_' + randomUUID()
    const stamp = localText(now())
    const periods = defaultPeriods()
    const emptyTeacherRules: TeacherRulesConfig = {
      forbiddenSlots: {},
      maxDailyHours: {},
      researchGroups: [],
      mutexGroups: [],
    }
    const emptyGroups: TimetableGroupsConfig = {
      simultaneousGroups: [],
      subjectMutexGroups: [],
    }

    if (!db.readonly && !readOnly) {
      db.prepare(`
        INSERT INTO acad_timetable_configs (
          config_uid, school_uid, term_uid, enabled, days_per_week, week_mode,
          periods_json, assignments_json, subject_rules_json, teacher_rules_json,
          fixed_slots_json, groups_json, room_caps_json, updated_by_account_uid, updated_by_name, updated_at
        ) VALUES (?, ?, ?, 0, 5, 'SINGLE_WEEK', ?, ?, '[]', ?, '[]', ?, '[]', NULL, '系统初始化', ?)
      `).run(
        configUid,
        schoolUid,
        termUid,
        JSON.stringify(periods),
        JSON.stringify(initialAssignments),
        JSON.stringify(emptyTeacherRules),
        JSON.stringify(emptyGroups),
        stamp,
      )
    }

    return {
      configUid,
      schoolUid,
      termUid,
      enabled: false,
      daysPerWeek: 5,
      weekMode: 'SINGLE_WEEK',
      periods,
      assignments: initialAssignments,
      subjectRules: [],
      teacherRules: emptyTeacherRules,
      fixedSlots: [],
      groups: emptyGroups,
      roomCaps: [],
      updatedAt: stamp,
    }
  }

  // Synchronizes Smart Timetable's assignments back to hr_records (kind = 'teaching')
  function syncAssignmentsToTeachingRecords(
    schoolUid: string,
    termUid: string,
    assignments: readonly TeachingAssignmentItem[],
    actor: Actor,
  ) {
    const school = db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
    if (!school) throw new Error('学校不存在')
    const term = termService.usable(schoolUid, termUid)
    if (!term) throw new Error('所选教务学期不存在或未启用')
    const hasDates = Boolean(term.startDate && term.endDate)

    // Group desired teaching records by personUid
    const byPerson = new Map<string, TeachingAssignmentItem[]>()
    for (const a of assignments) {
      if (!a.personUid || a.weeklyHours <= 0) continue
      let list = byPerson.get(a.personUid)
      if (!list) { list = []; byPerson.set(a.personUid, list) }
      list.push(a)
    }

    // Find all existing teaching records in this term for this school
    const existingRows = db.prepare<[string], { record_uid: string; person_uid: string; revision: number; values_json: string; status: string; date_precision: string; valid_from: string | null; valid_to: string | null }>(
      "SELECT record_uid, person_uid, revision, values_json, status, date_precision, valid_from, valid_to FROM hr_records WHERE school_uid = ? AND kind = 'teaching' AND status <> 'voided'",
    ).all(schoolUid)

    const existingByPerson = new Map<string, typeof existingRows>()
    for (const r of existingRows) {
      const vals = JSON.parse(r.values_json) as Record<string, unknown>
      if (String(vals.学期编号 ?? '') !== termUid) continue
      let list = existingByPerson.get(r.person_uid)
      if (!list) { list = []; existingByPerson.set(r.person_uid, list) }
      list.push(r)
    }

    const allPersonUids = new Set<string>([...byPerson.keys(), ...existingByPerson.keys()])
    const activeAffiliated = db.prepare<[string, string], { name: string }>(`
      SELECT p.name FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      WHERE p.person_uid = ?
    `)

    const ensureActiveTeacher = (personUid: string, fallbackTeacherName?: string) => {
      if (activeAffiliated.get(schoolUid, personUid)) return
      const fallbackName = fallbackTeacherName
        || db.prepare<[string], string>('SELECT name FROM people_persons WHERE person_uid = ?').pluck().get(personUid)
        || personUid
      throw new Error(`教师「${fallbackName}」已调出或不在本校在册名单，请先替换或清除该任课教师`)
    }

    db.transaction(() => {
      for (const personUid of allPersonUids) {
        const desiredList = byPerson.get(personUid) ?? []
        const oldList = existingByPerson.get(personUid) ?? []
        const matchedOldUids = new Set<string>()

        for (const item of desiredList) {
          const cls = /[班组级]$/.test(item.className.trim()) ? item.className.trim() : `${item.className.trim()}班`
          const headVal = item.isHeadTeacher ? '是' : '否'
          const matchedOld = oldList.find(o => {
            if (matchedOldUids.has(o.record_uid)) return false
            const ov = JSON.parse(o.values_json) as Record<string, unknown>
            return ov.年级 === item.gradeName && ov.班级 === cls && ov.学科 === item.subjectName
          })

          const nextValues = {
            学期编号: term.termUid,
            任教学校: school.name,
            年级: item.gradeName,
            班级: cls,
            学科: item.subjectName,
            周课时: item.weeklyHours,
            是否班主任: headVal,
            核实状态: '已核实',
          }

          if (matchedOld) {
            matchedOldUids.add(matchedOld.record_uid)
            const ov = JSON.parse(matchedOld.values_json) as Record<string, unknown>
            if (
              Number(ov.周课时) === item.weeklyHours
              && (ov.是否班主任 === '是' ? '是' : '否') === headVal
            ) {
              continue
            }
            ensureActiveTeacher(personUid, item.teacherName)
            profileRecords.write(
              schoolUid,
              actor,
              {
                kind: 'teaching',
                personUid,
                recordUid: matchedOld.record_uid,
                baseRevision: matchedOld.revision,
                values: nextValues,
                status: hasDates ? 'confirmed' : 'draft',
                datePrecision: hasDates ? 'day' : 'unknown',
                validFrom: hasDates ? term.startDate : null,
                validTo: hasDates ? term.endDate : null,
                basis: '智能排课同步更新本学期任课安排',
              },
              null,
              now(),
            )
          } else {
            ensureActiveTeacher(personUid, item.teacherName)
            profileRecords.write(
              schoolUid,
              actor,
              {
                kind: 'teaching',
                personUid,
                baseRevision: 0,
                values: nextValues,
                status: hasDates ? 'confirmed' : 'draft',
                datePrecision: hasDates ? 'day' : 'unknown',
                validFrom: hasDates ? term.startDate : null,
                validTo: hasDates ? term.endDate : null,
                basis: '智能排课自动生成本学期任课安排',
              },
              null,
              now(),
            )
          }
        }

        // Void any old teaching records of this term that were removed from smart timetable
        for (const old of oldList) {
          if (!matchedOldUids.has(old.record_uid)) {
            profileRecords.write(
              schoolUid,
              actor,
              {
                kind: 'teaching',
                personUid,
                recordUid: old.record_uid,
                baseRevision: old.revision,
                values: JSON.parse(old.values_json) as Record<string, string | number | null>,
                status: 'voided',
                datePrecision: old.date_precision as 'day' | 'month' | 'year' | 'unknown',
                validFrom: old.valid_from,
                validTo: old.valid_to,
                basis: '智能排课移除该项任课安排',
              },
              null,
              now(),
            )
          }
        }
      }
    }).immediate()
  }

  function listPlans(schoolUid: string, termUid: string): TimetablePlanSummary[] {
    const rows = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND term_uid = ? ORDER BY is_published DESC, updated_at DESC, plan_uid DESC',
    ).all(schoolUid, termUid)
    return rows.map(decodePlan)
  }

  function getPlanCells(schoolUid: string, planUid: string): TimetableCell[] {
    const rows = db.prepare<[string, string], {
      cell_uid: string
      grade_name: string
      class_name: string
      subject_name: string
      person_uid: string | null
      teacher_name: string
      day_of_week: number
      period_no: number
      week_type: WeekType
      locked: number
      remark: string | null
    }>(
      'SELECT cell_uid, grade_name, class_name, subject_name, person_uid, teacher_name, day_of_week, period_no, week_type, locked, remark FROM acad_timetable_cells WHERE school_uid = ? AND plan_uid = ? ORDER BY grade_name, class_name, day_of_week, period_no',
    ).all(schoolUid, planUid)

    return rows.map(r => ({
      cellUid: r.cell_uid,
      gradeName: r.grade_name,
      className: r.class_name,
      subjectName: r.subject_name,
      personUid: r.person_uid,
      teacherName: r.teacher_name,
      dayOfWeek: r.day_of_week,
      periodNo: r.period_no,
      weekType: r.week_type,
      locked: r.locked === 1,
      remark: r.remark,
    }))
  }

  function getWorkspace(schoolUid: string, requestedTermUid?: string, requestedPlanUid?: string, readOnly = false) {
    const activeTerm = currentActiveTerm(db, schoolUid, now(), readOnly)
    const allTerms = termService.list(schoolUid, readOnly).filter(t => t.active)
    const termUid = requestedTermUid && allTerms.some(t => t.termUid === requestedTermUid)
      ? requestedTermUid
      : activeTerm?.termUid ?? allTerms[0]?.termUid ?? ''
    const currentTerm = allTerms.find(t => t.termUid === termUid) ?? activeTerm ?? null
    if (!currentTerm) {
      if (readOnly) {
        const emptyConfig: TimetableConfig = {
          configUid: '', schoolUid, termUid: '', enabled: false, daysPerWeek: 5, weekMode: 'SINGLE_WEEK',
          periods: defaultPeriods(), assignments: [], subjectRules: [],
          teacherRules: { forbiddenSlots: {}, maxDailyHours: {}, researchGroups: [], mutexGroups: [] },
          fixedSlots: [], groups: { simultaneousGroups: [], subjectMutexGroups: [] }, roomCaps: [],
          updatedAt: localText(now()),
        }
        return { term: null, terms: [], teachers: listActiveTeachers(schoolUid), config: emptyConfig, selfCheck: [], plans: [], currentPlan: null, cells: [], conflicts: [] }
      }
      throw new Error('本校尚未初始化教务学期')
    }

    const config = getOrInitConfig(schoolUid, currentTerm.termUid, readOnly)
    const teachers = listActiveTeachers(schoolUid)
    const selfCheck = selfCheckTimetable(config)
    const plans = listPlans(schoolUid, currentTerm.termUid)
    const targetPlan = (requestedPlanUid ? plans.find(p => p.planUid === requestedPlanUid) : undefined)
      ?? plans.find(p => p.isPublished)
      ?? plans[0]
      ?? null
    const cells = targetPlan ? getPlanCells(schoolUid, targetPlan.planUid) : []
    const conflicts = targetPlan ? findPlanConflicts(config, cells) : []

    return {
      term: currentTerm,
      terms: allTerms.map(t => ({
        ...t,
        isDefault: t.termUid === activeTerm?.termUid,
        smartEnabled: isSmartTimetableEnabled(db, schoolUid, t.termUid),
      })),
      teachers,
      config,
      selfCheck,
      plans,
      currentPlan: targetPlan,
      cells,
      conflicts,
    }
  }

  function normalizeAssignments(schoolUid: string, rawList: unknown): TeachingAssignmentItem[] {
    if (!Array.isArray(rawList)) throw new Error('教学任务列表格式不正确')
    const activeList = listActiveTeachers(schoolUid)
    const teacherMap = new Map(activeList.map(t => [t.personUid, t.name]))
    const teacherNameCounts = new Map<string, string[]>()
    for (const t of activeList) {
      const list = teacherNameCounts.get(t.name) ?? []
      list.push(t.personUid)
      teacherNameCounts.set(t.name, list)
    }
    const result: TeachingAssignmentItem[] = []
    const seen = new Set<string>()

    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i] as Record<string, unknown> | null
      if (!item || typeof item !== 'object') throw new Error(`第 ${i + 1} 条教学任务格式无效`)
      const gradeName = String(item.gradeName ?? '').trim()
      const rawClass = String(item.className ?? '').trim()
      const subjectName = String(item.subjectName ?? '').trim()
      const weeklyHours = Number(item.weeklyHours)
      if (!gradeName || !rawClass || !subjectName) throw new Error(`第 ${i + 1} 条教学任务请填写完整的年级、班级、学科`)
      if (!Number.isFinite(weeklyHours) || weeklyHours <= 0 || weeklyHours > 40) {
        throw new Error(`第 ${i + 1} 条教学任务的周课时须在 1～40 之间`)
      }
      let singleWeekHours: number | undefined
      if (item.singleWeekHours !== undefined && item.singleWeekHours !== null) {
        const sh = Number(item.singleWeekHours)
        if (!Number.isInteger(sh) || sh < 0 || sh > 40) throw new Error(`第 ${i + 1} 条教学任务的单周课时须为 0～40 的整数`)
        singleWeekHours = sh
      }
      let doubleWeekHours: number | undefined
      if (item.doubleWeekHours !== undefined && item.doubleWeekHours !== null) {
        const dh = Number(item.doubleWeekHours)
        if (!Number.isInteger(dh) || dh < 0 || dh > 40) throw new Error(`第 ${i + 1} 条教学任务的双周课时须为 0～40 的整数`)
        doubleWeekHours = dh
      }
      const rawTeacherName = typeof item.teacherName === 'string' ? item.teacherName.trim() : ''
      if (suspectedIdentity.test(gradeName) || suspectedIdentity.test(rawClass) || suspectedIdentity.test(subjectName) || suspectedIdentity.test(rawTeacherName)) {
        throw new Error('教学任务字段中不能包含疑似身份证号码')
      }
      const className = /[班组级]$/.test(rawClass) ? rawClass : `${rawClass}班`
      const key = `${gradeName}||${className}||${subjectName}`
      if (seen.has(key)) throw new Error(`存在重复的班级学科任务：${gradeName}${className} · ${subjectName}`)
      seen.add(key)

      let personUid = typeof item.personUid === 'string' ? item.personUid.trim() : ''
      let teacherName = rawTeacherName
      if (personUid) {
        if (teacherMap.has(personUid)) {
          teacherName = teacherMap.get(personUid)!
        } else if (!personAffiliatedInSchool.get(schoolUid, personUid)) {
          throw new Error(`第 ${i + 1} 条教学任务指定的教师不属于本校`)
        }
      } else if (teacherName) {
        const matched = teacherNameCounts.get(teacherName)
        if (matched && matched.length === 1) personUid = matched[0]!
      }

      result.push({
        gradeName,
        className,
        subjectName,
        personUid,
        teacherName,
        weeklyHours,
        isHeadTeacher: Boolean(item.isHeadTeacher),
        ...(item.singleDoubleMode === 'SINGLE_WEEK' || item.singleDoubleMode === 'DOUBLE_WEEK' || item.singleDoubleMode === 'MIXED'
          ? { singleDoubleMode: item.singleDoubleMode }
          : {}),
        ...(singleWeekHours !== undefined ? { singleWeekHours } : {}),
        ...(doubleWeekHours !== undefined ? { doubleWeekHours } : {}),
      })
    }

    return result.sort((a, b) => compareGradeClass(a, b) || pinyinCollator.compare(a.subjectName, b.subjectName))
  }

  const isPlainObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  const checkNoId = (v: unknown, label: string) => {
    if (typeof v === 'string' && suspectedIdentity.test(v)) throw new Error(`${label}中不能包含疑似身份证号码`)
  }
  function sanitizeSubjectRules(raw: unknown): SubjectRuleItem[] {
    if (!Array.isArray(raw)) throw new Error('学科排课规则格式不正确')
    return raw.map((item, i) => {
      if (!isPlainObj(item)) throw new Error(`第 ${i + 1} 条学科规则格式无效`)
      const gradeName = String(item.gradeName ?? '*').trim() || '*'
      const subjectName = String(item.subjectName ?? '').trim()
      if (!subjectName) throw new Error(`第 ${i + 1} 条学科规则缺少学科名称`)
      checkNoId(gradeName, '学科规则')
      checkNoId(subjectName, '学科规则')
      if (item.periodRules !== undefined && !isPlainObj(item.periodRules)) throw new Error(`第 ${i + 1} 条学科规则节次配置无效`)
      const periodRules: Record<string, SubjectRuleItem['periodRules'][string]> = {}
      if (isPlainObj(item.periodRules)) {
        for (const [k, v] of Object.entries(item.periodRules)) {
          if (v === 'PREFERRED' || v === 'NORMAL' || v === 'AVOID' || v === 'FORBIDDEN') periodRules[k] = v
        }
      }
      const consecutiveAllowedDays = Array.isArray(item.consecutiveAllowedDays)
        ? item.consecutiveAllowedDays.map(Number).filter(d => Number.isInteger(d) && d >= 1 && d <= 7)
        : []
      const maxDailyClasses = Number(item.maxDailyClasses)
      const maxConsecutive = Number(item.maxConsecutive)
      return {
        gradeName,
        subjectName,
        maxDailyClasses: Number.isInteger(maxDailyClasses) && maxDailyClasses >= 0 && maxDailyClasses <= 16 ? maxDailyClasses : 2,
        maxConsecutive: Number.isInteger(maxConsecutive) && maxConsecutive >= 0 && maxConsecutive <= 16 ? maxConsecutive : 2,
        consecutiveAllowedDays,
        periodRules,
      }
    })
  }
  function sanitizeTeacherRules(schoolUid: string, raw: unknown): TeacherRulesConfig {
    if (!isPlainObj(raw)) throw new Error('教师规则格式不正确')
    if (raw.forbiddenSlots !== undefined && !isPlainObj(raw.forbiddenSlots)) throw new Error('教师禁排时段格式不正确')
    if (raw.maxDailyHours !== undefined && !isPlainObj(raw.maxDailyHours)) throw new Error('教师单日上限格式不正确')
    if (raw.researchGroups !== undefined && !Array.isArray(raw.researchGroups)) throw new Error('教研组规则格式不正确')
    if (raw.mutexGroups !== undefined && !Array.isArray(raw.mutexGroups)) throw new Error('教师互斥组格式不正确')
    const assertSchoolPerson = (uid: string) => {
      if (uid && !personAffiliatedInSchool.get(schoolUid, uid)) throw new Error('教师规则中包含非本校人员')
    }
    const forbiddenSlots: Record<string, string[]> = {}
    if (isPlainObj(raw.forbiddenSlots)) {
      for (const [uid, slots] of Object.entries(raw.forbiddenSlots)) {
        if (!Array.isArray(slots)) throw new Error('教师禁排时段必须为数组')
        assertSchoolPerson(uid)
        forbiddenSlots[uid] = slots.map(String).filter(Boolean)
      }
    }
    const maxDailyHours: Record<string, number> = {}
    if (isPlainObj(raw.maxDailyHours)) {
      for (const [uid, val] of Object.entries(raw.maxDailyHours)) {
        assertSchoolPerson(uid)
        const n = Number(val)
        if (Number.isFinite(n) && n > 0 && n <= 16) maxDailyHours[uid] = Math.floor(n)
      }
    }
    const researchGroups = (Array.isArray(raw.researchGroups) ? raw.researchGroups : []).map((g, i) => {
      if (!isPlainObj(g) || !Array.isArray(g.personUids) || !Array.isArray(g.forbiddenSlots)) throw new Error(`第 ${i + 1} 个教研组格式无效`)
      const groupName = String(g.groupName ?? '').trim()
      checkNoId(groupName, '教研组名称')
      const personUids = g.personUids.map(String).filter(Boolean)
      personUids.forEach(assertSchoolPerson)
      return {
        groupId: String(g.groupId ?? 'rg_' + randomUUID()),
        groupName,
        personUids,
        forbiddenSlots: g.forbiddenSlots.map(String).filter(Boolean),
      }
    })
    const mutexGroups = (Array.isArray(raw.mutexGroups) ? raw.mutexGroups : []).map((g, i) => {
      if (!isPlainObj(g) || !Array.isArray(g.personUids)) throw new Error(`第 ${i + 1} 个教师互斥组格式无效`)
      const groupName = String(g.groupName ?? '').trim()
      checkNoId(groupName, '互斥组名称')
      const personUids = g.personUids.map(String).filter(Boolean)
      personUids.forEach(assertSchoolPerson)
      const rel = g.relationType === 'SOFT' || g.relationType === 'FOLLOW' ? g.relationType : 'HARD'
      const leaderUid = typeof g.leaderUid === 'string' && g.leaderUid ? g.leaderUid : undefined
      const followerUid = typeof g.followerUid === 'string' && g.followerUid ? g.followerUid : undefined
      if (leaderUid) assertSchoolPerson(leaderUid)
      if (followerUid) assertSchoolPerson(followerUid)
      return {
        groupId: String(g.groupId ?? 'mg_' + randomUUID()),
        groupName,
        relationType: rel as 'HARD' | 'SOFT' | 'FOLLOW',
        personUids,
        ...(typeof g.maxConcurrent === 'number' && Number.isFinite(g.maxConcurrent) ? { maxConcurrent: g.maxConcurrent } : {}),
        ...(leaderUid ? { leaderUid } : {}),
        ...(followerUid ? { followerUid } : {}),
        ...(typeof g.followMaxGap === 'number' && Number.isFinite(g.followMaxGap) ? { followMaxGap: g.followMaxGap } : {}),
      }
    })
    return { forbiddenSlots, maxDailyHours, researchGroups, mutexGroups }
  }
  function sanitizeGroups(raw: unknown): TimetableGroupsConfig {
    if (!isPlainObj(raw)) throw new Error('合班与学科互斥配置格式不正确')
    if (raw.simultaneousGroups !== undefined && !Array.isArray(raw.simultaneousGroups)) throw new Error('合班同时上课组格式不正确')
    if (raw.subjectMutexGroups !== undefined && !Array.isArray(raw.subjectMutexGroups)) throw new Error('同天互斥学科组格式不正确')
    const simultaneousGroups = (Array.isArray(raw.simultaneousGroups) ? raw.simultaneousGroups : []).map((g, i) => {
      if (!isPlainObj(g) || !Array.isArray(g.classes)) throw new Error(`第 ${i + 1} 个合班组格式无效`)
      const groupName = String(g.groupName ?? '').trim()
      const subjectName = String(g.subjectName ?? '').trim()
      checkNoId(groupName, '合班组名称')
      checkNoId(subjectName, '合班学科')
      const classes = g.classes.map(c => {
        if (!isPlainObj(c)) throw new Error(`第 ${i + 1} 个合班组班级格式无效`)
        const gradeName = String(c.gradeName ?? '').trim()
        const className = String(c.className ?? '').trim()
        checkNoId(gradeName, '合班年级')
        checkNoId(className, '合班班级')
        return { gradeName, className }
      })
      return { groupId: String(g.groupId ?? 'sg_' + randomUUID()), groupName, subjectName, classes }
    })
    const subjectMutexGroups = (Array.isArray(raw.subjectMutexGroups) ? raw.subjectMutexGroups : []).map((g, i) => {
      if (!isPlainObj(g) || !Array.isArray(g.subjects)) throw new Error(`第 ${i + 1} 个学科互斥组格式无效`)
      const groupName = String(g.groupName ?? '').trim()
      const gradeName = String(g.gradeName ?? '*').trim() || '*'
      checkNoId(groupName, '学科互斥组名称')
      checkNoId(gradeName, '学科互斥组年级')
      const subjects = g.subjects.map(s => { const t = String(s).trim(); checkNoId(t, '学科互斥组学科'); return t }).filter(Boolean)
      return { groupId: String(g.groupId ?? 'smg_' + randomUUID()), groupName, gradeName, subjects }
    })
    return { simultaneousGroups, subjectMutexGroups }
  }
  function sanitizeFixedSlots(raw: unknown): FixedSlotItem[] {
    if (!Array.isArray(raw)) throw new Error('固排/禁排设置格式不正确')
    return raw.map((f, i) => {
      if (!isPlainObj(f)) throw new Error(`第 ${i + 1} 条固排/禁排格式无效`)
      const gradeName = String(f.gradeName ?? '*').trim() || '*'
      const className = String(f.className ?? '*').trim() || '*'
      const dayOfWeek = Number(f.dayOfWeek)
      const periodNo = Number(f.periodNo)
      const action = f.action === 'FORCED' ? 'FORCED' : 'BLOCKED'
      const subjectName = typeof f.subjectName === 'string' ? f.subjectName.trim() : undefined
      const label = typeof f.label === 'string' ? f.label.trim() : undefined
      checkNoId(gradeName, '固排设置')
      checkNoId(className, '固排设置')
      checkNoId(subjectName, '固排设置')
      checkNoId(label, '固排设置')
      if (!Number.isInteger(dayOfWeek) || dayOfWeek < 1 || dayOfWeek > 7 || !Number.isInteger(periodNo) || periodNo < 1 || periodNo > 16) {
        throw new Error(`第 ${i + 1} 条固排/禁排节次无效`)
      }
      return { gradeName, className, dayOfWeek, periodNo, action, ...(subjectName ? { subjectName } : {}), ...(label ? { label } : {}) }
    })
  }
  function sanitizeRoomCaps(raw: unknown): RoomCapacityItem[] {
    if (!Array.isArray(raw)) throw new Error('专用场地容量设置格式不正确')
    return raw.map((rc, i) => {
      if (!isPlainObj(rc) || !Array.isArray(rc.subjects)) throw new Error(`第 ${i + 1} 条场地容量格式无效`)
      const roomType = String(rc.roomType ?? '').trim()
      checkNoId(roomType, '场地名称')
      const subjects = rc.subjects.map(s => { const t = String(s).trim(); checkNoId(t, '场地学科'); return t }).filter(Boolean)
      const maxConcurrentClasses = Number(rc.maxConcurrentClasses)
      return {
        roomType,
        subjects,
        maxConcurrentClasses: Number.isInteger(maxConcurrentClasses) && maxConcurrentClasses >= 0 ? maxConcurrentClasses : 0,
      }
    })
  }

  function saveConfig(
    schoolUid: string,
    termUid: string,
    actor: Actor,
    patch: {
      enabled?: unknown
      daysPerWeek?: unknown
      weekMode?: unknown
      periods?: unknown
      assignments?: unknown
      subjectRules?: unknown
      teacherRules?: unknown
      fixedSlots?: unknown
      groups?: unknown
      roomCaps?: unknown
    },
  ) {
    const current = getOrInitConfig(schoolUid, termUid)
    const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled
    const daysPerWeek = patch.daysPerWeek !== undefined ? Number(patch.daysPerWeek) : current.daysPerWeek
    if (!Number.isInteger(daysPerWeek) || daysPerWeek < 5 || daysPerWeek > 7) {
      throw new Error('每周上课天数须为 5～7 天')
    }
    const weekMode: WeekMode =
      patch.weekMode === 'SINGLE_WEEK' || patch.weekMode === 'DOUBLE_WEEK' || patch.weekMode === 'MIXED'
        ? patch.weekMode
        : current.weekMode

    let periods = current.periods
    if (patch.periods !== undefined) {
      if (!Array.isArray(patch.periods) || patch.periods.length === 0 || patch.periods.length > 16) {
        throw new Error('每天节次数须在 1～16 节之间')
      }
      periods = (patch.periods as PeriodSlotConfig[]).map((p, idx) => {
        if (!isPlainObj(p)) throw new Error(`第 ${idx + 1} 节配置格式无效`)
        const label = String(p.label ?? `第${idx + 1}节`).trim() || `第${idx + 1}节`
        checkNoId(label, '节次名称')
        return {
          periodNo: idx + 1,
          label,
          segment: (['MORNING_READ', 'MORNING', 'AFTERNOON', 'EVENING'].includes(String(p.segment)) ? p.segment : 'MORNING') as PeriodSlotConfig['segment'],
          schedulable: Boolean(p.schedulable),
        }
      })
    }

    let assignments = patch.assignments !== undefined
      ? normalizeAssignments(schoolUid, patch.assignments)
      : current.assignments

    // If turning on smart timetable when assignments are empty, pull existing teaching records automatically
    if (enabled && assignments.length === 0) {
      const pulled = readTeachingRecordsAsAssignments(schoolUid, termUid)
      if (pulled.length > 0) assignments = pulled
    }

    const subjectRules = patch.subjectRules !== undefined ? sanitizeSubjectRules(patch.subjectRules) : current.subjectRules
    const teacherRules = patch.teacherRules !== undefined ? sanitizeTeacherRules(schoolUid, patch.teacherRules) : current.teacherRules
    const fixedSlots = patch.fixedSlots !== undefined ? sanitizeFixedSlots(patch.fixedSlots) : current.fixedSlots
    const groups = patch.groups !== undefined ? sanitizeGroups(patch.groups) : current.groups
    const roomCaps = patch.roomCaps !== undefined ? sanitizeRoomCaps(patch.roomCaps) : current.roomCaps

    const stamp = localText(now())
    let syncedTeacherCellsCount = 0
    db.transaction(() => {
      db.prepare(`
        UPDATE acad_timetable_configs
        SET enabled = ?, days_per_week = ?, week_mode = ?,
            periods_json = ?, assignments_json = ?, subject_rules_json = ?,
            teacher_rules_json = ?, fixed_slots_json = ?, groups_json = ?, room_caps_json = ?,
            updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
        WHERE school_uid = ? AND term_uid = ?
      `).run(
        enabled ? 1 : 0,
        daysPerWeek,
        weekMode,
        JSON.stringify(periods),
        JSON.stringify(assignments),
        JSON.stringify(subjectRules),
        JSON.stringify(teacherRules),
        JSON.stringify(fixedSlots),
        JSON.stringify(groups),
        JSON.stringify(roomCaps),
        actor.accountUid,
        actor.name,
        stamp,
        schoolUid,
        termUid,
      )

      // Sync changed teachers in assignments to existing plan cells (without moving any slots)
      if (patch.assignments !== undefined) {
        const updateCellTeacher = db.prepare(`
          UPDATE acad_timetable_cells
          SET person_uid = ?, teacher_name = ?
          WHERE school_uid = ? AND term_uid = ? AND grade_name = ? AND class_name = ? AND subject_name = ?
            AND (coalesce(person_uid, '') <> ? OR teacher_name <> ?)
        `)
        for (const a of assignments) {
          const nextUid = a.personUid || null
          const nextUidCmp = a.personUid || ''
          const nextName = a.teacherName || ''
          const res = updateCellTeacher.run(
            nextUid,
            nextName,
            schoolUid,
            termUid,
            a.gradeName,
            a.className,
            a.subjectName,
            nextUidCmp,
            nextName,
          )
          syncedTeacherCellsCount += res.changes
        }
        if (syncedTeacherCellsCount > 0) {
          const updatedConfig = getOrInitConfig(schoolUid, termUid)
          const planRows = listPlans(schoolUid, termUid)
          const updatePlanScores = db.prepare(
            'UPDATE acad_timetable_plans SET b_score = ?, c_score = ?, violations_json = ?, updated_at = ? WHERE plan_uid = ? AND school_uid = ?',
          )
          for (const pl of planRows) {
            const pCells = getPlanCells(schoolUid, pl.planUid)
            const scores = scoreTimetableCells(updatedConfig, pCells)
            const conflicts = findPlanConflicts(updatedConfig, pCells)
            const hardMsgs = conflicts.filter(c => c.level === 'ERROR').map(c => c.message)
            updatePlanScores.run(scores.bScore, scores.cScore, JSON.stringify(hardMsgs), stamp, pl.planUid, schoolUid)
          }
        }
      }

      // When smart timetable is enabled, automatically sync its assignments to HR teaching records!
      if (enabled) {
        syncAssignmentsToTeachingRecords(schoolUid, termUid, assignments, actor)
      }
    }).immediate()

    return {
      ...getWorkspace(schoolUid, termUid),
      syncedTeacherCellsCount,
    }
  }

  const gradePromotionMap: Record<string, string | null> = {
    小班: '中班',
    中班: '大班',
    大班: null,
    一年级: '二年级',
    二年级: '三年级',
    三年级: '四年级',
    四年级: '五年级',
    五年级: '六年级',
    六年级: null,
    七年级: '八年级',
    八年级: '九年级',
    九年级: null,
    高一: '高二',
    高二: '高三',
    高三: null,
  }

  function promoteGradeName(gradeName: string): { nextGrade: string | null; graduated: boolean } {
    if (gradeName in gradePromotionMap) {
      const next = gradePromotionMap[gradeName]!
      return { nextGrade: next, graduated: next === null }
    }
    return { nextGrade: gradeName, graduated: false }
  }

  function pullAssignmentsFromTeaching(
    schoolUid: string,
    termUid: string,
    sourceTermUid: string,
    actor: Actor,
    options: {
      promoteGrade?: boolean
      includeSchedule?: boolean
      mergeMode?: 'replace' | 'fill_empty'
    } = {},
  ) {
    const targetConfig = getOrInitConfig(schoolUid, termUid)
    const effectiveSourceTermUid = sourceTermUid || termUid
    const promoteGrade = options.promoteGrade === true
    const includeSchedule = options.includeSchedule === true
    const mergeMode = options.mergeMode === 'fill_empty' ? 'fill_empty' : 'replace'

    // Read source term's timetable config if it exists
    const sourceCfgRow = db.prepare<[string, string], ConfigRow>(
      'SELECT * FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
    ).get(schoolUid, effectiveSourceTermUid)
    const sourceCfg = sourceCfgRow ? decodeConfig(sourceCfgRow) : null

    // Prefer source term's timetable assignments when pulling from another term; fallback to HR teaching records
    let rawPulled: TeachingAssignmentItem[] = []
    if (effectiveSourceTermUid !== termUid && sourceCfg && sourceCfg.assignments.length > 0) {
      rawPulled = sourceCfg.assignments.map(a => ({ ...a }))
    } else {
      rawPulled = readTeachingRecordsAsAssignments(schoolUid, effectiveSourceTermUid)
    }
    if (rawPulled.length === 0) {
      throw new Error('所选学期暂无可带入的任课情况记录')
    }

    const activeTeachers = new Map(listActiveTeachers(schoolUid).map(t => [t.personUid, t.name]))
    let skippedGraduatedCount = 0
    let clearedInactiveTeacherCount = 0

    const transformed: TeachingAssignmentItem[] = []
    const seenKeys = new Set<string>()
    for (const item of rawPulled) {
      let nextGrade = item.gradeName
      if (promoteGrade) {
        const p = promoteGradeName(item.gradeName)
        if (p.graduated || !p.nextGrade) {
          skippedGraduatedCount += 1
          continue
        }
        nextGrade = p.nextGrade
      }

      const key = `${nextGrade}||${item.className}||${item.subjectName}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)

      let personUid = item.personUid || ''
      let teacherName = item.teacherName || ''
      if (personUid && activeTeachers.has(personUid)) {
        teacherName = activeTeachers.get(personUid)!
      } else if (personUid || teacherName) {
        personUid = ''
        teacherName = ''
        clearedInactiveTeacherCount += 1
      }

      transformed.push({
        ...item,
        gradeName: nextGrade,
        personUid,
        teacherName,
      })
    }

    if (transformed.length === 0) {
      throw new Error(
        skippedGraduatedCount > 0
          ? '所选学期的班级均为毕业年级，升年级后无可带入的任课记录'
          : '所选学期暂无可带入的任课情况记录',
      )
    }

    let finalAssignments: TeachingAssignmentItem[]
    if (mergeMode === 'fill_empty' && targetConfig.assignments.length > 0) {
      const existingKeys = new Set(
        targetConfig.assignments.map(a => `${a.gradeName}||${a.className}||${a.subjectName}`),
      )
      finalAssignments = [
        ...targetConfig.assignments,
        ...transformed.filter(a => !existingKeys.has(`${a.gradeName}||${a.className}||${a.subjectName}`)),
      ]
    } else {
      finalAssignments = transformed
    }

    const patch: {
      assignments: TeachingAssignmentItem[]
      daysPerWeek?: number
      weekMode?: WeekMode
      periods?: PeriodSlotConfig[]
    } = { assignments: finalAssignments }

    let scheduleCopied = false
    if (includeSchedule && sourceCfg && sourceCfg.periods.length > 0) {
      patch.daysPerWeek = sourceCfg.daysPerWeek
      patch.weekMode = sourceCfg.weekMode
      patch.periods = sourceCfg.periods
      scheduleCopied = true
    }

    const workspace = saveConfig(schoolUid, termUid, actor, patch)
    const presentGrades = new Set(finalAssignments.map(a => a.gradeName))
    const missingEntryGrades: string[] = []
    if (promoteGrade) {
      if (['二年级', '三年级', '四年级', '五年级', '六年级'].some(g => presentGrades.has(g)) && !presentGrades.has('一年级')) missingEntryGrades.push('一年级')
      if (['八年级', '九年级'].some(g => presentGrades.has(g)) && !presentGrades.has('七年级')) missingEntryGrades.push('七年级')
      if (['高二', '高三'].some(g => presentGrades.has(g)) && !presentGrades.has('高一')) missingEntryGrades.push('高一')
      if (['中班', '大班'].some(g => presentGrades.has(g)) && !presentGrades.has('小班')) missingEntryGrades.push('小班')
    }
    return {
      ...workspace,
      pullSummary: {
        importedCount: transformed.length,
        skippedGraduatedCount,
        clearedInactiveTeacherCount,
        scheduleCopied,
        missingEntryGrades,
      },
    }
  }

  async function generatePlan(
    schoolUid: string,
    termUid: string,
    actor: Actor,
    options: {
      planName?: string
      keepLockedFromPlanUid?: string
      timeLimitMs?: number
      publishImmediately?: boolean
    } = {},
  ) {
    const config = getOrInitConfig(schoolUid, termUid)
    if (config.assignments.length === 0) {
      throw new Error('请先在第一步配置本学期各班级的课程、周课时与任课教师')
    }
    const rawPlanName = (options.planName ?? '').trim()
    checkNoId(rawPlanName, '方案名称')
    const expectedUpdatedAt = config.updatedAt
    const lockedCells = options.keepLockedFromPlanUid
      ? getPlanCells(schoolUid, options.keepLockedFromPlanUid).filter(c => c.locked)
      : []

    const solved = await runSolveTimetableInWorker({
      config,
      lockedCells,
      timeLimitMs: Math.max(1000, Math.min(Number(options.timeLimitMs ?? 12_000) || 12_000, 15_000)),
    })

    const stamp = localText(now())
    const planUid = 'ttplan_' + randomUUID()
    const existingPlans = listPlans(schoolUid, termUid)
    const publish = options.publishImmediately !== false || existingPlans.length === 0
    const planName = rawPlanName || `排课方案 ${existingPlans.length + 1}（${stamp.slice(5, 16)}）`

    db.transaction(() => {
      const latestCfg = db.prepare<[string, string], { updated_at: string }>(
        'SELECT updated_at FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
      ).get(schoolUid, termUid)
      if (latestCfg && latestCfg.updated_at !== expectedUpdatedAt) {
        throw new Error('自动排课期间任课或规则设置已发生变化，请重新生成课表')
      }
      // Enable smart timetable and sync assignments to teaching records
      db.prepare(`
        UPDATE acad_timetable_configs
        SET enabled = 1, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
        WHERE school_uid = ? AND term_uid = ?
      `).run(actor.accountUid, actor.name, stamp, schoolUid, termUid)

      syncAssignmentsToTeachingRecords(schoolUid, termUid, config.assignments, actor)

      if (publish) {
        db.prepare('UPDATE acad_timetable_plans SET is_published = 0 WHERE school_uid = ? AND term_uid = ?')
          .run(schoolUid, termUid)
      }

      db.prepare(`
        INSERT INTO acad_timetable_plans (
          plan_uid, school_uid, term_uid, plan_name, is_published,
          b_score, c_score, total_lessons, assigned_count, elapsed_ms,
          violations_json, created_by_account_uid, created_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        planUid,
        schoolUid,
        termUid,
        planName,
        publish ? 1 : 0,
        solved.bScore,
        solved.cScore,
        solved.totalLessons,
        solved.assignedCount,
        solved.elapsedMs,
        JSON.stringify(solved.violations),
        actor.accountUid,
        actor.name,
        stamp,
        stamp,
      )

      const insertCell = db.prepare(`
        INSERT INTO acad_timetable_cells (
          cell_uid, plan_uid, school_uid, term_uid,
          grade_name, class_name, subject_name, person_uid, teacher_name,
          day_of_week, period_no, week_type, locked, remark
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)

      for (const c of solved.cells) {
        insertCell.run(
          'ttcell_' + randomUUID(),
          planUid,
          schoolUid,
          termUid,
          c.gradeName,
          c.className,
          c.subjectName,
          c.personUid,
          c.teacherName,
          c.dayOfWeek,
          c.periodNo,
          c.weekType,
          c.locked ? 1 : 0,
          c.remark ?? null,
        )
      }
    }).immediate()

    return {
      solved,
      workspace: getWorkspace(schoolUid, termUid, planUid),
    }
  }

  function evaluateSwap(
    schoolUid: string,
    planUid: string,
    source: { gradeName: string; className: string; dayOfWeek: number; periodNo: number },
  ): CandidateSlotEvaluation[] {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    const config = getOrInitConfig(schoolUid, plan.term_uid)
    const cells = getPlanCells(schoolUid, planUid)
    return evaluateCandidateSlots(config, cells, source)
  }

  function moveOrSwapCell(
    schoolUid: string,
    planUid: string,
    input: {
      gradeName: string
      className: string
      fromDay: number
      fromPeriod: number
      toDay: number
      toPeriod: number
      forceHardConflict?: boolean
    },
  ) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    if (input.fromDay === input.toDay && input.fromPeriod === input.toPeriod) {
      return getWorkspace(schoolUid, plan.term_uid, planUid)
    }

    const candidates = evaluateSwap(schoolUid, planUid, {
      gradeName: input.gradeName,
      className: input.className,
      dayOfWeek: input.fromDay,
      periodNo: input.fromPeriod,
    })
    const targetEval = candidates.find(c => c.dayOfWeek === input.toDay && c.periodNo === input.toPeriod)
    if (!targetEval) throw new Error('目标节次不可排课')
    if (targetEval.color === 'RED' && !input.forceHardConflict) {
      throw new Error(`存在硬冲突，无法直接调课：${targetEval.reasons.join('；')}`)
    }

    const cells = getPlanCells(schoolUid, planUid)
    const sourceCell = cells.find(
      c =>
        c.gradeName === input.gradeName
        && c.className === input.className
        && c.dayOfWeek === input.fromDay
        && c.periodNo === input.fromPeriod,
    )
    if (!sourceCell?.cellUid) throw new Error('未找到要移动的起始课程')
    if (sourceCell.locked) throw new Error('该课程已锁定，请先解锁再调课')

    const weekOverlap = (a: WeekType, b: WeekType) => a === 'BOTH' || b === 'BOTH' || a === b
    const destCells = cells.filter(
      c =>
        c.gradeName === input.gradeName
        && c.className === input.className
        && c.dayOfWeek === input.toDay
        && c.periodNo === input.toPeriod
        && weekOverlap(sourceCell.weekType, c.weekType),
    )
    if (destCells.some(c => c.locked)) throw new Error('目标节次课程已锁定，请先解锁再调课')
    // Check that moving destCells back to (fromDay, fromPeriod) will not collide with another remaining cell in the source slot
    const remainingAtSource = cells.filter(
      c =>
        c.cellUid !== sourceCell.cellUid
        && c.gradeName === input.gradeName
        && c.className === input.className
        && c.dayOfWeek === input.fromDay
        && c.periodNo === input.fromPeriod,
    )
    for (const dCell of destCells) {
      if (remainingAtSource.some(r => weekOverlap(r.weekType, dCell.weekType))) {
        throw new Error(`调换后「${dCell.subjectName}」将与原节次单双周课程冲突，请先分别调整单双周课程`)
      }
    }

    const stamp = localText(now())
    db.transaction(() => {
      db.prepare('UPDATE acad_timetable_cells SET day_of_week = ?, period_no = ? WHERE cell_uid = ? AND school_uid = ?')
        .run(input.toDay, input.toPeriod, sourceCell.cellUid!, schoolUid)
      for (const dCell of destCells) {
        if (dCell.cellUid) {
          db.prepare('UPDATE acad_timetable_cells SET day_of_week = ?, period_no = ? WHERE cell_uid = ? AND school_uid = ?')
            .run(input.fromDay, input.fromPeriod, dCell.cellUid, schoolUid)
        }
      }
      const updatedCells = getPlanCells(schoolUid, planUid)
      const config = getOrInitConfig(schoolUid, plan.term_uid)
      const scores = scoreTimetableCells(config, updatedCells)
      db.prepare('UPDATE acad_timetable_plans SET b_score = ?, c_score = ?, updated_at = ? WHERE plan_uid = ? AND school_uid = ?')
        .run(scores.bScore, scores.cScore, stamp, planUid, schoolUid)
    }).immediate()

    return getWorkspace(schoolUid, plan.term_uid, planUid)
  }

  function toggleCellLock(schoolUid: string, planUid: string, cellUid: string, locked: boolean) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    db.prepare('UPDATE acad_timetable_cells SET locked = ? WHERE school_uid = ? AND plan_uid = ? AND cell_uid = ?')
      .run(locked ? 1 : 0, schoolUid, planUid, cellUid)
    return getWorkspace(schoolUid, plan.term_uid, planUid)
  }

  function placeCell(
    schoolUid: string,
    planUid: string,
    input: {
      gradeName: string
      className: string
      subjectName: string
      dayOfWeek: number
      periodNo: number
      weekType?: WeekType
    },
  ) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')

    const config = getOrInitConfig(schoolUid, plan.term_uid)
    const schedulablePeriods = new Set(config.periods.filter(p => p.schedulable).map(p => p.periodNo))
    if (!Number.isInteger(input.dayOfWeek) || input.dayOfWeek < 1 || input.dayOfWeek > config.daysPerWeek) {
      throw new Error('星期超出本学期上课天数范围')
    }
    if (!Number.isInteger(input.periodNo) || !schedulablePeriods.has(input.periodNo)) {
      throw new Error('所选节次不可排课')
    }

    const gradeName = input.gradeName.trim()
    const className = input.className.trim()
    const subjectName = input.subjectName.trim()
    const assignment = config.assignments.find(
      a => a.gradeName === gradeName && a.className === className && a.subjectName === subjectName,
    )
    if (!assignment) {
      throw new Error('任课设置中未找到该班级的此学科')
    }

    const weekType: WeekType =
      input.weekType === 'SINGLE' || input.weekType === 'DOUBLE' ? input.weekType : 'BOTH'

    const existingCells = getPlanCells(schoolUid, planUid)
    const occupied = existingCells.some(
      c =>
        c.gradeName === gradeName
        && c.className === className
        && c.dayOfWeek === input.dayOfWeek
        && c.periodNo === input.periodNo
        && (c.weekType === 'BOTH' || weekType === 'BOTH' || c.weekType === weekType),
    )
    if (occupied) {
      throw new Error('该节次已有课程，请先移除或选择空节次')
    }

    const stamp = localText(now())
    db.transaction(() => {
      db.prepare(`
        INSERT INTO acad_timetable_cells (
          cell_uid, plan_uid, school_uid, term_uid,
          grade_name, class_name, subject_name, person_uid, teacher_name,
          day_of_week, period_no, week_type, locked, remark
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
      `).run(
        'ttcell_' + randomUUID(),
        planUid,
        schoolUid,
        plan.term_uid,
        gradeName,
        className,
        subjectName,
        assignment.personUid || null,
        assignment.teacherName || '',
        input.dayOfWeek,
        input.periodNo,
        weekType,
      )
      const updatedCells = getPlanCells(schoolUid, planUid)
      const scores = scoreTimetableCells(config, updatedCells)
      db.prepare('UPDATE acad_timetable_plans SET assigned_count = ?, b_score = ?, c_score = ?, updated_at = ? WHERE plan_uid = ? AND school_uid = ?')
        .run(updatedCells.length, scores.bScore, scores.cScore, stamp, planUid, schoolUid)
    }).immediate()

    return getWorkspace(schoolUid, plan.term_uid, planUid)
  }

  function removeCell(schoolUid: string, planUid: string, cellUid: string) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')

    const cell = db.prepare<[string, string, string], { cell_uid: string; locked: number }>(
      'SELECT cell_uid, locked FROM acad_timetable_cells WHERE school_uid = ? AND plan_uid = ? AND cell_uid = ?',
    ).get(schoolUid, planUid, cellUid)
    if (!cell) throw new Error('未找到要移除的课表节次')
    if (cell.locked === 1) throw new Error('该课程已锁定，请先解锁后再移除')

    const stamp = localText(now())
    db.transaction(() => {
      db.prepare('DELETE FROM acad_timetable_cells WHERE school_uid = ? AND plan_uid = ? AND cell_uid = ?')
        .run(schoolUid, planUid, cellUid)
      const updatedCells = getPlanCells(schoolUid, planUid)
      const config = getOrInitConfig(schoolUid, plan.term_uid)
      const scores = scoreTimetableCells(config, updatedCells)
      db.prepare('UPDATE acad_timetable_plans SET assigned_count = ?, b_score = ?, c_score = ?, updated_at = ? WHERE plan_uid = ? AND school_uid = ?')
        .run(updatedCells.length, scores.bScore, scores.cScore, stamp, planUid, schoolUid)
    }).immediate()

    return getWorkspace(schoolUid, plan.term_uid, planUid)
  }

  function publishPlan(schoolUid: string, planUid: string, actor: Actor) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    const stamp = localText(now())
    const config = getOrInitConfig(schoolUid, plan.term_uid)

    db.transaction(() => {
      db.prepare('UPDATE acad_timetable_plans SET is_published = 0 WHERE school_uid = ? AND term_uid = ?')
        .run(schoolUid, plan.term_uid)
      db.prepare('UPDATE acad_timetable_plans SET is_published = 1, updated_at = ? WHERE school_uid = ? AND plan_uid = ?')
        .run(stamp, schoolUid, planUid)
      db.prepare('UPDATE acad_timetable_configs SET enabled = 1, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE school_uid = ? AND term_uid = ?')
        .run(actor.accountUid, actor.name, stamp, schoolUid, plan.term_uid)
      syncAssignmentsToTeachingRecords(schoolUid, plan.term_uid, config.assignments, actor)
    }).immediate()

    return getWorkspace(schoolUid, plan.term_uid, planUid)
  }

  function deletePlan(schoolUid: string, planUid: string) {
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    db.prepare('DELETE FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?')
      .run(schoolUid, planUid)
    return getWorkspace(schoolUid, plan.term_uid)
  }

  async function buildTimetableExcel(
    schoolUid: string,
    planUid: string,
    mode: 'class' | 'teacher' | 'master',
    filterKey?: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const school = db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
    if (!school) throw new Error('学校不存在')
    const plan = db.prepare<[string, string], PlanRow>(
      'SELECT * FROM acad_timetable_plans WHERE school_uid = ? AND plan_uid = ?',
    ).get(schoolUid, planUid)
    if (!plan) throw new Error('排课方案不存在')
    const term = db.prepare<[string], { term_name: string }>('SELECT term_name FROM acad_terms WHERE term_uid = ?').get(plan.term_uid)
    const termName = term?.term_name ?? '当前学期'
    const config = getOrInitConfig(schoolUid, plan.term_uid)
    const cells = getPlanCells(schoolUid, planUid)
    const periods = config.periods.filter(p => p.schedulable)
    const days = Array.from({ length: config.daysPerWeek }, (_, i) => i + 1)

    const workbook = new ExcelJS.Workbook()
    workbook.creator = '老九办公云平台'
    workbook.created = new Date()

    if (mode === 'class') {
      // Collect distinct classes
      const classSet = new Map<string, { gradeName: string; className: string; headTeacher: string }>()
      for (const a of config.assignments) {
        const k = `${a.gradeName}||${a.className}`
        let item = classSet.get(k)
        if (!item) {
          item = { gradeName: a.gradeName, className: a.className, headTeacher: '' }
          classSet.set(k, item)
        }
        if (a.isHeadTeacher && a.teacherName) item.headTeacher = a.teacherName
      }
      for (const c of cells) {
        const k = `${c.gradeName}||${c.className}`
        if (!classSet.has(k)) classSet.set(k, { gradeName: c.gradeName, className: c.className, headTeacher: '' })
      }
      let classes = [...classSet.values()].sort(compareGradeClass)
      if (filterKey) {
        classes = classes.filter(c => `${c.gradeName}${c.className}` === filterKey || `${c.gradeName}||${c.className}` === filterKey)
      }

      const sheet = workbook.addWorksheet('班级课表')
      const colCount = 2 + days.length
      let curRow = 1

      for (const cls of classes) {
        const label = `${cls.gradeName}${cls.className}`
        sheet.mergeCells(curRow, 1, curRow, colCount)
        sheet.getCell(curRow, 1).value = `${school.name} · ${termName} · ${label} 课程表`
        sheet.getCell(curRow, 1).font = { name: 'SimSun', size: 14, bold: true }
        sheet.getCell(curRow, 1).alignment = { horizontal: 'center', vertical: 'middle' }
        curRow += 1

        sheet.mergeCells(curRow, 1, curRow, colCount)
        sheet.getCell(curRow, 1).value = `班主任：${cls.headTeacher || '—'}    方案：${plan.plan_name}`
        sheet.getCell(curRow, 1).font = { name: 'SimSun', size: 10 }
        curRow += 1

        const headers = ['时段', '节次', ...days.map(d => dayNames[d] || `周${d}`)]
        headers.forEach((h, i) => {
          const cell = sheet.getCell(curRow, i + 1)
          cell.value = h
          cell.font = { name: 'SimSun', size: 10, bold: true }
          cell.alignment = { horizontal: 'center', vertical: 'middle' }
        })
        curRow += 1

        for (const p of periods) {
          const segLabel = p.segment === 'MORNING_READ' ? '早读' : p.segment === 'MORNING' ? '上午' : p.segment === 'AFTERNOON' ? '下午' : '晚自习'
          sheet.getCell(curRow, 1).value = segLabel
          sheet.getCell(curRow, 2).value = p.label
          sheet.getCell(curRow, 1).alignment = { horizontal: 'center', vertical: 'middle' }
          sheet.getCell(curRow, 2).alignment = { horizontal: 'center', vertical: 'middle' }

          days.forEach((d, dIdx) => {
            const matches = cells.filter(
              c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === d && c.periodNo === p.periodNo,
            )
            const text = matches
              .map(m => {
                const wt = m.weekType === 'SINGLE' ? '[单]' : m.weekType === 'DOUBLE' ? '[双]' : ''
                return `${wt}${m.subjectName}${m.teacherName ? `（${m.teacherName}）` : ''}`
              })
              .join(' / ')
            const cell = sheet.getCell(curRow, 3 + dIdx)
            cell.value = text
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
          })
          sheet.getRow(curRow).height = 24
          curRow += 1
        }
        curRow += 1
      }

      for (let c = 1; c <= colCount; c++) {
        sheet.getColumn(c).width = c <= 2 ? 12 : 20
      }

      const buf = await workbook.xlsx.writeBuffer()
      return {
        filename: `${school.name}-${termName}-班级课表.xlsx`,
        buffer: Buffer.from(buf),
      }
    }

    if (mode === 'teacher') {
      const teacherSet = new Map<string, { personUid: string; teacherName: string }>()
      for (const c of cells) {
        if (c.personUid || c.teacherName) {
          const k = c.personUid || c.teacherName
          if (!teacherSet.has(k)) teacherSet.set(k, { personUid: c.personUid ?? '', teacherName: c.teacherName || k })
        }
      }
      let teachers = [...teacherSet.values()].sort((a, b) => pinyinCollator.compare(a.teacherName, b.teacherName))
      if (filterKey) {
        teachers = teachers.filter(t => t.personUid === filterKey || t.teacherName === filterKey)
      }

      const sheet = workbook.addWorksheet('教师课表')
      const colCount = 1 + days.length
      let curRow = 1

      for (const t of teachers) {
        const tCells = cells.filter(c => (t.personUid ? c.personUid === t.personUid : c.teacherName === t.teacherName))
        sheet.mergeCells(curRow, 1, curRow, colCount)
        sheet.getCell(curRow, 1).value = `${school.name} · ${termName} · ${t.teacherName} 老师任课表（共 ${tCells.length} 节/周）`
        sheet.getCell(curRow, 1).font = { name: 'SimSun', size: 13, bold: true }
        sheet.getCell(curRow, 1).alignment = { horizontal: 'center', vertical: 'middle' }
        curRow += 1

        const headers = ['节次', ...days.map(d => dayNames[d] || `周${d}`)]
        headers.forEach((h, i) => {
          const cell = sheet.getCell(curRow, i + 1)
          cell.value = h
          cell.font = { name: 'SimSun', size: 10, bold: true }
          cell.alignment = { horizontal: 'center', vertical: 'middle' }
        })
        curRow += 1

        for (const p of periods) {
          sheet.getCell(curRow, 1).value = p.label
          sheet.getCell(curRow, 1).alignment = { horizontal: 'center', vertical: 'middle' }
          days.forEach((d, dIdx) => {
            const matches = tCells.filter(c => c.dayOfWeek === d && c.periodNo === p.periodNo)
            const text = matches
              .map(m => `${m.gradeName}${m.className}·${m.subjectName}`)
              .join(' / ')
            const cell = sheet.getCell(curRow, 2 + dIdx)
            cell.value = text
            cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
          })
          sheet.getRow(curRow).height = 22
          curRow += 1
        }
        curRow += 1
      }

      for (let c = 1; c <= colCount; c++) {
        sheet.getColumn(c).width = c === 1 ? 14 : 22
      }

      const buf = await workbook.xlsx.writeBuffer()
      return {
        filename: `${school.name}-${termName}-教师课表.xlsx`,
        buffer: Buffer.from(buf),
      }
    }

    // Master timetable (全校总课表：班级 × 星期节次)
    const sheet = workbook.addWorksheet('全校总课表')
    const classSet = new Map<string, { gradeName: string; className: string }>()
    for (const c of cells) {
      const k = `${c.gradeName}||${c.className}`
      if (!classSet.has(k)) classSet.set(k, { gradeName: c.gradeName, className: c.className })
    }
    const classes = [...classSet.values()].sort(compareGradeClass)
    const slotCols: { day: number; periodNo: number; header: string }[] = []
    for (const d of days) {
      for (const p of periods) {
        slotCols.push({ day: d, periodNo: p.periodNo, header: `${dayNames[d] || `周${d}`}·第${p.periodNo}节` })
      }
    }

    const totalCols = 2 + slotCols.length
    sheet.mergeCells(1, 1, 1, Math.max(2, totalCols))
    sheet.getCell(1, 1).value = `${school.name} ${termName} 全校总课程表（${plan.plan_name}）`
    sheet.getCell(2, 1).value = `单位：${school.name}`

    const headers = ['年级', '班级', ...slotCols.map(s => s.header)]
    headers.forEach((h, idx) => {
      sheet.getCell(3, idx + 1).value = h
    })

    classes.forEach((cls, rIdx) => {
      const rowNo = 4 + rIdx
      sheet.getCell(rowNo, 1).value = cls.gradeName
      sheet.getCell(rowNo, 2).value = cls.className
      slotCols.forEach((sc, cIdx) => {
        const matches = cells.filter(
          c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === sc.day && c.periodNo === sc.periodNo,
        )
        sheet.getCell(rowNo, 3 + cIdx).value = matches.length
          ? matches.map(m => {
              const wt = m.weekType === 'SINGLE' ? '[单]' : m.weekType === 'DOUBLE' ? '[双]' : ''
              return `${wt}${m.subjectName}${m.teacherName ? `\n(${m.teacherName})` : ''}`
            }).join(' / ')
          : ''
      })
    })

    styleRegisterSheet(sheet, { columns: totalCols, headerRow: 3, lastRow: Math.max(3, 3 + classes.length) })
    const buf = await workbook.xlsx.writeBuffer()
    return {
      filename: `${school.name}-${termName}-全校总课表.xlsx`,
      buffer: Buffer.from(buf),
    }
  }

  const defaultSpecialtySubjects = [
    '语文', '数学', '英语', '道法', '科学', '音乐', '体育', '美术',
    '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学',
  ]

  function getSpecialties(schoolUid: string) {
    const teachers = listActiveTeachers(schoolUid)
    const bySubjectMap = new Map<string, { personUid: string; name: string; postType: string }[]>()
    let totalAssigned = 0
    for (const t of teachers) {
      if (t.specialtySubject) {
        totalAssigned += 1
        let list = bySubjectMap.get(t.specialtySubject)
        if (!list) { list = []; bySubjectMap.set(t.specialtySubject, list) }
        list.push({ personUid: t.personUid, name: t.name, postType: t.postType })
      }
    }

    const subjectOrder = (a: string, b: string) => {
      const ia = defaultSpecialtySubjects.indexOf(a)
      const ib = defaultSpecialtySubjects.indexOf(b)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return pinyinCollator.compare(a, b)
    }

    const bySubject = [...bySubjectMap.entries()]
      .sort(([a], [b]) => subjectOrder(a, b))
      .map(([subjectName, list]) => ({
        subjectName,
        count: list.length,
        teachers: list,
      }))

    const allSubjects = [...new Set([...defaultSpecialtySubjects, ...bySubjectMap.keys()])].sort(subjectOrder)

    return {
      teachers,
      subjects: allSubjects,
      summary: {
        totalActive: teachers.length,
        totalAssigned,
        totalUnassigned: teachers.length - totalAssigned,
        bySubject,
      },
    }
  }

  function saveSpecialties(
    schoolUid: string,
    actor: Actor,
    items: readonly { personUid: string; subjectName: string | null }[],
  ) {
    if (!hasPlatformMigration(db, 34)) throw new Error('专职教师表尚未初始化（需迁移 034）')
    const activeSet = new Set(listActiveTeachers(schoolUid).map(t => t.personUid))
    const stamp = localText(now())

    const delStmt = db.prepare('DELETE FROM acad_subject_specialties WHERE school_uid = ? AND person_uid = ?')
    const upsertStmt = db.prepare(`
      INSERT INTO acad_subject_specialties (
        school_uid, person_uid, subject_name, updated_by_account_uid, updated_by_name, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, person_uid) DO UPDATE SET
        subject_name = excluded.subject_name,
        updated_by_account_uid = excluded.updated_by_account_uid,
        updated_by_name = excluded.updated_by_name,
        updated_at = excluded.updated_at
    `)

    db.transaction(() => {
      for (const item of items) {
        const personUid = String(item.personUid ?? '').trim()
        if (!personUid || !activeSet.has(personUid)) {
          throw new Error('所选人员不属于本校在职教师')
        }
        const sub = item.subjectName === null || item.subjectName === undefined ? '' : String(item.subjectName).trim()
        if (sub && suspectedIdentity.test(sub)) {
          throw new Error('学科名称中不能包含疑似身份证号码')
        }
        if (sub.length > 40) {
          throw new Error('学科名称不能超过 40 个字')
        }
        if (!sub) {
          delStmt.run(schoolUid, personUid)
        } else {
          upsertStmt.run(schoolUid, personUid, sub, actor.accountUid, actor.name, stamp)
        }
      }
    }).immediate()

    return getSpecialties(schoolUid)
  }

  function autoDetectSpecialties(schoolUid: string, actor: Actor) {
    if (!hasPlatformMigration(db, 34)) throw new Error('专职教师表尚未初始化（需迁移 034）')
    const teachers = listActiveTeachers(schoolUid)
    const unassigned = new Set(teachers.filter(t => !t.specialtySubject).map(t => t.personUid))
    if (unassigned.size === 0) {
      return { ...getSpecialties(schoolUid), detectedCount: 0 }
    }

    // Aggregate weeklyHours per (personUid, subjectName) from latest non-empty timetable config or teaching records
    const allTerms = termService.list(schoolUid).filter(t => t.active).reverse()
    let sourceAssignments: TeachingAssignmentItem[] = []
    for (const term of allTerms) {
      const cfgRow = db.prepare<[string, string], ConfigRow>(
        'SELECT * FROM acad_timetable_configs WHERE school_uid = ? AND term_uid = ?',
      ).get(schoolUid, term.termUid)
      if (cfgRow) {
        const cfg = decodeConfig(cfgRow)
        if (cfg.assignments.length > 0) {
          sourceAssignments = cfg.assignments
          break
        }
      }
      const hrAssign = readTeachingRecordsAsAssignments(schoolUid, term.termUid)
      if (hrAssign.length > 0) {
        sourceAssignments = hrAssign
        break
      }
    }

    const hoursByPersonSubject = new Map<string, Map<string, number>>()
    for (const a of sourceAssignments) {
      if (!a.personUid || !unassigned.has(a.personUid) || !a.subjectName || a.weeklyHours <= 0) continue
      let sm = hoursByPersonSubject.get(a.personUid)
      if (!sm) { sm = new Map(); hoursByPersonSubject.set(a.personUid, sm) }
      sm.set(a.subjectName, (sm.get(a.subjectName) ?? 0) + a.weeklyHours)
    }

    const toSave: { personUid: string; subjectName: string }[] = []
    for (const [personUid, sm] of hoursByPersonSubject.entries()) {
      let bestSub = ''
      let bestHrs = -1
      for (const [sub, hrs] of sm.entries()) {
        if (hrs > bestHrs) {
          bestHrs = hrs
          bestSub = sub
        }
      }
      if (bestSub) toSave.push({ personUid, subjectName: bestSub })
    }

    if (toSave.length > 0) {
      saveSpecialties(schoolUid, actor, toSave)
    }
    return { ...getSpecialties(schoolUid), detectedCount: toSave.length }
  }

  async function buildSpecialtiesExcel(schoolUid: string): Promise<{ filename: string; buffer: Buffer }> {
    const school = db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
    if (!school) throw new Error('学校不存在')
    const data = getSpecialties(schoolUid)

    const workbook = new ExcelJS.Workbook()
    workbook.creator = '老九办公云平台'
    workbook.created = new Date()

    // Sheet 1: 按学科人数统计
    const sumSheet = workbook.addWorksheet('按学科专职教师统计')
    sumSheet.mergeCells(1, 1, 1, 3)
    sumSheet.getCell(1, 1).value = `${school.name} 专职教师统计表`
    sumSheet.getCell(2, 1).value = `在职教师总数：${data.summary.totalActive} 人；已设专职教师：${data.summary.totalAssigned} 人（每人限设 1 个专职学科）`
    sumSheet.mergeCells(2, 1, 2, 3)

    const sumHeaders = ['专职学科', '专职教师人数', '专职教师名单']
    sumHeaders.forEach((h, i) => { sumSheet.getCell(3, i + 1).value = h })

    let r = 4
    for (const row of data.summary.bySubject) {
      sumSheet.getCell(r, 1).value = row.subjectName
      sumSheet.getCell(r, 2).value = row.count
      sumSheet.getCell(r, 3).value = row.teachers.map(t => t.name).join('、')
      r += 1
    }
    sumSheet.getCell(r, 1).value = '合计'
    sumSheet.getCell(r, 2).value = data.summary.totalAssigned
    sumSheet.getCell(r, 3).value = `未设专职：${data.summary.totalUnassigned} 人`
    styleRegisterSheet(sumSheet, { columns: 3, headerRow: 3, lastRow: r })
    sumSheet.getColumn(1).width = 16
    sumSheet.getColumn(2).width = 16
    sumSheet.getColumn(3).width = 50

    // Sheet 2: 专职教师明细
    const detailSheet = workbook.addWorksheet('专职教师明细')
    detailSheet.mergeCells(1, 1, 1, 4)
    detailSheet.getCell(1, 1).value = `${school.name} 专职教师明细表`
    detailSheet.getCell(2, 1).value = `单位：${school.name}`
    const detailHeaders = ['序号', '姓名', '岗位类别', '专职学科']
    detailHeaders.forEach((h, i) => { detailSheet.getCell(3, i + 1).value = h })

    const assignedTeachers = data.teachers.filter(t => t.specialtySubject)
    assignedTeachers.forEach((t, idx) => {
      const rowNo = 4 + idx
      detailSheet.getCell(rowNo, 1).value = idx + 1
      detailSheet.getCell(rowNo, 2).value = t.name
      detailSheet.getCell(rowNo, 3).value = t.postType
      detailSheet.getCell(rowNo, 4).value = t.specialtySubject
    })
    styleRegisterSheet(detailSheet, { columns: 4, headerRow: 3, lastRow: Math.max(3, 3 + assignedTeachers.length) })
    detailSheet.getColumn(1).width = 10
    detailSheet.getColumn(2).width = 16
    detailSheet.getColumn(3).width = 16
    detailSheet.getColumn(4).width = 18

    const buf = await workbook.xlsx.writeBuffer()
    return {
      filename: `${school.name}-专职教师统计表.xlsx`,
      buffer: Buffer.from(buf),
    }
  }

  return {
    getWorkspace,
    getOrInitConfig,
    saveConfig,
    pullAssignmentsFromTeaching,
    generatePlan,
    evaluateSwap,
    moveOrSwapCell,
    toggleCellLock,
    placeCell,
    removeCell,
    publishPlan,
    deletePlan,
    buildTimetableExcel,
    getSpecialties,
    saveSpecialties,
    autoDetectSpecialties,
    buildSpecialtiesExcel,
  }
}
