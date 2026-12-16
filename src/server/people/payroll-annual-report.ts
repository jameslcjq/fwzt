import { randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import type { PlatformDatabase } from '../database.js'
import { degreeRanks } from '../../shared/profile-fields.js'
import { annualReportColumns } from '../../shared/payroll.js'
import { decryptIdentityNumber } from './identity-cipher.js'
import type { PersonKeys } from './person-import.js'
import {
  loadPayrollAmountLookups,
  PayrollLedgerError,
  type PayrollActor,
} from './payroll-ledger.js'
import { computeEffectiveWorkingYears, parseYearPrefix } from './payroll-settings.js'

export type AnnualReportRow = Record<string, string | number | null>

export interface GenerateAnnualReportInput {
  year: number
  basePeriod: string
  totalPerformance: number
  totalHeadTeacher: number
  totalOvertime: number
  defaultCompulsoryEdu: '是' | '否'
}

export interface AnnualReportRecord {
  reportUid: string
  year: number
  basePeriod: string
  totalPerformance: number
  totalHeadTeacher: number
  totalOvertime: number
  defaultCompulsoryEdu: '是' | '否'
  rows: AnnualReportRow[]
  updatedByName: string
  updatedAt: string
}

const periodPattern = /^\d{4}-(0[1-9]|1[0-2])$/

function num(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (value == null || value === '') return 0
  const n = Number(String(value).replace(/,/g, '').trim())
  return Number.isFinite(n) ? n : 0
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim()
}

function genderFromIdCard(idCard: string): string {
  if (!/^\d{17}[\dX]$/i.test(idCard)) return ''
  return Number(idCard[16]) % 2 === 1 ? '男' : '女'
}

function birthMonthFromIdCard(idCard: string): string {
  if (!/^\d{17}[\dX]$/i.test(idCard)) return ''
  return `${idCard.slice(6, 10)}${idCard.slice(10, 12)}`
}

function normalizeEthnicityForAnnualReport(raw: unknown): string {
  const s = text(raw)
  if (!s) return '汉'
  return s.length > 1 && s.endsWith('族') ? s.slice(0, -1) : s
}

function normalizeEducationForAnnualReport(raw: unknown): string {
  const s = text(raw)
  if (!s) return ''
  if (s === '大学本科') return '本科'
  if (s === '大学专科') return '专科'
  if (s === '硕士研究生' || s === '博士研究生') return '研究生'
  return s
}

function townshipAllowance(values: Record<string, string | number | null>): number {
  const slots = [
    ['其他一', '备注一'],
    ['其他二', '备注二'],
    ['其他三', '备注三'],
  ] as const
  for (const [amountField, remarkField] of slots) {
    if (text(values[remarkField]).includes('乡镇')) return num(values[amountField])
  }
  return 0
}

function trafficAllowance(values: Record<string, string | number | null>): number {
  const val = num(values['交通费'])
  return val > 0 ? val : 300
}

function cleanRemark(value: unknown): string {
  const s = text(value)
  return s === '乡镇补贴' ? '' : s
}

// Distributes total performance pay with bounded random jitter around the average; exact sum, never negative.
function distributeAmount(total: number, count: number): number[] {
  if (count <= 0) return []
  const normalized = Math.trunc(total)
  if (normalized <= 0) return Array.from({ length: count }, () => 0)
  if (count === 1) return [normalized]
  const avg = Math.round(normalized / count)
  const maxJitter = Math.min(5000, Math.floor(avg * 0.5))
  if (maxJitter <= 0) return distributeNonNegativeAmount(normalized, count)
  const values: number[] = []
  let sum = 0
  for (let i = 0; i < count - 1; i++) {
    const value = Math.max(0, Math.trunc(avg + Math.floor(Math.random() * (maxJitter * 2 + 1)) - maxJitter))
    values.push(value)
    sum += value
  }
  const last = Math.trunc(normalized - sum)
  if (last < 0) return distributeNonNegativeAmount(normalized, count)
  values.push(last)
  return values
}

function distributeNonNegativeAmount(total: number, count: number): number[] {
  if (count <= 0) return []
  const normalized = Math.max(0, Math.trunc(total))
  const base = Math.floor(normalized / count)
  const remainder = normalized - base * count
  return Array.from({ length: count }, (_, i) => base + (i < remainder ? 1 : 0))
}

export function createPayrollAnnualReport(db: PlatformDatabase, options: { now: () => number; identityKeys?: PersonKeys }) {
  function listYears(schoolUid: string) {
    return db.prepare<[string], { year: number; basePeriod: string; updatedAt: string; updatedByName: string }>(`
      SELECT year, base_period AS basePeriod, updated_at AS updatedAt, updated_by_name AS updatedByName
      FROM fin_payroll_annual_reports
      WHERE school_uid = ?
      ORDER BY year DESC
    `).all(schoolUid)
  }

  function getReport(schoolUid: string, year: number): AnnualReportRecord | null {
    const row = db.prepare<[string, number], {
      report_uid: string; year: number; base_period: string
      total_performance: number; total_head_teacher: number; total_overtime: number
      default_compulsory_edu: '是' | '否'; rows_json: string; updated_by_name: string; updated_at: string
    }>(`
      SELECT report_uid, year, base_period, total_performance, total_head_teacher, total_overtime,
             default_compulsory_edu, rows_json, updated_by_name, updated_at
      FROM fin_payroll_annual_reports WHERE school_uid = ? AND year = ?
    `).get(schoolUid, year)
    if (!row) return null
    return {
      reportUid: row.report_uid,
      year: row.year,
      basePeriod: row.base_period,
      totalPerformance: row.total_performance,
      totalHeadTeacher: row.total_head_teacher,
      totalOvertime: row.total_overtime,
      defaultCompulsoryEdu: row.default_compulsory_edu,
      rows: JSON.parse(row.rows_json) as AnnualReportRow[],
      updatedByName: row.updated_by_name,
      updatedAt: row.updated_at,
    }
  }

  function generate(schoolUid: string, actor: PayrollActor, input: GenerateAnnualReportInput): AnnualReportRecord {
    const year = Math.trunc(Number(input.year))
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new PayrollLedgerError('invalid', '年报年度无效')
    }
    if (!periodPattern.test(input.basePeriod)) {
      throw new PayrollLedgerError('invalid', '基准月份须为 YYYY-MM 格式')
    }
    const defaultCompulsoryEdu: '是' | '否' = input.defaultCompulsoryEdu === '否' ? '否' : '是'
    const totalPerformance = Math.trunc(num(input.totalPerformance))
    const totalHeadTeacher = Math.trunc(num(input.totalHeadTeacher))
    const totalOvertime = Math.trunc(num(input.totalOvertime))

    const rawPayroll = db.prepare<[string, string], {
      person_uid: string | null; identity_hmac: string; person_name: string
      category_name: string; batch_code: string; values_json: string
    }>(`
      SELECT person_uid, identity_hmac, person_name, category_name, batch_code, values_json
      FROM fin_payroll_rows
      WHERE school_uid = ? AND period = ?
    `).all(schoolUid, input.basePeriod)

    const active = rawPayroll.filter(r => !/退休|离休|遗属|遗补|其他/.test(r.category_name))
    if (!active.length) {
      throw new PayrollLedgerError('invalid', `${input.basePeriod} 月没有可用于生成工资年报的在职工资明细`)
    }

    // Prefer batch 001 (full salary) over 002 (digital currency) when a person has multiple rows in the same month.
    const batchRank = (code: string) => (code === '001' ? 2 : code === '002' ? 1 : 0)
    const chosenByPerson = new Map<string, (typeof active)[number]>()
    for (const r of active) {
      const prev = chosenByPerson.get(r.identity_hmac)
      if (!prev || batchRank(r.batch_code) > batchRank(prev.batch_code)) {
        chosenByPerson.set(r.identity_hmac, r)
      }
    }
    const sourceRows = Array.from(chosenByPerson.values()).sort((a, b) =>
      a.person_name.localeCompare(b.person_name, 'zh-Hans-CN'),
    )

    const lookups = loadPayrollAmountLookups(db, options.now, input.basePeriod)
    const peopleByDigest = new Map(
      db.prepare<[string], { person_uid: string; identity_digest: string; identity_cipher: string }>(`
        SELECT p.person_uid, p.identity_digest, p.identity_cipher
        FROM people_persons p
        JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      `).all(schoolUid).map(r => [r.identity_digest, r]),
    )

    const getLatestKind = db.prepare<[string, string, string], { values_json: string; valid_from: string | null }>(`
      SELECT values_json, valid_from FROM hr_records
      WHERE school_uid = ? AND person_uid = ? AND kind = ? AND status <> 'voided'
      ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
               CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
               coalesce(valid_from, '') DESC, revision DESC
      LIMIT 1
    `)
    const getEducations = db.prepare<[string, string], { values_json: string }>(`
      SELECT values_json FROM hr_records
      WHERE school_uid = ? AND person_uid = ? AND kind = 'education' AND status <> 'voided'
    `)

    const combinedPerformance = totalPerformance + totalHeadTeacher
    const perfValues = distributeAmount(combinedPerformance, sourceRows.length)
    const overtimeValues = distributeNonNegativeAmount(totalOvertime, sourceRows.length)

    const reportRows: AnnualReportRow[] = sourceRows.map((row, idx) => {
      const values = JSON.parse(row.values_json) as Record<string, string | number | null>
      const person = peopleByDigest.get(row.identity_hmac)
      const personUid = row.person_uid ?? person?.person_uid ?? null

      const basicRow = personUid ? getLatestKind.get(schoolUid, personUid, 'basic') : undefined
      const empRow = personUid ? getLatestKind.get(schoolUid, personUid, 'employment') : undefined
      const apptRow = personUid ? getLatestKind.get(schoolUid, personUid, 'appointment') : undefined
      const basic = basicRow ? (JSON.parse(basicRow.values_json) as Record<string, unknown>) : {}
      const emp = empRow ? (JSON.parse(empRow.values_json) as Record<string, unknown>) : {}
      const appt = apptRow ? (JSON.parse(apptRow.values_json) as Record<string, unknown>) : {}

      let idCard = text(basic.身份证号码)
      if (!idCard && person && options.identityKeys) {
        try { idCard = decryptIdentityNumber(person.identity_cipher, options.identityKeys.encryptionKey) } catch { idCard = '' }
      }

      const highestEdu = personUid
        ? getEducations.all(schoolUid, personUid)
          .map(r => text((JSON.parse(r.values_json) as Record<string, unknown>).学历))
          .filter(Boolean)
          .sort((a, b) => (degreeRanks[b] ?? 0) - (degreeRanks[a] ?? 0))[0] ?? ''
        : ''

      const postWage = num(values['岗位工资'])
      const gradeWage = num(values['薪级工资'])
      const jobLookup = lookups.postByAmount.get(Math.round(postWage * 100) / 100)
      const gradeLookup = lookups.gradeByAmount.get(Math.round(gradeWage * 100) / 100)
      const townshipAmt = townshipAllowance(values)
      const townshipLookup = lookups.townshipByAmount.get(Math.round(townshipAmt * 100) / 100)

      const workingYears = computeEffectiveWorkingYears({
        rawYears: basic.工作年限,
        baseYear: basic.工作年限核定年份,
        targetYear: year,
        status: emp.人员状态,
        inactiveYear: parseYearPrefix(empRow?.valid_from),
      })

      const inBudget = text(emp.是否在编)
      const ethnicity = normalizeEthnicityForAnnualReport(basic.民族)
      const schoolingYears = text(basic.应计学龄) !== '' ? num(basic.应计学龄) : 0
      const appointedSince = text(appt.岗位等级聘用时间)
      const remark = cleanRemark(values['备注'] || values['备注一'] || values['备注二'] || values['备注三'])

      return {
        序号: idx + 1,
        姓名: row.person_name,
        身份证号: idCard,
        性别: text(basic.性别) || genderFromIdCard(idCard),
        民族: ethnicity,
        出生年月: birthMonthFromIdCard(idCard) || text(basic.出生日期).replace(/-/g, '').slice(0, 6),
        学历: normalizeEducationForAnnualReport(highestEdu),
        是否在编: inBudget === '是' || inBudget === '否' ? inBudget : '是',
        人员类别: '教学人员',
        '学科门类(选填)': '教育学',
        是否从事基础研究: '否',
        领取工资月数: 12,
        '12月份是否在岗': '是',
        参加工作时间: text(basic.参加工作时间),
        '乡镇工作年限（年）': townshipLookup?.years ?? '',
        '工龄(年）': workingYears ?? '',
        '不计算工龄的大专以上学龄（年）': schoolingYears,
        职务名称: '',
        是否军转干部: '否',
        执行基本工资对应岗位: jobLookup?.rawLabel ?? jobLookup?.level ?? '',
        执行基本工资对应岗位聘用起始时间: appointedSince,
        '薪级（含浮动薪级和浮动改固定薪级）': gradeLookup?.grade ?? '',
        是否属于义务教育教师: defaultCompulsoryEdu,
        '是否属于护士或教师基本工资标准提高13%': '否',
        '是否属于地质、测绘行业野外工作人员': '否',
        '岗位工资（试用期工资）': postWage,
        薪级工资: gradeWage,
        岗位津贴: num(values['岗位津贴']),
        生活补贴: num(values['生活补贴']),
        农村学校教师补贴: '',
        基层卫技人员补贴: '',
        奖励性绩效工资: perfValues[idx] ?? 0,
        教龄津贴: num(values['教（工）龄补贴']) > 0 ? '教龄津贴' : '',
        教龄津贴金额: num(values['教（工）龄补贴']),
        '乡镇工作补贴（元/月）': townshipAmt,
        '教师课后延时补贴（元/年）': Math.max(0, overtimeValues[idx] ?? 0),
        '单位缴存的住房公积金（元/月）': num(values['公积金']),
        '住房补贴 （元/月）': num(values['住房补贴']),
        '上下班交通费补贴（元/月）': trafficAllowance(values),
        '公务用车改革补贴（元/月）': num(values['公车补贴']),
        备注: remark,
        说明: '',
      }
    })

    const stamp = new Date(options.now()).toISOString()
    const reportUid = 'par-' + randomUUID()

    db.transaction(() => {
      db.prepare(`
        INSERT INTO fin_payroll_annual_reports (
          report_uid, school_uid, year, base_period, total_performance, total_head_teacher, total_overtime,
          default_compulsory_edu, rows_json, updated_by_account_uid, updated_by_name, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(school_uid, year) DO UPDATE SET
          base_period = excluded.base_period,
          total_performance = excluded.total_performance,
          total_head_teacher = excluded.total_head_teacher,
          total_overtime = excluded.total_overtime,
          default_compulsory_edu = excluded.default_compulsory_edu,
          rows_json = excluded.rows_json,
          updated_by_account_uid = excluded.updated_by_account_uid,
          updated_by_name = excluded.updated_by_name,
          updated_at = excluded.updated_at
      `).run(
        reportUid, schoolUid, year, input.basePeriod, totalPerformance, totalHeadTeacher, totalOvertime,
        defaultCompulsoryEdu, JSON.stringify(reportRows), actor.accountUid, actor.name, stamp,
      )
      db.prepare(`
        INSERT INTO fin_payroll_events (event_uid, school_uid, period, actor_account_uid, actor_name, kind, data_json, created_at)
        VALUES (?, ?, ?, ?, ?, 'annual_report_generate', ?, ?)
      `).run(
        randomUUID(), schoolUid, input.basePeriod, actor.accountUid, actor.name,
        JSON.stringify({ year, staffCount: reportRows.length, totalPerformance: combinedPerformance, totalOvertime }),
        stamp,
      )
    }).immediate()

    return getReport(schoolUid, year)!
  }

  function saveRows(schoolUid: string, year: number, actor: PayrollActor, rows: unknown): AnnualReportRecord {
    if (!Array.isArray(rows) || !rows.length) throw new PayrollLedgerError('invalid', '工资年报行数据不能为空')
    const existing = getReport(schoolUid, year)
    if (!existing) throw new PayrollLedgerError('not_found', `${year} 年度工资年报尚未生成`)

    const sanitized: AnnualReportRow[] = rows.map((raw, idx) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PayrollLedgerError('invalid', `第 ${idx + 1} 行数据格式无效`)
      const inputRow = raw as Record<string, unknown>
      const out: AnnualReportRow = {}
      for (const col of annualReportColumns) {
        if (col === '序号') out[col] = idx + 1
        else {
          const val = inputRow[col]
          out[col] = val == null ? '' : typeof val === 'number' ? (Number.isFinite(val) ? val : 0) : String(val).trim()
        }
      }
      return out
    })

    const stamp = new Date(options.now()).toISOString()
    db.transaction(() => {
      db.prepare(`
        UPDATE fin_payroll_annual_reports
        SET rows_json = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
        WHERE school_uid = ? AND year = ?
      `).run(JSON.stringify(sanitized), actor.accountUid, actor.name, stamp, schoolUid, year)
      db.prepare(`
        INSERT INTO fin_payroll_events (event_uid, school_uid, period, actor_account_uid, actor_name, kind, data_json, created_at)
        VALUES (?, ?, ?, ?, ?, 'annual_report_save', ?, ?)
      `).run(randomUUID(), schoolUid, existing.basePeriod, actor.accountUid, actor.name, JSON.stringify({ year, staffCount: sanitized.length }), stamp)
    }).immediate()

    return getReport(schoolUid, year)!
  }

  async function exportWorkbook(schoolName: string, report: AnnualReportRecord): Promise<Buffer> {
    const wb = new ExcelJS.Workbook()
    const sheet = wb.addWorksheet(`${report.year}工资年报`)
    sheet.addRow([...annualReportColumns])
    const headerRow = sheet.getRow(1)
    headerRow.font = { bold: true }
    headerRow.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }

    for (const row of report.rows) {
      sheet.addRow(annualReportColumns.map(col => row[col] ?? ''))
    }
    sheet.columns.forEach((col, i) => {
      const title = annualReportColumns[i] ?? ''
      col.width = Math.max(10, Math.min(26, title.length * 2 + 2))
    })
    // Ensure ID card column stays text.
    const idColIdx = annualReportColumns.indexOf('身份证号') + 1
    if (idColIdx > 0) sheet.getColumn(idColIdx).numFmt = '@'
    sheet.views = [{ state: 'frozen', ySplit: 1 }]
    wb.creator = schoolName
    const arrayBuffer = await wb.xlsx.writeBuffer()
    return Buffer.from(arrayBuffer)
  }

  return {
    listYears,
    getReport,
    generate,
    saveRows,
    exportWorkbook,
  }
}
