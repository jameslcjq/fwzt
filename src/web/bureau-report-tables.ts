import { isRecord } from './api.js'
import type { ArchiveSection } from './bureau-api.js'

type RecordValue = Record<string, unknown>
type Cell = string | null

interface ReportColumn { label: string; numeric?: boolean }
interface ReportTable { title: string; columns: ReportColumn[]; rows: Cell[][] }

function record(value: unknown): RecordValue | null {
  return isRecord(value) ? value : null
}

function cell(value: unknown): Cell {
  if (typeof value === 'string') return value
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null
}

function splitPeriods(value: unknown) {
  const payload = record(value)
  if (!payload) return { current: value, cumulative: undefined }
  if (Object.hasOwn(payload, 'current') || Object.hasOwn(payload, 'cumulative')) {
    return { current: payload.current, cumulative: payload.cumulative }
  }
  return { current: payload, cumulative: undefined }
}

const expenseFields = [['amount', '小计'], ['student', '学生'], ['teacher', '教职工'], ['other', '其他']] as const

function expenseRows(period: unknown): Map<string, RecordValue> | null {
  if (period === null || period === undefined) return new Map()
  const payload = record(period)
  const list = Array.isArray(period) ? period : payload?.rows
  const rows = new Map<string, RecordValue>()
  if (list !== undefined) {
    if (!Array.isArray(list)) return null
    for (const value of list) {
      const row = record(value)
      if (!row || typeof row.key !== 'string' || row.key.trim() === '' || rows.has(row.key)) return null
      rows.set(row.key, row)
    }
    return rows
  }
  if (!payload) return null
  for (const [key, value] of Object.entries(payload)) {
    const row = record(value)
    if (!row || !key.trim()) return null
    rows.set(key, row)
  }
  return rows
}

function expenseTable(value: unknown): ReportTable[] {
  const periods = splitPeriods(value)
  const current = expenseRows(periods.current)
  const cumulative = expenseRows(periods.cumulative)
  if (!current || !cumulative) return []
  const keys = new Set([...current.keys(), ...cumulative.keys()])
  if (!keys.size) return []
  const columns = [
    { label: '支出项目' },
    ...['本月', '累计'].flatMap(period => expenseFields.map(([, label]) => ({ label: period + label, numeric: true }))),
  ]
  const rows = [...keys].map(key => {
    const monthRow = current.get(key)
    const totalRow = cumulative.get(key)
    const label = cell(monthRow?.label) || cell(totalRow?.label) || key
    return [
      label, ...expenseFields.map(([field]) => cell(monthRow?.[field])),
      ...expenseFields.map(([field]) => cell(totalRow?.[field])),
    ]
  })
  return rows.some(row => row.slice(1).some(amount => amount !== null))
    ? [{ title: '支出明细表', columns, rows }]
    : []
}

function periodTable(title: string, values: { label: string; current: unknown; cumulative: unknown }[]): ReportTable[] {
  const rows = values.map(value => [value.label, cell(value.current), cell(value.cumulative)])
    .filter(row => row[1] !== null || row[2] !== null)
  const columns = [{ label: '项目' }, { label: '本月', numeric: true }, { label: '累计', numeric: true }]
  return rows.length ? [{ title, columns, rows }] : []
}

function scalarRows(
  fields: readonly (readonly [string, string])[], current: RecordValue | null, cumulative: RecordValue | null,
) {
  return fields.map(([key, label]) => ({ label, current: current?.[key], cumulative: cumulative?.[key] }))
}

const incomeGroups = [
  ['opening', '期初累计盈余'], ['income', '运营收入'], ['expense', '运营支出'], ['closing', '期末累计盈余'],
] as const
const incomeCategories = [['student', '学生'], ['teacher', '教职工'], ['other', '其他']] as const
const simplifiedFields = [
  ['total_income', '总收入'], ['personnel_expense', '人员支出'], ['operating_expense', '非人员经费支出'],
  ['total_expense', '总支出'], ['surplus', '结余'],
] as const

function incomeTables(value: unknown): ReportTable[] {
  const periods = splitPeriods(value)
  const current = record(periods.current)
  const cumulative = record(periods.cumulative)
  const categoryRows = incomeGroups.flatMap(([group, label]) => {
    const monthGroup = record(current?.[group])
    const totalGroup = record(cumulative?.[group])
    return incomeCategories.map(([key, category]) => ({
      label: label + ' · ' + category, current: monthGroup?.[key], cumulative: totalGroup?.[key],
    }))
  })
  return [
    ...periodTable('分类收支', categoryRows),
    ...periodTable('单独填报简表', scalarRows(simplifiedFields,
      record(current?.simplified_report ?? current?.private_school),
      record(cumulative?.simplified_report ?? cumulative?.private_school))),
  ]
}

const mealFields = [
  ['opening_balance', '期初余额'], ['collections', '收缴金额'], ['payments_school', '支付学校食堂'],
  ['payments_vendor', '支付供餐单位'], ['refunds', '退费金额'], ['refund_meals', '退费餐次'],
  ['closing_balance', '期末余额'],
] as const

function mealTable(value: unknown): ReportTable[] {
  const periods = splitPeriods(value)
  return periodTable('伙食费收支表', scalarRows(mealFields, record(periods.current), record(periods.cumulative)))
}

const balanceFlowFields = [
  ['opening_debit', '期初借方'], ['opening_credit', '期初贷方'],
  ['period_debit', '本期借方'], ['period_credit', '本期贷方'],
] as const
const balanceClosingFields = [['closing_debit', '期末借方'], ['closing_credit', '期末贷方']] as const

function balanceTable(value: unknown): ReportTable[] {
  if (!Array.isArray(value) || !value.length) return []
  const accounts: RecordValue[] = []
  for (const item of value) {
    const row = record(item)
    if (!row || (!cell(row.account_code) && !cell(row.account_name))) return []
    accounts.push(row)
  }
  const hasFlows = accounts.some(row => balanceFlowFields.some(([field]) => Object.hasOwn(row, field)))
  const fields = hasFlows ? [...balanceFlowFields, ...balanceClosingFields] : balanceClosingFields
  return [{
    title: '科目余额表',
    columns: [{ label: '科目编码' }, { label: '科目名称' }, ...fields.map(([, label]) => ({ label, numeric: true }))],
    rows: accounts.map(row => [cell(row.account_code), cell(row.account_name), ...fields.map(([field]) => cell(row[field]))]),
  }]
}

export function buildBureauReportTables(section: ArchiveSection, value: unknown): ReportTable[] {
  switch (section) {
    case 'expense_detail': return expenseTable(value)
    case 'income_expense': return incomeTables(value)
    case 'meal_fee': return mealTable(value)
    case 'balance_sheet': return balanceTable(value)
  }
}
