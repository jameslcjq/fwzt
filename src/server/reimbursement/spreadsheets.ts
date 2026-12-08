import ExcelJS from 'exceljs'
import {
  defaultSubjectSummary,
  IMPORT_HEADERS,
  parseInvoiceDate,
} from '../../shared/reimbursement.js'
import { readXlsWorkbook } from '../people/xls-reader.js'

export interface SheetRow {
  rowNumber: number
  values: string[]
  rawValues: unknown[]
}

export interface ParsedSheet {
  name: string
  rows: SheetRow[]
}

function cellToString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return ''
    const shifted = new Date(value.getTime() + 30_000)
    return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, '0')}-${String(shifted.getUTCDate()).padStart(2, '0')}`
  }
  if (typeof value === 'object') {
    const obj = value as { richText?: { text?: string }[]; text?: unknown; result?: unknown }
    if (Array.isArray(obj.richText)) return obj.richText.map(part => part.text ?? '').join('').trim()
    if (obj.text !== undefined) return String(obj.text).trim()
    if (obj.result !== undefined) return cellToString(obj.result)
  }
  return String(value).replace(/\u00a0/g, ' ').trim()
}

function parseCsvLines(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuote = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuote) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"'
        i += 1
      } else if (ch === '"') {
        inQuote = false
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuote = true
    } else if (ch === ',') {
      row.push(field.trim())
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(field.trim())
      field = ''
      if (row.some(cell => cell !== '')) rows.push(row)
      row = []
    } else {
      field += ch
    }
  }
  if (field !== '' || row.length) {
    row.push(field.trim())
    if (row.some(cell => cell !== '')) rows.push(row)
  }
  return rows
}

export async function readSpreadsheetSheets(buffer: Buffer, fileName: string): Promise<ParsedSheet[]> {
  if (!buffer.length) throw new Error('上传的表格文件为空')
  const lower = fileName.toLowerCase()
  const magic = buffer.subarray(0, 8).toString('hex')

  if (magic === 'd0cf11e0a1b11ae1' || lower.endsWith('.xls')) {
    const xlsSheets = readXlsWorkbook(buffer)
    return xlsSheets.map(ws => {
      const rowNums = ws.nonEmptyRows ? ws.nonEmptyRows() : Array.from({ length: ws.rowCount }, (_, i) => i + 1)
      const rows: SheetRow[] = []
      for (const r of rowNums) {
        const values: string[] = []
        const rawValues: unknown[] = []
        let hasText = false
        for (let c = 1; c <= ws.columnCount; c += 1) {
          const info = ws.getCellInfo ? ws.getCellInfo(r, c) : { text: ws.getCellText(r, c), isNumeric: false }
          const text = info.text.trim()
          if (text) hasText = true
          values.push(text)
          rawValues.push(info.rawNumber !== undefined && !text ? info.rawNumber : text)
        }
        if (hasText) rows.push({ rowNumber: r, values, rawValues })
      }
      return { name: ws.name, rows }
    })
  }

  if (lower.endsWith('.xlsx') || magic.startsWith('504b0304')) {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(buffer as unknown as Parameters<typeof wb.xlsx.load>[0])
    return wb.worksheets.map(ws => {
      const rows: SheetRow[] = []
      ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
        const values: string[] = []
        const rawValues: unknown[] = []
        for (let c = 1; c <= row.cellCount; c += 1) {
          const cell = row.getCell(c)
          const raw = cell.value
          const str = cellToString(raw)
          values.push(str)
          rawValues.push(raw instanceof Date ? raw : str)
        }
        if (values.some(v => v !== '')) rows.push({ rowNumber, values, rawValues })
      })
      return { name: ws.name, rows }
    })
  }

  if (lower.endsWith('.csv')) {
    let decoded = buffer.toString('utf8')
    if (decoded.includes('\uFFFD')) {
      try {
        decoded = new TextDecoder('gb18030').decode(buffer)
      } catch {
        // Keep UTF-8 fallback
      }
    }
    decoded = decoded.replace(/^\uFEFF/, '')
    const lines = parseCsvLines(decoded)
    return [{
      name: 'Sheet1',
      rows: lines.map((values, index) => ({ rowNumber: index + 1, values, rawValues: values })),
    }]
  }

  throw new Error('仅支持 .xlsx、.xls 或 .csv 格式的表格文件')
}

function normHeader(value: string): string {
  return value
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .replace(/[＊*：:]/g, '')
    .trim()
    .toLowerCase()
}

function looksScientificNotation(value: string): boolean {
  return /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(value.trim())
}

// ---- Bank accounts spreadsheet import & export ----
export interface BankAccountImportRow {
  payee_name: string
  payee_bank: string
  payee_account: string
}

export async function parseBankAccountSpreadsheet(buffer: Buffer, fileName: string): Promise<{
  rows: BankAccountImportRow[]
  errors: string[]
}> {
  const sheets = await readSpreadsheetSheets(buffer, fileName)
  const sheet = sheets.find(s => s.rows.length >= 2)
  if (!sheet) return { rows: [], errors: ['表格内容为空或缺少数据行'] }

  const headerRow = sheet.rows[0]
  const headers = headerRow.values.map(normHeader)
  const findCol = (aliases: string[]) => headers.findIndex(h => aliases.some(a => h === a || h.startsWith(a)))
  const nameCol = findCol(['收款人', '收款人名称', '收款人姓名', '收款单位', '实际收款人', '户名', '姓名', 'payee_name'])
  const bankCol = findCol(['开户行', '开户银行', '收款人开户行', '实际收款人开户行', '收款银行', '银行', 'payee_bank'])
  const acctCol = findCol(['账号', '银行账号', '收款人账号', '实际收款人账号', '收款账号', '卡号', 'payee_account'])

  if (nameCol < 0 || acctCol < 0) {
    return { rows: [], errors: ['未找到必填表头列：必须包含「收款人」与「账号」（可选「开户行」）'] }
  }

  const errors: string[] = []
  const rows: BankAccountImportRow[] = []
  const seenAccounts = new Map<string, number>()

  for (const row of sheet.rows.slice(1)) {
    const payeeName = (row.values[nameCol] ?? '').trim()
    const payeeBank = bankCol >= 0 ? (row.values[bankCol] ?? '').trim() : ''
    const rawAccount = (row.values[acctCol] ?? '').trim()
    if (!payeeName && !payeeBank && !rawAccount) continue

    if (!payeeName) errors.push(`第 ${row.rowNumber} 行：缺少收款人名称`)
    if (!rawAccount) {
      errors.push(`第 ${row.rowNumber} 行：缺少银行账号`)
      continue
    }
    if (looksScientificNotation(rawAccount)) {
      errors.push(`第 ${row.rowNumber} 行（${payeeName || '未填名称'}）：账号「${rawAccount}」已变成科学计数法丢失精度，请在 Excel 中设为文本格式重新填写完整卡号`)
      continue
    }
    const cleanAccount = rawAccount.replace(/[\s-]+/g, '')
    if (!/^[0-9A-Za-z]{5,40}$/.test(cleanAccount)) {
      errors.push(`第 ${row.rowNumber} 行（${payeeName || '未填名称'}）：账号「${rawAccount}」格式不正确`)
      continue
    }
    const prevRow = seenAccounts.get(cleanAccount)
    if (prevRow !== undefined) {
      errors.push(`第 ${row.rowNumber} 行：账号「${cleanAccount}」与表内第 ${prevRow} 行重复`)
      continue
    }
    seenAccounts.set(cleanAccount, row.rowNumber)
    if (payeeName) {
      rows.push({ payee_name: payeeName, payee_bank: payeeBank, payee_account: cleanAccount })
    }
  }

  if (!errors.length && !rows.length) {
    errors.push('表格中没有有效的银行账号记录')
  }
  return { rows, errors }
}

export async function exportBankAccountsXlsx(items: ReadonlyArray<BankAccountImportRow>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('银行账号')
  ws.columns = [
    { header: '收款人', key: 'payee_name', width: 28 },
    { header: '开户行', key: 'payee_bank', width: 36 },
    { header: '账号', key: 'payee_account', width: 28 },
  ]
  for (const item of items) {
    ws.addRow({ payee_name: item.payee_name, payee_bank: item.payee_bank, payee_account: item.payee_account })
  }
  styleHeaderRow(ws.getRow(1))
  ws.getColumn('payee_account').numFmt = '@'
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  styleDataRange(ws, 1, Math.max(1, items.length + 1), 3)
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}

// ---- Account subjects spreadsheet import & export ----
export interface SubjectImportRow {
  name: string
  dept_eco_class: string
  default_summary: string
  sort_order: number
  is_common: number
}

export async function parseSubjectSpreadsheet(buffer: Buffer, fileName: string): Promise<{
  rows: SubjectImportRow[]
  errors: string[]
}> {
  const sheets = await readSpreadsheetSheets(buffer, fileName)
  const sheet = sheets.find(s => s.rows.length >= 2)
  if (!sheet) return { rows: [], errors: ['表格内容为空或缺少数据行'] }

  const headers = sheet.rows[0].values.map(normHeader)
  const findCol = (aliases: string[]) => headers.findIndex(h => aliases.some(a => h === a || h.startsWith(a)))
  const nameCol = findCol(['科目名称', '记账科目', '报账科目', '名称', 'name'])
  const codeCol = findCol(['部门经济分类编码', '部门经济分类', '经济分类编码', '经济科目代码', 'dept_eco_class'])
  const sumCol = findCol(['默认摘要', '摘要', 'default_summary'])
  const orderCol = findCol(['排序号', '序号', 'sort_order'])
  const commonCol = findCol(['常用', '常用科目', 'is_common'])

  if (nameCol < 0) {
    return { rows: [], errors: ['未找到必填表头列：必须包含「科目名称」'] }
  }

  const errors: string[] = []
  const rows: SubjectImportRow[] = []
  const seenNames = new Map<string, number>()

  sheet.rows.slice(1).forEach((row, idx) => {
    const name = (row.values[nameCol] ?? '').trim()
    const code = codeCol >= 0 ? (row.values[codeCol] ?? '').trim() : ''
    const summary = sumCol >= 0 ? (row.values[sumCol] ?? '').trim() : ''
    const rawOrder = orderCol >= 0 ? (row.values[orderCol] ?? '').trim() : ''
    const rawCommon = commonCol >= 0 ? (row.values[commonCol] ?? '').trim() : ''
    if (!name && !code && !summary) return

    if (!name) {
      errors.push(`第 ${row.rowNumber} 行：缺少科目名称`)
      return
    }
    const prev = seenNames.get(name)
    if (prev !== undefined) {
      errors.push(`第 ${row.rowNumber} 行：科目名称「${name}」与表内第 ${prev} 行重复`)
      return
    }
    seenNames.set(name, row.rowNumber)
    const parsedOrder = rawOrder ? Number(rawOrder) : idx + 1
    if (!Number.isInteger(parsedOrder) || parsedOrder < 1) {
      errors.push(`第 ${row.rowNumber} 行（${name}）：排序号「${rawOrder}」必须是正整数`)
      return
    }
    const isCommon = /^(1|是|true|y|yes|✓)$/i.test(rawCommon) ? 1 : 0
    rows.push({
      name,
      dept_eco_class: code,
      default_summary: summary || defaultSubjectSummary(name),
      sort_order: parsedOrder,
      is_common: isCommon,
    })
  })

  if (!errors.length && !rows.length) {
    errors.push('表格中没有有效的记账科目记录')
  }
  return { rows, errors }
}

export async function exportSubjectsXlsx(items: ReadonlyArray<SubjectImportRow>): Promise<Buffer> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('记账科目')
  ws.columns = [
    { header: '序号', key: 'sort_order', width: 10 },
    { header: '科目名称', key: 'name', width: 24 },
    { header: '常用', key: 'common_text', width: 10 },
    { header: '部门经济分类编码', key: 'dept_eco_class', width: 20 },
    { header: '默认摘要', key: 'default_summary', width: 28 },
  ]
  for (const item of items) {
    ws.addRow({
      sort_order: item.sort_order,
      name: item.name,
      common_text: item.is_common ? '是' : '否',
      dept_eco_class: item.dept_eco_class,
      default_summary: item.default_summary,
    })
  }
  styleHeaderRow(ws.getRow(1))
  ws.views = [{ state: 'frozen', ySplit: 1 }]
  styleDataRange(ws, 1, Math.max(1, items.length + 1), 5)
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}

// ---- Invoice workbook registration import ----
type InvoiceWorkbookField =
  | 'payee_name'
  | 'reimbursement_subject'
  | 'pay_amount'
  | 'invoice_date'
  | 'invoice_no'
  | 'summary'
  | 'payee_account'
  | 'payee_bank'
  | 'remark'
  | 'notes'
  | 'dept_eco_class'

const INVOICE_HEADER_ALIASES: Record<InvoiceWorkbookField, string[]> = {
  payee_name: ['收款人姓名', '收款人名称', '实际收款人', '收款人', '收款单位'],
  invoice_date: ['开票日期', '发票日期', '开票时间', '发票时间'],
  reimbursement_subject: ['记账科目', '报账科目', '报销科目', '支出科目'],
  pay_amount: ['支付金额', '报销金额', '付款金额', '金额'],
  invoice_no: ['发票号码', '发票号'],
  summary: ['摘要', '用途', '事由'],
  payee_account: ['账号', '收款人账号', '实际收款人账号', '收款账号', '银行账号'],
  payee_bank: ['开户银行', '开户行', '收款人开户行', '实际收款人开户行', '收款银行'],
  remark: ['发票内容备注', '发票内容', '发票备注'],
  notes: ['备注', '人工备注'],
  dept_eco_class: ['部门经济分类编码', '部门经济分类', '部门经济分类科目'],
}

export interface InvoiceWorkbookRow {
  rowNumber: number
  payee_name: string
  invoice_date: string
  reimbursement_subject: string
  pay_amount: number
  invoice_no?: string
  summary?: string
  payee_account?: string
  payee_bank?: string
  remark?: string
  notes?: string
  dept_eco_class?: string
}

export async function parseInvoiceRegistrationSpreadsheet(
  buffer: Buffer,
  fileName: string,
  today: Date = new Date(),
): Promise<{
  sheetName: string
  rows: InvoiceWorkbookRow[]
  errors: string[]
}> {
  const sheets = await readSpreadsheetSheets(buffer, fileName)
  const ordered = [
    ...sheets.filter(s => s.name.replace(/\s+/g, '') === '发票登记'),
    ...sheets.filter(s => s.name.replace(/\s+/g, '') !== '发票登记'),
  ]

  let matchedSheet: ParsedSheet | undefined
  let headerRowIndex = -1
  let headerMap: Partial<Record<InvoiceWorkbookField, number>> = {}

  for (const sheet of ordered) {
    for (let i = 0; i < Math.min(20, sheet.rows.length); i += 1) {
      const map: Partial<Record<InvoiceWorkbookField, number>> = {}
      sheet.rows[i].values.forEach((cell, colIdx) => {
        const h = normHeader(cell)
        if (!h) return
        for (const [field, aliases] of Object.entries(INVOICE_HEADER_ALIASES) as Array<[InvoiceWorkbookField, string[]]>) {
          if (map[field] === undefined && aliases.some(a => h === a.toLowerCase() || h.startsWith(a.toLowerCase()))) {
            map[field] = colIdx
            break
          }
        }
      })
      if (map.payee_name !== undefined && map.reimbursement_subject !== undefined && map.pay_amount !== undefined) {
        matchedSheet = sheet
        headerRowIndex = i
        headerMap = map
        break
      }
    }
    if (matchedSheet) break
  }

  if (!matchedSheet || headerRowIndex < 0) {
    return {
      sheetName: '',
      rows: [],
      errors: ['未识别到发票登记表头（必须包含「收款人」「记账科目」「金额」「开票日期」四列）'],
    }
  }

  if (headerMap.invoice_date === undefined) {
    return {
      sheetName: matchedSheet.name,
      rows: [],
      errors: [`工作表「${matchedSheet.name}」缺少「开票日期」列（查重必填），请补上开票日期列后重新导入`],
    }
  }

  const errors: string[] = []
  const rows: InvoiceWorkbookRow[] = []
  const seenInvoiceNos = new Map<string, number>()

  for (const row of matchedSheet.rows.slice(headerRowIndex + 1)) {
    const get = (f: InvoiceWorkbookField) => (headerMap[f] !== undefined ? (row.values[headerMap[f]!] ?? '').trim() : '')
    const payeeName = get('payee_name')
    const subject = get('reimbursement_subject')
    const rawAmount = get('pay_amount')
    const rawDate = headerMap.invoice_date !== undefined ? row.rawValues[headerMap.invoice_date] : ''
    const displayDate = get('invoice_date')
    const invoiceNo = get('invoice_no')
    const payeeAccount = get('payee_account')

    if (!payeeName && !subject && !rawAmount && !displayDate && !invoiceNo) continue
    if (/^(合计|总计|小计)$/.test(payeeName.replace(/\s+/g, ''))) continue

    if (!payeeName) errors.push(`第 ${row.rowNumber} 行：缺少收款人`)
    if (!subject) errors.push(`第 ${row.rowNumber} 行：缺少记账科目`)

    const cleanedAmt = rawAmount.replace(/[￥¥,\s，]/g, '')
    const parsedAmt = cleanedAmt ? Number(cleanedAmt) : NaN
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      errors.push(`第 ${row.rowNumber} 行（${payeeName || '未填收款人'}）：金额「${rawAmount || '空'}」必须是大于 0 的有效数字`)
    }

    const dateRes = parseInvoiceDate(rawDate !== '' && rawDate !== undefined ? rawDate : displayDate, today)
    if (!dateRes.ok) {
      errors.push(`第 ${row.rowNumber} 行（${payeeName || '未填收款人'}）：${dateRes.message}`)
    }

    if (payeeAccount && looksScientificNotation(payeeAccount)) {
      errors.push(`第 ${row.rowNumber} 行（${payeeName}）：银行账号「${payeeAccount}」是科学计数法，已丢失精度`)
    }

    if (invoiceNo) {
      if (looksScientificNotation(invoiceNo)) {
        errors.push(`第 ${row.rowNumber} 行（${payeeName}）：发票号码「${invoiceNo}」是科学计数法，已丢失精度`)
      } else {
        const prev = seenInvoiceNos.get(invoiceNo)
        if (prev !== undefined) {
          errors.push(`第 ${row.rowNumber} 行：发票号码「${invoiceNo}」与表内第 ${prev} 行重复`)
        } else {
          seenInvoiceNos.set(invoiceNo, row.rowNumber)
        }
      }
    }

    if (payeeName && subject && Number.isFinite(parsedAmt) && parsedAmt > 0 && dateRes.ok) {
      rows.push({
        rowNumber: row.rowNumber,
        payee_name: payeeName,
        invoice_date: dateRes.value,
        reimbursement_subject: subject,
        pay_amount: Math.round(parsedAmt * 100) / 100,
        invoice_no: invoiceNo || undefined,
        summary: get('summary') || undefined,
        payee_account: payeeAccount ? payeeAccount.replace(/[\s-]+/g, '') : undefined,
        payee_bank: get('payee_bank') || undefined,
        remark: get('remark') || undefined,
        notes: get('notes') || undefined,
        dept_eco_class: get('dept_eco_class') || undefined,
      })
    }
  }

  if (!errors.length && !rows.length) {
    errors.push(`工作表「${matchedSheet.name}」没有可导入的发票数据行`)
  }
  return { sheetName: matchedSheet.name, rows, errors }
}

// ---- 13-column fiscal direct payment import workbook export ----
export async function validateFiscalImportTemplate(buffer: Buffer, fileName: string): Promise<{ sheetName: string; matchedHeaders: number }> {
  if (!fileName.toLowerCase().endsWith('.xlsx')) {
    throw new Error('请上传 .xlsx 格式的官方空白导入模板（如财政系统导出的是老 .xls 格式，请先用 Excel/WPS 另存为 .xlsx）')
  }
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(buffer as never)
  const sheet = wb.worksheets[0]
  if (!sheet) throw new Error('模板文件中没有工作表')
  const headerRow = sheet.getRow(1)
  const found = new Set<string>()
  headerRow.eachCell({ includeEmpty: false }, cell => {
    const text = cellToString(cell.value).trim()
    if (text) found.add(text)
  })
  const required = ['*单位代码', '*单位名称', '*金额', '*收款账户名称', '*收款账户账号']
  const missing = required.filter(h => !found.has(h))
  if (missing.length) {
    throw new Error(`模板第 1 行表头缺少必需列：${missing.join('、')}`)
  }
  const matchedHeaders = IMPORT_HEADERS.filter(h => found.has(h)).length
  return { sheetName: sheet.name, matchedHeaders }
}

export async function buildFiscalImportXlsx(
  importRows: ReadonlyArray<Record<string, unknown>>,
  templateBuffer?: Buffer | null,
): Promise<Buffer> {
  if (templateBuffer && templateBuffer.length > 0) {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(templateBuffer as never)
    const sheet = wb.worksheets[0]
    if (sheet) {
      const headerRow = sheet.getRow(1)
      const colByHeader = new Map<string, number>()
      headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        const text = cellToString(cell.value).trim()
        if (text && !colByHeader.has(text)) colByHeader.set(text, colNumber)
      })
      if (colByHeader.size > 0) {
        // Official fiscal templates often declare whole-column dataValidations like M2:M1048576, which ExcelJS expands
        // into 1,048,575 individual entries and hangs on writeBuffer(). Compact them to the actual filled row range.
        const sheetWithDv = sheet as ExcelJS.Worksheet & { dataValidations?: { model?: Record<string, unknown> } }
        const dvModel = sheetWithDv.dataValidations?.model
        if (dvModel && Object.keys(dvModel).length > 2000) {
          const sampleByCol = new Map<string, unknown>()
          for (const [addr, rule] of Object.entries(dvModel)) {
            const colLetters = /^([A-Z]+)\d+$/i.exec(addr)?.[1]
            if (colLetters && !sampleByCol.has(colLetters)) {
              sampleByCol.set(colLetters, rule)
            }
          }
          const compacted: Record<string, unknown> = {}
          const maxDvRow = Math.max(50, importRows.length + 10)
          for (const [colLetters, rule] of sampleByCol.entries()) {
            for (let r = 2; r <= maxDvRow; r += 1) {
              compacted[`${colLetters}${r}`] = rule
            }
          }
          if (sheetWithDv.dataValidations) sheetWithDv.dataValidations.model = compacted
        }
        // Capture Row 2 styles (if template had a sample/blank styled row) before clearing existing data rows
        const templateStyles = new Map<number, Partial<ExcelJS.Style>>()
        if (sheet.rowCount >= 2) {
          const sampleRow = sheet.getRow(2)
          for (const colIdx of colByHeader.values()) {
            const cell = sampleRow.getCell(colIdx)
            if (cell.style && Object.keys(cell.style).length > 0) {
              templateStyles.set(colIdx, JSON.parse(JSON.stringify(cell.style)) as Partial<ExcelJS.Style>)
            }
          }
          // Remove all rows below header row so sample rows like ",,,,,,,,,,,,是" never linger
          for (let r = sheet.rowCount; r >= 2; r -= 1) {
            sheet.spliceRows(r, 1)
          }
        }
        const textHeaders = new Set(['*单位代码', '*部门经济科目代码', '*收款账户账号'])
        importRows.forEach((rowData, idx) => {
          const targetRow = sheet.getRow(2 + idx)
          for (const [header, colIdx] of colByHeader.entries()) {
            const raw = rowData[header]
            const cell = targetRow.getCell(colIdx)
            const baseStyle = templateStyles.get(colIdx)
            if (baseStyle) cell.style = JSON.parse(JSON.stringify(baseStyle)) as Partial<ExcelJS.Style>
            if (header === '*金额') {
              const num = typeof raw === 'number' ? raw : Number(raw ?? 0)
              cell.value = Number.isFinite(num) ? Math.round(num * 100) / 100 : 0
              if (!cell.numFmt) cell.numFmt = '#,##0.00'
            } else if (textHeaders.has(header)) {
              cell.value = raw === null || raw === undefined ? '' : String(raw)
              cell.numFmt = '@'
            } else {
              cell.value = raw === null || raw === undefined ? '' : String(raw)
            }
          }
          targetRow.commit()
        })
        const buf = await wb.xlsx.writeBuffer()
        return Buffer.from(buf)
      }
    }
  }

  const wb = new ExcelJS.Workbook()
  wb.creator = '服务中台'
  wb.created = new Date()
  wb.modified = new Date()
  const sheet = wb.addWorksheet('导入用')
  sheet.columns = IMPORT_HEADERS.map(header => ({
    header,
    key: header,
    width: Math.max(14, header.length + 4),
  }))
  for (const row of importRows) sheet.addRow(row)
  styleHeaderRow(sheet.getRow(1))
  sheet.getColumn('*金额').numFmt = '#,##0.00'
  sheet.getColumn('*收款账户账号').numFmt = '@'
  sheet.getColumn('*单位代码').numFmt = '@'
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
  styleDataRange(sheet, 1, Math.max(1, importRows.length + 1), IMPORT_HEADERS.length)
  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf)
}

function styleHeaderRow(row: ExcelJS.Row): void {
  row.font = { bold: true }
  row.alignment = { vertical: 'middle', horizontal: 'center' }
  row.eachCell(cell => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF2FF' } }
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    }
  })
}

function styleDataRange(sheet: ExcelJS.Worksheet, startRow: number, endRow: number, endCol: number): void {
  for (let r = startRow; r <= endRow; r += 1) {
    for (let c = 1; c <= endCol; c += 1) {
      const cell = sheet.getCell(r, c)
      cell.border = {
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' },
      }
      cell.alignment = { vertical: 'middle', wrapText: true }
    }
  }
}
