import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'

export interface AcademicTermInput { termName: string; schoolYear: string; startDate?: string | null; endDate?: string | null; active?: boolean }
export interface AcademicTermRow { termUid: string; schoolUid: string; termName: string; schoolYear: string; startDate: string | null; endDate: string | null; active: boolean; isCurrent?: boolean; createdAt: string; updatedAt: string }

const chinaOffsetMs = 8 * 60 * 60 * 1000
const chinaParts = (nowMs: number) => {
  const d = new Date(nowMs + chinaOffsetMs)
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, today: d.toISOString().slice(0, 10) }
}

// Automatically ensures preset Spring & Autumn terms for [currentYear, currentYear + 1] exist for the school
// (e.g. in 2026: 2026 年春季学期, 2026 年秋季学期, 2027 年春季学期, 2027 年秋季学期; in 2027: 2027 & 2028, and so on).
export function ensurePresetTerms(db: PlatformDatabase, schoolUid: string, nowMs: number) {
  if (db.readonly || !hasPlatformMigration(db, 28)) return
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'acad_terms'").get()) return
  if (!db.prepare('SELECT 1 FROM org_schools WHERE school_uid = ?').get(schoolUid)) return
  const { year: baseYear, month } = chinaParts(nowMs)
  const stamp = localText(nowMs)
  const insert = db.prepare(`
    INSERT OR IGNORE INTO acad_terms (
      term_uid, school_uid, term_name, school_year, start_date, end_date, active,
      created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, '系统预设', NULL, '系统预设', ?, ?)
  `)
  db.transaction(() => {
    if (month === 1) {
      insert.run(`preset-${schoolUid}-${baseYear - 1}-autumn`, schoolUid, `${baseYear - 1} 年秋季学期`, String(baseYear - 1), `${baseYear - 1}-09-01`, `${baseYear}-01-31`, stamp, stamp)
    }
    for (const yr of [baseYear, baseYear + 1]) {
      insert.run(`preset-${schoolUid}-${yr}-spring`, schoolUid, `${yr} 年春季学期`, String(yr), `${yr}-02-01`, `${yr}-07-31`, stamp, stamp)
      insert.run(`preset-${schoolUid}-${yr}-autumn`, schoolUid, `${yr} 年秋季学期`, String(yr), `${yr}-09-01`, `${yr + 1}-01-31`, stamp, stamp)
    }
  }).immediate()
}

type ActiveTermSummary = { termUid: string; termName: string; schoolYear: string; startDate: string | null; endDate: string | null }

export function currentActiveTerm(db: PlatformDatabase, schoolUid: string, nowMs: number, readOnly = false): ActiveTermSummary | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'acad_terms'").get()) return null
  if (!readOnly) ensurePresetTerms(db, schoolUid, nowMs)
  const active = db.prepare<[string], ActiveTermSummary>(
    'SELECT term_uid AS termUid, term_name AS termName, school_year AS schoolYear, start_date AS startDate, end_date AS endDate FROM acad_terms WHERE school_uid = ? AND active = 1',
  ).all(schoolUid)
  if (!active.length) return null

  const { year, month, today } = chinaParts(nowMs)
  const preferredName = month >= 2 && month <= 7
    ? `${year} 年春季学期`
    : month >= 8
      ? `${year} 年秋季学期`
      : `${year - 1} 年秋季学期`
  const byLatestStart = (a: ActiveTermSummary, b: ActiveTermSummary) =>
    (b.startDate ?? '').localeCompare(a.startDate ?? '') || b.schoolYear.localeCompare(a.schoolYear) || b.termName.localeCompare(a.termName)
  const inBoundedRange = (term: ActiveTermSummary) => Boolean(term.startDate && term.endDate && term.startDate <= today && today <= term.endDate)
  const inOpenRange = (term: ActiveTermSummary) =>
    Boolean((term.startDate && !term.endDate && term.startDate <= today) || (!term.startDate && term.endDate && today <= term.endDate))

  const custom = active.filter(term => !term.termUid.startsWith('preset-'))
  const preset = active.filter(term => term.termUid.startsWith('preset-'))

  // 1. Active custom term whose [startDate, endDate] explicitly covers today.
  const customCurrent = custom.filter(inBoundedRange).sort(byLatestStart)[0]
  if (customCurrent) return customCurrent

  // 2. Active preset term covering today, or the current-season preset during summer/winter breaks (e.g. August -> Autumn).
  const presetCurrent = preset.filter(inBoundedRange).sort(byLatestStart)[0]
    ?? preset.find(term => term.termName === preferredName)
  if (presetCurrent) return presetCurrent

  // 3. Active custom term with a single matching bound or no dates matching the current year.
  const customLoose = custom.filter(inOpenRange).sort(byLatestStart)[0]
    ?? custom.filter(term => !term.startDate && !term.endDate && (term.schoolYear.includes(String(year)) || (month === 1 && term.schoolYear.includes(String(year - 1))))).sort(byLatestStart)[0]
  if (customLoose) return customLoose

  // 4. Fallback when all current-period terms were disabled: pick the nearest term to today rather than the farthest future year.
  const recentlyEnded = active
    .filter(term => Boolean(term.endDate && term.endDate < today))
    .sort((a, b) => (b.endDate ?? '').localeCompare(a.endDate ?? '') || byLatestStart(a, b))[0]
  if (recentlyEnded) return recentlyEnded

  const nearestUpcoming = active
    .filter(term => Boolean(term.startDate && term.startDate > today))
    .sort((a, b) => (a.startDate ?? '').localeCompare(b.startDate ?? '') || a.schoolYear.localeCompare(b.schoolYear))[0]
  if (nearestUpcoming) return nearestUpcoming

  return [...active].sort(byLatestStart)[0] ?? null
}

export function createAcademicTerms(db: PlatformDatabase, now: () => number) {
  const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'acad_terms'").get())
  const rows = db.prepare<[string], { term_uid: string; school_uid: string; term_name: string; school_year: string; start_date: string | null; end_date: string | null; active: number; created_at: string; updated_at: string }>('SELECT term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at FROM acad_terms WHERE school_uid = ? ORDER BY school_year, start_date, term_name')
  const read = db.prepare<[string], { term_uid: string; school_uid: string; term_name: string; school_year: string; start_date: string | null; end_date: string | null; active: number; created_at: string; updated_at: string }>('SELECT term_uid, school_uid, term_name, school_year, start_date, end_date, active, created_at, updated_at FROM acad_terms WHERE term_uid = ?')
  const map = (row: NonNullable<ReturnType<typeof read.get>>) => ({ termUid: row.term_uid, schoolUid: row.school_uid, termName: row.term_name, schoolYear: row.school_year, startDate: row.start_date, endDate: row.end_date, active: row.active === 1, createdAt: row.created_at, updatedAt: row.updated_at })

  function list(schoolUid: string, readOnly = false) {
    if (!hasTable()) return []
    if (!readOnly) ensurePresetTerms(db, schoolUid, now())
    const currentUid = currentActiveTerm(db, schoolUid, now(), readOnly)?.termUid ?? null
    return rows.all(schoolUid).map(row => ({ ...map(row), isCurrent: row.term_uid === currentUid }))
  }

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

  function setActive(schoolUid: string, termUid: string, active: boolean, actor: { accountUid: string | null; name: string }) {
    if (!hasTable()) throw new Error('教务学期登记表未初始化')
    const row = read.get(termUid)
    if (!row || row.school_uid !== schoolUid) throw new Error('学期不存在')
    db.prepare('UPDATE acad_terms SET active = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE term_uid = ? AND school_uid = ?')
      .run(active ? 1 : 0, actor.accountUid, actor.name, localText(now()), termUid, schoolUid)
    const saved = read.get(termUid)
    return saved ? map(saved) : null
  }

  function usable(schoolUid: string, termUid: string) {
    if (!hasTable()) return null
    ensurePresetTerms(db, schoolUid, now())
    const row = read.get(termUid)
    return row && row.school_uid === schoolUid && row.active === 1 && row.start_date && row.end_date ? map(row) : row && row.school_uid === schoolUid && row.active === 1 ? map(row) : null
  }

  return { list, create, setActive, usable }
}
