import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { isAssessmentGrade, isAssessmentYear } from '../../shared/assessment.js'
import { localText } from '../travel/applications.js'

// Annual assessment grades: one row per person per year, every change kept in an append-only history.
export class AssessmentConflictError extends Error {}

export interface AssessmentRow {
  personUid: string; name: string; assessmentUid: string | null; grade: string | null; remark: string | null; revision: number; updatedAt: string | null; updatedBy: string | null
}
export interface AssessmentInput { personUid: string; grade: string; remark?: string | null; baseRevision?: number }

export function createAssessments(db: PlatformDatabase, now: () => number) {
  const people = (schoolUid: string) => db.prepare<[string], { person_uid: string; name: string }>(`
    SELECT p.person_uid, p.name FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    ORDER BY p.name, p.person_uid`).all(schoolUid)

  function list(schoolUid: string, year: number): AssessmentRow[] {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    const existing = new Map(db.prepare<[string, number], { assessment_uid: string; person_uid: string; grade: string; remark: string | null; revision: number; updated_at: string; updated_by_name: string }>(
      'SELECT assessment_uid, person_uid, grade, remark, revision, updated_at, updated_by_name FROM hr_assessments WHERE school_uid = ? AND year = ?').all(schoolUid, year).map(row => [row.person_uid, row]))
    return people(schoolUid).map(person => {
      const row = existing.get(person.person_uid)
      return { personUid: person.person_uid, name: person.name, assessmentUid: row?.assessment_uid ?? null, grade: row?.grade ?? null, remark: row?.remark ?? null,
        revision: row?.revision ?? 0, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by_name ?? null }
    })
  }

  // Saves several people's grades for one year in one transaction; nothing is written if any item is refused.
  function save(schoolUid: string, actor: { accountUid: string; name: string }, year: number, items: AssessmentInput[], source = 'web') {
    if (!isAssessmentYear(year)) throw new Error('考核年度无效')
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) throw new Error('请提交 1 至 1000 条考核')
    const members = new Set(people(schoolUid).map(person => person.person_uid))
    const seen = new Set<string>()
    for (const item of items) {
      if (!item || typeof item.personUid !== 'string' || !members.has(item.personUid)) throw new Error('人员不在本校')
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
      let changed = 0, unchanged = 0
      for (const item of items) {
        const remark = item.remark?.trim() || null
        const current = find.get(item.personUid, year)
        if (item.baseRevision !== undefined && item.baseRevision !== (current?.revision ?? 0)) throw new AssessmentConflictError('考核已被他人修改，请刷新后重新核对')
        if (current && current.grade === item.grade && current.remark === remark) { unchanged += 1; continue }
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
        changed += 1
      }
      return { changed, unchanged }
    })()
  }

  function events(schoolUid: string, assessmentUid: string) {
    const owner = db.prepare<[string, string], { one: number }>('SELECT 1 AS one FROM hr_assessments WHERE assessment_uid = ? AND school_uid = ?').get(assessmentUid, schoolUid)
    if (!owner) return null
    return db.prepare<[string], { revision: number; before_json: string | null; after_json: string; actor_name: string; recorded_at: string }>(
      'SELECT revision, before_json, after_json, actor_name, recorded_at FROM hr_assessment_events WHERE assessment_uid = ? ORDER BY revision').all(assessmentUid)
      .map(row => ({ revision: row.revision, before: row.before_json ? JSON.parse(row.before_json) as Record<string, unknown> : null, after: JSON.parse(row.after_json) as Record<string, unknown>, actorName: row.actor_name, recordedAt: row.recorded_at }))
  }

  return { list, save, events }
}
