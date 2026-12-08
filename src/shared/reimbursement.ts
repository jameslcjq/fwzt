// Shared business rules and data contracts for the school reimbursement workbench (ported from E:\工资报账).

export const DEFAULT_REIMBURSEMENT_SUBJECTS: ReadonlyArray<readonly [name: string, deptEcoClass: string]> = [
  ['办公费', '30201'],
  ['印刷费', '30202'],
  ['手续费', '30204'],
  ['水费', '30205'],
  ['电费', '30206'],
  ['邮电费', '30207'],
  ['取暖费', '30208'],
  ['物业管理费', '30209'],
  ['差旅费', '30211'],
  ['因公出国（境）费用', '30212'],
  ['维修（护）费', '30213'],
  ['租赁费', '30214'],
  ['会议费', '30215'],
  ['培训费', '30216'],
  ['公务接待费', '30217'],
  ['专用材料费', '30218'],
  ['被装购置费', '30224'],
  ['专用燃料费', '30225'],
  ['劳务费', '30226'],
  ['委托业务费', '30227'],
  ['工会经费', '30228'],
  ['福利费', '30229'],
  ['公务用车运行维护费', '30231'],
  ['其他交通费用', '30239'],
  ['税金及附加费用', '30240'],
  ['其他商品和服务支出', '30299'],
  ['办公设备购置', '31002'],
  ['班主任费', '30107'],
  ['绩效工资', '30107'],
] as const

export const TRAVEL_REIMBURSEMENT_SUBJECTS = ['差旅费', '培训费'] as const
export type TravelReimbursementSubject = (typeof TRAVEL_REIMBURSEMENT_SUBJECTS)[number]
export const TRAVEL_SUBJECT_ERROR = '差旅报账科目只能选择「差旅费」或「培训费」'

export function isTravelReimbursementSubject(subject: unknown): subject is TravelReimbursementSubject {
  const s = String(subject ?? '').trim()
  return (TRAVEL_REIMBURSEMENT_SUBJECTS as readonly string[]).includes(s)
}

export const IMPORT_HEADERS = [
  '*单位代码',
  '*单位名称',
  '*部门经济科目代码',
  '*部门经济科目名称',
  '摘要',
  '*金额',
  '*收款账户名称',
  '*收款账户开户行',
  '*收款账户账号',
  '经办人',
  '审核人',
  '支付业务类型',
  '确认不是政府采购项目支付',
] as const

export function defaultSubjectSummary(name: unknown): string {
  const trimmed = String(name ?? '').trim()
  return trimmed ? `支付${trimmed}` : ''
}

export function displayActualPayee(row?: {
  payee_type?: string | null
  payee_name?: string | null
  reimburser_name?: string | null
  seller_name?: string | null
} | null): string {
  if (!row) return ''
  const payee = String(row.payee_name ?? '').trim()
  const seller = String(row.seller_name ?? '').trim()
  const reimburser = String(row.reimburser_name ?? '').trim()
  return row.payee_type === 'advance' ? (reimburser || payee || seller) : (payee || seller)
}

export function splitTravelPayee(applicantName: unknown): { payeeName: string; companions: string[] } {
  const names = String(applicantName ?? '')
    .split(/[\s,，、;；]+/)
    .map(name => name.trim())
    .filter(Boolean)
  return { payeeName: names[0] || '', companions: names.slice(1) }
}

// ---- Integrated import subject mapping (办公设备购置 -> 办公费 / 30201) ----
export interface IntegratedSubjectMappingResult {
  subject: string
  deptEcoClass: string
  mapped: boolean
  originalSubject: string
}

const INTEGRATED_SUBJECT_MAP: Record<string, { subject: string; fallbackDeptEcoClass: string }> = {
  办公设备购置: { subject: '办公费', fallbackDeptEcoClass: '30201' },
}

export function mapSubjectForIntegratedImport(
  subject: string,
  deptEcoClass: string,
  lookupDeptEcoClass: (subjectName: string) => string,
): IntegratedSubjectMappingResult {
  const realSubject = String(subject || '').trim()
  const rule = INTEGRATED_SUBJECT_MAP[realSubject]
  if (!rule) {
    return { subject: realSubject, deptEcoClass, mapped: false, originalSubject: realSubject }
  }
  const mappedCode = String(lookupDeptEcoClass(rule.subject) || '').trim() || rule.fallbackDeptEcoClass
  return { subject: rule.subject, deptEcoClass: mappedCode, mapped: true, originalSubject: realSubject }
}

export function buildIntegratedMappingNotes(
  results: IntegratedSubjectMappingResult[],
  amounts: number[] = [],
): string[] {
  const stats = new Map<string, { count: number; total: number }>()
  results.forEach((result, index) => {
    if (!result.mapped) return
    const key = `${result.originalSubject}→${result.subject}`
    const current = stats.get(key) || { count: 0, total: 0 }
    current.count += 1
    current.total += Number(amounts[index]) || 0
    stats.set(key, current)
  })
  return Array.from(stats.entries()).map(([key, stat]) => {
    const [from, to] = key.split('→')
    const totalText = stat.total
      ? `共 ${stat.total.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 元`
      : ''
    const tail = from === '办公设备购置'
      ? '请在一体化完成报销后补做固定资产入账凭证，账务检查将按年累计核验'
      : '作为核验依据'
    return `本批含 ${stat.count} 笔${from}${totalText}，导入表已按规则映射为${to}；发票登记仍保留${from}，${tail}`
  })
}

// ---- Installments & progress ----
export interface InvoiceInstallment {
  batchNo: string
  date: string
  cents: number
  cancelled?: boolean
  snapshot: {
    invoiceNo: string
    payeeName: string
    payeeBank: string
    payeeAccount: string
    reimbursementSubject: string
    summary: string
    deptEcoClass: string
    remark: string
  }
}

export function moneyCents(value: unknown): number {
  const amount = Number(value)
  const cents = Math.round(amount * 100)
  if (value === '' || value == null || !Number.isSafeInteger(cents) || Math.abs(amount * 100 - cents) > 0.00001) {
    throw new Error('金额必须是最多两位小数的有效数字')
  }
  return cents
}

export function invoiceInstallments(row: { reimbursement_entries?: string | null }): InvoiceInstallment[] {
  const entries: unknown = JSON.parse(row.reimbursement_entries || '[]')
  if (!Array.isArray(entries)) throw new Error('分批报账明细损坏，请恢复数据后重试')
  const batches = new Set<string>()
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof (entry as InvoiceInstallment).batchNo !== 'string' ||
      batches.has((entry as InvoiceInstallment).batchNo) ||
      !Number.isSafeInteger((entry as InvoiceInstallment).cents) ||
      (entry as InvoiceInstallment).cents < 0 ||
      !(entry as InvoiceInstallment).snapshot
    ) {
      throw new Error('分批报账明细无效，请恢复数据后重试')
    }
    batches.add((entry as InvoiceInstallment).batchNo)
  }
  return entries as InvoiceInstallment[]
}

export function invoiceProgress(row: {
  uid?: string
  seq_no?: number
  pay_amount?: number | null
  total_amount?: number | null
  reimbursement_entries?: string | null
}) {
  const entries = invoiceInstallments(row)
  const total = moneyCents(row.pay_amount ?? row.total_amount ?? 0)
  const used = entries.filter(entry => !entry.cancelled).reduce((sum, entry) => sum + entry.cents, 0)
  if (!Number.isSafeInteger(used) || used > total) {
    throw new Error(`发票 #${row.seq_no ?? row.uid ?? ''} 累计报账超过支付总额`)
  }
  return { entries, total, used, remaining: total - used }
}

export function withInvoiceProgress<T extends {
  pay_amount?: number | null
  total_amount?: number | null
  reimbursement_entries?: string | null
}>(row: T): T & { reimbursed_amount: number; remaining_amount: number } {
  const total = Number(row.pay_amount ?? row.total_amount ?? 0)
  let used = 0
  try {
    used = invoiceInstallments(row).filter(entry => !entry.cancelled).reduce((sum, entry) => sum + entry.cents, 0)
  } catch {
    used = 0
  }
  return {
    ...row,
    reimbursed_amount: used / 100,
    remaining_amount: Number.isFinite(total) ? Math.max(0, Math.round(total * 100) - used) / 100 : 0,
  }
}

export function selectInstallmentAmount(
  row: {
    uid?: string
    seq_no?: number
    pay_amount?: number | null
    total_amount?: number | null
    reimbursement_entries?: string | null
  },
  amount?: number,
): number {
  const { remaining } = invoiceProgress(row)
  const cents = amount === undefined ? remaining : moneyCents(amount)
  if (cents <= 0 || cents > remaining) {
    throw new Error(`发票 #${row.seq_no ?? row.uid ?? ''} 本次报账须大于零且不超过剩余 ${(remaining / 100).toFixed(2)} 元`)
  }
  return cents / 100
}

// ---- Invoice date normalization ----
export type InvoiceDateRejection = 'empty' | 'unrecognized' | 'invalid-calendar' | 'too-old' | 'future'

export type InvoiceDateParseResult =
  | { ok: true; value: string }
  | { ok: false; reason: InvoiceDateRejection; message: string }

const EARLIEST_YEAR = 2000

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function fromExcelSerial(serial: number): { year: number; month: number; day: number } | undefined {
  if (!Number.isFinite(serial) || serial <= 0 || serial > 2958465) return undefined
  const date = new Date(Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000)
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

function pickDateParts(value: unknown): { year: number; month: number; day: number } | undefined {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const shifted = new Date(value.getTime() + 30_000)
    return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() }
  }
  if (typeof value === 'number') {
    if (value >= 19000101 && value <= 99991231) {
      const text = String(Math.trunc(value))
      return { year: Number(text.slice(0, 4)), month: Number(text.slice(4, 6)), day: Number(text.slice(6, 8)) }
    }
    return fromExcelSerial(value)
  }
  const raw = String(value ?? '').trim().replace(/(?:\s+|T)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?$/, '').trim()
  if (!raw) return undefined
  if (/^\d{8}$/.test(raw)) {
    return { year: Number(raw.slice(0, 4)), month: Number(raw.slice(4, 6)), day: Number(raw.slice(6, 8)) }
  }
  const separated = raw.match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/)
  if (separated) {
    return { year: Number(separated[1]), month: Number(separated[2]), day: Number(separated[3]) }
  }
  const digitsOnly = raw.replace(/\D/g, '')
  if (/^\d{1,5}$/.test(digitsOnly) && digitsOnly === raw) {
    return fromExcelSerial(Number(raw))
  }
  return undefined
}

function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const d = new Date(year, month - 1, day)
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day
}

export function parseInvoiceDate(value: unknown, today: Date = new Date()): InvoiceDateParseResult {
  if (value === null || value === undefined || String(value).trim() === '') {
    return { ok: false, reason: 'empty', message: '请填写开票日期（如 2026-09-15 或 20260915）' }
  }
  const parts = pickDateParts(value)
  if (!parts) {
    return { ok: false, reason: 'unrecognized', message: '开票日期格式无法识别，请填 YYYY-MM-DD 或 8 位数字（如 20260915）' }
  }
  if (!isRealDate(parts.year, parts.month, parts.day)) {
    return { ok: false, reason: 'invalid-calendar', message: `开票日期 ${String(value).trim()} 不是一个真实存在的日期` }
  }
  if (parts.year < EARLIEST_YEAR) {
    return { ok: false, reason: 'too-old', message: `开票日期 ${parts.year} 年过早，请确认是否敲错年份` }
  }
  const normalized = `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
  const todayChina = new Date(today.getTime() + 8 * 3600_000)
  const todayText = `${todayChina.getUTCFullYear()}-${pad2(todayChina.getUTCMonth() + 1)}-${pad2(todayChina.getUTCDate())}`
  if (normalized > todayText) {
    return { ok: false, reason: 'future', message: `开票日期 ${normalized} 晚于今天，请确认是否敲错` }
  }
  return { ok: true, value: normalized }
}

export function normalizeInvoiceDate(value: unknown, today: Date = new Date()): string | undefined {
  const result = parseInvoiceDate(value, today)
  return result.ok ? result.value : undefined
}

// ---- Parser field mapping & bank account defaults ----
export interface ParsedInvoiceItem {
  name?: string
  spec?: string
  unit?: string
  quantity?: string
  unitPrice?: string
  amount?: string
  taxRate?: string
  taxAmount?: string
}

export interface ParsedInvoiceFields {
  invoiceType?: string
  invoiceCode?: string
  invoiceNo?: string
  issueDate?: string
  checkCode?: string
  amountWithoutTax?: unknown
  taxAmount?: unknown
  totalAmount?: unknown
  totalAmountCn?: string
  sellerName?: string
  sellerTaxNo?: string
  sellerBankAccount?: string
  buyerName?: string
  buyerTaxNo?: string
  payee?: string
  drawer?: string
  remarks?: string
  items?: ParsedInvoiceItem[]
}

export interface BankAccountMatch {
  payee_bank?: string
  payee_account?: string
}

export function splitBankAccount(combined?: string): { bank: string; account: string } {
  if (!combined) return { bank: '', account: '' }
  const stripBankLabel = (value: string) =>
    value
      .replace(/^[\s,，;；]*(?:销方|销售方|收款方|收款人)?(?:开户银行|开户行|银行名称|开户网点)[:：]?\s*/u, '')
      .replace(/[\s,，;；]*$/u, '')
      .trim()
  const text = String(combined).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  const labeledMatch = text.match(/^(.*?)(?:银行账号|银行帐号|账号|帐号)[:：]?\s*([0-9][0-9\s-]*[0-9])\s*$/u)
  if (labeledMatch) {
    return {
      bank: stripBankLabel(labeledMatch[1]),
      account: labeledMatch[2].replace(/[\s-]+/g, ''),
    }
  }
  const match = text.match(/^(.+?)\s+(\d[\d\s]*\d)\s*$/)
  if (match) return { bank: stripBankLabel(match[1]), account: match[2].replace(/\s+/g, '') }
  return { bank: stripBankLabel(text), account: '' }
}

export function toInvoiceNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(String(value).replace(/[¥￥,]/g, ''))
  return Number.isFinite(n) ? n : undefined
}

export function normalizeInvoiceType(type?: string): string | undefined {
  if (!type) return undefined
  if (type.includes('专用')) return '专用发票'
  if (type.includes('数电') || type.includes('全电') || type.includes('电子')) return '全电发票'
  return '普通发票'
}

export function mapParserFieldsToInvoice(fields: ParsedInvoiceFields = {}, merged?: Record<string, unknown>): Record<string, unknown> {
  const sellerBankAccount = splitBankAccount(fields.sellerBankAccount)
  const raw: Record<string, unknown> = {
    invoice_code: fields.invoiceCode,
    invoice_no: fields.invoiceNo,
    invoice_date: fields.issueDate,
    check_code: fields.checkCode,
    amount: toInvoiceNumber(fields.amountWithoutTax),
    tax_amount: toInvoiceNumber(fields.taxAmount),
    total_amount: toInvoiceNumber(fields.totalAmount),
    seller_name: fields.sellerName,
    seller_tax_no: fields.sellerTaxNo,
    buyer_name: fields.buyerName,
    buyer_tax_no: fields.buyerTaxNo,
    invoice_type: normalizeInvoiceType(fields.invoiceType),
    payee_name: fields.payee,
    payee_bank: sellerBankAccount.bank,
    payee_account: sellerBankAccount.account,
    drawer: fields.drawer,
    remark: fields.remarks,
    verify_status: merged ? (merged.verify_status || 'auto') : undefined,
    verify_source: merged
      ? (typeof merged.verify_source === 'string' ? merged.verify_source : JSON.stringify(merged.verify_source || []))
      : undefined,
    confidence: merged && typeof merged.confidence === 'number' ? merged.confidence : undefined,
  }
  return Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined && value !== null && value !== ''))
}

export function extractProxyCompanyName(text?: string): string {
  if (!text) return ''
  const match = String(text).match(/代开企业名称[:：]\s*([^;；\s]+)/)
  return match?.[1]?.trim() || ''
}

export function applyParsedInvoiceDefaults(
  target: Record<string, unknown>,
  parsedFields: ParsedInvoiceFields = {},
  bankMatches: BankAccountMatch[] = [],
): Record<string, unknown> {
  const appendNote = (note: string) => {
    const existing = typeof target.notes === 'string' ? target.notes.trim() : ''
    target.notes = existing ? `${note}\n${existing}` : note
  }

  if (target.seller_name && !target.payee_name) target.payee_name = target.seller_name
  const proxyPayee = extractProxyCompanyName(parsedFields.remarks || (typeof target.remark === 'string' ? target.remark : ''))
  if (proxyPayee) target.payee_name = proxyPayee
  if (target.total_amount != null && target.pay_amount == null) target.pay_amount = target.total_amount

  if (typeof target.payee_name === 'string' && target.payee_name.trim()) {
    const invoiceBank = typeof target.payee_bank === 'string' ? target.payee_bank.trim() : ''
    const invoiceAccount = typeof target.payee_account === 'string' ? target.payee_account.trim() : ''
    if (bankMatches.length === 1) {
      const dbBank = (bankMatches[0].payee_bank || '').trim()
      const dbAccount = (bankMatches[0].payee_account || '').trim()
      const bankMismatch = Boolean(invoiceBank && dbBank && invoiceBank !== dbBank)
      const accountMismatch = Boolean(invoiceAccount && dbAccount && invoiceAccount !== dbAccount)
      if (bankMismatch || accountMismatch) {
        const parts: string[] = []
        if (bankMismatch) parts.push(`开户行不一致：发票"${invoiceBank}" vs 账号库"${dbBank}"`)
        if (accountMismatch) parts.push(`账号不一致：发票"${invoiceAccount}" vs 账号库"${dbAccount}"`)
        appendNote(`[银行账号需核对] ${parts.join('；')}`)
        target.payee_match_status = 'bank_conflict'
      } else if (!invoiceBank && !invoiceAccount) {
        target.payee_bank = dbBank
        target.payee_account = dbAccount
        target.payee_match_status = 'matched'
      } else {
        target.payee_match_status = 'matched'
      }
    } else if (bankMatches.length > 1) {
      appendNote(`[银行账号多条记录] 收款人"${target.payee_name}"在账号库有多条不同账号，请人工选择`)
      target.payee_match_status = 'multiple'
    } else if (invoiceBank && invoiceAccount) {
      appendNote(`[银行账号新记录] 收款人"${target.payee_name}"在账号库无记录，保存时将自动记入银行账号库`)
      target.payee_match_status = 'new_from_invoice'
    } else {
      target.payee_match_status = 'missing'
    }
  }

  const items = Array.isArray(parsedFields.items) ? parsedFields.items : []
  if (items.length && !target.remark) {
    target.remark = items
      .map(item =>
        [item.name, item.spec, item.unit, item.quantity, item.unitPrice, item.amount]
          .filter(value => value != null && value !== '')
          .join(' '),
      )
      .filter(Boolean)
      .join('\n')
  }

  const haystack = [
    target.seller_name,
    target.remark,
    target.summary,
    parsedFields.remarks,
    ...items.map(item => item?.name || ''),
  ]
    .filter(Boolean)
    .join('\n')

  if (/工程|维修/.test(haystack)) {
    if (!target.reimbursement_subject) target.reimbursement_subject = '维修（护）费'
    if (!target.summary) target.summary = '支付维修（护）费'
  }
  return target
}
