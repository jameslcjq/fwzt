import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'

export interface AcademicTermInput { termName: string; schoolYear: string; startDate?: string | null; endDate?: string | null; active?: boolean }
export interface AcademicTermRow { termUid: string; schoolUid: string; termName: string; schoolYear: string; startDate: string | null; endDate: string | null; active: boolean; createdAt: string; updatedAt: string }
const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0

export function createAcademicTerms(db: PlatformDatabase, now: () => number) {
  const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'acad_terms'").get())
  const rows = db.prepare<[string], { term_uid: string; school_uid: string; term_name: string; school_year: string; start_date: string | null; end_date: string | null; active: number; created_at: string; updated_at: string }>('SELECT term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at FROM acad_terms WHERE school_uid = ? ORDER BY school_year, term_name')
  const read = db.prepare<[string], { term_uid: string; school_uid: string; term_name: string; school_year: string; start_date: string | null; end_date: string | null; active: number; created_at: string; updated_at: string }>('SELECT term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at FROM acad_terms WHERE term_uid = ?')
  const map = (row: NonNullable<ReturnType<typeof read.get>>) => ({ termUid: row.term_uid, schoolUid: row.school_uid, termName: row.term_name, schoolYear: row.school_year, startDate: row.start_date, endDate: row.end_date, active: row.active === 1, createdAt: row.created_at, updatedAt: row.updated_at })

  function list(schoolUid: string) { if (!hasTable()) return []; return rows.all(schoolUid).map(map) }

  function create(schoolUid: string, actor: { accountUid: string | null; name: string }, input: AcademicTermInput) {
    if (!hasTable()) throw new Error('教务学期登记表未初始化')
    const termName = input.termName.trim()
    const schoolYear = input.schoolYear.trim()
    if (!termName || termName.length > 100 || !schoolYear || schoolYear.length > 40) throw new Error('学期名称和学年不能为空或过长')
    const startDate = input.startDate?.trim() || null
    const endDate = input.endDate?.trim() || null
    if ((startDate && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(startDate)) || (endDate && !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(endDate))) throw new Error('学期日期格式不正确')
    if (startDate && endDate && endDate <= startDate) throw new Error('学期结束日期必须晚于开始日期')
    const stamp = localText(now())
    const uid = 'acad_' + randomUUID()
    try {
      db.prepare('INSERT INTO acad_terms (term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(uid, schoolUid, termName, schoolYear, startDate, endDate, input.active === false ? 0 : 1, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, stamp)
    } catch (error) {
      if (String((error as { code?: string }).code).startsWith('SQLITE_CONSTRAINT')) throw new Error('这个学期名称已存在')
      throw error
    }
    const saved = read.get(uid)
    return saved ? map(saved) : null
  }

  function setActive(termUid: string, active: boolean, actor: { accountUid: string | null; name: string }) {
    if (!hasTable()) throw new Error('教务学期登记表未初始化')
    const row = read.get(termUid)
    if (!row) throw new Error('学期不存在')
    db.prepare('UPDATE acad_terms SET active = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE term_uid = ?').run(active ? 1 : 0, actor.accountUid, actor.name, localText(now()), termUid)
    const saved = read.get(termUid)
    return saved ? map(saved) : null
  }

  function usable(schoolUid: string, termUid: string) {
    if (!hasTable()) return null
    const row = read.get(termUid)
    return row && row.school_uid === schoolUid && row.active === 1 && row.start_date && row.end_date ? map(row) : row && row.school_uid === schoolUid && row.active === 1 ? map(row) : null
  }

  return { list, create, setActive, usable }
}
