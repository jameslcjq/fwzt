import type { PlatformDatabase } from '../database.js'
import { activeBureauSchool, bureauReportRows, withBureauReadConnection, type BureauReportView } from './report-read-source.js'

const foodKeys = new Set(['grain', 'vegetable', 'oil', 'condiment'])
const categories = ['student', 'teacher', 'other'] as const
const balancePrefixes = { payables: '203', receivables: '110', escrowBalance: '206' } as const

interface FinancialReport {
  expense_detail?: unknown
  income_expense?: unknown
  meal_fee?: unknown
  balance_sheet?: unknown
}

export function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {}
}

export function currentPeriod(value: unknown) {
  const payload = fields(value)
  return fields(payload.current ?? payload)
}

export function amount(value: unknown): number {
  if (value == null) return 0
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string') {
    const cleaned = value.replace(/,/g, '').trim()
    if (!cleaned || /^[-—–]+$/.test(cleaned)) return 0
    const parsed = Number(cleaned)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

export function rounded(value: number, digits = 2) {
  if (!Number.isFinite(value)) throw new Error('Invalid bureau overview total')
  return Number(value.toFixed(digits))
}

function roundTotals(values: Record<string, number>) {
  for (const key in values) values[key] = rounded(values[key])
}

export function bureauExpenseBreakdown(value: unknown) {
  const rows = currentPeriod(value).rows
  let foodExpense = 0
  let nonFoodExpense = 0
  const items = Array.isArray(rows) ? rows.map(fields).map(row => {
    const key = String(row.key ?? row.label ?? '')
    const label = String(row.label ?? key)
    const value = amount(row.amount)
    if (foodKeys.has(key)) foodExpense += value
    else nonFoodExpense += value
    return { key, label, amount: value }
  }) : []
  return { items, foodExpense: rounded(foodExpense), nonFoodExpense: rounded(nonFoodExpense), totalExpense: rounded(foodExpense + nonFoodExpense) }
}

export function bureauBalanceRows(value: unknown) {
  const rows = Array.isArray(value) ? value.map(fields) : []
  return rows.map(row => ({
    accountCode: String(row.account_code ?? ''),
    accountName: String(row.account_name ?? ''),
    amount: Math.max(Math.abs(amount(row.closing_debit)), Math.abs(amount(row.closing_credit))),
  }))
}

export function balanceTotals(accounts: ReturnType<typeof bureauBalanceRows>) {
  function sum(prefix: string) {
    const matching = accounts.filter(item => item.accountCode.startsWith(prefix))
    // A zero-balance parent still represents its children in the legacy totals.
    return rounded(matching.reduce((total, item) => matching.some(parent => parent.accountCode !== item.accountCode && item.accountCode.startsWith(parent.accountCode))
      ? total : total + item.amount, 0))
  }
  return { payables: sum(balancePrefixes.payables), receivables: sum(balancePrefixes.receivables), escrowBalance: sum(balancePrefixes.escrowBalance) }
}

export function summarizeBureauFinances(reports: Iterable<FinancialReport>) {
  let reportCount = 0
  const expenses = { totalExpense: 0, foodExpense: 0, nonFoodExpense: 0 }
  const mealFees = { openingBalance: 0, collections: 0, paymentsSchool: 0, refunds: 0, closingBalance: 0 }
  const balances = { payables: 0, receivables: 0, escrowBalance: 0 }
  const surplus = {
    student: { income: 0, expense: 0, closing: 0 },
    teacher: { income: 0, expense: 0, closing: 0 },
    other: { income: 0, expense: 0, closing: 0 },
  }

  for (const report of reports) {
    reportCount++
    const breakdown = bureauExpenseBreakdown(report.expense_detail)
    expenses.foodExpense += breakdown.foodExpense
    expenses.nonFoodExpense += breakdown.nonFoodExpense
    expenses.totalExpense += breakdown.totalExpense

    const meal = currentPeriod(report.meal_fee)
    mealFees.openingBalance += amount(meal.opening_balance)
    mealFees.collections += amount(meal.collections)
    mealFees.paymentsSchool += amount(meal.payments_school)
    mealFees.refunds += amount(meal.refunds)
    mealFees.closingBalance += amount(meal.closing_balance)

    const period = currentPeriod(report.income_expense)
    const income = fields(period.income)
    const expense = fields(period.expense)
    const closing = fields(period.closing)
    for (const category of categories) {
      surplus[category].income += amount(income[category])
      surplus[category].expense += amount(expense[category])
      surplus[category].closing += amount(closing[category])
    }

    const reported = balanceTotals(bureauBalanceRows(report.balance_sheet))
    balances.payables += reported.payables
    balances.receivables += reported.receivables
    balances.escrowBalance += reported.escrowBalance
  }
  const refundRate = mealFees.collections ? rounded(mealFees.refunds / mealFees.collections * 100, 1) : 0
  for (const totals of [expenses, mealFees, balances, ...Object.values(surplus)]) roundTotals(totals)
  return { reportCount, expenses, mealFees: { ...mealFees, refundRate }, surplus, balances }
}

export function readBureauFinancialOverview(db: PlatformDatabase, month: string, view: BureauReportView) {
  return withBureauReadConnection(db, reader => {
    const rows = reader.prepare<[string], { payload: string }>(`
      SELECT r.original_payload AS payload FROM (${bureauReportRows(reader, view)}) AS r
      JOIN org_schools AS s ON s.school_uid = r.school_uid
      WHERE r.month = ? AND ${activeBureauSchool(reader)}
      ORDER BY r.school_uid
    `).iterate(month)
    function* reports() {
      for (const row of rows) yield fields(JSON.parse(row.payload))
    }
    return { month, ...summarizeBureauFinances(reports()) }
  })
}
