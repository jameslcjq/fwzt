import { randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { encryptIdentityNumber } from './identity-cipher.js'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import { PayrollLedgerError, type PayrollActor } from './payroll-ledger.js'
import { readXlsWorkbook } from './xls-reader.js'

const periodPattern = /^\d{4}-(0[1-9]|1[0-2])$/
const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const formulaErrorPattern = /^#(REF|VALUE|DIV\/0|NAME|N\/A|NUM|NULL)[!?]?$/i

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100

function normalizeHeader(raw: string): string {
  return raw.replace(/\s*[\r\n]+\s*/g, '').replace(/\s+/g, ' ').trim()
}

function isNumericHeader(header: string): boolean {
  if (/备注|说明|类别|类型|时间|日期|单位|岗位等级|职务|职称名称/.test(header)) return false
  return /工资|津贴|金额|增减|增资|补发|补扣|月数|补贴|绩效|总额/.test(header)
}

function inferPeriodFromText(text: string): string {
  const cn = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/)
  if (cn) {
    const m = Number(cn[2])
    if (m >= 1 && m <= 12) return `${cn[1]}-${String(m).padStart(2, '0')}`
  }
  const iso = text.match(/\b(20\d{2})[-/.](0?[1-9]|1[0-2])\b/)
  if (iso) {
    return `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}`
  }
  return ''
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

interface RawSheetMatrix {
  name: string
  rows: string[][]
}

// Safe recursive-descent evaluator for uncached Excel arithmetic formulas (e.g. openpyxl output without cached <v>).
// Supports cell refs (A1, $F$4), ranges in SUM/MAX/MIN/AVERAGE, +, -, *, /, unary +/-, parentheses, MAX/MIN/SUM/ABS/ROUND.
function colLettersToNumber(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

function numberToColLetters(col: number): string {
  let idx = col
  let letters = ''
  while (idx > 0) {
    const rem = (idx - 1) % 26
    letters = String.fromCharCode(65 + rem) + letters
    idx = Math.floor((idx - 1) / 26)
  }
  return letters
}

function translateSharedFormulaText(masterFormula: string, dRow: number, dCol: number): string {
  return masterFormula.replace(/(\$?)([A-Z]+)(\$?)(\d+)(?!\s*\()/gi, (_m, absCol: string, colStr: string, absRow: string, rowStr: string) => {
    const nextCol = absCol ? colStr.toUpperCase() : numberToColLetters(Math.max(1, colLettersToNumber(colStr) + dCol))
    const nextRow = absRow ? rowStr : String(Math.max(1, Number(rowStr) + dRow))
    return `${absCol}${nextCol}${absRow}${nextRow}`
  })
}

export function resolveExcelCellFormula(sheet: ExcelJS.Worksheet, cell: ExcelJS.Cell): string | null {
  const raw = cell.value
  if (raw && typeof raw === 'object') {
    if ('formula' in raw && typeof raw.formula === 'string' && raw.formula.trim()) {
      return raw.formula
    }
    if ('sharedFormula' in raw && typeof raw.sharedFormula === 'string' && raw.sharedFormula.trim()) {
      const masterAddr = raw.sharedFormula.replace(/\$/g, '').toUpperCase()
      const m = /^([A-Z]+)(\d+)$/.exec(masterAddr)
      if (m) {
        const masterCol = colLettersToNumber(m[1])
        const masterRow = Number(m[2])
        const masterVal = sheet.getRow(masterRow).getCell(masterCol).value
        const masterFormula = masterVal && typeof masterVal === 'object' && 'formula' in masterVal && typeof masterVal.formula === 'string'
          ? masterVal.formula
          : ''
        if (masterFormula) {
          return translateSharedFormulaText(masterFormula, Number(cell.row) - masterRow, Number(cell.col) - masterCol)
        }
      }
      if (typeof cell.formula === 'string' && cell.formula.trim()) return cell.formula
    }
  }
  return null
}

export function extractExcelCellString(
  sheet: ExcelJS.Worksheet,
  cell: ExcelJS.Cell,
  evaluator: ReturnType<typeof createSheetFormulaEvaluator>,
): string {
  if (cell.isMerged && cell.master && cell.master.address !== cell.address) return ''
  const raw = cell.value
  if (raw == null) return ''
  if (raw instanceof Date) return raw.toISOString().slice(0, 10)
  if (typeof raw === 'object') {
    if ('error' in raw && raw.error) return String(raw.error).trim()
    if ('result' in raw || 'formula' in raw || 'sharedFormula' in raw) {
      const res = ('result' in raw ? raw.result : undefined) ?? cell.result
      if (res && typeof res === 'object' && 'error' in res) return String((res as { error: unknown }).error).trim()
      if (res !== undefined && res !== null && res !== '') return String(res).trim()
      const formula = resolveExcelCellFormula(sheet, cell)
      if (formula) {
        const evaluated = evaluator.evaluateFormula(formula)
        return evaluated === null ? '#VALUE!' : String(evaluated)
      }
      return ''
    }
    if ('richText' in raw && Array.isArray(raw.richText)) {
      return raw.richText.map(t => t.text).join('').trim()
    }
    if ('text' in raw) {
      return String((raw as { text: unknown }).text ?? '').trim()
    }
  }
  return String(raw).trim()
}

export function createSheetFormulaEvaluator(sheet: ExcelJS.Worksheet) {
  const cache = new Map<string, number | null>()

  const getCellNumeric = (addr: string, visiting: Set<string>): number | null => {
    const key = addr.replace(/\$/g, '').toUpperCase()
    if (cache.has(key)) return cache.get(key)!
    if (visiting.has(key)) return null
    const m = /^([A-Z]+)(\d+)$/.exec(key)
    if (!m) return null
    const col = colLettersToNumber(m[1])
    const row = Number(m[2])
    const cell = sheet.getRow(row).getCell(col)
    const raw = cell.value
    if (raw == null || raw === '') { cache.set(key, 0); return 0 }
    if (typeof raw === 'number') { cache.set(key, raw); return raw }
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/,/g, '').trim()
      if (cleaned === '') { cache.set(key, 0); return 0 }
      const n = Number(cleaned)
      const out = Number.isFinite(n) ? n : null
      cache.set(key, out)
      return out
    }
    if (typeof raw === 'object') {
      if ('error' in raw && raw.error) { cache.set(key, null); return null }
      if ('result' in raw && raw.result !== undefined && raw.result !== null) {
        if (typeof raw.result === 'number') { cache.set(key, raw.result); return raw.result }
        const n = Number(String(raw.result).replace(/,/g, '').trim())
        const out = Number.isFinite(n) ? n : null
        cache.set(key, out)
        return out
      }
      const cellFormula = resolveExcelCellFormula(sheet, cell)
      if (cellFormula) {
        visiting.add(key)
        const val = evaluateFormula(cellFormula, visiting)
        visiting.delete(key)
        cache.set(key, val)
        return val
      }
    }
    cache.set(key, null)
    return null
  }

  const expandRange = (startAddr: string, endAddr: string, visiting: Set<string>): number[] | null => {
    const m1 = /^\$?([A-Z]+)\$?(\d+)$/i.exec(startAddr)
    const m2 = /^\$?([A-Z]+)\$?(\d+)$/i.exec(endAddr)
    if (!m1 || !m2) return null
    const c1 = colLettersToNumber(m1[1]), r1 = Number(m1[2])
    const c2 = colLettersToNumber(m2[1]), r2 = Number(m2[2])
    const minC = Math.min(c1, c2), maxC = Math.max(c1, c2)
    const minR = Math.min(r1, r2), maxR = Math.max(r1, r2)
    if ((maxC - minC + 1) * (maxR - minR + 1) > 10_000) return null
    const nums: number[] = []
    for (let r = minR; r <= maxR; r++) {
      for (let c = minC; c <= maxC; c++) {
        // Convert column index back to letters
        let colIdx = c
        let letters = ''
        while (colIdx > 0) {
          const rem = (colIdx - 1) % 26
          letters = String.fromCharCode(65 + rem) + letters
          colIdx = Math.floor((colIdx - 1) / 26)
        }
        const v = getCellNumeric(`${letters}${r}`, visiting)
        if (v === null) return null
        nums.push(v)
      }
    }
    return nums
  }

  const evaluateFormula = (rawFormula: string, visiting = new Set<string>()): number | null => {
    const src = rawFormula.trim().replace(/^=/, '')
    if (!src) return null
    let pos = 0
    const skipWs = () => { while (pos < src.length && /\s/.test(src[pos])) pos++ }

    const parseExpr = (): number | null => {
      let left = parseTerm()
      if (left === null) return null
      for (;;) {
        skipWs()
        const ch = src[pos]
        if (ch === '+' || ch === '-') {
          pos++
          const right = parseTerm()
          if (right === null) return null
          left = ch === '+' ? left + right : left - right
        } else {
          break
        }
      }
      return left
    }

    const parseTerm = (): number | null => {
      let left = parseUnary()
      if (left === null) return null
      for (;;) {
        skipWs()
        const ch = src[pos]
        if (ch === '*' || ch === '/') {
          pos++
          const right = parseUnary()
          if (right === null) return null
          if (ch === '/' && right === 0) return null
          left = ch === '*' ? left * right : left / right
        } else {
          break
        }
      }
      return left
    }

    const parseUnary = (): number | null => {
      skipWs()
      if (src[pos] === '+') { pos++; return parseUnary() }
      if (src[pos] === '-') {
        pos++
        const v = parseUnary()
        return v === null ? null : -v
      }
      return parsePrimary()
    }

    const parsePrimary = (): number | null => {
      skipWs()
      if (src[pos] === '(') {
        pos++
        const val = parseExpr()
        skipWs()
        if (src[pos] !== ')') return null
        pos++
        return val
      }
      // Number literal
      const numMatch = /^\d+(?:\.\d+)?/.exec(src.slice(pos))
      if (numMatch) {
        pos += numMatch[0].length
        return Number(numMatch[0])
      }
      // Function call: NAME(arg1, arg2, ...)
      const fnMatch = /^([A-Z_][A-Z0-9_]*)\s*\(/i.exec(src.slice(pos))
      if (fnMatch) {
        const fnName = fnMatch[1].toUpperCase()
        pos += fnMatch[0].length
        const args: number[] = []
        skipWs()
        if (src[pos] !== ')') {
          for (;;) {
            skipWs()
            const rangeMatch = /^(\$?[A-Z]+\$?\d+)\s*:\s*(\$?[A-Z]+\$?\d+)/i.exec(src.slice(pos))
            if (rangeMatch) {
              pos += rangeMatch[0].length
              const expanded = expandRange(rangeMatch[1], rangeMatch[2], visiting)
              if (!expanded) return null
              args.push(...expanded)
            } else {
              const v = parseExpr()
              if (v === null) return null
              args.push(v)
            }
            skipWs()
            if (src[pos] === ',') { pos++; continue }
            break
          }
        }
        if (src[pos] !== ')') return null
        pos++
        if (!args.length) return null
        if (fnName === 'SUM') return args.reduce((a, b) => a + b, 0)
        if (fnName === 'MAX') return Math.max(...args)
        if (fnName === 'MIN') return Math.min(...args)
        if (fnName === 'AVERAGE') return args.reduce((a, b) => a + b, 0) / args.length
        if (fnName === 'ABS') return Math.abs(args[0])
        if (fnName === 'ROUND') {
          const digits = args.length >= 2 ? Math.trunc(args[1]) : 0
          const factor = 10 ** digits
          return Math.round((args[0] + Number.EPSILON) * factor) / factor
        }
        return null
      }
      // Cell reference: A1 or $A$1
      const refMatch = /^\$?[A-Z]+\$?\d+/i.exec(src.slice(pos))
      if (refMatch) {
        pos += refMatch[0].length
        return getCellNumeric(refMatch[0], visiting)
      }
      return null
    }

    const result = parseExpr()
    skipWs()
    if (result === null || pos !== src.length || !Number.isFinite(result)) return null
    return round2(result)
  }

  return { evaluateFormula }
}

async function readWorkbookSheets(fileName: string, buffer: Buffer): Promise<RawSheetMatrix[]> {
  const lower = fileName.toLowerCase()
  const isZip = buffer.length >= 4 && buffer.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004'
  const isOle2 = buffer.length >= 8 && buffer.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
  if (!isZip && !isOle2 && lower.endsWith('.csv')) {
    const rows = parseCsvMatrix(buffer)
    return rows.length ? [{ name: '明细', rows }] : []
  }
  if (isOle2 || (lower.endsWith('.xls') && !lower.endsWith('.xlsx') && !isZip)) {
    let sheets: ReturnType<typeof readXlsWorkbook>
    try {
      sheets = readXlsWorkbook(buffer)
    } catch (err) {
      const msg = err instanceof Error && /[\u4e00-\u9fa5]/.test(err.message) ? err.message : '无法解析 .xls 文件，请确认文件未损坏且未加密'
      throw new PayrollLedgerError('invalid', msg)
    }
    const result: RawSheetMatrix[] = []
    for (const sheet of sheets) {
      const rows: string[][] = []
      for (let r = 1; r <= sheet.rowCount; r++) {
        const vals: string[] = []
        for (let c = 1; c <= sheet.columnCount; c++) {
          vals.push(sheet.getCellText(r, c).trim())
        }
        if (vals.some(v => v !== '')) rows.push(vals)
      }
      if (rows.length) result.push({ name: sheet.name || '明细', rows })
    }
    return result
  }
  if (!isZip) {
    throw new PayrollLedgerError('invalid', '文件格式不支持或已损坏，请上传有效的 .xlsx、.xls 或 .csv 工资变动表')
  }
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(buffer as unknown as ArrayBuffer)
  } catch {
    throw new PayrollLedgerError('invalid', '无法解析 .xlsx 文件，请确认文件未损坏且未加密')
  }
  const result: RawSheetMatrix[] = []
  for (const sheet of wb.worksheets) {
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
    if (rows.length) result.push({ name: sheet.name || '明细', rows })
  }
  return result
}

export interface ParsedAdjustmentRow {
  sheetName: string
  rowOrder: number
  personName: string
  identity: string | null
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
  values: Record<string, string | number | null>
}

export interface ParsedAdjustmentSheet {
  sheetName: string
  hasIdentityColumn: boolean
  columns: string[]
  rows: ParsedAdjustmentRow[]
  skippedSummaryRows: number
}

export interface ParsedAdjustmentWorkbook {
  suggestedTitle: string
  suggestedPeriod: string
  suggestedDescription: string
  primarySheets: ParsedAdjustmentSheet[]
  supplementalSheets: ParsedAdjustmentSheet[]
  columns: string[]
  skippedSummaryRows: number
}

const idHeaders = new Set(['身份证号码', '身份证号', '证件号码'])
const skipValueHeaders = new Set(['序号', '姓名', '身份证号码', '身份证号', '证件号码'])

function extractSummaryFields(
  values: Record<string, string | number | null>,
  columns: readonly string[],
): {
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
} {
  let changeCategory = ''
  let monthlyDelta: number | null = null
  let retroactiveAmount: number | null = null
  let totalAmount: number | null = null
  let remark = ''

  const findNum = (re: RegExp): number | null => {
    for (const col of columns) {
      if (re.test(col) && typeof values[col] === 'number') return values[col] as number
    }
    return null
  }
  const findText = (re: RegExp): string => {
    for (const col of columns) {
      if (re.test(col) && values[col] != null && String(values[col]).trim() !== '') {
        return String(values[col]).trim()
      }
    }
    return ''
  }

  changeCategory = findText(/^(变动类别|调资类别|变动类型)$/)
  remark = findText(/^(备注|说明)$/)
  monthlyDelta = findNum(/当月.*增减|月增减额?|月增资合计/)
  if (monthlyDelta === null) {
    // Supplemental layout (e.g. 薪级月增资 + 职称月增资)
    const parts = columns.filter(c => /月增资/.test(c) && typeof values[c] === 'number')
    if (parts.length > 0) {
      monthlyDelta = round2(parts.reduce((sum, col) => sum + Number(values[col] ?? 0), 0))
    }
  }
  retroactiveAmount = findNum(/补发|补扣/)
  totalAmount = findNum(/总金额|变动总额|调资总金额|合计金额/)

  return { changeCategory, monthlyDelta, retroactiveAmount, totalAmount, remark }
}

export async function parseAdjustmentWorkbook(
  fileName: string,
  buffer: Buffer,
): Promise<ParsedAdjustmentWorkbook> {
  const rawSheets = await readWorkbookSheets(fileName, buffer)
  if (!rawSheets.length) {
    throw new PayrollLedgerError('invalid', '工资变动表内容为空，未读到有效工作表')
  }

  let suggestedTitle = ''
  let suggestedDescription = ''
  let suggestedPeriod = ''
  const primarySheets: ParsedAdjustmentSheet[] = []
  const supplementalSheets: ParsedAdjustmentSheet[] = []
  const errors: string[] = []
  let totalSkippedSummary = 0

  for (const sheet of rawSheets) {
    const matrix = sheet.rows
    let headerIndex = -1
    let hasIdentityColumn = false

    for (let i = 0; i < Math.min(matrix.length, 8); i++) {
      const norm = matrix[i].map(normalizeHeader)
      const set = new Set(norm)
      if (!set.has('姓名')) continue
      if (norm.some(h => idHeaders.has(h))) {
        headerIndex = i
        hasIdentityColumn = true
        break
      }
      const salaryLikeCount = norm.filter(h => isNumericHeader(h)).length
      if (salaryLikeCount >= 2) {
        headerIndex = i
        hasIdentityColumn = false
        break
      }
    }

    if (headerIndex < 0) continue

    // Extract title & description from rows above header (prefer first primary sheet)
    for (let i = 0; i < headerIndex; i++) {
      const lineText = matrix[i].map(c => c.trim()).filter(Boolean).join(' ').trim()
      if (!lineText) continue
      if (/^(说明|注|备注)[：:]/.test(lineText)) {
        if (!suggestedDescription) suggestedDescription = lineText
      } else if (!suggestedTitle && hasIdentityColumn) {
        suggestedTitle = lineText
      }
    }

    const headers = matrix[headerIndex].map(normalizeHeader)
    const colIndex = new Map<string, number>()
    headers.forEach((h, idx) => { if (h && !colIndex.has(h)) colIndex.set(h, idx) })
    const displayColumns = headers.filter(h => h && !skipValueHeaders.has(h))

    const getCell = (row: string[], ...names: string[]): string => {
      for (const name of names) {
        const idx = colIndex.get(name)
        if (idx !== undefined) return (row[idx] ?? '').trim()
      }
      return ''
    }

    const parsedRows: ParsedAdjustmentRow[] = []
    const seenPrimaryIds = new Map<string, number>()
    const seenSupplementalNames = new Map<string, number>()
    let skippedSummary = 0

    for (let r = headerIndex + 1; r < matrix.length; r++) {
      const row = matrix[r]
      const firstCell = (row[0] ?? '').trim()
      const personName = getCell(row, '姓名')
      const rawId = hasIdentityColumn ? getCell(row, '身份证号码', '身份证号', '证件号码') : ''
      const who = personName || '未填姓名'

      if (
        (!personName && !rawId)
        || /^(合计|总计|小计|汇总)/.test(personName)
        || /^(合计|总计|小计|汇总)/.test(firstCell)
        || /^\d+人$/.test(personName)
      ) {
        skippedSummary++
        continue
      }

      let rowHasError = false
      const sheetPrefix = rawSheets.length > 1 ? `【${sheet.name}】` : ''
      if (!personName) {
        errors.push(`${sheetPrefix}第 ${r + 1} 行缺少姓名`)
        rowHasError = true
      }

      let normalizedIdValue: string | null = null
      if (hasIdentityColumn) {
        const normId = normalizeIdentityNumber(rawId)
        if (!normId.ok) {
          errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）身份证号码无效：需为 18 位文本`)
          rowHasError = true
        } else if (!hasValidIdentityChecksum(normId.value)) {
          errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）身份证号码第 18 位校验码不正确，请核对是否录错`)
          rowHasError = true
        } else {
          normalizedIdValue = normId.value
          const firstRow = seenPrimaryIds.get(normId.value)
          if (firstRow !== undefined) {
            errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）身份证号码与第 ${firstRow} 行重复`)
            rowHasError = true
          } else {
            seenPrimaryIds.set(normId.value, r + 1)
          }
        }
      } else if (personName) {
        const firstRow = seenSupplementalNames.get(personName)
        if (firstRow !== undefined) {
          errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）补充表内姓名与第 ${firstRow} 行重复，请补填身份证号码后导入`)
          rowHasError = true
        } else {
          seenSupplementalNames.set(personName, r + 1)
        }
      }

      const values: Record<string, string | number | null> = {}
      for (let c = 0; c < headers.length; c++) {
        const h = headers[c]
        if (!h || skipValueHeaders.has(h)) continue
        const raw = (row[c] ?? '').trim()
        if (raw !== '' && formulaErrorPattern.test(raw)) {
          errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）“${h}”包含公式错误（${raw}）`)
          rowHasError = true
          continue
        }
        if (isNumericHeader(h)) {
          if (raw === '') {
            values[h] = 0
          } else {
            const cleaned = raw.replace(/,/g, '')
            const num = Number(cleaned)
            if (!Number.isFinite(num)) {
              errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）“${h}”不是有效数字（当前值：${raw}）`)
              rowHasError = true
              continue
            }
            values[h] = round2(num)
          }
        } else {
          if (raw && suspectedIdentity.test(raw)) {
            errors.push(`${sheetPrefix}第 ${r + 1} 行（${who}）“${h}”中不能包含疑似身份证号码`)
            rowHasError = true
            continue
          }
          values[h] = raw
        }
      }

      if (rowHasError) continue
      const summary = extractSummaryFields(values, displayColumns)
      parsedRows.push({
        sheetName: sheet.name,
        rowOrder: parsedRows.length + 1,
        personName,
        identity: normalizedIdValue,
        changeCategory: summary.changeCategory,
        monthlyDelta: summary.monthlyDelta,
        retroactiveAmount: summary.retroactiveAmount,
        totalAmount: summary.totalAmount,
        remark: summary.remark,
        values,
      })
    }

    totalSkippedSummary += skippedSummary
    const sheetObj: ParsedAdjustmentSheet = {
      sheetName: sheet.name,
      hasIdentityColumn,
      columns: displayColumns,
      rows: parsedRows,
      skippedSummaryRows: skippedSummary,
    }
    if (hasIdentityColumn) primarySheets.push(sheetObj)
    else supplementalSheets.push(sheetObj)
  }

  if (errors.length > 0) {
    const shown = errors.slice(0, 50)
    const suffix = errors.length > 50 ? `\n…其余 ${errors.length - 50} 处错误请修正后重新检查` : ''
    throw new PayrollLedgerError('invalid', `工资变动表存在 ${errors.length} 处错误，已阻拦整表导入：\n${shown.join('\n')}${suffix}`, errors)
  }

  if (primarySheets.length === 0 && supplementalSheets.length === 0) {
    throw new PayrollLedgerError('invalid', '未能识别工资变动表表头，请确认包含“姓名”和“身份证号码”（或“证件号码”）列')
  }

  const primaryRowCount = primarySheets.reduce((s, sh) => s + sh.rows.length, 0)
  if (primaryRowCount === 0 && supplementalSheets.every(sh => sh.rows.length === 0)) {
    throw new PayrollLedgerError('invalid', '表格中没有可导入的人员变动明细行')
  }

  const cleanFileBase = fileName.replace(/\.(xlsx|xls|csv)$/i, '').trim()
  if (!suggestedTitle) suggestedTitle = cleanFileBase || '工资变动明细'
  suggestedPeriod = inferPeriodFromText(suggestedTitle) || inferPeriodFromText(suggestedDescription) || inferPeriodFromText(cleanFileBase)

  const columns = primarySheets[0]?.columns ?? supplementalSheets[0]?.columns ?? []
  return {
    suggestedTitle,
    suggestedPeriod,
    suggestedDescription,
    primarySheets,
    supplementalSheets,
    columns,
    skippedSummaryRows: totalSkippedSummary,
  }
}

export type SupplementalMatchStatus = 'matched_active' | 'matched_inactive' | 'ambiguous' | 'unmatched'

export interface ResolvedSupplementalRow {
  sheetName: string
  rowOrder: number
  personName: string
  matchStatus: SupplementalMatchStatus
  personUid: string | null
  identityDigest: string | null
  identityCipher: string | null
  monthlyDelta: number | null
  totalAmount: number | null
  remark: string
  values: Record<string, string | number | null>
  columns: string[]
}

export interface SelfAdjustmentItem {
  batchUid: string
  title: string
  effectivePeriod: string
  description: string
  publishedAt: string | null
  sheetName: string
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
  columns: string[]
  values: Record<string, string | number | null>
}

export function createPayrollAdjustments(
  db: PlatformDatabase,
  options: { now: () => number; identityKeys?: PersonKeys },
) {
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

  function loadSchoolPeople(schoolUid: string) {
    const rows = db.prepare<[string], {
      person_uid: string
      name: string
      identity_digest: string
      identity_cipher: string
      valid_until: string | null
    }>(`
      SELECT p.person_uid, p.name, p.identity_digest, p.identity_cipher, a.valid_until
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ?
      ORDER BY CASE WHEN a.valid_until IS NULL THEN 0 ELSE 1 END, p.person_uid
    `).all(schoolUid)

    const activeByDigest = new Map<string, { personUid: string; name: string; identityCipher: string }>()
    const allByDigest = new Map<string, { personUid: string; name: string; identityCipher: string; active: boolean }>()
    const activeByName = new Map<string, { personUid: string; identityDigest: string; identityCipher: string }[]>()
    const inactiveByName = new Map<string, { personUid: string; identityDigest: string; identityCipher: string }[]>()

    for (const r of rows) {
      const isActive = r.valid_until === null
      if (isActive) {
        activeByDigest.set(r.identity_digest, { personUid: r.person_uid, name: r.name, identityCipher: r.identity_cipher })
        const list = activeByName.get(r.name) ?? []
        if (!list.some(x => x.personUid === r.person_uid)) {
          list.push({ personUid: r.person_uid, identityDigest: r.identity_digest, identityCipher: r.identity_cipher })
        }
        activeByName.set(r.name, list)
      } else {
        const list = inactiveByName.get(r.name) ?? []
        if (!list.some(x => x.personUid === r.person_uid)) {
          list.push({ personUid: r.person_uid, identityDigest: r.identity_digest, identityCipher: r.identity_cipher })
        }
        inactiveByName.set(r.name, list)
      }
      if (!allByDigest.has(r.identity_digest)) {
        allByDigest.set(r.identity_digest, { personUid: r.person_uid, name: r.name, identityCipher: r.identity_cipher, active: isActive })
      }
    }
    return { activeByDigest, allByDigest, activeByName, inactiveByName }
  }

  function resolveSupplementalSheets(
    schoolUid: string,
    sheets: readonly ParsedAdjustmentSheet[],
  ): ResolvedSupplementalRow[] {
    const people = loadSchoolPeople(schoolUid)
    const out: ResolvedSupplementalRow[] = []
    for (const sheet of sheets) {
      for (const row of sheet.rows) {
        const activeMatches = people.activeByName.get(row.personName) ?? []
        const inactiveMatches = people.inactiveByName.get(row.personName) ?? []
        let matchStatus: SupplementalMatchStatus = 'unmatched'
        let personUid: string | null = null
        let identityDigest: string | null = null
        let identityCipher: string | null = null

        if (activeMatches.length === 1) {
          matchStatus = 'matched_active'
          personUid = activeMatches[0].personUid
          identityDigest = activeMatches[0].identityDigest
          identityCipher = activeMatches[0].identityCipher
        } else if (activeMatches.length > 1) {
          matchStatus = 'ambiguous'
        } else if (inactiveMatches.length >= 1) {
          // Do not auto-link departed/retired former staff solely by name without an explicit 18-digit ID.
          matchStatus = inactiveMatches.length === 1 ? 'matched_inactive' : 'ambiguous'
        }

        out.push({
          sheetName: sheet.sheetName,
          rowOrder: row.rowOrder,
          personName: row.personName,
          matchStatus,
          personUid,
          identityDigest,
          identityCipher,
          monthlyDelta: row.monthlyDelta,
          totalAmount: row.totalAmount,
          remark: row.remark,
          values: row.values,
          columns: sheet.columns,
        })
      }
    }
    return out
  }

  function listBatches(schoolUid: string) {
    return db.prepare<[string], {
      batchUid: string
      title: string
      effectivePeriod: string
      description: string
      status: 'draft' | 'published'
      sourceFileName: string
      publishedAt: string | null
      publishedByName: string | null
      updatedAt: string
      updatedByName: string
      rowCount: number
      totalAmount: number
      totalMonthlyDelta: number
    }>(`
      SELECT
        b.batch_uid AS batchUid,
        b.title,
        b.effective_period AS effectivePeriod,
        b.description,
        b.status,
        b.source_file_name AS sourceFileName,
        b.published_at AS publishedAt,
        b.published_by_name AS publishedByName,
        b.updated_at AS updatedAt,
        b.updated_by_name AS updatedByName,
        (SELECT count(*) FROM fin_payroll_adjustment_rows r WHERE r.batch_uid = b.batch_uid) AS rowCount,
        coalesce((SELECT round(sum(coalesce(r.total_amount, 0)), 2) FROM fin_payroll_adjustment_rows r WHERE r.batch_uid = b.batch_uid), 0) AS totalAmount,
        coalesce((SELECT round(sum(coalesce(r.monthly_delta, 0)), 2) FROM fin_payroll_adjustment_rows r WHERE r.batch_uid = b.batch_uid), 0) AS totalMonthlyDelta
      FROM fin_payroll_adjustment_batches b
      WHERE b.school_uid = ?
      ORDER BY b.effective_period DESC, b.created_at DESC
    `).all(schoolUid)
  }

  function getBatchDetail(schoolUid: string, batchUid: string) {
    const header = db.prepare<[string, string], {
      batchUid: string
      title: string
      effectivePeriod: string
      description: string
      status: 'draft' | 'published'
      columnsJson: string
      sourceFileName: string
      publishedAt: string | null
      publishedByName: string | null
      updatedAt: string
      updatedByName: string
    }>(`
      SELECT
        batch_uid AS batchUid, title, effective_period AS effectivePeriod, description, status,
        columns_json AS columnsJson, source_file_name AS sourceFileName,
        published_at AS publishedAt, published_by_name AS publishedByName,
        updated_at AS updatedAt, updated_by_name AS updatedByName
      FROM fin_payroll_adjustment_batches
      WHERE school_uid = ? AND batch_uid = ?
    `).get(schoolUid, batchUid)
    if (!header) return null

    const rawRows = db.prepare<[string], {
      rowUid: string
      personUid: string | null
      personName: string
      sheetName: string
      changeCategory: string
      monthlyDelta: number | null
      retroactiveAmount: number | null
      totalAmount: number | null
      remark: string
      valuesJson: string
      rowOrder: number
      updatedAt: string
    }>(`
      SELECT
        row_uid AS rowUid, person_uid AS personUid, person_name AS personName,
        sheet_name AS sheetName, change_category AS changeCategory,
        monthly_delta AS monthlyDelta, retroactive_amount AS retroactiveAmount,
        total_amount AS totalAmount, remark, values_json AS valuesJson,
        row_order AS rowOrder, updated_at AS updatedAt
      FROM fin_payroll_adjustment_rows
      WHERE batch_uid = ?
      ORDER BY sheet_name, row_order, person_name
    `).all(batchUid)

    const rows = rawRows.map(r => ({
      rowUid: r.rowUid,
      personUid: r.personUid,
      personName: r.personName,
      sheetName: r.sheetName,
      changeCategory: r.changeCategory,
      monthlyDelta: r.monthlyDelta,
      retroactiveAmount: r.retroactiveAmount,
      totalAmount: r.totalAmount,
      remark: r.remark,
      values: JSON.parse(r.valuesJson) as Record<string, string | number | null>,
      rowOrder: r.rowOrder,
      updatedAt: r.updatedAt,
    }))

    return {
      batchUid: header.batchUid,
      title: header.title,
      effectivePeriod: header.effectivePeriod,
      description: header.description,
      status: header.status,
      columns: JSON.parse(header.columnsJson) as string[],
      sourceFileName: header.sourceFileName,
      publishedAt: header.publishedAt,
      publishedByName: header.publishedByName,
      updatedAt: header.updatedAt,
      updatedByName: header.updatedByName,
      rowCount: rows.length,
      totalAmount: round2(rows.reduce((s, r) => s + (r.totalAmount ?? 0), 0)),
      totalMonthlyDelta: round2(rows.reduce((s, r) => s + (r.monthlyDelta ?? 0), 0)),
      rows,
    }
  }

  async function previewImport(schoolUid: string, fileName: string, buffer: Buffer) {
    const keys = requireKeys()
    const parsed = await parseAdjustmentWorkbook(fileName, buffer)
    const people = loadSchoolPeople(schoolUid)

    let primaryRowCount = 0
    let matchedHr = 0
    let unmatchedHr = 0
    let totalAmount = 0
    let totalMonthlyDelta = 0
    const categoryCounts = new Map<string, number>()

    for (const sheet of parsed.primarySheets) {
      for (const row of sheet.rows) {
        primaryRowCount++
        const digest = identityNumberDigest(row.identity!, keys.digestKey)
        if (people.activeByDigest.has(digest)) matchedHr++
        else unmatchedHr++
        totalAmount += row.totalAmount ?? 0
        totalMonthlyDelta += row.monthlyDelta ?? 0
        if (row.changeCategory) {
          categoryCounts.set(row.changeCategory, (categoryCounts.get(row.changeCategory) ?? 0) + 1)
        }
      }
    }

    const supplemental = resolveSupplementalSheets(schoolUid, parsed.supplementalSheets)

    return {
      suggestedTitle: parsed.suggestedTitle,
      suggestedPeriod: parsed.suggestedPeriod,
      suggestedDescription: parsed.suggestedDescription,
      columns: parsed.columns,
      primaryRowCount,
      skippedSummaryRows: parsed.skippedSummaryRows,
      matchedHr,
      unmatchedHr,
      totalAmount: round2(totalAmount),
      totalMonthlyDelta: round2(totalMonthlyDelta),
      categories: Array.from(categoryCounts.entries()).map(([name, count]) => ({ name, count })),
      supplemental: supplemental.map(s => ({
        sheetName: s.sheetName,
        personName: s.personName,
        matchStatus: s.matchStatus,
        monthlyDelta: s.monthlyDelta,
        totalAmount: s.totalAmount,
        remark: s.remark,
      })),
    }
  }

  async function commitImport(
    schoolUid: string,
    actor: PayrollActor,
    input: {
      fileName: string
      buffer: Buffer
      title?: string
      effectivePeriod?: string
      description?: string
      includeSupplemental?: boolean
    },
  ) {
    const keys = requireKeys()
    const parsed = await parseAdjustmentWorkbook(input.fileName, input.buffer)
    const people = loadSchoolPeople(schoolUid)

    const title = (input.title ?? '').trim() || parsed.suggestedTitle
    if (!title) throw new PayrollLedgerError('invalid', '请填写工资变动标题')
    if (suspectedIdentity.test(title)) throw new PayrollLedgerError('invalid', '标题中不能包含疑似身份证号码')

    const effectivePeriod = (input.effectivePeriod ?? '').trim() || parsed.suggestedPeriod
    if (effectivePeriod && !periodPattern.test(effectivePeriod)) {
      throw new PayrollLedgerError('invalid', '生效月份格式须为 YYYY-MM（例如 2026-12），或留空')
    }

    const description = (input.description ?? '').trim() || parsed.suggestedDescription
    if (description && suspectedIdentity.test(description)) {
      throw new PayrollLedgerError('invalid', '说明文字中不能包含疑似身份证号码')
    }

    const includeSupplemental = input.includeSupplemental !== false
    const supplementalResolved = includeSupplemental
      ? resolveSupplementalSheets(schoolUid, parsed.supplementalSheets).filter(
        r => r.matchStatus === 'matched_active' && r.identityDigest,
      )
      : []

    const stamp = new Date(options.now()).toISOString()
    const batchUid = 'pa-' + randomUUID()
    const hasCipherCol = hasPlatformMigration(db, 49)

    return db.transaction(() => {
      db.prepare(`
        INSERT INTO fin_payroll_adjustment_batches (
          batch_uid, school_uid, title, effective_period, description, status,
          columns_json, source_file_name, updated_by_account_uid, updated_by_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)
      `).run(
        batchUid, schoolUid, title.slice(0, 200), effectivePeriod, description.slice(0, 1000),
        JSON.stringify(parsed.columns), input.fileName.slice(0, 200),
        actor.accountUid, actor.name, stamp, stamp,
      )

      const ins = hasCipherCol
        ? db.prepare(`
            INSERT INTO fin_payroll_adjustment_rows (
              row_uid, batch_uid, school_uid, person_uid, identity_hmac, identity_cipher, person_name,
              sheet_name, change_category, monthly_delta, retroactive_amount, total_amount,
              remark, values_json, row_order, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
        : db.prepare(`
            INSERT INTO fin_payroll_adjustment_rows (
              row_uid, batch_uid, school_uid, person_uid, identity_hmac, person_name,
              sheet_name, change_category, monthly_delta, retroactive_amount, total_amount,
              remark, values_json, row_order, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)

      let insertedCount = 0
      let totalAmount = 0

      for (const sheet of parsed.primarySheets) {
        for (const row of sheet.rows) {
          const digest = identityNumberDigest(row.identity!, keys.digestKey)
          const matched = people.allByDigest.get(digest)
          const cipher = hasCipherCol
            ? (matched?.identityCipher ?? encryptIdentityNumber(row.identity!, keys.encryptionKey, keys.keyId))
            : null
          if (hasCipherCol) {
            ins.run(
              'par-' + randomUUID(), batchUid, schoolUid, matched?.personUid ?? null, digest, cipher, row.personName,
              sheet.sheetName, row.changeCategory, row.monthlyDelta, row.retroactiveAmount, row.totalAmount,
              row.remark, JSON.stringify(row.values), row.rowOrder, stamp,
            )
          } else {
            ins.run(
              'par-' + randomUUID(), batchUid, schoolUid, matched?.personUid ?? null, digest, row.personName,
              sheet.sheetName, row.changeCategory, row.monthlyDelta, row.retroactiveAmount, row.totalAmount,
              row.remark, JSON.stringify(row.values), row.rowOrder, stamp,
            )
          }
          insertedCount++
          totalAmount += row.totalAmount ?? 0
        }
      }

      for (const row of supplementalResolved) {
        if (hasCipherCol) {
          ins.run(
            'par-' + randomUUID(), batchUid, schoolUid, row.personUid, row.identityDigest!, row.identityCipher, row.personName,
            row.sheetName, '调资补充', row.monthlyDelta, null, row.totalAmount,
            row.remark, JSON.stringify(row.values), row.rowOrder, stamp,
          )
        } else {
          ins.run(
            'par-' + randomUUID(), batchUid, schoolUid, row.personUid, row.identityDigest!, row.personName,
            row.sheetName, '调资补充', row.monthlyDelta, null, row.totalAmount,
            row.remark, JSON.stringify(row.values), row.rowOrder, stamp,
          )
        }
        insertedCount++
        totalAmount += row.totalAmount ?? 0
      }

      if (insertedCount === 0) {
        throw new PayrollLedgerError('invalid', '未能导入任何可核验身份的变动明细，请确认表格含身份证号码列或已匹配本校人事档案')
      }

      logEvent(schoolUid, effectivePeriod || null, actor, 'adjustment_import', {
        batchUid,
        title: title.slice(0, 200),
        fileName: input.fileName,
        rowCount: insertedCount,
        supplementalCount: supplementalResolved.length,
        totalAmount: round2(totalAmount),
      })

      return {
        batchUid,
        title,
        effectivePeriod,
        rowCount: insertedCount,
        supplementalCount: supplementalResolved.length,
        totalAmount: round2(totalAmount),
      }
    }).immediate()
  }

  function updateBatchMeta(
    schoolUid: string,
    batchUid: string,
    actor: PayrollActor,
    input: { title?: unknown; description?: unknown; effectivePeriod?: unknown },
  ) {
    const stamp = new Date(options.now()).toISOString()
    return db.transaction(() => {
      const existing = db.prepare<[string, string], { status: string; title: string; description: string; effective_period: string }>(
        'SELECT status, title, description, effective_period FROM fin_payroll_adjustment_batches WHERE school_uid = ? AND batch_uid = ?',
      ).get(schoolUid, batchUid)
      if (!existing) throw new PayrollLedgerError('not_found', '工资变动批次不存在')
      if (existing.status === 'published') {
        throw new PayrollLedgerError('conflict', '该工资变动批次已发布，请先撤回为草稿再修改')
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 200) : existing.title
      const description = typeof input.description === 'string' ? input.description.trim().slice(0, 1000) : existing.description
      const effectivePeriod = typeof input.effectivePeriod === 'string' ? input.effectivePeriod.trim() : existing.effective_period
      if (effectivePeriod && !periodPattern.test(effectivePeriod)) {
        throw new PayrollLedgerError('invalid', '生效月份格式须为 YYYY-MM（例如 2026-12），或留空')
      }
      if (suspectedIdentity.test(title) || suspectedIdentity.test(description)) {
        throw new PayrollLedgerError('invalid', '标题或说明中不能包含疑似身份证号码')
      }
      db.prepare(`
        UPDATE fin_payroll_adjustment_batches
        SET title = ?, description = ?, effective_period = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
        WHERE batch_uid = ?
      `).run(title, description, effectivePeriod, actor.accountUid, actor.name, stamp, batchUid)
      return { batchUid, title, description, effectivePeriod }
    }).immediate()
  }

  function setBatchStatus(schoolUid: string, batchUid: string, status: 'draft' | 'published', actor: PayrollActor) {
    const stamp = new Date(options.now()).toISOString()
    return db.transaction(() => {
      const batch = db.prepare<[string, string], { batch_uid: string; effective_period: string; title: string }>(
        'SELECT batch_uid, effective_period, title FROM fin_payroll_adjustment_batches WHERE school_uid = ? AND batch_uid = ?',
      ).get(schoolUid, batchUid)
      if (!batch) throw new PayrollLedgerError('not_found', '工资变动批次不存在')
      if (status === 'published') {
        const count = db.prepare<[string], number>('SELECT count(*) FROM fin_payroll_adjustment_rows WHERE batch_uid = ?').pluck().get(batchUid) ?? 0
        if (!count) throw new PayrollLedgerError('invalid', '该工资变动批次明细为空，无法发布')
        db.prepare(`
          UPDATE fin_payroll_adjustment_batches
          SET status = 'published', published_at = ?, published_by_account_uid = ?, published_by_name = ?,
              updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
          WHERE batch_uid = ?
        `).run(stamp, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, batchUid)
      } else {
        db.prepare(`
          UPDATE fin_payroll_adjustment_batches
          SET status = 'draft', updated_by_account_uid = ?, updated_by_name = ?, updated_at = ?
          WHERE batch_uid = ?
        `).run(actor.accountUid, actor.name, stamp, batchUid)
      }
      logEvent(schoolUid, batch.effective_period || null, actor, status === 'published' ? 'adjustment_publish' : 'adjustment_unpublish', {
        batchUid,
        title: batch.title,
      })
      return { batchUid, status }
    }).immediate()
  }

  function deleteBatch(schoolUid: string, batchUid: string, actor: PayrollActor) {
    return db.transaction(() => {
      const batch = db.prepare<[string, string], { status: string; effective_period: string; title: string }>(
        'SELECT status, effective_period, title FROM fin_payroll_adjustment_batches WHERE school_uid = ? AND batch_uid = ?',
      ).get(schoolUid, batchUid)
      if (!batch) throw new PayrollLedgerError('not_found', '工资变动批次不存在')
      if (batch.status === 'published') {
        throw new PayrollLedgerError('conflict', '该工资变动批次已发布，请先撤回为草稿再删除')
      }
      db.prepare('DELETE FROM fin_payroll_adjustment_batches WHERE batch_uid = ?').run(batchUid)
      logEvent(schoolUid, batch.effective_period || null, actor, 'adjustment_delete', {
        batchUid,
        title: batch.title,
      })
      return { ok: true }
    }).immediate()
  }

  function ownPublishedAdjustments(schoolUid: string, identityDigest: string): SelfAdjustmentItem[] {
    const rows = db.prepare<[string, string], {
      batchUid: string
      title: string
      effectivePeriod: string
      description: string
      publishedAt: string | null
      columnsJson: string
      sheetName: string
      changeCategory: string
      monthlyDelta: number | null
      retroactiveAmount: number | null
      totalAmount: number | null
      remark: string
      valuesJson: string
    }>(`
      SELECT
        b.batch_uid AS batchUid,
        b.title,
        b.effective_period AS effectivePeriod,
        b.description,
        b.published_at AS publishedAt,
        b.columns_json AS columnsJson,
        r.sheet_name AS sheetName,
        r.change_category AS changeCategory,
        r.monthly_delta AS monthlyDelta,
        r.retroactive_amount AS retroactiveAmount,
        r.total_amount AS totalAmount,
        r.remark,
        r.values_json AS valuesJson
      FROM fin_payroll_adjustment_rows r
      JOIN fin_payroll_adjustment_batches b ON b.batch_uid = r.batch_uid
      WHERE r.school_uid = ? AND r.identity_hmac = ? AND b.status = 'published'
      ORDER BY b.effective_period DESC, coalesce(b.published_at, b.created_at) DESC, r.row_order ASC
    `).all(schoolUid, identityDigest)

    return rows.map(r => {
      const values = JSON.parse(r.valuesJson) as Record<string, string | number | null>
      const batchCols = JSON.parse(r.columnsJson) as string[]
      const valueKeys = Object.keys(values)
      // For supplemental sheets whose columns differ from primary sheet, use the row's own keys in order.
      const columns = valueKeys.length > 0 && valueKeys.some(k => !batchCols.includes(k))
        ? valueKeys
        : batchCols.filter(c => c in values)
      return {
        batchUid: r.batchUid,
        title: r.title,
        effectivePeriod: r.effectivePeriod,
        description: r.description,
        publishedAt: r.publishedAt,
        sheetName: r.sheetName,
        changeCategory: r.changeCategory,
        monthlyDelta: r.monthlyDelta,
        retroactiveAmount: r.retroactiveAmount,
        totalAmount: r.totalAmount,
        remark: r.remark,
        columns,
        values,
      }
    })
  }

  function countPublishedAdjustments(schoolUid: string, identityDigest: string): number {
    return db.prepare<[string, string], number>(`
      SELECT count(*)
      FROM fin_payroll_adjustment_rows r
      JOIN fin_payroll_adjustment_batches b ON b.batch_uid = r.batch_uid
      WHERE r.school_uid = ? AND r.identity_hmac = ? AND b.status = 'published'
    `).pluck().get(schoolUid, identityDigest) ?? 0
  }

  return {
    listBatches,
    getBatchDetail,
    previewImport,
    commitImport,
    updateBatchMeta,
    setBatchStatus,
    deleteBatch,
    ownPublishedAdjustments,
    countPublishedAdjustments,
  }
}
