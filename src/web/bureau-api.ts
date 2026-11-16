import { isRecord, requestPlatform, requestPlatformWorkbook } from './api'

export interface ReportSummary {
  uid: string
  month: string
  source: 'api' | 'form'
  schoolCode: string
  schoolName: string
  periodStatus: string
  submittedAt: string
  receivedAt: string
  revision?: number
}

export type BureauReportView = 'archive' | 'current'

export const archiveSections = [
  ['expense_detail', '支出明细表'],
  ['income_expense', '收支情况表'],
  ['meal_fee', '伙食费收支表'],
  ['balance_sheet', '科目余额表'],
] as const

export type ArchiveSection = typeof archiveSections[number][0]
export interface ArchiveReport extends ReportSummary {
  original: Record<ArchiveSection, Record<string, unknown> | unknown[]>
}

interface MonthlySchool {
  schoolUid: string
  schoolName: string
  schoolCodes: string[]
  status: 'none' | 'submitted' | 'closed'
  reportUid: string | null
}

const monthlyCounts = ['totalSchools', 'archivedSchools', 'submittedSchools', 'closedSchools', 'missingArchiveSchools'] as const
const monthlyRates = ['archiveRate', 'closeRate'] as const
type MonthlySummary = Record<typeof monthlyCounts[number] | typeof monthlyRates[number], number>
type MatrixStatus = Pick<MonthlySchool, 'status' | 'reportUid'> & { month: string }
type MatrixSchool = Omit<MonthlySchool, 'status' | 'reportUid'> & { statusHistory: MatrixStatus[] }

export interface BureauMonthlyStatus {
  month: string
  summary: MonthlySummary
  schools: MonthlySchool[]
}

export interface BureauStatusMatrix {
  selectedMonth: string
  months: string[]
  stats: (MonthlySummary & { month: string })[]
  schools: MatrixSchool[]
}

const supervisionAlertTypes = ['missing_report', 'negative_meal_fee_balance', 'negative_student_balance', 'refund_ratio_high',
  'collection_fluctuation', 'payable_persistence', 'receivable_persistence', 'overdue_report', 'food_rate_low'] as const
const riskLevels = ['critical', 'warning', 'attention', 'normal'] as const
type RiskLevel = typeof riskLevels[number]
type SchoolIdentity = Omit<MonthlySchool, 'status' | 'reportUid'>

export type BureauSupervisionAlert = SchoolIdentity & {
  month: string
  reportUid: string | null
  type: typeof supervisionAlertTypes[number]
  level: 'critical' | 'warning' | 'attention'
  value: number | null
}

export interface BureauSupervision {
  selectedMonth: string
  months: string[]
  trend: (MonthlySummary & { month: string; collections: number; refunds: number; closingBalance: number })[]
  alerts: BureauSupervisionAlert[]
  deadline: { requiredMonth: string; deadlineDate: string; daysOverdue: number; overdueSchools: number } | null
  foodExpense: { rate: number | null; eligibleSchools: number; unknownModeSchools: number }
  risk: { distribution: Record<RiskLevel, number>; schools: (SchoolIdentity & { score: number; level: RiskLevel; missingMonths: number })[] } | null
  expenseComposition: { key: string; label: string; amount: number; share: number }[]
  balanceRanking: { accountCode: string; accountName: string; amount: number }[]
  recentSubmissions: (SchoolIdentity & { month: string; reportUid: string; submittedAt: string })[]
}

const expenseAmounts = ['totalExpense', 'foodExpense', 'nonFoodExpense'] as const
const mealAmounts = ['openingBalance', 'collections', 'paymentsSchool', 'refunds', 'closingBalance', 'refundRate'] as const
const balanceAmounts = ['payables', 'receivables', 'escrowBalance'] as const
const surplusAmounts = ['income', 'expense', 'closing'] as const

export interface BureauFinancialOverview {
  month: string
  reportCount: number
  expenses: Record<typeof expenseAmounts[number], number>
  mealFees: Record<typeof mealAmounts[number], number>
  balances: Record<typeof balanceAmounts[number], number>
  surplus: Record<'student' | 'teacher' | 'other', Record<typeof surplusAmounts[number], number>>
}

function hasAmounts(value: unknown, keys: readonly string[]) {
  return isRecord(value) && keys.every(key => typeof value[key] === 'number' && Number.isFinite(value[key]))
}

function isFinancialOverview(value: unknown, month: string): value is BureauFinancialOverview {
  return isRecord(value) && value.month === month && typeof value.reportCount === 'number' &&
    Number.isSafeInteger(value.reportCount) && value.reportCount >= 0 && hasAmounts(value.expenses, expenseAmounts) &&
    hasAmounts(value.mealFees, mealAmounts) && hasAmounts(value.balances, balanceAmounts) && isRecord(value.surplus) &&
    hasAmounts(value.surplus.student, surplusAmounts) && hasAmounts(value.surplus.teacher, surplusAmounts) &&
    hasAmounts(value.surplus.other, surplusAmounts)
}

function hasSchoolIdentity(value: unknown): value is Record<string, unknown> & Omit<MonthlySchool, 'status' | 'reportUid'> {
  return isRecord(value) && typeof value.schoolUid === 'string' && typeof value.schoolName === 'string' &&
    Array.isArray(value.schoolCodes) && value.schoolCodes.every(code => typeof code === 'string')
}

function hasReportStatus(value: unknown): value is Record<string, unknown> & Pick<MonthlySchool, 'status' | 'reportUid'> {
  if (!isRecord(value)) return false
  return value.status === 'none' ? value.reportUid === null
    : (value.status === 'closed' || value.status === 'submitted') && typeof value.reportUid === 'string'
}

function isMonthlySummary(summary: unknown): summary is MonthlySummary {
  return isRecord(summary) &&
    monthlyCounts.every(key => typeof summary[key] === 'number' && Number.isSafeInteger(summary[key]) && summary[key] >= 0) &&
    monthlyRates.every(key => typeof summary[key] === 'number' && summary[key] >= 0 && summary[key] <= 100)
}

function isMonthlyStatus(value: unknown): value is BureauMonthlyStatus {
  return isRecord(value) && typeof value.month === 'string' && isMonthlySummary(value.summary) &&
    Array.isArray(value.schools) && value.schools.every(school => hasSchoolIdentity(school) && hasReportStatus(school))
}

function hasMonthRange(value: unknown, month: string, count: number): value is Record<string, unknown> & { selectedMonth: string; months: string[] } {
  if (!isRecord(value)) return false
  const { months } = value
  return value.selectedMonth === month && Array.isArray(months) && months.length === count && months.at(-1) === month &&
    months.every((key, index) => typeof key === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(key) && (index === 0 || months[index - 1] < key))
}

function isStatusMatrix(value: unknown, month: string, count: number): value is BureauStatusMatrix {
  if (!hasMonthRange(value, month, count)) return false
  const { months, stats, schools } = value
  return Array.isArray(stats) && stats.length === count && stats.every((row, index) =>
    isRecord(row) && row.month === months[index] && isMonthlySummary(row)) &&
    Array.isArray(schools) && schools.every(school => hasSchoolIdentity(school) && Array.isArray(school.statusHistory) &&
      school.statusHistory.length === count && school.statusHistory.every((cell, index) => hasReportStatus(cell) && cell.month === months[index]))
}

function isSupervision(value: unknown, month: string, count: number): value is BureauSupervision {
  if (!hasMonthRange(value, month, count)) return false
  const { months, trend, alerts, deadline, foodExpense, risk, expenseComposition, balanceRanking, recentSubmissions } = value
  const isCount = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
  if (deadline !== null && (!isRecord(deadline) || typeof deadline.requiredMonth !== 'string' ||
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(deadline.requiredMonth) || typeof deadline.deadlineDate !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(deadline.deadlineDate) || !isCount(deadline.daysOverdue) || !isCount(deadline.overdueSchools))) return false
  if (!isRecord(foodExpense) || !isCount(foodExpense.eligibleSchools) || !isCount(foodExpense.unknownModeSchools) ||
    (foodExpense.rate !== null && !hasAmounts(foodExpense, ['rate']))) return false
  if (risk !== null) {
    if (!isRecord(risk) || !isRecord(risk.distribution) || !Array.isArray(risk.schools)) return false
    const { distribution } = risk
    if (!riskLevels.every(level => isCount(distribution[level])) || !risk.schools.every(school =>
      hasSchoolIdentity(school) && riskLevels.some(level => level === school.level) && isCount(school.score) && isCount(school.missingMonths))) return false
  }
  return Array.isArray(trend) && trend.length === count && trend.every((row, index) =>
    isRecord(row) && row.month === months[index] && isMonthlySummary(row) && hasAmounts(row, ['collections', 'refunds', 'closingBalance'])) &&
    Array.isArray(alerts) && alerts.every(alert => {
      if (!hasSchoolIdentity(alert) || !supervisionAlertTypes.some(type => type === alert.type) ||
          (alert.level !== 'critical' && alert.level !== 'warning' && alert.level !== 'attention')) return false
      if (alert.type === 'overdue_report') {
        return isRecord(deadline) && alert.month === deadline.requiredMonth && alert.reportUid === null && isCount(alert.value)
      }
      if (alert.month !== month) return false
      return alert.type === 'missing_report' ? alert.reportUid === null && alert.value === null
        : typeof alert.reportUid === 'string' && typeof alert.value === 'number' && Number.isFinite(alert.value)
    }) && Array.isArray(expenseComposition) && expenseComposition.every(row => isRecord(row) &&
      typeof row.key === 'string' && typeof row.label === 'string' && hasAmounts(row, ['amount', 'share'])) &&
    Array.isArray(balanceRanking) && balanceRanking.every(row => isRecord(row) &&
      typeof row.accountCode === 'string' && typeof row.accountName === 'string' && hasAmounts(row, ['amount'])) &&
    Array.isArray(recentSubmissions) && recentSubmissions.every(row => hasSchoolIdentity(row) &&
      row.month === month && typeof row.reportUid === 'string' && typeof row.submittedAt === 'string')
}

function isSummary(value: unknown): value is ReportSummary {
  return isRecord(value) && typeof value.uid === 'string' && typeof value.month === 'string' &&
    (value.source === 'api' || value.source === 'form') && typeof value.schoolCode === 'string' &&
    typeof value.schoolName === 'string' && typeof value.periodStatus === 'string' &&
    typeof value.submittedAt === 'string' && typeof value.receivedAt === 'string' &&
    (value.revision === undefined ||
      (typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0))
}

function isReport(value: unknown): value is ArchiveReport {
  if (!isRecord(value)) return false
  const { original } = value
  return isSummary(value) && isRecord(original) &&
    archiveSections.every(([key]) => isRecord(original[key]) || Array.isArray(original[key]))
}

export const bureauApi = {
  async page(month: string, after: string | null, view: BureauReportView = 'archive'): Promise<{
    reports: ReportSummary[]; nextCursor: string | null; currentReportsAvailable: boolean
  }> {
    const query = new URLSearchParams()
    if (view === 'current') query.set('view', view)
    if (month) query.set('month', month)
    if (after) query.set('after', after)
    const suffix = query.size ? '?' + query.toString() : ''
    const value = await requestPlatform('bureau/archive' + suffix, 'GET', 200)
    if (!isRecord(value) || !Array.isArray(value.reports) || !value.reports.every(isSummary) ||
        (value.currentReportsAvailable !== undefined && value.currentReportsAvailable !== true) ||
        (value.nextCursor !== null && typeof value.nextCursor !== 'string')) {
      throw new Error('Unexpected archive page response')
    }
    return { reports: value.reports, nextCursor: value.nextCursor, currentReportsAvailable: value.currentReportsAvailable === true }
  },
  async report(uid: string, view: BureauReportView = 'archive') {
    const suffix = view === 'current' ? '?view=current' : ''
    const value = await requestPlatform('bureau/archive/' + encodeURIComponent(uid) + suffix, 'GET', 200)
    if (!isReport(value)) throw new Error('Unexpected archive report response')
    return value
  },
  async monthlyStatus(month: string, view: BureauReportView = 'archive') {
    const suffix = view === 'current' ? '&view=current' : ''
    const value = await requestPlatform('bureau/archive/monthly-status?month=' + encodeURIComponent(month) + suffix, 'GET', 200)
    if (!isMonthlyStatus(value) || value.month !== month) throw new Error('Unexpected monthly status response')
    return value
  },
  async statusMatrix(month: string, count: number, view: BureauReportView = 'archive') {
    const query = new URLSearchParams({ month, months: String(count), view })
    const value = await requestPlatform('bureau/archive/status-matrix?' + query.toString(), 'GET', 200)
    if (!isStatusMatrix(value, month, count)) throw new Error('Unexpected bureau status matrix response')
    return value
  },
  async financialOverview(month: string, view: BureauReportView = 'archive') {
    const query = new URLSearchParams({ month, view })
    const value = await requestPlatform('bureau/archive/financial-overview?' + query.toString(), 'GET', 200)
    if (!isFinancialOverview(value, month)) throw new Error('Unexpected bureau financial overview response')
    return value
  },
  async supervision(month: string, count: number, view: BureauReportView = 'archive') {
    const query = new URLSearchParams({ month, months: String(count), view })
    const value = await requestPlatform('bureau/archive/supervision?' + query.toString(), 'GET', 200)
    if (!isSupervision(value, month, count)) throw new Error('Unexpected bureau supervision response')
    return value
  },
  reportWorkbook(uid: string, view: BureauReportView) {
    const query = new URLSearchParams({ view })
    return requestPlatformWorkbook('bureau/archive/' + encodeURIComponent(uid) + '/export?' + query.toString())
  },
  unreportedWorkbook(month: string, count: number, view: BureauReportView) {
    const query = new URLSearchParams({ month, months: String(count), view })
    return requestPlatformWorkbook('bureau/archive/status-matrix/unreported-export?' + query.toString())
  },
}
