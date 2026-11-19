import ExcelJS from 'exceljs'
import type { PlatformDatabase } from '../database.js'
import { amount, fields } from './financial-overview.js'
import { readBureauStatusMatrix } from './monthly-status.js'
import type { ReportModeLookup } from './supervision-rules.js'
import { bureauReportRows, withBureauReadConnection, type BureauReportView } from './report-read-source.js'

type SheetRow = Record<string, string | number>
type Sheet = { name: string; rows: SheetRow[]; columns?: readonly string[] }

function records(value: unknown) {
  return Array.isArray(value) ? value.map(fields) : []
}

function periods(value: unknown) {
  const payload = fields(value)
  return { current: fields(payload.current ?? payload), cumulative: fields(payload.cumulative) }
}

// Sheet names and column order follow the maintained legacy bureau export.
function schoolReportSheets(payload: unknown): Sheet[] {
  const report = fields(payload)
  const income = periods(report.income_expense)
  const simplified = fields(income.current.simplified_report ?? income.current.private_school)
  if (Object.keys(simplified).length) {
    const metrics = [
      ['总收入', 'total_income'], ['人员支出', 'personnel_expense'], ['非人员经费支出', 'operating_expense'],
      ['总支出', 'total_expense'], ['本期结余（负数为超支）', 'surplus'],
    ]
    return [{ name: '单独填报汇总', rows: metrics.map(([label, field]) => ({ 项目: label, 金额: amount(simplified[field]) })) }]
  }

  const expense = periods(report.expense_detail)
  const expenseRows = records(expense.current.rows).map(row => {
    const cumulative = fields(expense.cumulative[String(row.key ?? '')])
    return {
      支出项目: String(row.label ?? row.key ?? ''),
      本月合计: amount(row.amount), 本月学生: amount(row.student), 本月教职工: amount(row.teacher), 本月其他: amount(row.other),
      累计合计: amount(cumulative.amount), 累计学生: amount(cumulative.student),
      累计教职工: amount(cumulative.teacher), 累计其他: amount(cumulative.other),
    }
  })
  const incomeMetrics = [['期初累计盈余', 'opening'], ['运营收入', 'income'], ['运营支出', 'expense'], ['期末累计盈余', 'closing']]
  const categories = [['学生', 'student'], ['教职工', 'teacher'], ['其他', 'other']]
  const incomeRows = incomeMetrics.flatMap(([label, field]) => {
    const current = fields(income.current[field])
    const cumulative = fields(income.cumulative[field])
    return categories.map(([category, key]) => ({ 项目: label, 类别: category, 本月数: amount(current[key]), 累计数: amount(cumulative[key]) }))
  })
  const meal = periods(report.meal_fee)
  const mealMetrics = [
    ['期初余额', 'opening_balance'], ['收缴金额', 'collections'], ['支付学校食堂', 'payments_school'],
    ['支付供餐单位', 'payments_vendor'], ['退费金额', 'refunds'], ['期末余额', 'closing_balance'],
  ]
  const mealRows = mealMetrics.map(([label, field]) => ({ 项目: label, 本月数: amount(meal.current[field]), 累计数: amount(meal.cumulative[field]) }))
  const balanceRows = records(report.balance_sheet).map(row => ({
    科目编码: String(row.account_code ?? ''), 科目名称: String(row.account_name ?? ''),
    期初借方: amount(row.opening_debit), 期初贷方: amount(row.opening_credit), 本期借方: amount(row.period_debit),
    本期贷方: amount(row.period_credit), 期末借方: amount(row.closing_debit), 期末贷方: amount(row.closing_credit),
  }))
  return [
    { name: '食堂支出明细表', rows: expenseRows }, { name: '食堂收支情况表', rows: incomeRows },
    { name: '伙食费收支情况表', rows: mealRows }, { name: '科目余额表', rows: balanceRows },
  ]
}

async function buildWorkbook(sheets: readonly Sheet[]) {
  const workbook = new ExcelJS.Workbook()
  for (const { name, rows, columns } of sheets) {
    const worksheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] })
    const headers = columns ?? (rows.length ? Object.keys(rows[0]) : [])
    worksheet.columns = headers.map(key => ({ header: key, key, width: Math.max(14, Math.min(28, key.length * 2 + 4)) }))
    for (const row of rows) worksheet.addRow(row)
    worksheet.getRow(1).font = { bold: true }
  }
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

export function buildSchoolReportXlsx(payload: unknown) {
  return buildWorkbook(schoolReportSheets(payload))
}

type Receipt = { schoolUid: string; month: string; receivedAt: string }

function latestReceipts(db: PlatformDatabase, schools: readonly string[], view: BureauReportView) {
  const latest = new Map<string, Receipt & { time: number }>()
  const rows = db.prepare<[string], Receipt>(`
    SELECT r.school_uid AS schoolUid, r.month,
           COALESCE(r.desktop_received_at, json_extract(r.original_payload, '$.received_at')) AS receivedAt
    FROM (${bureauReportRows(db, view)}) AS r
    JOIN json_each(?) AS school ON r.school_uid = school.value
  `).iterate(JSON.stringify(schools))
  for (const row of rows) {
    const time = Date.parse(row.receivedAt)
    if (!Number.isFinite(time)) continue
    const recent = latest.get(row.schoolUid)
    if (!recent || time > recent.time || (time === recent.time && row.month > recent.month)) latest.set(row.schoolUid, { ...row, time })
  }
  return latest
}

const unreportedColumns = ['月份', '学校编码', '学校名称', '上报方式', '当前状态', '连续未上报月数', '联系人', '联系电话', '最近上报月份', '最近上报时间']
const modeLabels = { api: '软件上报', form: '单独填报' }

export function buildUnreportedSchoolsXlsx(db: PlatformDatabase, month: string, months: readonly string[], view: BureauReportView,
  schoolReportModes: ReportModeLookup) {
  const rows = withBureauReadConnection(db, reader => reader.transaction(() => {
    const { schools } = readBureauStatusMatrix(reader, months, view)
    const missing = schools.filter(school => school.statusHistory.at(-1)?.status === 'none')
    const latest = latestReceipts(reader, missing.map(school => school.schoolUid), view)
    const contacts = new Map<string, { contactName: string; contactPhone: string }>()
    if (missing.length && reader.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'bureau_school_registry'").get()) {
      for (const row of reader.prepare<[string], { schoolUid: string; contactName: string | null; contactPhone: string | null }>(`
        SELECT r.school_uid AS schoolUid, r.contact_name AS contactName, r.contact_phone AS contactPhone
        FROM bureau_school_registry r JOIN json_each(?) AS s ON r.school_uid = s.value
      `).all(JSON.stringify(missing.map(school => school.schoolUid)))) {
        contacts.set(row.schoolUid, { contactName: row.contactName ?? '', contactPhone: row.contactPhone ?? '' })
      }
    }
    return missing.map(school => {
      let consecutive = 0
      for (let i = school.statusHistory.length - 1; i >= 0 && school.statusHistory[i].status === 'none'; i--) consecutive++
      const recent = latest.get(school.schoolUid)
      const mode = schoolReportModes.get(school.schoolUid)
      const contact = contacts.get(school.schoolUid)
      return {
        月份: month, 学校编码: school.schoolCodes.join('、'), 学校名称: school.schoolName,
        上报方式: mode ? modeLabels[mode] : '', 当前状态: view === 'current' ? '未上报' : '未见归档', 连续未上报月数: consecutive,
        联系人: contact?.contactName ?? '', 联系电话: contact?.contactPhone ?? '', 最近上报月份: recent?.month ?? '', 最近上报时间: recent?.receivedAt ?? '',
      }
    })
  })())
  return buildWorkbook([{ name: month + (view === 'current' ? '未上报名单' : '未归档名单'), rows, columns: unreportedColumns }])
}
