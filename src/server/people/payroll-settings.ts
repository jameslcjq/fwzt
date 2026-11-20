import type { PlatformDatabase } from '../database.js'
import {
  defaultFinanceVisibleHrFields,
  defaultGradePromotionRules,
  financeHrFieldCatalog,
  normalizeTechPostLevel,
  type GradePromotionRule,
} from '../../shared/payroll.js'

const FINANCE_HR_FIELDS_KEY = 'finance_visible_hr_fields'
const GRADE_PROMOTION_RULES_KEY = 'hr_grade_promotion_rules'

export class PayrollSettingError extends Error {
  constructor(readonly code: 'invalid', message: string) {
    super(message)
  }
}

export interface SettingActor {
  accountUid: string | null
  name: string
}

const allowedFinanceFieldSet = new Set(financeHrFieldCatalog.map(item => item.key))

export function createPayrollSettings(db: PlatformDatabase, now: () => number) {
  const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'core_region_settings'").get())

  function readRaw(key: string): string | null {
    if (!hasTable()) return null
    const row = db.prepare<[string], { value_json: string }>('SELECT value_json FROM core_region_settings WHERE setting_key = ?').get(key)
    return row ? row.value_json : null
  }

  function writeRaw(key: string, value: unknown, actor: SettingActor): void {
    if (!hasTable()) throw new PayrollSettingError('invalid', '地区设置表尚未初始化，请先升级数据库迁移 037')
    const stamp = new Date(now()).toISOString()
    db.prepare(`
      INSERT INTO core_region_settings (setting_key, value_json, updated_by_account_uid, updated_by_name, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_by_account_uid = excluded.updated_by_account_uid,
        updated_by_name = excluded.updated_by_name,
        updated_at = excluded.updated_at
    `).run(key, JSON.stringify(value), actor.accountUid, actor.name, stamp)
  }

  function getFinanceVisibleHrFields(): string[] {
    const raw = readRaw(FINANCE_HR_FIELDS_KEY)
    if (!raw) return [...defaultFinanceVisibleHrFields]
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return [...defaultFinanceVisibleHrFields]
      const filtered = parsed.filter((item): item is string => typeof item === 'string' && allowedFinanceFieldSet.has(item))
      return filtered.length ? Array.from(new Set(filtered)) : [...defaultFinanceVisibleHrFields]
    } catch {
      return [...defaultFinanceVisibleHrFields]
    }
  }

  function setFinanceVisibleHrFields(input: unknown, actor: SettingActor): string[] {
    if (!Array.isArray(input)) throw new PayrollSettingError('invalid', '财务可见人事字段须为列表')
    const cleaned: string[] = []
    for (const item of input) {
      if (typeof item !== 'string' || !allowedFinanceFieldSet.has(item)) {
        throw new PayrollSettingError('invalid', '包含不支持的人事字段：' + String(item))
      }
      if (!cleaned.includes(item)) cleaned.push(item)
    }
    if (!cleaned.includes('basic.姓名')) cleaned.unshift('basic.姓名')
    writeRaw(FINANCE_HR_FIELDS_KEY, cleaned, actor)
    return cleaned
  }

  function getGradePromotionRules(): GradePromotionRule[] {
    const raw = readRaw(GRADE_PROMOTION_RULES_KEY)
    if (!raw) return defaultGradePromotionRules.map(item => ({ ...item }))
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed) || !parsed.length) return defaultGradePromotionRules.map(item => ({ ...item }))
      return parsed.map(item => item as GradePromotionRule)
    } catch {
      return defaultGradePromotionRules.map(item => ({ ...item }))
    }
  }

  function setGradePromotionRules(input: unknown, actor: SettingActor): GradePromotionRule[] {
    if (!Array.isArray(input) || !input.length) throw new PayrollSettingError('invalid', '晋小档年限规则不能为空')
    const cleaned: GradePromotionRule[] = []
    const seenFrom = new Set<string>()
    for (const raw of input) {
      if (!raw || typeof raw !== 'object') throw new PayrollSettingError('invalid', '晋小档规则格式无效')
      const item = raw as Record<string, unknown>
      const fromLevel = normalizeTechPostLevel(item.fromLevel)
      const toLevel = normalizeTechPostLevel(item.toLevel)
      const category = item.category
      const yearsRequired = Number(item.yearsRequired)
      if (!fromLevel || !toLevel || fromLevel === toLevel) {
        throw new PayrollSettingError('invalid', '晋小档级别须为有效的专技岗位等级')
      }
      if (category !== '初级' && category !== '中级' && category !== '高级') {
        throw new PayrollSettingError('invalid', '职称大类须为 初级、中级 或 高级')
      }
      if (!Number.isInteger(yearsRequired) || yearsRequired < 1 || yearsRequired > 20) {
        throw new PayrollSettingError('invalid', '所需年限须为 1 至 20 的整数')
      }
      if (seenFrom.has(fromLevel)) throw new PayrollSettingError('invalid', '存在重复的起始级别：' + fromLevel)
      seenFrom.add(fromLevel)
      cleaned.push({ fromLevel, toLevel, category, yearsRequired })
    }
    writeRaw(GRADE_PROMOTION_RULES_KEY, cleaned, actor)
    return cleaned
  }

  return {
    getFinanceVisibleHrFields,
    setFinanceVisibleHrFields,
    getGradePromotionRules,
    setGradePromotionRules,
  }
}

const CST_OFFSET_MS = 8 * 60 * 60 * 1000

export function cstYear(ms: number): number {
  return new Date(ms + CST_OFFSET_MS).getUTCFullYear()
}

export function cstYearMonth(ms: number): string {
  const d = new Date(ms + CST_OFFSET_MS)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

export function isInactiveEmploymentStatus(status: unknown): boolean {
  const text = String(status ?? '').trim()
  return text === '退休' || text === '调出' || text === '离职' || text === '去世' || text === '辞职' || text === '开除' || text === '其他'
}

export function parseYearPrefix(value: unknown): number | null {
  if (value == null) return null
  const text = String(value).trim()
  const match = text.match(/^(\d{4})/)
  if (!match) return null
  const year = Number(match[1])
  return year >= 1950 && year <= 2100 ? year : null
}

// Computes effective working years (工龄) for targetYear: auto-increments by 1 each calendar year for serving staff,
// and freezes at the retirement/transfer year (or baseYear) for retired/departed staff.
export function computeEffectiveWorkingYears(args: {
  rawYears: unknown
  baseYear?: unknown
  fallbackBaseYear?: number | null
  targetYear: number
  status?: unknown
  inactiveYear?: number | null
}): number | null {
  if (args.rawYears == null || String(args.rawYears).trim() === '') return null
  const parsed = Number(String(args.rawYears).trim().replace(/年$/, ''))
  if (!Number.isFinite(parsed) || parsed < 0) return null
  const base = parseYearPrefix(args.baseYear) ?? args.fallbackBaseYear ?? args.targetYear
  const capYear = isInactiveEmploymentStatus(args.status)
    ? (args.inactiveYear ?? base)
    : args.targetYear
  const delta = Math.max(0, capYear - base)
  return Math.trunc(parsed) + delta
}

export interface GradePromotionReminderItem {
  personUid: string
  name: string
  fromLevel: string
  toLevel: string
  category: '初级' | '中级' | '高级'
  appointedSince: string
  yearsRequired: number
  unqualifiedYears: number
  effectiveYears: number
  dueYear: number
  dueMonth: string
  status: 'due_this_year' | 'reached' | 'overdue'
}

export interface GradePromotionMissingDateItem {
  personUid: string
  name: string
  fromLevel: string
  toLevel: string
  category: '初级' | '中级' | '高级'
}

export interface GradePromotionSummary {
  year: number
  rules: GradePromotionRule[]
  items: GradePromotionReminderItem[]
  missingDates: GradePromotionMissingDateItem[]
}

export function buildGradePromotionReminders(
  db: PlatformDatabase,
  schoolUid: string,
  targetYear: number,
  currentYearMonth: string,
  rules: readonly GradePromotionRule[],
): GradePromotionSummary {
  const ruleByFrom = new Map(rules.map(rule => [rule.fromLevel, rule]))
  const people = db.prepare<[string], { person_uid: string; name: string }>(`
    SELECT p.person_uid, p.name
    FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    ORDER BY p.name, p.person_uid
  `).all(schoolUid)

  const getEmp = db.prepare<[string, string], { values_json: string }>(`
    SELECT values_json FROM hr_records
    WHERE school_uid = ? AND person_uid = ? AND kind = 'employment' AND status <> 'voided'
    ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
             CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
             coalesce(valid_from, '') DESC, revision DESC
    LIMIT 1
  `)

  const getAppt = db.prepare<[string, string], { values_json: string; valid_from: string | null }>(`
    SELECT values_json, valid_from FROM hr_records
    WHERE school_uid = ? AND person_uid = ? AND kind = 'appointment' AND status <> 'voided'
    ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
             CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
             coalesce(valid_from, '') DESC, revision DESC
    LIMIT 1
  `)

  const hasAssessments = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hr_assessments'").get())
  const getUnqualifiedYears = hasAssessments
    ? db.prepare<[string, string, number, number], { year: number }>(`
        SELECT year FROM hr_assessments
        WHERE school_uid = ? AND person_uid = ? AND year >= ? AND year < ? AND grade = '不合格'
      `)
    : null

  const items: GradePromotionReminderItem[] = []
  const missingDates: GradePromotionMissingDateItem[] = []

  for (const person of people) {
    const empRow = getEmp.get(schoolUid, person.person_uid)
    const emp = empRow ? (JSON.parse(empRow.values_json) as Record<string, unknown>) : {}
    // Only remind currently serving staff; retired/transferred/departed are excluded.
    if (isInactiveEmploymentStatus(emp.人员状态)) continue
    // Management and worker posts are excluded per confirmed rule.
    const postCategory = String(emp.岗位类别 ?? '').trim()
    if (postCategory === '行政岗' || postCategory === '工勤岗') continue

    const apptRow = getAppt.get(schoolUid, person.person_uid)
    if (!apptRow) continue
    const appt = JSON.parse(apptRow.values_json) as Record<string, unknown>
    const apptDutyCategory = String(appt.职务类别 ?? '').trim()
    if (/管理|工勤|行政/.test(apptDutyCategory)) continue

    const currentLevel = normalizeTechPostLevel(appt.岗位等级)
    if (!currentLevel) continue
    const rule = ruleByFrom.get(currentLevel)
    if (!rule) continue

    const appointedSince = String(appt.岗位等级聘用时间 ?? apptRow.valid_from ?? '').trim()
    const hireYear = parseYearPrefix(appointedSince)
    if (!hireYear) {
      missingDates.push({
        personUid: person.person_uid,
        name: person.name,
        fromLevel: rule.fromLevel,
        toLevel: rule.toLevel,
        category: rule.category,
      })
      continue
    }

    // Years without assessment records default to qualified (合格); each 不合格 delays promotion by 1 year.
    const unqualifiedYears = getUnqualifiedYears
      ? getUnqualifiedYears.all(schoolUid, person.person_uid, hireYear, targetYear).length
      : 0
    const effectiveYears = (targetYear - hireYear) - unqualifiedYears
    if (effectiveYears < rule.yearsRequired) continue

    const dueYear = hireYear + rule.yearsRequired + unqualifiedYears
    const monthMatch = appointedSince.match(/^\d{4}-(\d{2})/)
    const monthPart = monthMatch ? monthMatch[1] : '01'
    const dueMonth = `${dueYear}-${monthPart}`
    const status: GradePromotionReminderItem['status'] =
      dueYear < targetYear
        ? 'overdue'
        : dueMonth <= currentYearMonth
          ? 'reached'
          : 'due_this_year'

    items.push({
      personUid: person.person_uid,
      name: person.name,
      fromLevel: rule.fromLevel,
      toLevel: rule.toLevel,
      category: rule.category,
      appointedSince,
      yearsRequired: rule.yearsRequired,
      unqualifiedYears,
      effectiveYears,
      dueYear,
      dueMonth,
      status,
    })
  }

  const order = { overdue: 0, reached: 1, due_this_year: 2 } as const
  items.sort((a, b) => order[a.status] - order[b.status] || a.dueMonth.localeCompare(b.dueMonth) || a.name.localeCompare(b.name, 'zh-Hans-CN'))

  return {
    year: targetYear,
    rules: rules.map(item => ({ ...item })),
    items,
    missingDates,
  }
}
