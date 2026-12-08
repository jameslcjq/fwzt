import { createHash, randomUUID } from 'node:crypto'
import ExcelJS from 'exceljs'
import type { Request } from 'express'
import type { PlatformDatabase } from '../database.js'

export interface PayeeRow {
  payee_name: string
  payee_bank: string
  payee_account: string
}

function cellString(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    const obj = value as { richText?: { text?: string }[]; text?: unknown; result?: unknown }
    if (Array.isArray(obj.richText)) return obj.richText.map(part => part.text ?? '').join('').trim()
    if (obj.text !== undefined) return String(obj.text).trim()
    if (obj.result !== undefined) return cellString(obj.result)
  }
  return String(value).trim()
}

function parseCsvLines(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuote = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuote) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++ }
      else if (ch === '"') inQuote = false
      else field += ch
    } else if (ch === '"') {
      inQuote = true
    } else if (ch === ',') {
      row.push(field.trim())
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++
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

export async function readMultipartSingleFile(request: Request, maxBytes = 5 * 1024 * 1024): Promise<{ name: string; data: Buffer }> {
  const contentType = request.get('content-type') ?? ''
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType)
  if (!boundaryMatch) throw Object.assign(new Error('请通过文件上传表单提交表格'), { statusCode: 400 })
  const boundary = boundaryMatch[1] || boundaryMatch[2]
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw Object.assign(new Error('上传文件超过 5MB 限制'), { statusCode: 413 })
    chunks.push(buf)
  }
  const body = Buffer.concat(chunks)
  const sep = Buffer.from('--' + boundary)
  const headerEndMarker = Buffer.from('\r\n\r\n')
  let pos = body.indexOf(sep)
  while (pos !== -1) {
    const partStart = pos + sep.length
    if (body.subarray(partStart, partStart + 2).equals(Buffer.from('--'))) break
    const nextPos = body.indexOf(sep, partStart)
    if (nextPos === -1) break
    const rawPart = body.subarray(partStart + 2, nextPos - 2)
    const headerEnd = rawPart.indexOf(headerEndMarker)
    if (headerEnd !== -1) {
      const headers = rawPart.subarray(0, headerEnd).toString('utf8')
      const fileMatch = /filename="([^"]+)"/i.exec(headers)
      if (fileMatch) {
        return { name: fileMatch[1], data: rawPart.subarray(headerEnd + 4) }
      }
    }
    pos = nextPos
  }
  throw Object.assign(new Error('未找到上传的表格文件'), { statusCode: 400 })
}

export async function parsePayeeImportFile(file: { name: string; data: Buffer }): Promise<PayeeRow[]> {
  if (!file.data.length) throw Object.assign(new Error('请选择要导入的 Excel（.xlsx）或 CSV 文件'), { statusCode: 400 })
  const lowerName = file.name.toLowerCase()
  let matrix: { rowNumber: number; values: string[] }[] = []
  if (lowerName.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(file.data as unknown as Parameters<typeof wb.xlsx.load>[0])
    const ws = wb.worksheets[0]
    if (!ws) throw Object.assign(new Error('Excel 文件中没有工作表'), { statusCode: 400 })
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const values: string[] = []
      for (let c = 1; c <= row.cellCount; c++) values.push(cellString(row.getCell(c).value))
      if (values.some(v => v !== '')) matrix.push({ rowNumber, values })
    })
  } else if (lowerName.endsWith('.csv')) {
    let decoded = file.data.toString('utf8')
    if (decoded.includes('\uFFFD')) {
      try { decoded = new TextDecoder('gb18030').decode(file.data) } catch { /* keep utf8 */ }
    }
    decoded = decoded.replace(/^\uFEFF/, '')
    matrix = parseCsvLines(decoded).map((values, index) => ({ rowNumber: index + 1, values }))
  } else {
    throw Object.assign(new Error('仅支持 .xlsx 或 .csv 格式的收款账户表格'), { statusCode: 400 })
  }
  if (matrix.length < 2) throw Object.assign(new Error('表格内容为空或缺少数据行'), { statusCode: 400 })
  const header = matrix[0].values.map(h => h.replace(/\s+/g, ''))
  const findCol = (names: string[]) => header.findIndex(h => names.some(n => h === n || h.toLowerCase() === n.toLowerCase()))
  const nameCol = findCol(['收款人', '收款人名称', '收款单位', '实际收款人', '户名', '姓名', 'payee_name'])
  const bankCol = findCol(['开户行', '收款人开户行', '实际收款人开户行', '开户银行', '银行', 'payee_bank'])
  const acctCol = findCol(['账号', '收款人账号', '实际收款人账号', '银行账号', '银行卡号', '卡号', 'payee_account'])
  if (nameCol < 0 || acctCol < 0) {
    throw Object.assign(new Error('未识别到“收款人”和“账号”列，请检查表头（支持：收款人、开户行、账号）'), { statusCode: 400 })
  }
  const errors: string[] = []
  const rows: PayeeRow[] = []
  for (const item of matrix.slice(1)) {
    const payee_name = (item.values[nameCol] ?? '').trim()
    const payee_bank = bankCol >= 0 ? (item.values[bankCol] ?? '').trim() : ''
    const payee_account = (item.values[acctCol] ?? '').trim().replace(/\s+/g, '')
    if (!payee_name && !payee_bank && !payee_account) continue
    if (!payee_name) { errors.push(`第 ${item.rowNumber} 行：缺少收款人`); continue }
    if (!payee_account) { errors.push(`第 ${item.rowNumber} 行（${payee_name}）：缺少账号`); continue }
    if (/[eE][+-]?\d+/.test(payee_account)) {
      errors.push(`第 ${item.rowNumber} 行（${payee_name}）：账号为科学计数法（${payee_account}），请将账号列改为文本格式后重导`)
      continue
    }
    rows.push({ payee_name, payee_bank, payee_account })
  }
  if (errors.length) {
    throw Object.assign(
      new Error(`导入校验未通过（共 ${errors.length} 处错误，整表未导入）：\n` + errors.slice(0, 20).join('\n') + (errors.length > 20 ? `\n…等共 ${errors.length} 条` : '')),
      { statusCode: 400 },
    )
  }
  if (!rows.length) throw Object.assign(new Error('没有可导入的有效收款账户记录'), { statusCode: 400 })
  return rows
}

export function importPayeesIntoDirectory(db: PlatformDatabase, tenantId: string, rows: PayeeRow[]) {
  const now = new Date().toISOString()
  return db.transaction(() => {
    let added = 0
    for (const row of rows) {
      const stopped = db.prepare<[string, string], { source_uid: string }>(
        "SELECT source_uid FROM fpgl_payee_directory WHERE tenant_id = ? AND payee_account = ? AND state != 'active' AND merged_into IS NULL",
      ).get(tenantId, row.payee_account)
      if (stopped) continue
      const exact = db.prepare<[string, string, string, string], { source_uid: string }>(
        'SELECT source_uid FROM fpgl_payee_directory WHERE tenant_id = ? AND payee_name = ? AND payee_bank = ? AND payee_account = ?',
      ).get(tenantId, row.payee_name, row.payee_bank, row.payee_account)
      if (exact) continue
      const uid = 'payee:' + createHash('sha256').update(JSON.stringify([tenantId, row.payee_name, row.payee_bank, row.payee_account])).digest('hex')
      const res = db.prepare(
        'INSERT OR IGNORE INTO fpgl_payee_directory (tenant_id, source_uid, payee_name, payee_bank, payee_account, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(tenantId, uid, row.payee_name, row.payee_bank, row.payee_account, now)
      if (res.changes > 0) {
        const stored = db.prepare('SELECT * FROM fpgl_payee_directory WHERE tenant_id = ? AND source_uid = ?').get(tenantId, uid)
        if (stored) {
          db.prepare(
            'INSERT OR IGNORE INTO fpgl_payee_versions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          ).run(randomUUID(), tenantId, uid, 1, null, null, 'create', 'import', '批量导入收款账户', null, JSON.stringify(stored), now)
        }
        added += 1
      }
    }
    return { total: rows.length, added, skipped: Math.max(0, rows.length - added) }
  }).immediate()
}
