import type { PlatformDatabase } from '../database.js'
import { amount, balanceTotals, bureauBalanceRows, bureauExpenseBreakdown, currentPeriod, fields, rounded } from './financial-overview.js'
import { readBureauMonthlyStatus, readBureauStatusMatrix } from './monthly-status.js'
import { activeBureauSchool, bureauReportRows, withBureauReadConnection, type BureauReportView } from './report-read-source.js'
import { bureauReportingDeadline, type configureBureauSupervision, type ReportModeLookup } from './supervision-rules.js'

type MatrixSchool = ReturnType<typeof readBureauStatusMatrix>['schools'][number]
type SchoolIdentity = Omit<MatrixSchool, 'statusHistory'>
type AlertLevel = 'critical' | 'warning' | 'attention'
type AlertType = 'missing_report' | 'negative_meal_fee_balance' | 'negative_student_balance' | 'refund_ratio_high' |
  'collection_fluctuation' | 'payable_persistence' | 'receivable_persistence' | 'overdue_report' | 'food_rate_low'
type RiskLevel = AlertLevel | 'normal'

interface SupervisionAlert extends SchoolIdentity {
  month: string
  reportUid: string | null
  type: AlertType
  level: AlertLevel
  value: number | null
}

interface RiskSchool extends SchoolIdentity {
  score: number
  level: RiskLevel
  missingMonths: number
}

interface RecentSubmission extends SchoolIdentity {
  month: string
  reportUid: string
  submittedAt: string
  time: number
}

function reportAmounts(payload: string, selected: boolean) {
  const report = fields(JSON.parse(payload))
  const meal = currentPeriod(report.meal_fee)
  const income = currentPeriod(report.income_expense)
  const collections = meal.collections
  const recordedCollections = collections != null && (typeof collections !== 'string' || collections.trim() !== '')
  const accounts = bureauBalanceRows(report.balance_sheet)
  const { payables, receivables } = balanceTotals(accounts)
  return {
    collections: recordedCollections ? amount(collections) : null,
    refunds: amount(meal.refunds), closingBalance: amount(meal.closing_balance),
    studentClosing: amount(fields(income.closing).student), payables, receivables,
    details: selected ? { accounts, expenses: bureauExpenseBreakdown(report.expense_detail),
      submittedAt: typeof report.submitted_at === 'string' ? report.submitted_at : '' } : null,
  }
}

type ReportAmounts = ReturnType<typeof reportAmounts>

function schoolAlerts(school: MatrixSchool, history: (ReportAmounts | null)[], foodRate: number | null): SupervisionAlert[] {
  const { schoolUid, schoolName, schoolCodes } = school
  const selected = school.statusHistory.at(-1)
  if (!selected) throw new Error('Missing selected month for bureau supervision')
  const { reportUid, month } = selected
  const alerts: SupervisionAlert[] = []
  function add(type: AlertType, level: AlertLevel, value: number | null) {
    alerts.push({ schoolUid, schoolName, schoolCodes, month, reportUid, type, level, value })
  }

  const latest = history.at(-1)
  if (!latest) {
    add('missing_report', 'critical', null)
    return alerts
  }
  if (latest.closingBalance < 0) add('negative_meal_fee_balance', 'critical', latest.closingBalance)
  if (latest.studentClosing < 0) add('negative_student_balance', 'critical', latest.studentClosing)
  if (foodRate !== null && foodRate < 75) add('food_rate_low', 'warning', foodRate)

  const collections = latest.collections
  if (collections !== null) {
    if (collections > 0 && latest.refunds / collections >= 0.15) {
      add('refund_ratio_high', 'warning', rounded(latest.refunds / collections * 100, 1))
    }
    const previous = history.slice(0, -1).flatMap(report => report?.collections != null && report.collections > 0 ? [report.collections] : [])
    if (previous.length) {
      const baseline = rounded(previous.reduce((total, value) => total + value, 0) / previous.length)
      if (baseline > 0) {
        const change = rounded((collections - baseline) / baseline * 100, 1)
        if (Math.abs(change) >= 30) add('collection_fluctuation', Math.abs(change) >= 50 ? 'critical' : 'attention', change)
      }
    }
  }

  const recent = history.slice(-3)
  if (recent.length >= 2) {
    if (recent.every(report => report !== null && report.payables > 0)) add('payable_persistence', 'attention', latest.payables)
    if (recent.every(report => report !== null && report.receivables > 0)) add('receivable_persistence', 'attention', latest.receivables)
  }
  return alerts
}

const severity: Record<AlertLevel, number> = { critical: 3, warning: 2, attention: 1 }
const alertPoints: Record<AlertType, number> = {
  missing_report: 5, overdue_report: 3, negative_meal_fee_balance: 2, negative_student_balance: 2,
  refund_ratio_high: 1, food_rate_low: 2, collection_fluctuation: 2, payable_persistence: 1, receivable_persistence: 1,
}

function riskLevel(score: number): RiskLevel {
  if (score >= 7) return 'critical'
  if (score >= 4) return 'warning'
  if (score >= 2) return 'attention'
  return 'normal'
}

function expenseComposition(items: Iterable<{ key: string; label: string; amount: number }>) {
  const ranked = [...items].sort((left, right) => right.amount - left.amount || left.key.localeCompare(right.key))
  const total = ranked.reduce((sum, item) => sum + item.amount, 0)
  const leading = ranked.slice(0, 6)
  const remaining = ranked.slice(6).reduce((sum, item) => sum + item.amount, 0)
  if (remaining > 0) leading.push({ key: 'other', label: '其他项目', amount: remaining })
  return leading.map(item => ({ ...item, amount: rounded(item.amount), share: total ? rounded(item.amount / total * 100, 1) : 0 }))
}

export function readBureauSupervision(db: PlatformDatabase, months: readonly string[], view: BureauReportView,
  rules: Omit<ReturnType<typeof configureBureauSupervision>, 'schoolReportModes'> & { schoolReportModes: ReportModeLookup }, now: number) {
  return withBureauReadConnection(db, reader => reader.transaction(() => {
    const matrix = readBureauStatusMatrix(reader, months, view)
    const deadline = rules.deadline ? bureauReportingDeadline(rules.deadline, now) : null
    const dueIndex = deadline ? months.indexOf(deadline.requiredMonth) : -1
    const overdue = new Set<string>()
    if (deadline && deadline.daysOverdue > 0) {
      if (dueIndex >= 0) {
        for (const school of matrix.schools) if (school.statusHistory[dueIndex].status === 'none') overdue.add(school.schoolUid)
      } else {
        for (const school of readBureauMonthlyStatus(reader, deadline.requiredMonth, view).schools) {
          if (school.status === 'none') overdue.add(school.schoolUid)
        }
      }
    }
    const selectedMonth = months[months.length - 1]
    const rows = reader.prepare<[string, string], { reportUid: string; month: string; payload: string }>(`
      SELECT r.report_uid AS reportUid, r.month, r.original_payload AS payload
      FROM (${bureauReportRows(reader, view)}) AS r JOIN org_schools AS s ON s.school_uid = r.school_uid
      WHERE r.month BETWEEN ? AND ? AND ${activeBureauSchool(reader)}
    `).iterate(months[0], selectedMonth)
    const byReport = new Map<string, ReportAmounts>()
    for (const row of rows) byReport.set(row.reportUid, reportAmounts(row.payload, row.month === selectedMonth))

    const alerts: SupervisionAlert[] = []
    const riskSchools: RiskSchool[] = []
    const distribution: Record<RiskLevel, number> = { critical: 0, warning: 0, attention: 0, normal: 0 }
    const expenses = new Map<string, { key: string; label: string; amount: number }>()
    const balances = new Map<string, { accountCode: string; accountName: string; amount: number }>()
    const recent: RecentSubmission[] = []
    let foodExpense = 0
    let eligibleExpense = 0
    let eligibleSchools = 0
    let unknownModeSchools = 0
    const trend = matrix.stats.map(row => ({ ...row, collections: 0, refunds: 0, closingBalance: 0 }))
    for (const school of matrix.schools) {
      const { statusHistory, ...identity } = school
      const mode = rules.schoolReportModes.get(school.schoolUid)
      if (!mode) unknownModeSchools++
      const history = school.statusHistory.map(({ reportUid }, index) => {
        if (reportUid === null) return null
        const amounts = byReport.get(reportUid)
        if (!amounts) throw new Error('Missing mapped report for bureau supervision')
        trend[index].collections += amounts.collections ?? 0
        trend[index].refunds += amounts.refunds
        trend[index].closingBalance += amounts.closingBalance
        return amounts
      })
      const latest = history.at(-1)?.details
      let foodRate = null
      if (latest) {
        if (mode === 'api' && latest.expenses.totalExpense > 0) {
          foodExpense += latest.expenses.foodExpense
          eligibleExpense += latest.expenses.totalExpense
          eligibleSchools++
          foodRate = rounded(latest.expenses.foodExpense / latest.expenses.totalExpense * 100, 1)
        }
        for (const item of latest.expenses.items) {
          const existing = expenses.get(item.key)
          if (existing) existing.amount += item.amount
          else expenses.set(item.key, { ...item })
        }
        for (const account of latest.accounts) {
          if (!account.accountCode || account.amount <= 0) continue
          const key = JSON.stringify([account.accountCode, account.accountName])
          const existing = balances.get(key)
          if (existing) existing.amount += account.amount
          else balances.set(key, { ...account })
        }
        const reportUid = statusHistory.at(-1)?.reportUid
        const time = Date.parse(latest.submittedAt)
        if (reportUid && Number.isFinite(time)) recent.push({ ...identity, reportUid, month: selectedMonth, submittedAt: latest.submittedAt, time })
      }
      const schoolFindings = schoolAlerts(school, history, foodRate)
      if (deadline && overdue.has(school.schoolUid)) {
        schoolFindings.push({ ...identity, month: deadline.requiredMonth, reportUid: null, type: 'overdue_report', level: 'critical', value: deadline.daysOverdue })
      }
      alerts.push(...schoolFindings)
      const missingMonths = statusHistory.filter(row => row.status === 'none').length
      const score = schoolFindings.reduce((total, alert) => total + alertPoints[alert.type], Math.min(2, missingMonths))
      const level = riskLevel(score)
      distribution[level]++
      riskSchools.push({ ...identity, score, level, missingMonths })
    }
    alerts.sort((left, right) => severity[right.level] - severity[left.level] || Math.abs(right.value ?? 0) - Math.abs(left.value ?? 0))
    riskSchools.sort((left, right) => right.score - left.score || right.missingMonths - left.missingMonths || left.schoolCodes[0].localeCompare(right.schoolCodes[0]))
    const balanceRanking = [...balances.values()].sort((left, right) => right.amount - left.amount || left.accountCode.localeCompare(right.accountCode))
      .slice(0, 8).map(row => ({ ...row, amount: rounded(row.amount) }))
    const recentSubmissions = recent.sort((left, right) => right.time - left.time || left.reportUid.localeCompare(right.reportUid))
      .slice(0, 8).map(({ time: _time, ...submission }) => submission)
    return {
      months,
      trend: trend.map(row => ({ ...row, collections: rounded(row.collections), refunds: rounded(row.refunds), closingBalance: rounded(row.closingBalance) })),
      alerts,
      deadline: deadline && { ...deadline, overdueSchools: overdue.size },
      foodExpense: { rate: unknownModeSchools === 0 && eligibleExpense > 0 ? rounded(foodExpense / eligibleExpense * 100, 1) : null,
        eligibleSchools, unknownModeSchools },
      risk: deadline && unknownModeSchools === 0 ? { distribution, schools: riskSchools } : null,
      expenseComposition: expenseComposition(expenses.values()), balanceRanking, recentSubmissions,
    }
  })())
}
