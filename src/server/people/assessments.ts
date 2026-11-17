import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { isAssessmentGrade, isAssessmentYear } from '../../shared/assessment.js'
import { localText } from '../travel/applications.js'

// Annual assessment grades: one row per person per year, every change kept in an append-only history.
// Everyone in the school is assessed except retired staff (退休 is excluded). Newcomers and anyone not yet graded default to the
// school's required grade (合格 unless the settings say otherwise). The excellent count is capped; the cap is a setting, editable.
// Once finalized, grades are read-only until the operator un-finalizes with a reason.
export class AssessmentConflictError extends Error {}
export class AssessmentFinalizedError extends Error {}

export interface AssessmentRow {
  personUid: string; name: string; assessmentUid: string | null; grade: string; remark: string | null; revision: number; updatedAt: string | null; updatedBy: string | null; gradeSaved: boolean; retired: boolean
}
export interface AssessmentSummary { total: number; graded: number; ungraded: number; excellent: number; byGrade: Record<string, number> }
export interface AssessmentSettings { requiredGrade: string; excellentCap: number; finalized: boolean; finalizedBy: string | null; finalizedAt: string | null }
export interface AssessmentInput { personUid: string; grade: string; remark?: string | null; baseRevision?: number }

export function createAssessments(db: PlatformDatabase, now: () => number) {
  const hasSettings = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'hr_assessment_settings'").get())
  const stamps = db.prepare<[string], { values_json: string; revision: number; valid_from: string | null; valid_to: string | null }>(
    "SELECT values_json, revision, valid_from, valid_to FROM hr_records WHERE person_uid = ? AND kind = 'employment' ORDER BY revision DESC")
  // Latest known employment status decides who is excluded; a person with no employment record is still assessed.
  const retiredBy = (personUid: string) => {
    for (const row of stamps.all(personUid)) {
      const status = String((JSON.parse(row.values_json) as Record<string, unknown>)['人员状态'] ?? '')
      if (status.includes('退休')) return true
      if (status) return false
    }
    return false
  }
  const eligible = (schoolUid: string) => db.prepare<[string], { person_uid: string; name: string }>(`
    SELECT p.person_uid, p.name FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    ORDER BY p.name, p.person_uid`).all(schoolUid).filter(person => !retiredBy(person.person_uid))

  const insertSettings = db.prepare('INSERT INTO hr_assessment_settings (assessment_settings_uid, school_uid, year, required_grade, excellent_cap, finalized, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT (school_uid, year) DO NOTHING')
  const readSettings = db.prepare<[string, number], { required_grade: string; excellent_cap: number; finalized: number; finalized_by: string | null; finalized_at: string | null }>(
    'SELECT required_grade, excellent_cap, finalized, finalized_by, finalized_at FROM hr_assessment_settings WHERE school_uid = ? AND year = ?')
  function settings(schoolUid: string, year: number): { row: NonNullable<ReturnType<typeof readSettings.get>> | undefined } {
    if (!hasSettings()) return { row: { required_grade: '合格', excellent_cap: 100, finalized: 0, finalized_by: null, finalized_at: null } }
    insertSettings.run('aset_' + randomUUID(), schoolUid, year, '合格', 100, localText(now()))
    return { row: readSettings.get(schoolUid, year) }
  }

  function list(schoolUid: string, year: number) {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    const { row: config } = settings(schoolUid, year)
    const required = config?.required_grade ?? '合格'
    const existing = new Map(db.prepare<[string, number], { assessment_uid: string; person_uid: string; grade: string; remark: string | null; revision: number; updated_at: string; updated_by_name: string }>(
      'SELECT assessment_uid, person_uid, grade, remark, revision, updated_at, updated_by_name FROM hr_assessments WHERE school_uid = ? AND year = ?').all(schoolUid, year).map(row => [row.person_uid, row]))
    const rows: AssessmentRow[] = eligible(schoolUid).map(person => {
      const found = existing.get(person.person_uid)
      return { personUid: person.person_uid, name: person.name, assessmentUid: found?.assessment_uid ?? null,
        grade: found?.grade ?? required, remark: found?.remark ?? null, revision: found?.revision ?? 0, updatedAt: found?.updated_at ?? null,
        updatedBy: found?.updated_by_name ?? null, gradeSaved: Boolean(found), retired: false }
    })
    const byGrade: Record<string, number> = {}
    for (const row of rows) byGrade[row.grade] = (byGrade[row.grade] ?? 0) + 1
    const summary: AssessmentSummary = { total: rows.length, graded: rows.filter(row => row.gradeSaved).length, ungraded: rows.filter(row => !row.gradeSaved).length, excellent: byGrade['优秀'] ?? 0, byGrade }
    return { year, settings: { requiredGrade: required, excellentCap: config?.excellent_cap ?? 100, finalized: (config?.finalized ?? 0) === 1, finalizedBy: config?.finalized_by ?? null, finalizedAt: config?.finalized_at ?? null } as AssessmentSettings,
      rows, summary }
  }

  // Saves several people's grades for one year in one transaction; nothing is written if any item is refused.
  function save(schoolUid: string, actor: { accountUid: string; name: string }, year: number, items: AssessmentInput[], source = 'web') {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) throw new Error('请提交 1 至 1000 条考核')
    const { row: config } = settings(schoolUid, year)
    if (config?.finalized) throw new AssessmentFinalizedError('本年度考核已定稿，不能修改；如需修改请先取消定稿')
    const members = new Map(eligible(schoolUid).map(person => [person.person_uid, person]))
    const seen = new Set<string>()
    for (const item of items) {
      if (!item || typeof item.personUid !== 'string') throw new Error('人员不在本校')
      if (!members.has(item.personUid)) throw new Error('人员不在本校或已退休，不参加本年度考核')
      if (seen.has(item.personUid)) throw new Error('同一个人在本次提交中重复')
      seen.add(item.personUid)
      if (!isAssessmentGrade(item.grade)) throw new Error('考核等次无效')
      if (item.remark != null && (typeof item.remark !== 'string' || item.remark.length > 200)) throw new Error('备注不能超过 200 字')
      if (item.baseRevision !== undefined && (!Number.isSafeInteger(item.baseRevision) || item.baseRevision < 0)) throw new Error('版本号无效')
    }
    const stamp = localText(now())
    const find = db.prepare<[string, number], { assessment_uid: string; grade: string; remark: string | null; revision: number }>(
      'SELECT assessment_uid, grade, remark, revision FROM hr_assessments WHERE person_uid = ? AND year = ?')
    return db.transaction(() => {
      // The cap is a percentage of the eligible staff (max 100); stored as a plain count in the settings table.
      const total = members.size
      const cap = Math.floor((config?.excellent_cap ?? 100) / 100 * total)
      let excellentNow = db.prepare<[string, number], { n: number }>("SELECT count(*) AS n FROM hr_assessments WHERE school_uid = ? AND year = ? AND grade = '优秀'").get(schoolUid, year)?.n ?? 0
      let changed = 0, unchanged = 0
      for (const item of items) {
        const remark = item.remark?.trim() || null
        const current = find.get(item.personUid, year)
        if (item.baseRevision !== undefined && item.baseRevision !== (current?.revision ?? 0)) throw new AssessmentConflictError('考核已被他人修改，请刷新后重新核对')
        const wasExcellent = current?.grade === '优秀'
        const willBeExcellent = item.grade === '优秀'
        if (current && current.grade === item.grade && current.remark === remark) { unchanged += 1; continue }
        const nextExcellent = excellentNow - (wasExcellent ? 1 : 0) + (willBeExcellent ? 1 : 0)
        if (nextExcellent > cap) throw new Error(`优秀人数不能超过上限（${cap} 人），当前已达 ${excellentNow} 人`)
        const revision = (current?.revision ?? 0) + 1
        const uid = current?.assessment_uid ?? 'asm_' + randomUUID()
        const after = { year, grade: item.grade, remark, revision }
        if (current) {
          db.prepare('UPDATE hr_assessments SET grade = ?, remark = ?, revision = ?, source = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE assessment_uid = ?')
            .run(item.grade, remark, revision, source, actor.accountUid, actor.name, stamp, uid)
        } else {
          db.prepare('INSERT INTO hr_assessments (assessment_uid, person_uid, school_uid, year, grade, remark, revision, source, updated_by_account_uid, updated_by_name, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(uid, item.personUid, schoolUid, year, item.grade, remark, revision, source, actor.accountUid, actor.name, stamp)
        }
        db.prepare('INSERT INTO hr_assessment_events (event_uid, assessment_uid, revision, before_json, after_json, actor_account_uid, actor_name, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run('asme_' + randomUUID(), uid, revision, current ? JSON.stringify({ year, grade: current.grade, remark: current.remark, revision: current.revision }) : null, JSON.stringify(after), actor.accountUid, actor.name, stamp)
        excellentNow = nextExcellent
        changed += 1
      }
      return { changed, unchanged }
    })()
  }

  function updateSettings(schoolUid: string, actor: { accountUid: string; name: string }, year: number, patch: { requiredGrade?: string; excellentCap?: number }) {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    const { row: current } = settings(schoolUid, year)
    if (current?.finalized) throw new AssessmentFinalizedError('本年度考核已定稿，不能修改设置')
    const requiredGrade = patch.requiredGrade ?? current?.required_grade ?? '合格'
    const excellentCap = patch.excellentCap ?? current?.excellent_cap ?? 100
    if (!isAssessmentGrade(requiredGrade)) throw new Error('默认等次无效')
    if (!Number.isInteger(excellentCap) || excellentCap < 0 || excellentCap > 100) throw new Error('优秀上限须为 0 至 100 之间的百分数')
    db.prepare('UPDATE hr_assessment_settings SET required_grade = ?, excellent_cap = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE school_uid = ? AND year = ?')
      .run(requiredGrade, excellentCap, actor.accountUid, actor.name, localText(now()), schoolUid, year)
    return { requiredGrade, excellentCap }
  }

  function setFinalized(schoolUid: string, actor: { accountUid: string; name: string }, year: number, finalized: boolean, reason?: string) {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    settings(schoolUid, year)
    if (finalized && reason !== undefined && reason.length > 200) throw new Error('定稿说明不能超过 200 字')
    db.prepare('UPDATE hr_assessment_settings SET finalized = ?, finalized_by = ?, finalized_at = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE school_uid = ? AND year = ?')
      .run(finalized ? 1 : 0, actor.name, localText(now()), actor.accountUid, actor.name, localText(now()), schoolUid, year)
    return { finalized }
  }

  function events(schoolUid: string, assessmentUid: string) {
    const owner = db.prepare<[string, string], { one: number }>('SELECT 1 AS one FROM hr_assessments WHERE assessment_uid = ? AND school_uid = ?').get(assessmentUid, schoolUid)
    if (!owner) return null
    return db.prepare<[string], { revision: number; before_json: string | null; after_json: string; actor_name: string; recorded_at: string }>(
      'SELECT revision, before_json, after_json, actor_name, recorded_at FROM hr_assessment_events WHERE assessment_uid = ? ORDER BY revision').all(assessmentUid)
      .map(row => ({ revision: row.revision, before: row.before_json ? JSON.parse(row.before_json) as Record<string, unknown> : null, after: JSON.parse(row.after_json) as Record<string, unknown>, actorName: row.actor_name, recordedAt: row.recorded_at }))
  }

  return { list, save, updateSettings, setFinalized, events }
}

export type Assessments = ReturnType<typeof createAssessments>
