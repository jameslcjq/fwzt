import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve, sep } from 'node:path'
import AdmZip from 'adm-zip'
import ExcelJS from 'exceljs'
import {
  cleanCardInput,
  formatCents,
  validateIcbcCardNumber,
  validateIcbcRemark,
} from '../../shared/icbc-payroll.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { buildIcbcXlsBuffer, type IcbcXlsRow } from './icbc-xls-writer.js'
import { encryptIdentityNumber } from './identity-cipher.js'
import { identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import { formatNumericCell, readXlsWorkbook } from './xls-reader.js'

export class IcbcPayrollError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'conflict' | 'forbidden', message: string) {
    super(message)
  }
}

export interface IcbcActor {
  accountUid: string | null
  name: string
}

export interface TeacherBankCard {
  uid: string
  schoolUid: string
  personUid: string | null
  hasIdentity: boolean
  teacherName: string
  cardNo: string
  source: 'import' | 'manual' | 'teacher_self'
  remark: string
  createdAt: string
  updatedAt: string
}

export interface TeacherBankCardLog {
  uid: string
  schoolUid: string
  cardUid: string
  teacherName: string
  oldCardNo: string | null
  newCardNo: string
  source: 'import' | 'manual' | 'teacher_self'
  operator: string
  createdAt: string
}

export interface InvalidCardImportRow {
  rowNumber: number
  teacherName: string
  rawCardNo: string
  rawIdentity: string
  remark: string
  reason: string
}

export interface CardImportSummary {
  insertedCount: number
  updatedCount: number
  unchangedCount: number
  invalidCount: number
  warnings: string[]
  invalidRows: InvalidCardImportRow[]
}

export interface WorkloadAmountError {
  rowNumber: number
  teacherName: string
  rawValue: string
  reason: string
}

export interface WorkloadEntry {
  rowNumber: number
  teacherName: string
  amountCents: number
  identity?: string
}

export interface WorkloadSheetInfo {
  sheetName: string
  headerRowIdx: number
  columns: { colIdx: number; label: string }[]
  nameCol: number
  amountCol: number
  identityCol: number | null
  rowCount: number
  totalCents: number
  totalAmount: string
  score: number
  amountErrors: WorkloadAmountError[]
}

export interface InspectedWorkloadFile {
  fileName: string
  sheets: WorkloadSheetInfo[]
  selectedSheet: string
  selectedNameCol: number
  selectedAmountCol: number
  selectedIdentityCol: number | null
  rowCount: number
  totalCents: number
  totalAmount: string
  amountErrors: WorkloadAmountError[]
  entries: WorkloadEntry[]
}

export interface WorkloadSourceInput {
  fileName: string
  selectedSheet: string
  selectedNameCol: number
  selectedAmountCol: number
  selectedIdentityCol?: number | null
  entries: WorkloadEntry[]
  amountErrors?: WorkloadAmountError[]
  fileBase64?: string
}

export interface IcbcBatchOptions {
  batchTitle?: string
  combineFiles: boolean
  mergeByPerson: boolean
  dropZero: boolean
  remark?: string
  ambiguousChoices?: Record<string, string>
  formMeta?: {
    unitName?: string
    department?: string
    subject?: string
    applicant?: string
    vouchers?: string
    attachments?: string
    formsPerFile?: boolean
  }
}

export interface MissingPersonItem {
  teacherName: string
  amountCents: number
  amount: string
  reason: 'missing' | 'ambiguous'
}

export interface AmbiguousPersonItem {
  teacherName: string
  amountCents: number
  amount: string
  candidates: { cardUid: string; cardNo: string; source: string; remark: string; updatedAt: string }[]
  selectedCardUid: string | null
}

export interface DroppedZeroItem {
  fileName: string
  teacherName: string
}

export interface IcbcBatchPreview {
  totalRows: number
  totalCents: number
  totalAmount: string
  missingPeople: MissingPersonItem[]
  ambiguousPeople: AmbiguousPersonItem[]
  droppedZeros: DroppedZeroItem[]
  warnings: string[]
  perFileSummaries: {
    fileName: string
    rowCount: number
    uniquePeopleCount: number
    totalCents: number
    totalAmount: string
  }[]
  uniquePeopleCount: number
  canGenerate: boolean
  blockingErrors: string[]
}

export interface IcbcPayrollBatchRecord {
  uid: string
  schoolUid: string
  batchTitle: string
  options: IcbcBatchOptions
  sourceFiles: { fileName: string; rowCount: number; uniquePeopleCount: number; totalAmount: string; archivedPath?: string }[]
  totalRows: number
  totalAmount: string
  missingCount: number
  missing: MissingPersonItem[]
  outputFiles: { fileName: string; relativePath: string; kind: 'xls' | 'zip' }[]
  outputXlsPath: string
  operator: string
  createdAt: string
}

interface CellGridItem {
  text: string
  isNumeric: boolean
  rawNumber?: number
}

interface RawSheetGrid {
  name: string
  rows: CellGridItem[][]
}

const NAME_HEADER_ALIASES = ['姓名', '教师姓名', '收款人', '收款人名称', '收款人姓名', '户名', '人员姓名']
const AMOUNT_HEADER_ALIASES = [
  '应处理金额', '实发金额', '实发工资', '实发', '应发金额', '应发',
  '合计', '总计', '金额', '费用', '补助金额', '发放金额', '补助', '小计',
]
const CARD_HEADER_ALIASES = ['工行卡号', '银行卡号', '卡号', '银行账号', '收款账号', '账号']
const IDENTITY_HEADER_ALIASES = ['身份证号码', '身份证号', '证件号码', '证件号']
const REMARK_HEADER_ALIASES = ['备注', '说明']

const SKIP_NAME_RE = /^(合计|总计|小计|制表|制表人|审核|审核人|审批|批准|复核|签字|签名|备注|说明|注[:：]|大写|小写|序号|姓名|教师姓名|人数)$/
const PREFERRED_SHEET_KEYWORDS = ['发放明细', '带银行卡号', '工行']
const PENALTY_SHEET_KEYWORDS = ['学校报销单', '财务支出审核监督表', '监督表', '报销单', '签批格式', 'sheet2']
const FORMULA_ERROR_RE = /^#(REF|VALUE|DIV\/0|NAME|N\/A|NUM|NULL)[!?]?$/i
const SUSPECTED_IDENTITY_RE = /(?<!\d)\d{17}[\dXx](?!\d)/

const PRINT_FORMS_SETTING_KEY = 'icbcPrintFormsEnabled'

function normHeader(raw: string): string {
  return raw
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/[\s\n\r\u00a0*＊:：]+/g, '')
    .trim()
    .toLowerCase()
}

function colIndexToLetter(col0: number): string {
  let n = col0 + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

function matchColIndex(normHeaders: string[], aliases: readonly string[], preferRightmost: boolean): number | null {
  for (const alias of aliases) {
    const al = alias.toLowerCase()
    const exact: number[] = []
    normHeaders.forEach((h, idx) => { if (h === al) exact.push(idx) })
    if (exact.length) return preferRightmost ? exact[exact.length - 1]! : exact[0]!
  }
  for (const alias of aliases) {
    const al = alias.toLowerCase()
    const partial: number[] = []
    normHeaders.forEach((h, idx) => { if (h && h.includes(al)) partial.push(idx) })
    if (partial.length) return preferRightmost ? partial[partial.length - 1]! : partial[0]!
  }
  return null
}

function safeFileStem(name: string): string {
  const base = basename(name, extname(name))
  const clean = base.replace(/[\\/:*?"<>|]+/g, '_').trim()
  return clean.slice(0, 60) || '工行记录'
}

function colLetterToNumber(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) {
    n = n * 26 + (ch.charCodeAt(0) - 64)
  }
  return n
}

// Lightweight safe arithmetic formula evaluator for openpyxl/WPS .xlsx files without cached formula results.
function createXlsxFormulaEvaluator(ws: ExcelJS.Worksheet) {
  const cache = new Map<string, number | null>()
  const visiting = new Set<string>()

  function readCellNum(row1: number, col1: number): number | null {
    const key = `${row1}:${col1}`
    if (cache.has(key)) return cache.get(key)!
    if (visiting.has(key)) return null
    visiting.add(key)
    try {
      const cell = ws.getCell(row1, col1)
      const val = cell.value
      let res: number | null = null
      if (val === null || val === undefined || val === '') {
        res = 0
      } else if (typeof val === 'number') {
        res = Number.isFinite(val) ? val : null
      } else if (typeof val === 'string') {
        const cleaned = val.replace(/[,，¥￥\s]/g, '')
        if (!cleaned) res = 0
        else {
          const n = Number(cleaned)
          res = Number.isFinite(n) ? n : null
        }
      } else if (typeof val === 'object') {
        const obj = val as { result?: unknown; formula?: string }
        if (obj.result !== undefined && obj.result !== null) {
          if (typeof obj.result === 'number' && Number.isFinite(obj.result)) res = obj.result
          else if (typeof obj.result === 'string' && !FORMULA_ERROR_RE.test(obj.result.trim())) {
            const n = Number(obj.result.replace(/[,，¥￥\s]/g, ''))
            res = Number.isFinite(n) ? n : null
          }
        } else if (typeof obj.formula === 'string') {
          res = evalFormula(obj.formula)
        }
      }
      cache.set(key, res)
      return res
    } finally {
      visiting.delete(key)
    }
  }

  function evalFormula(rawFormula: string): number | null {
    let expr = rawFormula.trim()
    if (expr.startsWith('=')) expr = expr.slice(1).trim()
    if (!expr) return null

    // Expand SUM(A1:C1, D1) and ROUND(x, 2)
    let guard = 0
    while (/\bSUM\s*\(/i.test(expr) && guard++ < 20) {
      expr = expr.replace(/\bSUM\s*\(([^()]*)\)/gi, (_m, inner: string) => {
        let sum = 0
        for (const part of inner.split(',')) {
          const p = part.trim()
          if (!p) continue
          const rangeMatch = /^\$?([A-Z]+)\$?(\d+)\s*:\s*\$?([A-Z]+)\$?(\d+)$/i.exec(p)
          if (rangeMatch) {
            const c1 = colLetterToNumber(rangeMatch[1]!)
            const r1 = Number(rangeMatch[2])
            const c2 = colLetterToNumber(rangeMatch[3]!)
            const r2 = Number(rangeMatch[4])
            const rMin = Math.min(r1, r2)
            const rMax = Math.max(r1, r2)
            const cMin = Math.min(c1, c2)
            const cMax = Math.max(c1, c2)
            if ((rMax - rMin + 1) * (cMax - cMin + 1) > 10_000) return 'NaN'
            for (let r = rMin; r <= rMax; r += 1) {
              for (let c = cMin; c <= cMax; c += 1) {
                const v = readCellNum(r, c)
                if (v === null) return 'NaN'
                sum += v
              }
            }
          } else {
            const refMatch = /^\$?([A-Z]+)\$?(\d+)$/i.exec(p)
            if (refMatch) {
              const v = readCellNum(Number(refMatch[2]), colLetterToNumber(refMatch[1]!))
              if (v === null) return 'NaN'
              sum += v
            } else {
              const n = Number(p)
              if (!Number.isFinite(n)) return 'NaN'
              sum += n
            }
          }
        }
        return String(sum)
      })
    }

    // Substitute remaining cell references
    let invalidRef = false
    expr = expr.replace(/\$?([A-Z]{1,3})\$?(\d+)/gi, (_m, colL: string, rowS: string) => {
      const v = readCellNum(Number(rowS), colLetterToNumber(colL))
      if (v === null) {
        invalidRef = true
        return '0'
      }
      return `(${v})`
    })
    if (invalidRef || /NaN/i.test(expr)) return null

    // Recursive descent parser for + - * / () and numbers only.
    const tokens: string[] = []
    let i = 0
    while (i < expr.length) {
      const ch = expr[i]!
      if (/\s/.test(ch)) { i += 1; continue }
      if ('+-*/()'.includes(ch)) { tokens.push(ch); i += 1; continue }
      const numMatch = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(expr.slice(i))
      if (numMatch) { tokens.push(numMatch[0]); i += numMatch[0].length; continue }
      return null
    }
    let pos = 0
    function parseExpr(): number | null {
      let left = parseTerm()
      if (left === null) return null
      while (pos < tokens.length && (tokens[pos] === '+' || tokens[pos] === '-')) {
        const op = tokens[pos++]!
        const right = parseTerm()
        if (right === null) return null
        left = op === '+' ? left + right : left - right
      }
      return left
    }
    function parseTerm(): number | null {
      let left = parseFactor()
      if (left === null) return null
      while (pos < tokens.length && (tokens[pos] === '*' || tokens[pos] === '/')) {
        const op = tokens[pos++]!
        const right = parseFactor()
        if (right === null) return null
        if (op === '/' && right === 0) return null
        left = op === '*' ? left * right : left / right
      }
      return left
    }
    function parseFactor(): number | null {
      if (pos >= tokens.length) return null
      const tok = tokens[pos]!
      if (tok === '+' || tok === '-') {
        pos += 1
        const inner = parseFactor()
        if (inner === null) return null
        return tok === '-' ? -inner : inner
      }
      if (tok === '(') {
        pos += 1
        const inner = parseExpr()
        if (inner === null || tokens[pos] !== ')') return null
        pos += 1
        return inner
      }
      pos += 1
      const n = Number(tok)
      return Number.isFinite(n) ? n : null
    }
    const result = parseExpr()
    if (result === null || pos !== tokens.length || !Number.isFinite(result)) return null
    return result
  }

  return { evalFormula }
}

async function readSpreadsheetGrids(buffer: Buffer, fileName: string): Promise<RawSheetGrid[]> {
  if (!buffer.length) throw new IcbcPayrollError('invalid', '上传的表格文件为空')
  const lower = fileName.toLowerCase()
  const magic = buffer.subarray(0, 8).toString('hex')

  if (magic === 'd0cf11e0a1b11ae1' || lower.endsWith('.xls')) {
    const sheets = readXlsWorkbook(buffer)
    return sheets.map(ws => {
      const rows: CellGridItem[][] = []
      const maxRow = Math.min(ws.rowCount, 50_000)
      const maxCol = Math.min(ws.columnCount, 200)
      for (let r = 1; r <= maxRow; r += 1) {
        const row: CellGridItem[] = []
        for (let c = 1; c <= maxCol; c += 1) {
          const info = ws.getCellInfo ? ws.getCellInfo(r, c) : { text: ws.getCellText(r, c), isNumeric: false }
          row.push({
            text: info.text.replace(/\u00a0/g, ' ').trim(),
            isNumeric: info.isNumeric,
            rawNumber: info.rawNumber,
          })
        }
        rows.push(row)
      }
      return { name: ws.name, rows }
    })
  }

  if (lower.endsWith('.xlsx') || magic.startsWith('504b0304')) {
    const wb = new ExcelJS.Workbook()
    try {
      await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0])
    } catch {
      throw new IcbcPayrollError('invalid', '无法解析 .xlsx 文件，请确认文件未加密且未损坏')
    }
    return wb.worksheets.map(ws => {
      const evaluator = createXlsxFormulaEvaluator(ws)
      const maxRow = Math.min(ws.rowCount, 50_000)
      const maxCol = Math.min(ws.columnCount, 200)
      const rows: CellGridItem[][] = []
      for (let r = 1; r <= maxRow; r += 1) {
        const row: CellGridItem[] = []
        const excelRow = ws.getRow(r)
        for (let c = 1; c <= maxCol; c += 1) {
          const cell = excelRow.getCell(c)
          const raw = cell.value
          if (raw === null || raw === undefined) {
            row.push({ text: '', isNumeric: false })
          } else if (typeof raw === 'number') {
            row.push({
              text: formatNumericCell(raw, typeof cell.numFmt === 'string' ? cell.numFmt : undefined),
              isNumeric: true,
              rawNumber: raw,
            })
          } else if (typeof raw === 'string') {
            row.push({ text: raw.replace(/\u00a0/g, ' ').trim(), isNumeric: false })
          } else if (raw instanceof Date) {
            const shifted = new Date(raw.getTime() + 30_000)
            const iso = `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
            row.push({ text: iso, isNumeric: false })
          } else if (typeof raw === 'object') {
            const obj = raw as { richText?: { text?: string }[]; text?: unknown; result?: unknown; formula?: string; error?: string }
            if (Array.isArray(obj.richText)) {
              row.push({ text: obj.richText.map(p => p.text ?? '').join('').replace(/\u00a0/g, ' ').trim(), isNumeric: false })
            } else if (obj.error) {
              row.push({ text: String(obj.error), isNumeric: false })
            } else if (obj.result !== undefined && obj.result !== null) {
              if (typeof obj.result === 'number') {
                row.push({
                  text: formatNumericCell(obj.result, typeof cell.numFmt === 'string' ? cell.numFmt : undefined),
                  isNumeric: true,
                  rawNumber: obj.result,
                })
              } else if (typeof obj.result === 'object' && obj.result && 'error' in (obj.result as Record<string, unknown>)) {
                row.push({ text: String((obj.result as { error: unknown }).error), isNumeric: false })
              } else {
                row.push({ text: String(obj.result).replace(/\u00a0/g, ' ').trim(), isNumeric: false })
              }
            } else if (typeof obj.formula === 'string') {
              const computed = evaluator.evalFormula(obj.formula)
              if (computed !== null) {
                row.push({
                  text: formatNumericCell(computed, typeof cell.numFmt === 'string' ? cell.numFmt : undefined),
                  isNumeric: true,
                  rawNumber: computed,
                })
              } else {
                row.push({ text: '#VALUE!', isNumeric: false })
              }
            } else if (obj.text !== undefined) {
              row.push({ text: String(obj.text).replace(/\u00a0/g, ' ').trim(), isNumeric: false })
            } else {
              row.push({ text: '', isNumeric: false })
            }
          } else {
            row.push({ text: String(raw).replace(/\u00a0/g, ' ').trim(), isNumeric: false })
          }
        }
        rows.push(row)
      }
      return { name: ws.name, rows }
    })
  }

  throw new IcbcPayrollError('invalid', '仅支持 .xlsx 或 .xls 格式的 Excel 表格')
}

function parseAmountToCents(cell: CellGridItem): { kind: 'empty' } | { kind: 'ok'; cents: number } | { kind: 'error'; reason: string } {
  const txt = cell.text.trim()
  if (!txt && cell.rawNumber === undefined) return { kind: 'empty' }
  if (FORMULA_ERROR_RE.test(txt)) {
    return { kind: 'error', reason: `金额列包含公式错误（${txt}）` }
  }
  if (cell.isNumeric && cell.rawNumber !== undefined && Number.isFinite(cell.rawNumber)) {
    return { kind: 'ok', cents: Math.round(cell.rawNumber * 100) }
  }
  const cleaned = txt.replace(/[,，¥￥\s]/g, '')
  if (!cleaned || cleaned === '-' || cleaned === '—' || cleaned === '无') return { kind: 'empty' }
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { kind: 'error', reason: `无法识别金额「${txt}」` }
  }
  const num = Number(cleaned)
  if (!Number.isFinite(num)) {
    return { kind: 'error', reason: `金额数值无效「${txt}」` }
  }
  return { kind: 'ok', cents: Math.round(num * 100) }
}

function extractWorkloadRows(
  grid: CellGridItem[][],
  headerRowIdx: number,
  nameCol: number,
  amountCol: number,
  identityCol: number | null,
): { entries: WorkloadEntry[]; amountErrors: WorkloadAmountError[]; totalCents: number } {
  const entries: WorkloadEntry[] = []
  const amountErrors: WorkloadAmountError[] = []
  let totalCents = 0

  for (let r = headerRowIdx + 1; r < grid.length; r += 1) {
    const row = grid[r]!
    const nameCell = row[nameCol]
    const amountCell = row[amountCol]
    const nm = (nameCell?.text ?? '').replace(/\s+/g, '').trim()
    if (!nm) continue
    if (SKIP_NAME_RE.test(nm)) continue
    if (nm.length > 12 || /^(注|制表|审核|审批|说明|合计|总计|小计|附件)/.test(nm)) continue

    const col0 = (row[0]?.text ?? '').replace(/\s+/g, '').trim()
    if (col0 && SKIP_NAME_RE.test(col0)) continue

    const parsed = amountCell ? parseAmountToCents(amountCell) : { kind: 'empty' as const }
    if (parsed.kind === 'empty') continue
    if (parsed.kind === 'error') {
      amountErrors.push({
        rowNumber: r + 1,
        teacherName: nm,
        rawValue: amountCell?.text ?? '',
        reason: parsed.reason,
      })
      continue
    }

    let identity: string | undefined
    if (identityCol !== null) {
      const rawId = row[identityCol]?.text ?? ''
      const normalized = normalizeIdentityNumber(rawId)
      if (normalized.ok) identity = normalized.value
    }

    totalCents += parsed.cents
    entries.push({
      rowNumber: r + 1,
      teacherName: nm,
      amountCents: parsed.cents,
      ...(identity ? { identity } : {}),
    })
  }
  return { entries, amountErrors, totalCents }
}

interface RawCardRow {
  uid: string
  school_uid: string
  person_uid: string | null
  identity_hmac: string | null
  identity_cipher: string | null
  teacher_name: string
  card_no: string
  source: 'import' | 'manual' | 'teacher_self'
  remark: string
  created_at: string
  updated_at: string
}

const mapCard = (row: RawCardRow): TeacherBankCard => ({
  uid: row.uid,
  schoolUid: row.school_uid,
  personUid: row.person_uid,
  hasIdentity: row.identity_hmac !== null,
  teacherName: row.teacher_name,
  cardNo: row.card_no,
  source: row.source,
  remark: row.remark,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

export function createIcbcPayrollService(
  db: PlatformDatabase,
  options: { now: () => number; identityKeys?: PersonKeys; attachmentDir?: string },
) {
  const { now, identityKeys, attachmentDir } = options

  const writeLog = db.prepare(`
    INSERT INTO fin_teacher_bank_card_logs
      (uid, school_uid, card_uid, teacher_name, old_card_no, new_card_no, source, operator, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)

  const findActivePersonByDigest = db.prepare<[string, string], { person_uid: string; name: string }>(`
    SELECT p.person_uid, p.name
    FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    WHERE p.identity_digest = ?
    LIMIT 1
  `)

  const findActivePersonsByName = db.prepare<[string, string], { person_uid: string; identity_digest: string; identity_cipher: string }>(`
    SELECT p.person_uid, p.identity_digest, p.identity_cipher
    FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    WHERE p.name = ?
  `)

  function getPrintFormsEnabled(schoolUid: string): boolean {
    if (!hasPlatformMigration(db, 39)) return false
    const row = db.prepare<[string, string], { value: string }>(
      'SELECT value FROM fin_reimburse_settings WHERE school_uid = ? AND key = ?',
    ).get(schoolUid, PRINT_FORMS_SETTING_KEY)
    if (!row) return false
    return row.value === '1' || row.value === 'true'
  }

  function setPrintFormsEnabled(schoolUid: string, enabled: boolean): boolean {
    if (!hasPlatformMigration(db, 39)) return enabled
    const stamp = new Date(now()).toISOString()
    db.prepare(`
      INSERT INTO fin_reimburse_settings (uid, school_uid, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(school_uid, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run('rset-' + randomUUID(), schoolUid, PRINT_FORMS_SETTING_KEY, enabled ? '1' : '0', stamp)
    return enabled
  }

  function listCards(schoolUid: string, keyword?: string): TeacherBankCard[] {
    const q = (keyword ?? '').trim()
    if (q) {
      const like = `%${q}%`
      return db.prepare<[string, string, string, string], RawCardRow>(`
        SELECT * FROM fin_teacher_bank_cards
        WHERE school_uid = ? AND (teacher_name LIKE ? OR card_no LIKE ? OR remark LIKE ?)
        ORDER BY updated_at DESC, teacher_name ASC
      `).all(schoolUid, like, like, like).map(mapCard)
    }
    return db.prepare<[string], RawCardRow>(`
      SELECT * FROM fin_teacher_bank_cards
      WHERE school_uid = ?
      ORDER BY updated_at DESC, teacher_name ASC
    `).all(schoolUid).map(mapCard)
  }

  function listLogs(schoolUid: string, limit = 200): TeacherBankCardLog[] {
    const safeLimit = Math.max(1, Math.min(1000, Math.trunc(limit)))
    return db.prepare<[string, number], {
      uid: string
      schoolUid: string
      cardUid: string
      teacherName: string
      oldCardNo: string | null
      newCardNo: string
      source: 'import' | 'manual' | 'teacher_self'
      operator: string
      createdAt: string
    }>(`
      SELECT uid, school_uid AS schoolUid, card_uid AS cardUid, teacher_name AS teacherName,
             old_card_no AS oldCardNo, new_card_no AS newCardNo, source, operator, created_at AS createdAt
      FROM fin_teacher_bank_card_logs
      WHERE school_uid = ?
      ORDER BY created_at DESC, uid DESC
      LIMIT ?
    `).all(schoolUid, safeLimit)
  }

  function upsertCard(
    schoolUid: string,
    input: {
      cardUid?: string
      teacherName: unknown
      cardNo: unknown
      identity?: unknown
      remark?: unknown
      allowSharedCard?: boolean
    },
    actor: IcbcActor,
  ): { card: TeacherBankCard; warning?: string; sharedWarning?: string } {
    const teacherName = typeof input.teacherName === 'string' ? input.teacherName.trim() : ''
    if (!teacherName || teacherName.length > 64) {
      throw new IcbcPayrollError('invalid', '请输入 1 到 64 字的教职工姓名')
    }
    if (SUSPECTED_IDENTITY_RE.test(teacherName)) {
      throw new IcbcPayrollError('invalid', '姓名中不能包含疑似身份证号码')
    }
    const remark = typeof input.remark === 'string' ? input.remark.trim() : ''
    if (remark.length > 200) throw new IcbcPayrollError('invalid', '备注不能超过 200 字')
    if (SUSPECTED_IDENTITY_RE.test(remark)) {
      throw new IcbcPayrollError('invalid', '备注中不能包含疑似身份证号码')
    }

    const cardCheck = validateIcbcCardNumber(input.cardNo)
    if (!cardCheck.ok) {
      throw new IcbcPayrollError('invalid', cardCheck.error ?? '工行卡号格式不正确')
    }

    let identityHmac: string | null = null
    let identityCipher: string | null = null
    let personUid: string | null = null

    const rawId = typeof input.identity === 'string' ? input.identity.trim() : ''
    if (rawId) {
      if (!identityKeys) throw new IcbcPayrollError('invalid', '系统未加载地区密钥，暂不支持绑定身份证号')
      const normalized = normalizeIdentityNumber(rawId)
      if (!normalized.ok) throw new IcbcPayrollError('invalid', '身份证号格式不正确，须为完整 18 位')
      identityHmac = identityNumberDigest(normalized.value, identityKeys.digestKey)
      identityCipher = encryptIdentityNumber(normalized.value, identityKeys.encryptionKey, identityKeys.keyId)
      const hrPerson = findActivePersonByDigest.get(schoolUid, identityHmac)
      if (hrPerson) personUid = hrPerson.person_uid
    }

    const stamp = new Date(now()).toISOString()

    return db.transaction(() => {
      let existing: RawCardRow | undefined
      if (input.cardUid) {
        existing = db.prepare<[string, string], RawCardRow>(
          'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND uid = ?',
        ).get(schoolUid, input.cardUid)
        if (!existing) throw new IcbcPayrollError('not_found', '未找到该条银行卡记录')
      } else if (identityHmac) {
        existing = db.prepare<[string, string], RawCardRow>(
          'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ?',
        ).get(schoolUid, identityHmac)
      }

      // Check shared card collision with another teacher in this school.
      const sharedOwners = db.prepare<[string, string, string], { teacher_name: string }>(
        'SELECT teacher_name FROM fin_teacher_bank_cards WHERE school_uid = ? AND card_no = ? AND uid <> ?',
      ).all(schoolUid, cardCheck.cardNo, existing?.uid ?? '')
      let sharedWarning: string | undefined
      if (sharedOwners.length > 0) {
        const names = sharedOwners.map(o => o.teacher_name).join('、')
        if (!input.allowSharedCard) {
          throw new IcbcPayrollError('conflict', `该卡号已被本校「${names}」登记；如确需多人共用请勾选允许共用卡号后再保存`)
        }
        sharedWarning = `提醒：该卡号同时登记在「${names}」名下`
      }

      if (!existing && !identityHmac) {
        // If no identity supplied and unique unlinked HR person exists with exact name, auto-link for seamless self-service.
        const nameCandidates = findActivePersonsByName.all(schoolUid, teacherName)
        if (nameCandidates.length === 1) {
          const single = nameCandidates[0]!
          const bound = db.prepare<[string, string], RawCardRow>(
            'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ?',
          ).get(schoolUid, single.identity_digest)
          if (bound) {
            existing = bound
          } else {
            personUid = single.person_uid
            identityHmac = single.identity_digest
            identityCipher = single.identity_cipher
          }
        }
      }

      if (existing) {
        // Ensure identity_hmac does not collide with a different card row.
        const nextHmac = identityHmac ?? existing.identity_hmac
        const nextCipher = identityCipher ?? existing.identity_cipher
        const nextPerson = personUid ?? existing.person_uid
        if (nextHmac) {
          const dup = db.prepare<[string, string, string], { uid: string }>(
            'SELECT uid FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ? AND uid <> ?',
          ).get(schoolUid, nextHmac, existing.uid)
          if (dup) throw new IcbcPayrollError('conflict', '该身份证号已绑定本校另一条银行卡记录')
        }
        const changedCard = existing.card_no !== cardCheck.cardNo
        db.prepare(`
          UPDATE fin_teacher_bank_cards
          SET teacher_name = ?, card_no = ?, person_uid = ?, identity_hmac = ?, identity_cipher = ?,
              source = CASE WHEN ? THEN 'manual' ELSE source END,
              remark = ?, updated_at = ?
          WHERE uid = ?
        `).run(teacherName, cardCheck.cardNo, nextPerson, nextHmac, nextCipher, changedCard ? 1 : 0, remark, stamp, existing.uid)

        if (changedCard) {
          writeLog.run(
            'bcl-' + randomUUID(), schoolUid, existing.uid, teacherName,
            existing.card_no, cardCheck.cardNo, 'manual', actor.name, stamp,
          )
        }
        const updated = db.prepare<[string], RawCardRow>('SELECT * FROM fin_teacher_bank_cards WHERE uid = ?').get(existing.uid)!
        return { card: mapCard(updated), warning: cardCheck.warning, sharedWarning }
      }

      const uid = 'tbc-' + randomUUID()
      db.prepare(`
        INSERT INTO fin_teacher_bank_cards
          (uid, school_uid, person_uid, identity_hmac, identity_cipher, teacher_name, card_no, source, remark, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?)
      `).run(uid, schoolUid, personUid, identityHmac, identityCipher, teacherName, cardCheck.cardNo, remark, stamp, stamp)

      writeLog.run(
        'bcl-' + randomUUID(), schoolUid, uid, teacherName,
        null, cardCheck.cardNo, 'manual', actor.name, stamp,
      )
      const created = db.prepare<[string], RawCardRow>('SELECT * FROM fin_teacher_bank_cards WHERE uid = ?').get(uid)!
      return { card: mapCard(created), warning: cardCheck.warning, sharedWarning }
    }).immediate()
  }

  async function importCards(
    schoolUid: string,
    fileName: string,
    buffer: Buffer,
    actor: IcbcActor,
  ): Promise<CardImportSummary> {
    const grids = await readSpreadsheetGrids(buffer, fileName)
    if (!grids.length) throw new IcbcPayrollError('invalid', '银行卡文件为空')

    let chosen: {
      grid: CellGridItem[][]
      headerRow: number
      nameCol: number
      cardCol: number
      idCol: number | null
      remarkCol: number | null
    } | null = null

    for (const sheet of grids) {
      const scanLimit = Math.min(15, sheet.rows.length)
      for (let r = 0; r < scanLimit; r += 1) {
        const hdrs = sheet.rows[r]!.map(c => normHeader(c.text))
        const nameCol = matchColIndex(hdrs, NAME_HEADER_ALIASES, false)
        const cardCol = matchColIndex(hdrs, CARD_HEADER_ALIASES, false)
        if (nameCol !== null && cardCol !== null && nameCol !== cardCol) {
          chosen = {
            grid: sheet.rows,
            headerRow: r,
            nameCol,
            cardCol,
            idCol: matchColIndex(hdrs, IDENTITY_HEADER_ALIASES, false),
            remarkCol: matchColIndex(hdrs, REMARK_HEADER_ALIASES, false),
          }
          break
        }
      }
      if (chosen) break
    }

    if (!chosen) {
      throw new IcbcPayrollError('invalid', '未识别到包含「姓名」与「工行卡号/卡号/账号」的表头列')
    }

    const invalidRows: InvalidCardImportRow[] = []
    const warnings: string[] = []
    let insertedCount = 0
    let updatedCount = 0
    let unchangedCount = 0
    const stamp = new Date(now()).toISOString()

    const { grid, headerRow, nameCol, cardCol, idCol, remarkCol } = chosen

    db.transaction(() => {
      for (let r = headerRow + 1; r < grid.length; r += 1) {
        const row = grid[r]!
        const rawName = (row[nameCol]?.text ?? '').trim()
        const cardCell = row[cardCol] ?? { text: '', isNumeric: false }
        const rawCard = cardCell.text.trim()
        const rawId = idCol !== null ? (row[idCol]?.text ?? '').trim() : ''
        const rawRemark = remarkCol !== null ? (row[remarkCol]?.text ?? '').trim() : ''

        if (!rawName && !rawCard && !rawId) continue
        if (SKIP_NAME_RE.test(rawName)) continue

        if (!rawName || rawName.length > 64) {
          invalidRows.push({ rowNumber: r + 1, teacherName: rawName, rawCardNo: rawCard, rawIdentity: rawId, remark: rawRemark, reason: '姓名为空或超长' })
          continue
        }
        if (SUSPECTED_IDENTITY_RE.test(rawName) || SUSPECTED_IDENTITY_RE.test(rawRemark)) {
          invalidRows.push({ rowNumber: r + 1, teacherName: rawName, rawCardNo: rawCard, rawIdentity: rawId, remark: rawRemark, reason: '姓名或备注中不得包含身份证号' })
          continue
        }

        const cardCheck = validateIcbcCardNumber(rawCard, { isNumericCell: cardCell.isNumeric })
        if (!cardCheck.ok) {
          invalidRows.push({
            rowNumber: r + 1,
            teacherName: rawName,
            rawCardNo: rawCard,
            rawIdentity: rawId,
            remark: rawRemark,
            reason: cardCheck.error ?? '卡号无效',
          })
          continue
        }
        if (cardCheck.warning) {
          warnings.push(`第 ${r + 1} 行 ${rawName}：${cardCheck.warning}`)
        }

        let identityHmac: string | null = null
        let identityCipher: string | null = null
        let personUid: string | null = null

        if (rawId) {
          if (!identityKeys) {
            invalidRows.push({ rowNumber: r + 1, teacherName: rawName, rawCardNo: rawCard, rawIdentity: rawId, remark: rawRemark, reason: '未加载地区密钥，无法绑定身份证号' })
            continue
          }
          const normalized = normalizeIdentityNumber(rawId)
          if (!normalized.ok) {
            invalidRows.push({ rowNumber: r + 1, teacherName: rawName, rawCardNo: rawCard, rawIdentity: rawId, remark: rawRemark, reason: '身份证号格式不正确（须为 18 位）' })
            continue
          }
          identityHmac = identityNumberDigest(normalized.value, identityKeys.digestKey)
          identityCipher = encryptIdentityNumber(normalized.value, identityKeys.encryptionKey, identityKeys.keyId)
          const hrPerson = findActivePersonByDigest.get(schoolUid, identityHmac)
          if (hrPerson) personUid = hrPerson.person_uid
        } else {
          // Auto-link when uniquely matched in active school HR roster.
          const hrMatches = findActivePersonsByName.all(schoolUid, rawName)
          if (hrMatches.length === 1) {
            personUid = hrMatches[0]!.person_uid
            identityHmac = hrMatches[0]!.identity_digest
            identityCipher = hrMatches[0]!.identity_cipher
          }
        }

        let existing: RawCardRow | undefined
        if (identityHmac) {
          existing = db.prepare<[string, string], RawCardRow>(
            'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ?',
          ).get(schoolUid, identityHmac)
        }
        if (!existing) {
          const byName = db.prepare<[string, string], RawCardRow>(
            'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND teacher_name = ?',
          ).all(schoolUid, rawName)
          if (byName.length === 1 && (!identityHmac || byName[0]!.identity_hmac === null)) {
            existing = byName[0]
          } else if (byName.length > 1 && !identityHmac) {
            invalidRows.push({
              rowNumber: r + 1,
              teacherName: rawName,
              rawCardNo: rawCard,
              rawIdentity: rawId,
              remark: rawRemark,
              reason: '本校已存在多位同名教职工，请在表格中补充「身份证号」列后再导入更新',
            })
            continue
          }
        }

        const safeRemark = rawRemark.slice(0, 200)
        if (existing) {
          const nextHmac = identityHmac ?? existing.identity_hmac
          const nextCipher = identityCipher ?? existing.identity_cipher
          const nextPerson = personUid ?? existing.person_uid
          if (existing.card_no === cardCheck.cardNo) {
            // Still backfill identity link / remark if newly provided
            if (nextHmac !== existing.identity_hmac || (safeRemark && safeRemark !== existing.remark)) {
              db.prepare(`
                UPDATE fin_teacher_bank_cards
                SET person_uid = ?, identity_hmac = ?, identity_cipher = ?, remark = ?, updated_at = ?
                WHERE uid = ?
              `).run(nextPerson, nextHmac, nextCipher, safeRemark || existing.remark, stamp, existing.uid)
            }
            unchangedCount += 1
          } else {
            db.prepare(`
              UPDATE fin_teacher_bank_cards
              SET teacher_name = ?, card_no = ?, person_uid = ?, identity_hmac = ?, identity_cipher = ?,
                  source = 'import', remark = ?, updated_at = ?
              WHERE uid = ?
            `).run(rawName, cardCheck.cardNo, nextPerson, nextHmac, nextCipher, safeRemark || existing.remark, stamp, existing.uid)
            writeLog.run(
              'bcl-' + randomUUID(), schoolUid, existing.uid, rawName,
              existing.card_no, cardCheck.cardNo, 'import', actor.name, stamp,
            )
            updatedCount += 1
          }
        } else {
          const uid = 'tbc-' + randomUUID()
          db.prepare(`
            INSERT INTO fin_teacher_bank_cards
              (uid, school_uid, person_uid, identity_hmac, identity_cipher, teacher_name, card_no, source, remark, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'import', ?, ?, ?)
          `).run(uid, schoolUid, personUid, identityHmac, identityCipher, rawName, cardCheck.cardNo, safeRemark, stamp, stamp)
          writeLog.run(
            'bcl-' + randomUUID(), schoolUid, uid, rawName,
            null, cardCheck.cardNo, 'import', actor.name, stamp,
          )
          insertedCount += 1
        }
      }
    }).immediate()

    return {
      insertedCount,
      updatedCount,
      unchangedCount,
      invalidCount: invalidRows.length,
      warnings: Array.from(new Set(warnings)),
      invalidRows,
    }
  }

  async function exportCardsXlsx(schoolUid: string): Promise<Buffer> {
    const cards = listCards(schoolUid)
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('教职工工行卡库')
    ws.columns = [
      { header: '序号', key: 'seq', width: 8 },
      { header: '姓名', key: 'name', width: 14 },
      { header: '工行卡号', key: 'cardNo', width: 24 },
      { header: '来源', key: 'source', width: 14 },
      { header: '更新时间', key: 'updatedAt', width: 22 },
      { header: '备注', key: 'remark', width: 26 },
    ]
    const sourceLabel: Record<TeacherBankCard['source'], string> = {
      teacher_self: '教师自助',
      import: '批量导入',
      manual: '手工维护',
    }
    ws.getRow(1).font = { bold: true }
    cards.forEach((c, idx) => {
      const row = ws.addRow({
        seq: idx + 1,
        name: c.teacherName,
        cardNo: c.cardNo,
        source: sourceLabel[c.source] ?? c.source,
        updatedAt: c.updatedAt.slice(0, 19).replace('T', ' '),
        remark: c.remark,
      })
      const cardCell = row.getCell(3)
      cardCell.numFmt = '@'
      cardCell.value = String(c.cardNo)
    })
    return Buffer.from(await wb.xlsx.writeBuffer())
  }

  async function exportInvalidCardsXlsx(rows: readonly InvalidCardImportRow[]): Promise<Buffer> {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('待修正银行卡')
    ws.columns = [
      { header: '原行号', key: 'rowNumber', width: 10 },
      { header: '姓名', key: 'teacherName', width: 14 },
      { header: '工行卡号', key: 'rawCardNo', width: 24 },
      { header: '身份证号', key: 'rawIdentity', width: 22 },
      { header: '备注', key: 'remark', width: 18 },
      { header: '错误原因', key: 'reason', width: 42 },
    ]
    ws.getRow(1).font = { bold: true }
    ws.getColumn(3).numFmt = '@'
    ws.getColumn(4).numFmt = '@'
    for (const item of rows) {
      const r = ws.addRow({
        rowNumber: item.rowNumber,
        teacherName: item.teacherName,
        rawCardNo: String(item.rawCardNo ?? ''),
        rawIdentity: String(item.rawIdentity ?? ''),
        remark: item.remark ?? '',
        reason: item.reason ?? '',
      })
      r.getCell(3).numFmt = '@'
      r.getCell(4).numFmt = '@'
    }
    return Buffer.from(await wb.xlsx.writeBuffer())
  }

  // ---- Teacher Self-Service Card API ----

  function getSelfCard(
    schoolUid: string,
    verified: { personUid: string; personName: string; identityDigest: string },
  ): { cardNo: string; source: TeacherBankCard['source']; updatedAt: string } | null {
    if (!hasPlatformMigration(db, 50)) return null
    const byId = db.prepare<[string, string], RawCardRow>(
      'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ?',
    ).get(schoolUid, verified.identityDigest)
    if (byId) {
      return { cardNo: byId.card_no, source: byId.source, updatedAt: byId.updated_at }
    }
    const unlinked = db.prepare<[string, string], RawCardRow>(
      'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND teacher_name = ? AND identity_hmac IS NULL',
    ).all(schoolUid, verified.personName)
    if (unlinked.length === 1) {
      const one = unlinked[0]!
      return { cardNo: one.card_no, source: one.source, updatedAt: one.updated_at }
    }
    return null
  }

  function updateSelfCard(
    schoolUid: string,
    verified: { personUid: string; personName: string; identity: string; identityDigest: string },
    rawCardNo: unknown,
  ): { cardNo: string; warning?: string; updatedAt: string; changed: boolean } {
    if (!hasPlatformMigration(db, 50)) {
      throw new IcbcPayrollError('invalid', '本校尚未启用工行卡自助更新功能')
    }
    const check = validateIcbcCardNumber(rawCardNo)
    if (!check.ok) {
      throw new IcbcPayrollError('invalid', check.error ?? '工行卡号格式不正确')
    }

    const identityCipher = identityKeys ? encryptIdentityNumber(verified.identity, identityKeys.encryptionKey, identityKeys.keyId) : null
    const personUid = verified.personUid || null
    const stamp = new Date(now()).toISOString()

    return db.transaction(() => {
      let existing = db.prepare<[string, string], RawCardRow>(
        'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND identity_hmac = ?',
      ).get(schoolUid, verified.identityDigest)

      if (!existing) {
        // Claim a unique unlinked imported record with the same school + name so no duplicate row is created.
        const unlinked = db.prepare<[string, string], RawCardRow>(
          'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? AND teacher_name = ? AND identity_hmac IS NULL',
        ).all(schoolUid, verified.personName)
        if (unlinked.length === 1) {
          existing = unlinked[0]
        }
      }

      // Reject if this card number is already registered to a different teacher in the same school.
      const collision = db.prepare<[string, string, string], { uid: string }>(
        'SELECT uid FROM fin_teacher_bank_cards WHERE school_uid = ? AND card_no = ? AND uid <> ? LIMIT 1',
      ).get(schoolUid, check.cardNo, existing?.uid ?? '')
      if (collision) {
        throw new IcbcPayrollError('conflict', '该卡号已登记在本校其他教职工名下，请核对是否输错；如有特殊情况请联系学校财务处理')
      }

      if (existing) {
        const changed = existing.card_no !== check.cardNo
        db.prepare(`
          UPDATE fin_teacher_bank_cards
          SET teacher_name = ?, person_uid = COALESCE(?, person_uid),
              identity_hmac = ?, identity_cipher = COALESCE(?, identity_cipher),
              card_no = ?, source = CASE WHEN ? THEN 'teacher_self' ELSE source END,
              updated_at = ?
          WHERE uid = ?
        `).run(
          verified.personName, personUid, verified.identityDigest, identityCipher,
          check.cardNo, changed ? 1 : 0, stamp, existing.uid,
        )
        if (changed) {
          writeLog.run(
            'bcl-' + randomUUID(), schoolUid, existing.uid, verified.personName,
            existing.card_no, check.cardNo, 'teacher_self', verified.personName, stamp,
          )
        }
        return { cardNo: check.cardNo, warning: check.warning, updatedAt: stamp, changed }
      }

      const uid = 'tbc-' + randomUUID()
      db.prepare(`
        INSERT INTO fin_teacher_bank_cards
          (uid, school_uid, person_uid, identity_hmac, identity_cipher, teacher_name, card_no, source, remark, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'teacher_self', '', ?, ?)
      `).run(uid, schoolUid, personUid, verified.identityDigest, identityCipher, verified.personName, check.cardNo, stamp, stamp)

      writeLog.run(
        'bcl-' + randomUUID(), schoolUid, uid, verified.personName,
        null, check.cardNo, 'teacher_self', verified.personName, stamp,
      )
      return { cardNo: check.cardNo, warning: check.warning, updatedAt: stamp, changed: true }
    }).immediate()
  }

  // ---- Workload File Smart Column Recognition ----

  async function inspectWorkloadFile(fileName: string, buffer: Buffer): Promise<InspectedWorkloadFile> {
    const grids = await readSpreadsheetGrids(buffer, fileName)
    if (!grids.length) throw new IcbcPayrollError('invalid', `文件「${fileName}」中没有工作表`)

    const sheetInfos: WorkloadSheetInfo[] = []
    let bestInfo: WorkloadSheetInfo | null = null
    let bestEntries: WorkloadEntry[] = []

    for (const sheet of grids) {
      const snLow = sheet.name.toLowerCase()
      let bestHdr: WorkloadSheetInfo | null = null
      let bestHdrEntries: WorkloadEntry[] = []
      const scanRows = Math.min(15, sheet.rows.length)

      for (let r = 0; r < scanRows; r += 1) {
        const row = sheet.rows[r]!
        const normHdrs = row.map(c => normHeader(c.text))
        const nCol = matchColIndex(normHdrs, NAME_HEADER_ALIASES, false)
        const aCol = matchColIndex(normHdrs, AMOUNT_HEADER_ALIASES, true)
        if (nCol === null || aCol === null || nCol === aCol) continue

        const idCol = matchColIndex(normHdrs, IDENTITY_HEADER_ALIASES, false)
        const columns: { colIdx: number; label: string }[] = []
        row.forEach((cell, ci) => {
          const txt = cell.text.replace(/\s+/g, ' ').trim()
          if (txt) columns.push({ colIdx: ci, label: `[${colIndexToLetter(ci)}] ${txt}` })
        })

        const extracted = extractWorkloadRows(sheet.rows, r, nCol, aCol, idCol)
        let score = extracted.entries.length * 10
        if (PREFERRED_SHEET_KEYWORDS.some(k => sheet.name.includes(k))) score += 5000
        if (PENALTY_SHEET_KEYWORDS.some(k => snLow.includes(k))) score -= 5000
        if (extracted.entries.length > 0 && extracted.totalCents > 0) score += 1000

        const info: WorkloadSheetInfo = {
          sheetName: sheet.name,
          headerRowIdx: r,
          columns,
          nameCol: nCol,
          amountCol: aCol,
          identityCol: idCol,
          rowCount: extracted.entries.length,
          totalCents: extracted.totalCents,
          totalAmount: formatCents(extracted.totalCents),
          score,
          amountErrors: extracted.amountErrors,
        }
        if (!bestHdr || info.score > bestHdr.score) {
          bestHdr = info
          bestHdrEntries = extracted.entries
        }
      }

      if (bestHdr) {
        sheetInfos.push(bestHdr)
        if (!bestInfo || bestHdr.score > bestInfo.score) {
          bestInfo = bestHdr
          bestEntries = bestHdrEntries
        }
      }
    }

    if (!bestInfo) {
      throw new IcbcPayrollError('invalid', `文件「${fileName}」前 15 行内未识别到包含「姓名」和「金额/合计/费用」的表头`)
    }

    return {
      fileName,
      sheets: sheetInfos,
      selectedSheet: bestInfo.sheetName,
      selectedNameCol: bestInfo.nameCol,
      selectedAmountCol: bestInfo.amountCol,
      selectedIdentityCol: bestInfo.identityCol,
      rowCount: bestInfo.rowCount,
      totalCents: bestInfo.totalCents,
      totalAmount: bestInfo.totalAmount,
      amountErrors: bestInfo.amountErrors,
      entries: bestEntries,
    }
  }

  async function recalcWorkloadFile(
    fileName: string,
    buffer: Buffer,
    selection: { sheetName: string; nameCol: number; amountCol: number; identityCol?: number | null },
  ): Promise<{
    sheetName: string
    nameCol: number
    amountCol: number
    identityCol: number | null
    rowCount: number
    totalCents: number
    totalAmount: string
    amountErrors: WorkloadAmountError[]
    entries: WorkloadEntry[]
  }> {
    const inspected = await inspectWorkloadFile(fileName, buffer)
    const sheetMeta = inspected.sheets.find(s => s.sheetName === selection.sheetName)
    if (!sheetMeta) throw new IcbcPayrollError('invalid', `未找到工作表「${selection.sheetName}」`)

    const grids = await readSpreadsheetGrids(buffer, fileName)
    const rawGrid = grids.find(g => g.name === selection.sheetName)
    if (!rawGrid) throw new IcbcPayrollError('invalid', `未找到工作表「${selection.sheetName}」`)

    const nameCol = Math.trunc(selection.nameCol)
    const amountCol = Math.trunc(selection.amountCol)
    const identityCol = selection.identityCol === undefined ? sheetMeta.identityCol : selection.identityCol
    if (!Number.isInteger(nameCol) || nameCol < 0 || !Number.isInteger(amountCol) || amountCol < 0 || nameCol === amountCol) {
      throw new IcbcPayrollError('invalid', '请选择不同的姓名列和金额列')
    }

    const extracted = extractWorkloadRows(rawGrid.rows, sheetMeta.headerRowIdx, nameCol, amountCol, identityCol)
    return {
      sheetName: selection.sheetName,
      nameCol,
      amountCol,
      identityCol,
      rowCount: extracted.entries.length,
      totalCents: extracted.totalCents,
      totalAmount: formatCents(extracted.totalCents),
      amountErrors: extracted.amountErrors,
      entries: extracted.entries,
    }
  }

  // ---- Batch Matching, Preview & .xls/.zip Generation ----

  function buildMatchedBatches(
    schoolUid: string,
    files: readonly WorkloadSourceInput[],
    opts: IcbcBatchOptions,
  ) {
    if (!files.length) throw new IcbcPayrollError('invalid', '请至少上传一份工作量表格')
    const remarkCheck = validateIcbcRemark(opts.remark ?? '')
    if (!remarkCheck.ok) throw new IcbcPayrollError('invalid', remarkCheck.error ?? '工行备注超过 12 字节限制')

    const blockingErrors: string[] = []
    for (const file of files) {
      if (file.amountErrors && file.amountErrors.length > 0) {
        for (const err of file.amountErrors.slice(0, 10)) {
          blockingErrors.push(`${file.fileName} 第 ${err.rowNumber} 行（${err.teacherName}）：${err.reason}`)
        }
      }
    }

    // Load school card master indexed by identity_hmac, uid, and teacher_name.
    const allCards = db.prepare<[string], RawCardRow>(
      'SELECT * FROM fin_teacher_bank_cards WHERE school_uid = ? ORDER BY updated_at DESC',
    ).all(schoolUid)
    const cardByUid = new Map<string, RawCardRow>()
    const cardByHmac = new Map<string, RawCardRow>()
    const cardsByName = new Map<string, RawCardRow[]>()
    for (const c of allCards) {
      cardByUid.set(c.uid, c)
      if (c.identity_hmac) cardByHmac.set(c.identity_hmac, c)
      const list = cardsByName.get(c.teacher_name) ?? []
      list.push(c)
      cardsByName.set(c.teacher_name, list)
    }

    const ambiguousChoices = opts.ambiguousChoices ?? {}
    const allMissing: MissingPersonItem[] = []
    const ambiguousMap = new Map<string, AmbiguousPersonItem>()
    const allDropped: DroppedZeroItem[] = []
    const allWarnings: string[] = []
    const perFileSummaries: IcbcBatchPreview['perFileSummaries'] = []
    const allUniqueNames = new Set<string>()

    for (const file of files) {
      const validRows = file.entries.filter(e => !(opts.dropZero && e.amountCents === 0))
      const fileCents = validRows.reduce((sum, e) => sum + e.amountCents, 0)
      const uniq = new Set(validRows.map(e => e.teacherName))
      for (const n of uniq) allUniqueNames.add(n)
      perFileSummaries.push({
        fileName: file.fileName,
        rowCount: validRows.length,
        uniquePeopleCount: uniq.size,
        totalCents: fileCents,
        totalAmount: formatCents(fileCents),
      })
    }

    const resolveGroup = (entries: { fileName: string; entry: WorkloadEntry }[]) => {
      const filtered: WorkloadEntry[] = []
      for (const { fileName, entry } of entries) {
        if (opts.dropZero && entry.amountCents === 0) {
          allDropped.push({ fileName, teacherName: entry.teacherName })
          continue
        }
        filtered.push(entry)
      }

      let finalEntries: { teacherName: string; amountCents: number; identity?: string }[]
      if (opts.mergeByPerson) {
        const agg = new Map<string, { teacherName: string; amountCents: number; identity?: string }>()
        for (const e of filtered) {
          const key = e.identity ? `id:${e.identity}` : `name:${e.teacherName}`
          const prev = agg.get(key)
          if (prev) {
            prev.amountCents += e.amountCents
          } else {
            agg.set(key, { teacherName: e.teacherName, amountCents: e.amountCents, identity: e.identity })
          }
        }
        finalEntries = Array.from(agg.values()).filter(e => !(opts.dropZero && e.amountCents === 0))
      } else {
        finalEntries = filtered
      }

      const xlsRows: IcbcXlsRow[] = []
      let groupCents = 0
      for (const e of finalEntries) {
        groupCents += e.amountCents
        let matchedCard: RawCardRow | undefined
        if (e.identity && identityKeys) {
          const hmac = identityNumberDigest(e.identity, identityKeys.digestKey)
          matchedCard = cardByHmac.get(hmac)
        }
        if (!matchedCard) {
          const candidates = cardsByName.get(e.teacherName) ?? []
          const distinctCards = new Map<string, RawCardRow>()
          for (const c of candidates) {
            if (!distinctCards.has(c.card_no)) distinctCards.set(c.card_no, c)
          }
          const uniqueCandidates = Array.from(distinctCards.values())
          if (uniqueCandidates.length === 1) {
            matchedCard = uniqueCandidates[0]
          } else if (uniqueCandidates.length > 1) {
            const chosenUid = ambiguousChoices[e.teacherName] ?? null
            const chosenCard = chosenUid ? cardByUid.get(chosenUid) : undefined
            if (chosenCard && chosenCard.teacher_name === e.teacherName) {
              matchedCard = chosenCard
            } else {
              const prevAmb = ambiguousMap.get(e.teacherName)
              if (prevAmb) {
                prevAmb.amountCents += e.amountCents
                prevAmb.amount = formatCents(prevAmb.amountCents)
              } else {
                ambiguousMap.set(e.teacherName, {
                  teacherName: e.teacherName,
                  amountCents: e.amountCents,
                  amount: formatCents(e.amountCents),
                  candidates: uniqueCandidates.map(c => ({
                    cardUid: c.uid,
                    cardNo: c.card_no,
                    source: c.source,
                    remark: c.remark,
                    updatedAt: c.updated_at,
                  })),
                  selectedCardUid: null,
                })
              }
              allMissing.push({
                teacherName: e.teacherName,
                amountCents: e.amountCents,
                amount: formatCents(e.amountCents),
                reason: 'ambiguous',
              })
            }
          }
        }

        let cardNo = ''
        if (matchedCard) {
          const check = validateIcbcCardNumber(matchedCard.card_no)
          if (!check.ok) {
            allWarnings.push(`卡号异常 ${e.teacherName}：${matchedCard.card_no}（${check.error}）`)
            allMissing.push({ teacherName: e.teacherName, amountCents: e.amountCents, amount: formatCents(e.amountCents), reason: 'missing' })
          } else {
            cardNo = check.cardNo
            if (check.warning) allWarnings.push(`${e.teacherName}：${check.warning}`)
          }
        } else if (!ambiguousMap.has(e.teacherName)) {
          allMissing.push({
            teacherName: e.teacherName,
            amountCents: e.amountCents,
            amount: formatCents(e.amountCents),
            reason: 'missing',
          })
        }

        xlsRows.push({
          name: e.teacherName,
          cardNo,
          amountCents: e.amountCents,
          remark: remarkCheck.value,
        })
      }
      return { xlsRows, groupCents }
    }

    const outputs: { fileName: string; rows: IcbcXlsRow[]; cents: number }[] = []
    let grandRows = 0
    let grandCents = 0

    if (opts.combineFiles) {
      const combined = files.flatMap(f => f.entries.map(entry => ({ fileName: f.fileName, entry })))
      const title = (opts.batchTitle ?? '').trim() || (
        files.length === 1
          ? safeFileStem(files[0]!.fileName)
          : `${safeFileStem(files[0]!.fileName)}等${files.length}份合并`
      )
      const { xlsRows, groupCents } = resolveGroup(combined)
      outputs.push({ fileName: `工行记录-${safeFileStem(title)}.xls`, rows: xlsRows, cents: groupCents })
      grandRows += xlsRows.length
      grandCents += groupCents
    } else {
      const usedNames = new Set<string>()
      for (const file of files) {
        const stem = safeFileStem(file.fileName)
        let xlsName = `工行记录-${stem}.xls`
        let suffix = 2
        while (usedNames.has(xlsName)) {
          xlsName = `工行记录-${stem}_${suffix++}.xls`
        }
        usedNames.add(xlsName)
        const { xlsRows, groupCents } = resolveGroup(file.entries.map(entry => ({ fileName: file.fileName, entry })))
        outputs.push({ fileName: xlsName, rows: xlsRows, cents: groupCents })
        grandRows += xlsRows.length
        grandCents += groupCents
      }
    }

    const preview: IcbcBatchPreview = {
      totalRows: grandRows,
      totalCents: grandCents,
      totalAmount: formatCents(grandCents),
      missingPeople: allMissing,
      ambiguousPeople: Array.from(ambiguousMap.values()),
      droppedZeros: allDropped,
      warnings: Array.from(new Set(allWarnings)),
      perFileSummaries,
      uniquePeopleCount: allUniqueNames.size,
      canGenerate: blockingErrors.length === 0 && grandRows > 0,
      blockingErrors,
    }

    return { preview, outputs, remark: remarkCheck.value }
  }

  function previewBatch(
    schoolUid: string,
    files: readonly WorkloadSourceInput[],
    opts: IcbcBatchOptions,
  ): IcbcBatchPreview {
    return buildMatchedBatches(schoolUid, files, opts).preview
  }

  function generateBatch(
    schoolUid: string,
    files: readonly WorkloadSourceInput[],
    opts: IcbcBatchOptions,
    actor: IcbcActor,
  ): {
    batch: IcbcPayrollBatchRecord
    preview: IcbcBatchPreview
    downloadFileName: string
    downloadMime: string
    downloadBuffer: Buffer
  } {
    const { preview, outputs, remark } = buildMatchedBatches(schoolUid, files, opts)
    if (preview.blockingErrors.length > 0) {
      throw new IcbcPayrollError('invalid', `工作量原表存在异常金额，已阻止生成：${preview.blockingErrors.slice(0, 3).join('；')}`)
    }
    if (preview.totalRows === 0) {
      throw new IcbcPayrollError('invalid', '过滤后没有可生成的代发数据行')
    }

    const batchUid = 'icbc-' + randomUUID()
    const batchTitle = (opts.batchTitle ?? '').trim() || (
      files.length === 1
        ? safeFileStem(files[0]!.fileName)
        : `${safeFileStem(files[0]!.fileName)}等${files.length}份`
    )
    const stamp = new Date(now()).toISOString()

    // Build .xls buffer(s) and optional .zip bundle
    const xlsArtifacts = outputs.map(out => ({
      fileName: out.fileName,
      buffer: buildIcbcXlsBuffer(out.rows, remark),
    }))

    let downloadFileName: string
    let downloadMime: string
    let downloadBuffer: Buffer

    if (xlsArtifacts.length === 1) {
      downloadFileName = xlsArtifacts[0]!.fileName
      downloadMime = 'application/vnd.ms-excel'
      downloadBuffer = xlsArtifacts[0]!.buffer
    } else {
      const zip = new AdmZip()
      for (const item of xlsArtifacts) {
        zip.addFile(item.fileName, item.buffer)
      }
      downloadFileName = `工行代发批量-${safeFileStem(batchTitle)}.zip`
      downloadMime = 'application/zip'
      downloadBuffer = zip.toBuffer()
    }

    // Archive original uploaded files + generated outputs under attachmentDir when configured.
    const outputFilesMeta: { fileName: string; relativePath: string; kind: 'xls' | 'zip' }[] = []
    const sourceFilesMeta = preview.perFileSummaries.map((s, idx) => ({
      fileName: s.fileName,
      rowCount: s.rowCount,
      uniquePeopleCount: s.uniquePeopleCount,
      totalAmount: s.totalAmount,
      archivedPath: undefined as string | undefined,
      _base64: files[idx]?.fileBase64,
    }))

    let primaryRelativePath = ''
    if (attachmentDir) {
      const relBase = join('icbc-payroll', schoolUid, batchUid)
      const absBase = join(resolve(attachmentDir), relBase)
      const absSources = join(absBase, 'sources')
      mkdirSync(absSources, { recursive: true })

      sourceFilesMeta.forEach((src, idx) => {
        if (src._base64) {
          const rawBuf = Buffer.from(src._base64, 'base64')
          if (rawBuf.length > 0 && rawBuf.length <= 20 * 1024 * 1024) {
            const safeName = `${idx + 1}_${safeFileStem(src.fileName)}${extname(src.fileName) || '.xlsx'}`
            writeFileSync(join(absSources, safeName), rawBuf)
            src.archivedPath = join(relBase, 'sources', safeName)
          }
        }
      })

      for (const art of xlsArtifacts) {
        const rel = join(relBase, art.fileName)
        writeFileSync(join(absBase, art.fileName), art.buffer)
        outputFilesMeta.push({ fileName: art.fileName, relativePath: rel, kind: 'xls' })
      }
      if (xlsArtifacts.length > 1) {
        const zipRel = join(relBase, downloadFileName)
        writeFileSync(join(absBase, downloadFileName), downloadBuffer)
        outputFilesMeta.push({ fileName: downloadFileName, relativePath: zipRel, kind: 'zip' })
        primaryRelativePath = zipRel
      } else {
        primaryRelativePath = outputFilesMeta[0]?.relativePath ?? ''
      }
    }

    const cleanSources = sourceFilesMeta.map(({ _base64, ...rest }) => rest)

    db.prepare(`
      INSERT INTO fin_icbc_payroll_batches
        (uid, school_uid, batch_title, options_json, source_files_json, total_rows, total_amount,
         missing_count, missing_json, output_files_json, output_xls_path, operator, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      batchUid,
      schoolUid,
      batchTitle.slice(0, 120),
      JSON.stringify(opts),
      JSON.stringify(cleanSources),
      preview.totalRows,
      preview.totalAmount,
      preview.missingPeople.length,
      JSON.stringify(preview.missingPeople),
      JSON.stringify(outputFilesMeta),
      primaryRelativePath,
      actor.name,
      stamp,
    )

    const batch: IcbcPayrollBatchRecord = {
      uid: batchUid,
      schoolUid,
      batchTitle: batchTitle.slice(0, 120),
      options: opts,
      sourceFiles: cleanSources,
      totalRows: preview.totalRows,
      totalAmount: preview.totalAmount,
      missingCount: preview.missingPeople.length,
      missing: preview.missingPeople,
      outputFiles: outputFilesMeta,
      outputXlsPath: primaryRelativePath,
      operator: actor.name,
      createdAt: stamp,
    }

    return { batch, preview, downloadFileName, downloadMime, downloadBuffer }
  }

  function listBatches(schoolUid: string, limit = 50): IcbcPayrollBatchRecord[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)))
    const rows = db.prepare<[string, number], {
      uid: string
      school_uid: string
      batch_title: string
      options_json: string
      source_files_json: string
      total_rows: number
      total_amount: string
      missing_count: number
      missing_json: string
      output_files_json: string
      output_xls_path: string
      operator: string
      created_at: string
    }>(`
      SELECT * FROM fin_icbc_payroll_batches
      WHERE school_uid = ?
      ORDER BY created_at DESC, uid DESC
      LIMIT ?
    `).all(schoolUid, safeLimit)

    return rows.map(r => ({
      uid: r.uid,
      schoolUid: r.school_uid,
      batchTitle: r.batch_title,
      options: JSON.parse(r.options_json) as IcbcBatchOptions,
      sourceFiles: JSON.parse(r.source_files_json) as IcbcPayrollBatchRecord['sourceFiles'],
      totalRows: r.total_rows,
      totalAmount: r.total_amount,
      missingCount: r.missing_count,
      missing: JSON.parse(r.missing_json) as MissingPersonItem[],
      outputFiles: JSON.parse(r.output_files_json) as IcbcPayrollBatchRecord['outputFiles'],
      outputXlsPath: r.output_xls_path,
      operator: r.operator,
      createdAt: r.created_at,
    }))
  }

  function readBatchDownload(schoolUid: string, batchUid: string): { fileName: string; mime: string; buffer: Buffer } {
    const row = db.prepare<[string, string], { output_xls_path: string; output_files_json: string }>(
      'SELECT output_xls_path, output_files_json FROM fin_icbc_payroll_batches WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, batchUid)
    if (!row) throw new IcbcPayrollError('not_found', '未找到该代发批次记录')
    if (!attachmentDir || !row.output_xls_path) {
      throw new IcbcPayrollError('not_found', '该批次未保存归档文件（服务器未配置附件目录）')
    }
    const baseRoot = resolve(attachmentDir)
    const targetPath = resolve(baseRoot, row.output_xls_path)
    if (!targetPath.startsWith(baseRoot + sep) || !existsSync(targetPath)) {
      throw new IcbcPayrollError('not_found', '归档文件不存在或已清理')
    }
    const fileName = basename(targetPath)
    const mime = fileName.toLowerCase().endsWith('.zip') ? 'application/zip' : 'application/vnd.ms-excel'
    return { fileName, mime, buffer: readFileSync(targetPath) }
  }

  return {
    getPrintFormsEnabled,
    setPrintFormsEnabled,
    listCards,
    listLogs,
    upsertCard,
    importCards,
    exportCardsXlsx,
    exportInvalidCardsXlsx,
    getSelfCard,
    updateSelfCard,
    inspectWorkloadFile,
    recalcWorkloadFile,
    previewBatch,
    generateBatch,
    listBatches,
    readBatchDownload,
  }
}
