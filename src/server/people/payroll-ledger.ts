import { randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createLookups } from '../admin/lookups.js'
import { degreeRanks } from '../../shared/profile-fields.js'
import {
  normalizeSalaryGrade,
  normalizeTechPostLevel,
  payrollDeductionColumns,
  payrollEarningColumns,
  payrollOneTimeColumns,
  payrollRemarkColumns,
  payrollSummaryColumns,
  salaryGradeRank,
  techPostLevelRank,
} from '../../shared/payroll.js'
import { decryptIdentityNumber, encryptIdentityNumber } from './identity-cipher.js'
import { createSheetFormulaEvaluator, extractExcelCellString } from './payroll-adjustments.js'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import type { SchoolIdentity } from './payroll-publication.js'
import {
  computeEffectiveWorkingYears,
  createPayrollSettings,
  cstYear,
  isInactiveEmploymentStatus,
  parseYearPrefix,
} from './payroll-settings.js'
import { readXlsWorkbook } from './xls-reader.js'

export class PayrollLedgerError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'conflict', message: string, readonly details?: string[]) {
    super(message)
  }
}

export interface PayrollActor {
  accountUid: string | null
  name: string
}

export interface ParsedPayrollRow {
  unitCode: string
  unitName: string
  categoryCode: string
  categoryName: string
  period: string
  personName: string
  identity: string
  batchCode: string
  batchName: string
  departmentName: string
  departmentOrder: number | null
  values: Record<string, string | number | null>
  netPay: number
}

const periodPattern = /^\d{4}-(0[1-9]|1[0-2])$/
const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const numericColumns = new Set([...payrollEarningColumns, ...payrollDeductionColumns, ...payrollSummaryColumns])
const remarkColumns = new Set(payrollRemarkColumns)
const allowedValueColumns = new Set([...numericColumns, ...remarkColumns])
const metaColumns = new Set([
  '单位编码', '单位名称', '工资类别编码', '工资类别名称', '业务年度', '月份',
  '姓名', '证件号码', '身份证号码', '身份证号', '工资批次编码', '工资批次名称', '内设部门', '部门内序号',
])

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

function toNum(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (value == null) return 0
  const s = String(value).replace(/,/g, '').trim()
  if (!s) return 0
  const n = Number(s)
  return Number.isFinite(n) ? n : 0
}

function toText(value: unknown): string {
  if (value == null) return ''
  return String(value).trim()
}

function normalizeYearMonth(yearVal: unknown, monthVal: unknown, fallbackPeriod?: string): string {
  const y = Math.trunc(toNum(yearVal))
  const m = Math.trunc(toNum(monthVal))
  if (y >= 2000 && y <= 2100 && m >= 1 && m <= 12) {
    return `${y}-${String(m).padStart(2, '0')}`
  }
  if (fallbackPeriod && periodPattern.test(fallbackPeriod)) return fallbackPeriod
  throw new PayrollLedgerError('invalid', '无法识别工资表的业务年度和月份，请确认表内有“业务年度”“月份”列或先选择目标月份')
}

function parseCsvMatrix(buffer: Buffer): string[][] {
  let content = buffer.toString('utf8')
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1)
  if (content.includes('\uFFFD')) {
    try {
      content = new TextDecoder('gbk').decode(buffer)
    } catch {
      // keep utf8 if gbk decoder unavailable
    }
  }
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (inQuotes) {
      if (ch === '"' && content[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') inQuotes = false
      else field += ch
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field.trim())
      field = ''
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') i++
      row.push(field.trim())
      if (row.some(cell => cell !== '')) rows.push(row)
      row = []
      field = ''
    } else if (ch === '\n') {
      row.push(field.trim())
      if (row.some(cell => cell !== '')) rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim())
    if (row.some(cell => cell !== '')) rows.push(row)
  }
  return rows
}

async function readSpreadsheetMatrix(fileName: string, buffer: Buffer): Promise<string[][]> {
  const lower = fileName.toLowerCase()
  const isZip = buffer.length >= 4 && buffer.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004'
  const isOle2 = buffer.length >= 8 && buffer.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
  if (!isZip && !isOle2 && lower.endsWith('.csv')) return parseCsvMatrix(buffer)
  if (isOle2 || (lower.endsWith('.xls') && !lower.endsWith('.xlsx') && !isZip)) {
    let sheets: ReturnType<typeof readXlsWorkbook>
    try {
      sheets = readXlsWorkbook(buffer)
    } catch (err) {
      const msg = err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message) ? err.message : '无法解析 .xls 文件，请确认文件未损坏且未加密'
      throw new PayrollLedgerError('invalid', msg)
    }
    if (!sheets.length) throw new PayrollLedgerError('invalid', '未在 .xls 文件中读到有效工作表')
    const sheet = sheets[0]
    const rows: string[][] = []
    for (let r = 1; r <= sheet.rowCount; r++) {
      const vals: string[] = []
      for (let c = 1; c <= sheet.columnCount; c++) {
        vals.push(sheet.getCellText(r, c).trim())
      }
      if (vals.some(v => v !== '')) rows.push(vals)
    }
    return rows
  }
  if (!isZip) {
    throw new PayrollLedgerError('invalid', '文件格式不支持或已损坏，请上传有效的 .xlsx、.xls 或 .csv 工资表')
  }
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer)
  } catch {
    throw new PayrollLedgerError('invalid', '无法解析 .xlsx 文件，请确认文件未损坏且未加密')
  }
  const sheet = wb.worksheets[0]
  if (!sheet) throw new PayrollLedgerError('invalid', '未在工作簿中找到有效工作表')
  const evaluator = createSheetFormulaEvaluator(sheet)
  const rows: string[][] = []
  sheet.eachRow({ includeEmpty: false }, row => {
    const vals: string[] = []
    const count = row.cellCount
    for (let c = 1; c <= count; c++) {
      vals.push(extractExcelCellString(sheet, row.getCell(c), evaluator))
    }
    if (vals.some(v => v !== '')) rows.push(vals)
  })
  return rows
}

export async function parsePayrollTableFile(
  fileName: string,
  buffer: Buffer,
  school: SchoolIdentity,
  targetPeriod?: string,
): Promise<{ period: string; rows: ParsedPayrollRow[]; skippedSummaryRows: number }> {
  const matrix = await readSpreadsheetMatrix(fileName, buffer)
  if (matrix.length < 2) throw new PayrollLedgerError('invalid', '工资表内容为空或缺少表头')

  // Locate header row containing 姓名 and 证件号码/身份证号.
  let headerIndex = -1
  for (let i = 0; i < Math.min(matrix.length, 6); i++) {
    const set = new Set(matrix[i].map(c => c.trim()))
    if (set.has('姓名') && (set.has('证件号码') || set.has('身份证号码') || set.has('身份证号'))) {
      headerIndex = i
      break
    }
  }
  if (headerIndex < 0) {
    throw new PayrollLedgerError('invalid', '未能识别工资表表头，请确认包含“姓名”和“证件号码”（或“身份证号码”）列')
  }

  const headers = matrix[headerIndex].map(c => c.trim())
  const colIndex = new Map<string, number>()
  headers.forEach((h, idx) => { if (h && !colIndex.has(h)) colIndex.set(h, idx) })

  const getCell = (row: string[], ...names: string[]): string => {
    for (const name of names) {
      const idx = colIndex.get(name)
      if (idx !== undefined) return (row[idx] ?? '').trim()
    }
    return ''
  }

  const parsed: ParsedPayrollRow[] = []
  const errors: string[] = []
  let resolvedPeriod = targetPeriod && periodPattern.test(targetPeriod) ? targetPeriod : ''
  let skippedSummaryRows = 0
  const seenKeys = new Map<string, number>()
  const formulaErrorPattern = /^#(REF|VALUE|DIV\/0|NAME|N\/A|NUM|NULL)[!?]?$/i

  for (let r = headerIndex + 1; r < matrix.length; r++) {
    const row = matrix[r]
    const personName = getCell(row, '姓名')
    const rawId = getCell(row, '证件号码', '身份证号码', '身份证号')
    const who = personName || '未填姓名'
    // Automatically skip trailing total/summary rows where both name and ID are blank (or name is 合计/总计).
    if ((!personName && !rawId) || /^(合计|总计|小计)$/.test(personName)) {
      skippedSummaryRows++
      continue
    }
    let rowHasError = false
    if (!personName) {
      errors.push(`第 ${r + 1} 行缺少姓名`)
      rowHasError = true
    }
    const normalizedId = normalizeIdentityNumber(rawId)
    if (!normalizedId.ok) {
      errors.push(`第 ${r + 1} 行（${who}）证件号码无效：需为 18 位文本`)
      rowHasError = true
    } else if (!hasValidIdentityChecksum(normalizedId.value)) {
      errors.push(`第 ${r + 1} 行（${who}）证件号码第 18 位校验码不正确，请核对是否录错`)
      rowHasError = true
    }

    const unitCode = getCell(row, '单位编码').replace(/\.0$/, '')
    if (unitCode && /^\d{6}$/.test(school.code) && unitCode !== school.code) {
      errors.push(`第 ${r + 1} 行（${who}）单位编码（${unitCode}）与本校财政编码（${school.code}）不一致，请确认是否选错学校文件`)
      rowHasError = true
    }
    let rowPeriod = ''
    try {
      rowPeriod = normalizeYearMonth(getCell(row, '业务年度'), getCell(row, '月份'), resolvedPeriod || targetPeriod)
      if (!resolvedPeriod) resolvedPeriod = rowPeriod
      else if (rowPeriod !== resolvedPeriod) {
        errors.push(`第 ${r + 1} 行（${who}）月份（${rowPeriod}）与表格月份（${resolvedPeriod}）不一致，请按单月分别导入`)
        rowHasError = true
      }
    } catch (err) {
      errors.push(`第 ${r + 1} 行（${who}）${err instanceof Error ? err.message : '无法识别工资月份'}`)
      rowHasError = true
    }

    const categoryCode = getCell(row, '工资类别编码').replace(/\.0$/, '') || '002'
    const categoryName = getCell(row, '工资类别名称') || '事业'
    const batchCode = getCell(row, '工资批次编码').replace(/\.0$/, '') || '001'
    const batchName = getCell(row, '工资批次名称') || '工资'
    const departmentName = getCell(row, '内设部门')
    const deptOrderRaw = getCell(row, '部门内序号')
    const departmentOrder = deptOrderRaw ? toNum(deptOrderRaw) : null

    if (normalizedId.ok) {
      const dedupKey = `${categoryCode}|${batchCode}|${normalizedId.value}`
      const firstRow = seenKeys.get(dedupKey)
      if (firstRow !== undefined) {
        errors.push(`第 ${r + 1} 行（${who}）同类别同批次与第 ${firstRow} 行重复`)
        rowHasError = true
      } else {
        seenKeys.set(dedupKey, r + 1)
      }
    }

    const values: Record<string, string | number | null> = {}
    for (let c = 0; c < headers.length; c++) {
      const h = headers[c]
      if (!h || metaColumns.has(h)) continue
      const raw = (row[c] ?? '').trim()
      if (numericColumns.has(h)) {
        if (raw !== '') {
          const cleaned = raw.replace(/,/g, '')
          if (formulaErrorPattern.test(raw) || !Number.isFinite(Number(cleaned))) {
            errors.push(`第 ${r + 1} 行（${who}）“${h}”不是有效数字（当前值：${raw}）`)
            rowHasError = true
            continue
          }
        }
        values[h] = round2(toNum(raw))
      } else if (remarkColumns.has(h)) {
        if (raw && suspectedIdentity.test(raw)) {
          errors.push(`第 ${r + 1} 行（${who}）“${h}”中不能包含疑似身份证号码`)
          rowHasError = true
          continue
        }
        values[h] = raw
      } else if (raw !== '') {
        if (formulaErrorPattern.test(raw)) {
          errors.push(`第 ${r + 1} 行（${who}）“${h}”包含公式错误（${raw}）`)
          rowHasError = true
          continue
        }
        const asNum = Number(raw.replace(/,/g, ''))
        values[h] = Number.isFinite(asNum) && !/^0\d+$/.test(raw) ? round2(asNum) : raw
      } else {
        values[h] = ''
      }
    }

    if (rowHasError || !normalizedId.ok) continue

    const netPay = round2(toNum(values['实发合计'] ?? values['应发工资']))
    if (values['实发合计'] === undefined) values['实发合计'] = netPay

    parsed.push({
      unitCode,
      unitName: getCell(row, '单位名称') || school.name,
      categoryCode,
      categoryName,
      period: rowPeriod,
      personName,
      identity: normalizedId.value,
      batchCode,
      batchName,
      departmentName,
      departmentOrder,
      values,
      netPay,
    })
  }

  if (errors.length > 0) {
    const shown = errors.slice(0, 50)
    const suffix = errors.length > 50 ? `\n…其余 ${errors.length - 50} 处错误请修正后重新检查` : ''
    throw new PayrollLedgerError('invalid', `工资表存在 ${errors.length} 处错误，已阻拦整表导入：\n${shown.join('\n')}${suffix}`, errors)
  }
  if (!parsed.length) throw new PayrollLedgerError('invalid', '表格中没有可导入的人员明细行')
  return { period: resolvedPeriod, rows: parsed, skippedSummaryRows }
}

export function previousPeriodOf(period: string): string {
  const year = Number(period.slice(0, 4))
  const month = Number(period.slice(5, 7))
  if (month === 1) return `${year - 1}-12`
  return `${year}-${String(month - 1).padStart(2, '0')}`
}

export interface PayrollAmountLookup {
  postByAmount: Map<number, { level: string; rawLabel: string }>
  gradeByAmount: Map<number, { grade: string }>
  townshipByAmount: Map<number, { years: string }>
}

export function loadPayrollAmountLookups(db: PlatformDatabase, now: () => number, asOfPeriod?: string): PayrollAmountLookup {
  const lookups = createLookups(db, now)
  const postByAmount = new Map<number, { level: string; rawLabel: string }>()
  const gradeByAmount = new Map<number, { grade: string }>()
  const townshipByAmount = new Map<number, { years: string }>()

  const tables = lookups.tables()
  const findRows = (uid: string, name: string) => {
    const found = tables.find(t => t.tableUid === uid || t.name === name)
    return found ? lookups.rowsAsOf(found.tableUid, asOfPeriod) : []
  }

  for (const row of findRows('ref-post-wage', '岗位工资对照')) {
    const amount = toNum(row.values['金额'] ?? row.values['岗位工资'])
    const rawLabel = toText(row.values['执行基本工资对应岗位'] ?? row.values['级别'] ?? row.values['岗位等级'])
    const level = normalizeTechPostLevel(rawLabel) ?? rawLabel
    if (amount > 0 && level) postByAmount.set(round2(amount), { level, rawLabel })
  }
  for (const row of findRows('ref-grade-wage', '薪级工资对照')) {
    const amount = toNum(row.values['薪级工资'] ?? row.values['金额'])
    const rawGrade = toText(row.values['薪级'] ?? row.values['级别档次'])
    const grade = normalizeSalaryGrade(rawGrade) ?? rawGrade
    if (amount > 0 && grade) gradeByAmount.set(round2(amount), { grade })
  }
  for (const row of findRows('ref-township-years', '乡镇工作年限对照')) {
    const amount = toNum(row.values['金额'])
    const years = toText(row.values['乡镇工作年限'])
    if (amount > 0 && years) townshipByAmount.set(round2(amount), { years })
  }
  return { postByAmount, gradeByAmount, townshipByAmount }
}

export function createPayrollLedger(db: PlatformDatabase, options: { now: () => number; identityKeys?: PersonKeys }) {
  const settings = createPayrollSettings(db, options.now)
  const requireKeys = (): PersonKeys => {
    if (!options.identityKeys) throw new PayrollLedgerError('invalid', '本实例未加载地区密钥，暂无法处理证件号码')
    return options.identityKeys
  }

  const logEvent = (schoolUid: string, period: string | null, actor: PayrollActor, kind: string, data: Record<string, unknown>) => {
    db.prepare(`
      INSERT INTO fin_payroll_events (event_uid, school_uid, period, actor_account_uid, actor_name, kind, data_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), schoolUid, period, actor.accountUid, actor.name, kind, JSON.stringify(data), new Date(options.now()).toISOString())
  }

  function schoolPeopleByDigest(schoolUid: string) {
    const rows = db.prepare<[string], { person_uid: string; name: string; identity_digest: string }>(`
      SELECT p.person_uid, p.name, p.identity_digest
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    `).all(schoolUid)
    return new Map(rows.map(r => [r.identity_digest, r]))
  }

  function listPeriods(schoolUid: string) {
    return db.prepare<[string], {
      periodUid: string
      period: string
      status: 'draft' | 'published'
      sourceKind: string
      sourceNote: string
      publishedAt: string | null
      publishedByName: string | null
      updatedAt: string
      updatedByName: string
      rowCount: number
      totalNetPay: number
    }>(`
      SELECT
        p.period_uid AS periodUid,
        p.period,
        p.status,
        p.source_kind AS sourceKind,
        p.source_note AS sourceNote,
        p.published_at AS publishedAt,
        p.published_by_name AS publishedByName,
        p.updated_at AS updatedAt,
        p.updated_by_name AS updatedByName,
        (SELECT count(*) FROM fin_payroll_rows r WHERE r.period_uid = p.period_uid) AS rowCount,
        coalesce((SELECT round(sum(r.net_pay), 2) FROM fin_payroll_rows r WHERE r.period_uid = p.period_uid), 0) AS totalNetPay
      FROM fin_payroll_periods p
      WHERE p.school_uid = ?
      ORDER BY p.period DESC
    `).all(schoolUid)
  }

  function getPeriodDetail(schoolUid: string, period: string) {
    if (!periodPattern.test(period)) throw new PayrollLedgerError('invalid', '月份格式须为 YYYY-MM')
    const header = db.prepare<[string, string], {
      periodUid: string; period: string; status: 'draft' | 'published'; sourceKind: string; sourceNote: string
      publishedAt: string | null; publishedByName: string | null; updatedAt: string; updatedByName: string
    }>(`
      SELECT period_uid AS periodUid, period, status, source_kind AS sourceKind, source_note AS sourceNote,
             published_at AS publishedAt, published_by_name AS publishedByName, updated_at AS updatedAt, updated_by_name AS updatedByName
      FROM fin_payroll_periods WHERE school_uid = ? AND period = ?
    `).get(schoolUid, period)
    if (!header) return null
    const rawRows = db.prepare<[string], {
      rowUid: string; personUid: string | null; identityHmac: string; personName: string
      categoryCode: string; categoryName: string; batchCode: string; batchName: string
      departmentName: string; departmentOrder: number | null; valuesJson: string; netPay: number; updatedAt: string
    }>(`
      SELECT row_uid AS rowUid, person_uid AS personUid, identity_hmac AS identityHmac, person_name AS personName,
             category_code AS categoryCode, category_name AS categoryName, batch_code AS batchCode, batch_name AS batchName,
             department_name AS departmentName, department_order AS departmentOrder, values_json AS valuesJson,
             net_pay AS netPay, updated_at AS updatedAt
      FROM fin_payroll_rows WHERE period_uid = ?
      ORDER BY coalesce(department_order, 999999), person_name, category_code, batch_code
    `).all(header.periodUid)

    const lookups = loadPayrollAmountLookups(db, options.now, period)
    const rows = rawRows.map(r => {
      const values = JSON.parse(r.valuesJson) as Record<string, string | number | null>
      const postWage = round2(toNum(values['岗位工资']))
      const gradeWage = round2(toNum(values['薪级工资']))
      const postMatch = lookups.postByAmount.get(postWage)
      const gradeMatch = lookups.gradeByAmount.get(gradeWage)
      const isProbation = postWage > 0 && gradeWage === 0 && !postMatch
      return {
        rowUid: r.rowUid,
        personUid: r.personUid,
        personName: r.personName,
        categoryCode: r.categoryCode,
        categoryName: r.categoryName,
        batchCode: r.batchCode,
        batchName: r.batchName,
        departmentName: r.departmentName,
        departmentOrder: r.departmentOrder,
        values,
        netPay: r.netPay,
        executionPostLevel: postMatch?.level ?? (isProbation ? '见习期/试用期' : null),
        executionSalaryGrade: gradeMatch?.grade ?? (isProbation ? '试用期' : null),
        updatedAt: r.updatedAt,
      }
    })
    return {
      ...header,
      rowCount: rows.length,
      totalNetPay: round2(rows.reduce((sum, r) => sum + r.netPay, 0)),
      rows,
    }
  }

  async function previewImport(school: SchoolIdentity, fileName: string, buffer: Buffer, targetPeriod?: string) {
    const keys = requireKeys()
    const parsed = await parsePayrollTableFile(fileName, buffer, school, targetPeriod)
    const hrMap = schoolPeopleByDigest(school.schoolUid)
    const prevPeriod = previousPeriodOf(parsed.period)
    const prevRows = db.prepare<[string, string], {
      identity_hmac: string; category_code: string; batch_code: string; person_name: string; values_json: string; net_pay: number
    }>(`
      SELECT identity_hmac, category_code, batch_code, person_name, values_json, net_pay
      FROM fin_payroll_rows WHERE school_uid = ? AND period = ?
    `).all(school.schoolUid, prevPeriod)
    const prevByKey = new Map(prevRows.map(r => [`${r.category_code}|${r.batch_code}|${r.identity_hmac}`, r]))

    let matchedHr = 0
    let unmatchedHr = 0
    const added: { name: string; netPay: number }[] = []
    const changed: { name: string; prevNetPay: number; nextNetPay: number; changedFields: string[] }[] = []
    const seenPrevKeys = new Set<string>()

    for (const row of parsed.rows) {
      const digest = identityNumberDigest(row.identity, keys.digestKey)
      if (hrMap.has(digest)) matchedHr++
      else unmatchedHr++
      const k = `${row.categoryCode}|${row.batchCode}|${digest}`
      const prev = prevByKey.get(k)
      if (!prev) {
        if (prevRows.length > 0) added.push({ name: row.personName, netPay: row.netPay })
      } else {
        seenPrevKeys.add(k)
        const prevVals = JSON.parse(prev.values_json) as Record<string, string | number | null>
        const diffCols: string[] = []
        for (const col of [...payrollEarningColumns, ...payrollDeductionColumns, ...payrollSummaryColumns]) {
          if (round2(toNum(prevVals[col])) !== round2(toNum(row.values[col]))) diffCols.push(col)
        }
        if (diffCols.length > 0) {
          changed.push({ name: row.personName, prevNetPay: prev.net_pay, nextNetPay: row.netPay, changedFields: diffCols })
        }
      }
    }
    const removed = prevRows
      .filter(r => !seenPrevKeys.has(`${r.category_code}|${r.batch_code}|${r.identity_hmac}`))
      .map(r => ({ name: r.person_name, prevNetPay: r.net_pay }))

    const existing = db.prepare<[string, string], { status: string }>(
      'SELECT status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
    ).get(school.schoolUid, parsed.period)

    return {
      period: parsed.period,
      previousPeriod: prevRows.length ? prevPeriod : null,
      existingStatus: existing?.status ?? null,
      rowCount: parsed.rows.length,
      skippedSummaryRows: parsed.skippedSummaryRows,
      totalNetPay: round2(parsed.rows.reduce((sum, r) => sum + r.netPay, 0)),
      matchedHr,
      unmatchedHr,
      diff: {
        addedCount: added.length,
        removedCount: removed.length,
        changedCount: changed.length,
        added: added.slice(0, 30),
        removed: removed.slice(0, 30),
        changed: changed.slice(0, 50),
      },
    }
  }

  async function commitImport(school: SchoolIdentity, actor: PayrollActor, fileName: string, buffer: Buffer, targetPeriod?: string) {
    const keys = requireKeys()
    const parsed = await parsePayrollTableFile(fileName, buffer, school, targetPeriod)
    const hrMap = schoolPeopleByDigest(school.schoolUid)
    const stamp = new Date(options.now()).toISOString()

    return db.transaction(() => {
      const existing = db.prepare<[string, string], { period_uid: string; status: string }>(
        'SELECT period_uid, status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(school.schoolUid, parsed.period)
      if (existing && existing.status === 'published') {
        throw new PayrollLedgerError('conflict', `${parsed.period} 月工资已发布，请先撤回为草稿再重新导入`)
      }
      const periodUid = existing?.period_uid ?? ('pp-' + randomUUID())
      if (existing) {
        db.prepare(`
          UPDATE fin_payroll_periods
          SET source_kind = 'import', source_note = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
          WHERE period_uid = ?
        `).run(`导入文件：${fileName}`, actor.accountUid, actor.name, stamp, periodUid)
      } else {
        db.prepare(`
          INSERT INTO fin_payroll_periods (period_uid, school_uid, period, status, source_kind, source_note, updated_by_account_uid, updated_by_name, created_at, updated_at)
          VALUES (?, ?, ?, 'draft', 'import', ?, ?, ?, ?, ?)
        `).run(periodUid, school.schoolUid, parsed.period, `导入文件：${fileName}`, actor.accountUid, actor.name, stamp, stamp)
      }

      // Replace rows of the imported (category_code, batch_code) slices while preserving other batches of the same period.
      const slices = new Map<string, [string, string]>()
      for (const r of parsed.rows) slices.set(`${r.categoryCode}\0${r.batchCode}`, [r.categoryCode, r.batchCode])
      const delSlice = db.prepare('DELETE FROM fin_payroll_rows WHERE period_uid = ? AND category_code = ? AND batch_code = ?')
      for (const [cat, batch] of slices.values()) {
        delSlice.run(periodUid, cat, batch)
      }

      const hasCipherCol = hasPlatformMigration(db, 49)
      const ins = hasCipherCol
        ? db.prepare(`
            INSERT INTO fin_payroll_rows (
              row_uid, period_uid, school_uid, period, person_uid, identity_hmac, identity_cipher, person_name,
              category_code, category_name, batch_code, batch_name, department_name, department_order,
              values_json, net_pay, updated_by_account_uid, updated_by_name, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
        : db.prepare(`
            INSERT INTO fin_payroll_rows (
              row_uid, period_uid, school_uid, period, person_uid, identity_hmac, person_name,
              category_code, category_name, batch_code, batch_name, department_name, department_order,
              values_json, net_pay, updated_by_account_uid, updated_by_name, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
      for (const row of parsed.rows) {
        const digest = identityNumberDigest(row.identity, keys.digestKey)
        const matched = hrMap.get(digest)
        if (hasCipherCol) {
          const cipher = encryptIdentityNumber(row.identity, keys.encryptionKey, keys.keyId)
          ins.run(
            'pr-' + randomUUID(), periodUid, school.schoolUid, parsed.period,
            matched?.person_uid ?? null, digest, cipher, row.personName,
            row.categoryCode, row.categoryName, row.batchCode, row.batchName,
            row.departmentName, row.departmentOrder,
            JSON.stringify(row.values), row.netPay, actor.accountUid, actor.name, stamp,
          )
        } else {
          ins.run(
            'pr-' + randomUUID(), periodUid, school.schoolUid, parsed.period,
            matched?.person_uid ?? null, digest, row.personName,
            row.categoryCode, row.categoryName, row.batchCode, row.batchName,
            row.departmentName, row.departmentOrder,
            JSON.stringify(row.values), row.netPay, actor.accountUid, actor.name, stamp,
          )
        }
      }

      logEvent(school.schoolUid, parsed.period, actor, 'import', {
        fileName,
        rowCount: parsed.rows.length,
        totalNetPay: round2(parsed.rows.reduce((sum, r) => sum + r.netPay, 0)),
      })

      return { period: parsed.period, periodUid, rowCount: parsed.rows.length }
    }).immediate()
  }

  // Carry forward previous month's payroll into targetPeriod, automatically zeroing one-time 补发工资 / 补扣工资.
  function carryForward(schoolUid: string, actor: PayrollActor, sourcePeriod: string, targetPeriod: string) {
    if (!periodPattern.test(sourcePeriod) || !periodPattern.test(targetPeriod)) {
      throw new PayrollLedgerError('invalid', '来源月份与目标月份须为 YYYY-MM 格式')
    }
    if (sourcePeriod === targetPeriod) throw new PayrollLedgerError('invalid', '目标月份不能与来源月份相同')
    const stamp = new Date(options.now()).toISOString()

    return db.transaction(() => {
      const existing = db.prepare<[string, string], { period_uid: string; status: string }>(
        'SELECT period_uid, status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(schoolUid, targetPeriod)
      if (existing) {
        throw new PayrollLedgerError('conflict', `${targetPeriod} 月工资台账已存在，不能直接沿用覆盖`)
      }
      const source = db.prepare<[string, string], { period_uid: string }>(
        'SELECT period_uid FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(schoolUid, sourcePeriod)
      if (!source) throw new PayrollLedgerError('not_found', `未找到 ${sourcePeriod} 月的工资数据`)

      const sourceRows = db.prepare<[string], {
        person_uid: string | null; identity_hmac: string; identity_cipher?: string | null; person_name: string
        category_code: string; category_name: string; batch_code: string; batch_name: string
        department_name: string; department_order: number | null; values_json: string; net_pay: number
      }>('SELECT * FROM fin_payroll_rows WHERE period_uid = ?').all(source.period_uid)
      if (!sourceRows.length) throw new PayrollLedgerError('invalid', `${sourcePeriod} 月没有可沿用的人员明细`)

      const periodUid = 'pp-' + randomUUID()
      let clearedOneTimeCount = 0
      const hasCipherCol = hasPlatformMigration(db, 49)
      const ins = hasCipherCol
        ? db.prepare(`
            INSERT INTO fin_payroll_rows (
              row_uid, period_uid, school_uid, period, person_uid, identity_hmac, identity_cipher, person_name,
              category_code, category_name, batch_code, batch_name, department_name, department_order,
              values_json, net_pay, updated_by_account_uid, updated_by_name, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
        : db.prepare(`
            INSERT INTO fin_payroll_rows (
              row_uid, period_uid, school_uid, period, person_uid, identity_hmac, person_name,
              category_code, category_name, batch_code, batch_name, department_name, department_order,
              values_json, net_pay, updated_by_account_uid, updated_by_name, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)

      const preparedRows = sourceRows.map(row => {
        const vals = JSON.parse(row.values_json) as Record<string, string | number | null>
        const backPay = round2(toNum(vals['补发工资']))
        const backDeduct = round2(toNum(vals['补扣工资']))
        let nextNet = round2(row.net_pay)
        if (backPay !== 0 || backDeduct !== 0) {
          clearedOneTimeCount++
          for (const col of payrollOneTimeColumns) {
            if (col in vals) vals[col] = 0
          }
          if (backDeduct !== 0) {
            if ('代扣工资' in vals && toNum(vals['代扣工资']) >= backDeduct) {
              vals['代扣工资'] = round2(toNum(vals['代扣工资']) - backDeduct)
            }
            if ('代扣合计' in vals && toNum(vals['代扣合计']) >= backDeduct) {
              vals['代扣合计'] = round2(toNum(vals['代扣合计']) - backDeduct)
            }
          }
          if (backPay !== 0 && '应发工资' in vals) {
            vals['应发工资'] = round2(toNum(vals['应发工资']) - backPay)
          }
          nextNet = round2(nextNet - backPay + backDeduct)
          vals['实发合计'] = nextNet
        }
        return { row, vals, nextNet }
      })

      const note = clearedOneTimeCount > 0
        ? `沿用 ${sourcePeriod} 月生成，已自动清零 ${clearedOneTimeCount} 人的一次性补发/补扣`
        : `沿用 ${sourcePeriod} 月生成`

      db.prepare(`
        INSERT INTO fin_payroll_periods (period_uid, school_uid, period, status, source_kind, source_note, updated_by_account_uid, updated_by_name, created_at, updated_at)
        VALUES (?, ?, ?, 'draft', 'carry_forward', ?, ?, ?, ?, ?)
      `).run(periodUid, schoolUid, targetPeriod, note, actor.accountUid, actor.name, stamp, stamp)

      for (const { row, vals, nextNet } of preparedRows) {
        if (hasCipherCol) {
          ins.run(
            'pr-' + randomUUID(), periodUid, schoolUid, targetPeriod,
            row.person_uid, row.identity_hmac, row.identity_cipher ?? null, row.person_name,
            row.category_code, row.category_name, row.batch_code, row.batch_name,
            row.department_name, row.department_order,
            JSON.stringify(vals), nextNet, actor.accountUid, actor.name, stamp,
          )
        } else {
          ins.run(
            'pr-' + randomUUID(), periodUid, schoolUid, targetPeriod,
            row.person_uid, row.identity_hmac, row.person_name,
            row.category_code, row.category_name, row.batch_code, row.batch_name,
            row.department_name, row.department_order,
            JSON.stringify(vals), nextNet, actor.accountUid, actor.name, stamp,
          )
        }
      }

      logEvent(schoolUid, targetPeriod, actor, 'carry_forward', { sourcePeriod, rowCount: preparedRows.length, clearedOneTimeCount })
      return { period: targetPeriod, periodUid, rowCount: preparedRows.length, clearedOneTimeCount }
    }).immediate()
  }

  function updateRow(schoolUid: string, period: string, rowUid: string, actor: PayrollActor, valuesInput: Record<string, unknown>) {
    const stamp = new Date(options.now()).toISOString()
    return db.transaction(() => {
      const periodRow = db.prepare<[string, string], { period_uid: string; status: string }>(
        'SELECT period_uid, status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(schoolUid, period)
      if (!periodRow) throw new PayrollLedgerError('not_found', '工资月份不存在')
      if (periodRow.status === 'published') throw new PayrollLedgerError('conflict', '该月工资已发布，请先撤回为草稿再修改')

      const existing = db.prepare<[string, string], { values_json: string; person_name: string }>(
        'SELECT values_json, person_name FROM fin_payroll_rows WHERE row_uid = ? AND period_uid = ?',
      ).get(rowUid, periodRow.period_uid)
      if (!existing) throw new PayrollLedgerError('not_found', '工资明细行不存在')

      const current = JSON.parse(existing.values_json) as Record<string, string | number | null>
      for (const [k, v] of Object.entries(valuesInput)) {
        if (!allowedValueColumns.has(k) && !(k in current)) continue
        if (numericColumns.has(k)) {
          current[k] = round2(toNum(v))
        } else {
          const cleanText = v == null ? '' : String(v).trim().slice(0, 500)
          if (suspectedIdentity.test(cleanText)) {
            throw new PayrollLedgerError('invalid', `字段“${k}”中不能包含疑似身份证号码`)
          }
          current[k] = cleanText
        }
      }
      const netPay = round2(toNum(current['实发合计'] ?? current['应发工资']))
      current['实发合计'] = netPay

      db.prepare(`
        UPDATE fin_payroll_rows SET values_json = ?, net_pay = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
        WHERE row_uid = ?
      `).run(JSON.stringify(current), netPay, actor.accountUid, actor.name, stamp, rowUid)
      db.prepare('UPDATE fin_payroll_periods SET updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE period_uid = ?')
        .run(actor.accountUid, actor.name, stamp, periodRow.period_uid)

      logEvent(schoolUid, period, actor, 'row_update', { rowUid, personName: existing.person_name, netPay })
      return { rowUid, values: current, netPay }
    }).immediate()
  }

  function deleteRow(schoolUid: string, period: string, rowUid: string, actor: PayrollActor) {
    const stamp = new Date(options.now()).toISOString()
    return db.transaction(() => {
      const periodRow = db.prepare<[string, string], { period_uid: string; status: string }>(
        'SELECT period_uid, status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(schoolUid, period)
      if (!periodRow) throw new PayrollLedgerError('not_found', '工资月份不存在')
      if (periodRow.status === 'published') throw new PayrollLedgerError('conflict', '该月工资已发布，请先撤回为草稿再删除人员')
      const existing = db.prepare<[string, string], { person_name: string }>(
        'SELECT person_name FROM fin_payroll_rows WHERE row_uid = ? AND period_uid = ?',
      ).get(rowUid, periodRow.period_uid)
      if (!existing) throw new PayrollLedgerError('not_found', '工资明细行不存在')
      db.prepare('DELETE FROM fin_payroll_rows WHERE row_uid = ?').run(rowUid)
      db.prepare('UPDATE fin_payroll_periods SET updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE period_uid = ?')
        .run(actor.accountUid, actor.name, stamp, periodRow.period_uid)
      logEvent(schoolUid, period, actor, 'row_delete', { rowUid, personName: existing.person_name })
      return { ok: true }
    }).immediate()
  }

  function setPeriodStatus(schoolUid: string, period: string, status: 'draft' | 'published', actor: PayrollActor) {
    const stamp = new Date(options.now()).toISOString()
    return db.transaction(() => {
      const periodRow = db.prepare<[string, string], { period_uid: string; status: string }>(
        'SELECT period_uid, status FROM fin_payroll_periods WHERE school_uid = ? AND period = ?',
      ).get(schoolUid, period)
      if (!periodRow) throw new PayrollLedgerError('not_found', '工资月份不存在')
      if (status === 'published') {
        const count = db.prepare<[string], number>('SELECT count(*) FROM fin_payroll_rows WHERE period_uid = ?').pluck().get(periodRow.period_uid) ?? 0
        if (!count) throw new PayrollLedgerError('invalid', '该月工资明细为空，无法发布')
        db.prepare(`
          UPDATE fin_payroll_periods
          SET status = 'published', published_at = ?, published_by_account_uid = ?, published_by_name = ?,
              updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
          WHERE period_uid = ?
        `).run(stamp, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, periodRow.period_uid)
      } else {
        db.prepare(`
          UPDATE fin_payroll_periods
          SET status = 'draft', updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
          WHERE period_uid = ?
        `).run(actor.accountUid, actor.name, stamp, periodRow.period_uid)
      }
      logEvent(schoolUid, period, actor, status === 'published' ? 'publish' : 'unpublish', {})
      return { period, status }
    }).immediate()
  }

  // Reconciles HR archive vs payroll rows for a given period (defaults to latest period).
  // When hideAmounts is true (for school_hr), all monetary numbers are omitted.
  function reconcile(schoolUid: string, periodInput: string | undefined, hideAmounts: boolean) {
    let period = periodInput && periodPattern.test(periodInput) ? periodInput : ''
    if (!period) {
      const latest = db.prepare<[string], { period: string }>(
        'SELECT period FROM fin_payroll_periods WHERE school_uid = ? ORDER BY period DESC LIMIT 1',
      ).get(schoolUid)
      period = latest?.period ?? ''
    }
    if (!period) {
      return {
        period: null,
        pendingCashout: [],
        payrollAhead: [],
        highRiskRetiredPaid: [],
        activeNotPaid: [],
        paidNoHrRecord: [],
      }
    }

    const lookups = loadPayrollAmountLookups(db, options.now, period)
    const payrollRows = db.prepare<[string, string], {
      row_uid: string; person_uid: string | null; identity_hmac: string; person_name: string
      category_code: string; category_name: string; batch_code: string; values_json: string; net_pay: number
    }>(`
      SELECT row_uid, person_uid, identity_hmac, person_name, category_code, category_name, batch_code, values_json, net_pay
      FROM fin_payroll_rows WHERE school_uid = ? AND period = ?
    `).all(schoolUid, period)

    // Pick one primary active-salary row per person (prefer batch 001 over 002; exclude retired categories).
    const primaryPayrollByDigest = new Map<string, (typeof payrollRows)[number]>()
    const rankBatch = (code: string) => (code === '001' ? 2 : code === '002' ? 1 : 0)
    for (const r of payrollRows) {
      if (/退休|离休|遗属|遗补/.test(r.category_name)) continue
      const prev = primaryPayrollByDigest.get(r.identity_hmac)
      if (!prev || rankBatch(r.batch_code) > rankBatch(prev.batch_code)) {
        primaryPayrollByDigest.set(r.identity_hmac, r)
      }
    }

    const hrPeople = db.prepare<[string], { person_uid: string; name: string; identity_digest: string }>(`
      SELECT p.person_uid, p.name, p.identity_digest
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      ORDER BY p.name, p.person_uid
    `).all(schoolUid)

    const getLatestKind = db.prepare<[string, string, string], { values_json: string; valid_from: string | null }>(`
      SELECT values_json, valid_from FROM hr_records
      WHERE school_uid = ? AND person_uid = ? AND kind = ? AND status <> 'voided'
      ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
               CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
               coalesce(valid_from, '') DESC, revision DESC
      LIMIT 1
    `)

    const hrByDigest = new Map(hrPeople.map(p => [p.identity_digest, p]))
    const pendingCashout: Record<string, unknown>[] = []
    const payrollAhead: Record<string, unknown>[] = []
    const highRiskRetiredPaid: Record<string, unknown>[] = []
    const activeNotPaid: Record<string, unknown>[] = []
    const paidNoHrRecord: Record<string, unknown>[] = []

    for (const person of hrPeople) {
      const empRow = getLatestKind.get(schoolUid, person.person_uid, 'employment')
      const apptRow = getLatestKind.get(schoolUid, person.person_uid, 'appointment')
      const emp = empRow ? (JSON.parse(empRow.values_json) as Record<string, unknown>) : {}
      const appt = apptRow ? (JSON.parse(apptRow.values_json) as Record<string, unknown>) : {}
      const hrStatus = toText(emp.人员状态) || '在职'
      const inactive = isInactiveEmploymentStatus(hrStatus)
      const pRow = primaryPayrollByDigest.get(person.identity_digest)

      if (!pRow) {
        if (!inactive) {
          activeNotPaid.push({
            personUid: person.person_uid,
            name: person.name,
            hrStatus,
            postLevel: toText(appt.岗位等级),
          })
        }
        continue
      }

      if (inactive) {
        highRiskRetiredPaid.push({
          personUid: person.person_uid,
          name: person.name,
          hrStatus,
          ...(hideAmounts ? {} : { netPay: pRow.net_pay }),
        })
        continue
      }

      const vals = JSON.parse(pRow.values_json) as Record<string, string | number | null>
      const postWage = round2(toNum(vals['岗位工资']))
      const gradeWage = round2(toNum(vals['薪级工资']))
      const postMatch = lookups.postByAmount.get(postWage)
      const gradeMatch = lookups.gradeByAmount.get(gradeWage)

      const hrLevel = normalizeTechPostLevel(appt.岗位等级)
      const payLevel = normalizeTechPostLevel(postMatch?.level)
      const hrRank = techPostLevelRank(hrLevel)
      const payRank = techPostLevelRank(payLevel)

      const hrGrade = normalizeSalaryGrade(appt.薪级)
      const payGrade = normalizeSalaryGrade(gradeMatch?.grade)
      const hrGradeRank = salaryGradeRank(hrGrade)
      const payGradeRank = salaryGradeRank(payGrade)

      if (hrRank != null && payRank != null && hrRank > payRank) {
        pendingCashout.push({
          personUid: person.person_uid,
          name: person.name,
          hrPostLevel: hrLevel,
          appointedSince: toText(appt.岗位等级聘用时间 ?? apptRow?.valid_from),
          payrollPostLevel: payLevel,
          ...(hideAmounts ? {} : { postWage }),
        })
      }
      if ((hrRank != null && payRank != null && payRank > hrRank) || (hrGradeRank != null && payGradeRank != null && payGradeRank > hrGradeRank)) {
        payrollAhead.push({
          personUid: person.person_uid,
          name: person.name,
          hrPostLevel: hrLevel ?? toText(appt.岗位等级),
          payrollPostLevel: payLevel ?? postMatch?.level ?? null,
          hrSalaryGrade: hrGrade ?? toText(appt.薪级),
          payrollSalaryGrade: payGrade ?? gradeMatch?.grade ?? null,
          ...(hideAmounts ? {} : { postWage, gradeWage }),
        })
      }
    }

    for (const [digest, pRow] of primaryPayrollByDigest.entries()) {
      if (!hrByDigest.has(digest)) {
        paidNoHrRecord.push({
          rowUid: pRow.row_uid,
          name: pRow.person_name,
          categoryName: pRow.category_name,
          ...(hideAmounts ? {} : { netPay: pRow.net_pay }),
        })
      }
    }

    return {
      period,
      pendingCashout,
      payrollAhead,
      highRiskRetiredPaid,
      activeNotPaid,
      paidNoHrRecord,
    }
  }

  // Finance read-only HR roster filtered strictly by the bureau-configured finance_visible_hr_fields.
  function financeHrRoster(schoolUid: string) {
    const visibleKeys = settings.getFinanceVisibleHrFields()
    const visibleSet = new Set(visibleKeys)
    const targetYear = cstYear(options.now())

    const people = db.prepare<[string], { person_uid: string; name: string; identity_cipher: string }>(`
      SELECT p.person_uid, p.name, p.identity_cipher
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      ORDER BY p.name, p.person_uid
    `).all(schoolUid)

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
    const hasAssessments = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hr_assessments'").get())
    const getLatestAssessment = hasAssessments
      ? db.prepare<[string, string], { year: number; grade: string }>(`
          SELECT year, grade FROM hr_assessments WHERE school_uid = ? AND person_uid = ? ORDER BY year DESC LIMIT 1
        `)
      : null

    const rows = people.map(person => {
      const basicRow = getLatestKind.get(schoolUid, person.person_uid, 'basic')
      const empRow = getLatestKind.get(schoolUid, person.person_uid, 'employment')
      const apptRow = getLatestKind.get(schoolUid, person.person_uid, 'appointment')
      const titleRow = getLatestKind.get(schoolUid, person.person_uid, 'title')
      const basic = basicRow ? (JSON.parse(basicRow.values_json) as Record<string, unknown>) : {}
      const emp = empRow ? (JSON.parse(empRow.values_json) as Record<string, unknown>) : {}
      const appt = apptRow ? (JSON.parse(apptRow.values_json) as Record<string, unknown>) : {}
      const title = titleRow ? (JSON.parse(titleRow.values_json) as Record<string, unknown>) : {}

      const fields: Record<string, string | number | null> = {}
      const put = (key: string, val: string | number | null) => {
        if (visibleSet.has(key)) fields[key] = val
      }

      let idNumber = toText(basic.身份证号码)
      if (!idNumber && options.identityKeys) {
        try { idNumber = decryptIdentityNumber(person.identity_cipher, options.identityKeys.encryptionKey) } catch { idNumber = '' }
      }

      put('basic.姓名', person.name)
      put('basic.身份证号码', idNumber || null)
      put('basic.性别', toText(basic.性别) || null)
      put('basic.出生日期', toText(basic.出生日期) || null)
      put('basic.民族', toText(basic.民族) || null)
      put('basic.联系电话', toText(basic.联系电话) || null)
      put('basic.参加工作时间', toText(basic.参加工作时间) || null)
      const effectiveYears = computeEffectiveWorkingYears({
        rawYears: basic.工作年限,
        baseYear: basic.工作年限核定年份,
        targetYear,
        status: emp.人员状态,
        inactiveYear: parseYearPrefix(empRow?.valid_from),
      })
      put('basic.工作年限', effectiveYears)
      put('basic.应计学龄', toText(basic.应计学龄) || null)
      put('basic.进本单位时间', toText(basic.进本单位时间) || null)
      put('employment.人员状态', toText(emp.人员状态) || null)
      put('employment.是否在编', toText(emp.是否在编) || null)
      put('employment.是否在岗', toText(emp.是否在岗) || null)
      put('employment.岗位类别', toText(emp.岗位类别) || null)
      put('employment.编制单位', toText(emp.编制单位) || null)
      put('employment.实际工作单位', toText(emp.实际工作单位) || null)
      put('appointment.岗位等级', toText(appt.岗位等级) || null)
      put('appointment.岗位等级聘用时间', toText(appt.岗位等级聘用时间) || null)
      put('appointment.薪级', toText(appt.薪级) || null)
      put('appointment.岗位职务', toText(appt.岗位职务) || null)

      if (visibleSet.has('education.最高学历')) {
        const edus = getEducations.all(schoolUid, person.person_uid)
          .map(r => toText((JSON.parse(r.values_json) as Record<string, unknown>).学历))
          .filter(Boolean)
          .sort((a, b) => (degreeRanks[b] ?? 0) - (degreeRanks[a] ?? 0))
        fields['education.最高学历'] = edus[0] ?? null
      }
      put('title.职称', toText(title.职称) || null)
      if (visibleSet.has('assessment.最近年度考核')) {
        const a = getLatestAssessment?.get(schoolUid, person.person_uid)
        fields['assessment.最近年度考核'] = a ? `${a.year}年 ${a.grade}` : null
      }

      return { personUid: person.person_uid, name: person.name, fields }
    })

    return { visibleFields: visibleKeys, rows }
  }

  // Own published payroll slips for a teacher (both self-service QR and logged-in MyPayroll). Never returns identity numbers.
  function ownPublishedPayroll(schoolUid: string, identityDigest: string) {
    const rows = db.prepare<[string, string], {
      period: string
      publishedAt: string | null
      personName: string
      categoryName: string
      batchName: string
      departmentName: string
      valuesJson: string
      netPay: number
    }>(`
      SELECT
        p.period,
        p.published_at AS publishedAt,
        r.person_name AS personName,
        r.category_name AS categoryName,
        r.batch_name AS batchName,
        r.department_name AS departmentName,
        r.values_json AS valuesJson,
        r.net_pay AS netPay
      FROM fin_payroll_rows r
      JOIN fin_payroll_periods p ON p.period_uid = r.period_uid
      WHERE r.school_uid = ? AND r.identity_hmac = ? AND p.status = 'published'
      ORDER BY p.period DESC, r.category_code, r.batch_code
    `).all(schoolUid, identityDigest)

    const grouped = new Map<string, {
      period: string
      publishedAt: string | null
      rows: {
        name: string
        category: string
        batch: string
        department: string
        netPay: number
        values: Record<string, string | number | null>
      }[]
    }>()

    for (const r of rows) {
      const entry = grouped.get(r.period) ?? { period: r.period, publishedAt: r.publishedAt, rows: [] }
      entry.rows.push({
        name: r.personName,
        category: r.categoryName,
        batch: r.batchName,
        department: r.departmentName,
        netPay: r.netPay,
        values: JSON.parse(r.valuesJson) as Record<string, string | number | null>,
      })
      grouped.set(r.period, entry)
    }
    return Array.from(grouped.values())
  }

  return {
    listPeriods,
    getPeriodDetail,
    previewImport,
    commitImport,
    carryForward,
    updateRow,
    deleteRow,
    setPeriodStatus,
    reconcile,
    financeHrRoster,
    ownPublishedPayroll,
  }
}
