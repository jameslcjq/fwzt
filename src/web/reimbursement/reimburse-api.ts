import type { CSSProperties } from 'vue'
import { isRecord } from '../api'
import { describeSchoolError, SchoolApiError, schoolRequest } from '../school-api'

export interface BankAccountItem {
  uid: string
  payee_name: string
  payee_bank: string
  payee_account: string
  created_at?: string
  updated_at?: string
}

export interface SubjectItem {
  uid: string
  name: string
  dept_eco_class: string
  default_summary: string
  sort_order: number
  is_common: number
}

export interface ReimburseInvoiceItem {
  uid: string
  seq_no: number
  invoice_code: string | null
  invoice_no: string | null
  invoice_date: string | null
  check_code: string | null
  amount: number | null
  tax_amount: number | null
  total_amount: number | null
  seller_name: string | null
  seller_tax_no: string | null
  buyer_name: string | null
  buyer_tax_no: string | null
  invoice_type: string
  status: '待报销' | '已报销'
  remark: string | null
  notes: string | null
  file_name: string | null
  file_mime_type: string | null
  dup_warning_uid: string | null
  payee_name: string | null
  payee_type: 'vendor' | 'advance' | 'personal'
  reimburser_name: string | null
  actual_payee: string
  pay_amount: number | null
  reimbursed_amount: number
  remaining_amount: number
  payee_account: string | null
  payee_bank: string | null
  reimbursement_subject: string | null
  dept_eco_class: string | null
  summary: string | null
  verify_status: string | null
  amount_source: string | null
  payee_match_status: string | null
  ocr_raw: string | null
  reimbursement_date: string | null
  batch_no: string | null
  archived: number
  has_attachment: boolean
  created_at: string
  updated_at: string
}

export interface PackageDetailRow {
  seq: number
  uid: string
  seqNo?: number
  invoiceNo: string
  payeeName: string
  reimbursementSubject: string
  amount: number
  summary: string
  remark: string
  notes?: string
  payeeBank: string
  payeeAccount: string
  deptEcoClass: string
  sourceType: 'invoice' | 'travel'
  sourceUid: string
  sourceNo: string
}

export interface ReimbursePackage {
  batchNo: string
  date: string
  sourceKind: 'invoice' | 'travel'
  unitCode: string
  unitName: string
  unitShort: string
  count: number
  totalAmount: number
  detailRows: PackageDetailRow[]
  voucherRows: Array<{
    seq: number
    reimbursementSubject: string
    amount: number
    deptEcoClass: string
    summary: string
  }>
  importHeaders: string[]
  importRows: Array<Record<string, unknown>>
  mappingNotes: string[]
  errors: string[]
  reportFingerprint: string
  missingBanks?: Array<{
    payeeName: string
    payeeBank: string
    payeeAccount: string
    bankAccountUid?: string
  }>
}

export interface BatchSummaryItem {
  uid: string
  batchNo: string
  date: string
  sourceKind: 'invoice' | 'travel'
  count: number
  totalAmount: number
  createdAt: string
}

export async function reimburseRequest(
  schoolUid: string,
  subpath: string,
  options: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown } = {},
): Promise<unknown> {
  return schoolRequest(schoolUid, `reimbursement/${subpath}`, options)
}

export async function reimburseUpload(
  schoolUid: string,
  subpath: string,
  files: File[],
): Promise<unknown> {
  const form = new FormData()
  for (const file of files) {
    form.append('file', file, file.name)
  }
  const response = await fetch(
    `/api/schools/${encodeURIComponent(schoolUid)}/reimbursement/${subpath}`,
    {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      body: form,
    },
  )
  const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json')
    ? await response.json()
    : undefined
  if (!response.ok) {
    if (isRecord(value) && Array.isArray(value.errors) && value.errors.length) {
      const detail = `${typeof value.message === 'string' ? value.message : '导入校验失败'}：\n${value.errors.slice(0, 15).join('\n')}${value.errors.length > 15 ? `\n…等共 ${value.errors.length} 处错误` : ''}`
      throw new SchoolApiError(response.status, String(value.error || 'import_failed'), detail)
    }
    const code = isRecord(value) && typeof value.error === 'string' ? value.error : 'request_failed'
    const message = isRecord(value) && typeof value.message === 'string' ? value.message : undefined
    throw new SchoolApiError(response.status, code, message)
  }
  return value
}

export async function reimburseDownload(
  schoolUid: string,
  subpath: string,
  fallbackFileName: string,
  postBody?: unknown,
): Promise<void> {
  const response = await fetch(
    `/api/schools/${encodeURIComponent(schoolUid)}/reimbursement/${subpath}`,
    {
      method: postBody !== undefined ? 'POST' : 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: postBody !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: postBody !== undefined ? JSON.stringify(postBody) : undefined,
    },
  )
  if (!response.ok) {
    const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json')
      ? await response.json()
      : undefined
    const code = isRecord(value) && typeof value.error === 'string' ? value.error : 'download_failed'
    const message = isRecord(value) && typeof value.message === 'string' ? value.message : undefined
    throw new SchoolApiError(response.status, code, message)
  }
  const blob = await response.blob()
  const cd = response.headers.get('Content-Disposition') || ''
  const utf8Match = /filename\*=UTF-8''([^;\s]+)/i.exec(cd)
  const fileName = utf8Match ? decodeURIComponent(utf8Match[1]) : fallbackFileName
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function handleReimburseError(failure: unknown, onExpired: () => void): string {
  if (failure instanceof SchoolApiError && failure.status === 401) {
    onExpired()
    return ''
  }
  if (failure instanceof Error && !(failure instanceof SchoolApiError) && failure.message) {
    return failure.message
  }
  return describeSchoolError(failure)
}

export function localTodayText(now = new Date()): string {
  const yyyy = now.getFullYear()
  const mm = String(now.getMonth() + 1).padStart(2, '0')
  const dd = String(now.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

export function formatCurrency(value: unknown): string {
  const n = Number(value ?? 0)
  return `¥${Number.isFinite(n) ? n.toFixed(2) : '0.00'}`
}

export function formatAmount(value: unknown): string {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n.toFixed(2) : '0.00'
}

export function formatGridAmount(value: unknown): string {
  const n = Number(value ?? 0)
  if (!Number.isFinite(n) || n === 0) return ''
  return Number.isInteger(n) ? n.toFixed(0) : n.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')
}

// ---- Voucher overprint & Uppercase RMB formatting (ported 1:1 from desktop invoiceListHelpers.ts) ----
const VOUCHER_TEMPLATE_DPI = 96

export function pxToTemplateMm(px: number): number {
  return (px / VOUCHER_TEMPLATE_DPI) * 25.4
}

export interface VoucherTemplateItem {
  id: string
  field: string
  format: string
  left: number
  top: number
  width: number
  height: number
  fontSize: number
  alignment?: 0 | 1 | 2
  multiline?: boolean
}

export const reimbursementVoucherTemplateItems: readonly VoucherTemplateItem[] = [
  { id: 'actual-accounting', field: '实际付款金额', format: '会计专用', left: 490, top: 317.22046, width: 100, height: 16, fontSize: 11 },
  { id: 'actual-upper', field: '实际付款金额', format: '大写金额', left: 250, top: 317.22046, width: 230, height: 16, fontSize: 11 },
  { id: 'payment-order-accounting', field: '支付令', format: '会计专用', left: 490, top: 351.22046, width: 100, height: 16, fontSize: 11 },
  { id: 'payment-order-upper', field: '支付令', format: '大写金额', left: 250, top: 351.22046, width: 230, height: 16, fontSize: 11 },
  { id: 'subjects', field: '科目', format: '无', left: 603, top: 246.22047, width: 200, height: 225, fontSize: 11, multiline: true },
  { id: 'unpaid-upper', field: '未付款金额', format: '大写金额', left: 250, top: 287.22046, width: 230, height: 16, fontSize: 11 },
  { id: 'unpaid-accounting', field: '未付款金额', format: '会计专用', left: 490, top: 287.22046, width: 100, height: 16, fontSize: 11 },
  { id: 'reimburse-upper', field: '报销金额', format: '大写金额', left: 250, top: 192.22047, width: 230, height: 16, fontSize: 11 },
  { id: 'reimburse-accounting', field: '报销金额', format: '会计专用', left: 490, top: 192.22047, width: 100, height: 16, fontSize: 11 },
  { id: 'month', field: '报账单位', format: '当前月', left: 482, top: 133.22047, width: 35, height: 16, fontSize: 11 },
  { id: 'day', field: '报账单位', format: '当前日', left: 530, top: 133.22047, width: 35, height: 16, fontSize: 11 },
  { id: 'year', field: '报账单位', format: '当前年', left: 415, top: 133.22047, width: 35, height: 16, fontSize: 11 },
  { id: 'unit', field: '报账单位', format: '无', left: 160, top: 133.22047, width: 140, height: 16, fontSize: 11 },
]

export type VoucherFieldAlign = 'original' | 'left' | 'center' | 'right'

export interface VoucherFieldAdjustment {
  x: number
  y: number
  fontPt: number | null
  widthMm: number | null
  heightMm: number | null
  align: VoucherFieldAlign
  wrap: boolean | null
}

export interface VoucherFieldTemplate {
  fields: Record<string, VoucherFieldAdjustment>
  background?: string
}

export const VOUCHER_FIELD_ORDER: readonly string[] = [
  'unit',
  'year',
  'month',
  'day',
  'reimburse-upper',
  'reimburse-accounting',
  'unpaid-upper',
  'unpaid-accounting',
  'actual-upper',
  'actual-accounting',
  'payment-order-upper',
  'payment-order-accounting',
  'subjects',
]

export const VOUCHER_FIELD_LABELS: Record<string, string> = {
  unit: '报账单位',
  year: '年份',
  month: '月份',
  day: '日期',
  'reimburse-upper': '报销金额（大写）',
  'reimburse-accounting': '报销金额（小写）',
  'unpaid-upper': '未付款金额（大写）',
  'unpaid-accounting': '未付款金额（小写）',
  'actual-upper': '实际付款金额（大写）',
  'actual-accounting': '实际付款金额（小写）',
  'payment-order-upper': '支付令（大写）',
  'payment-order-accounting': '支付令（小写）',
  subjects: '备注（科目汇总）',
}

export const VOUCHER_SAMPLE_FIELD_VALUES: Record<string, string> = {
  unit: '虚构示例学校',
  year: '2026',
  month: '12',
  day: '8',
  'reimburse-upper': '壹万贰仟叁佰肆拾伍元陆角柒分',
  'reimburse-accounting': '¥12,345.67',
  'unpaid-upper': '（未付款金额大写）',
  'unpaid-accounting': '¥0.00',
  'actual-upper': '壹万贰仟叁佰肆拾伍元陆角柒分',
  'actual-accounting': '¥12,345.67',
  'payment-order-upper': '壹万贰仟叁佰肆拾伍元陆角柒分',
  'payment-order-accounting': '¥12,345.67',
  subjects: '办公费 10000\n差旅费 2345.67\n汇总 12345.67',
}

export function defaultVoucherFieldAdjustment(): VoucherFieldAdjustment {
  return { x: 0, y: 0, fontPt: null, widthMm: null, heightMm: null, align: 'original', wrap: null }
}

export function emptyVoucherFieldTemplate(): VoucherFieldTemplate {
  return { fields: {} }
}

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.round(Math.max(min, Math.min(max, n)) * 10) / 10
}

function clampNullableNum(value: unknown, min: number, max: number): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.round(Math.max(min, Math.min(max, n)) * 10) / 10
}

export function isVoucherFieldAdjusted(adj?: VoucherFieldAdjustment | null): boolean {
  if (!adj) return false
  return (
    adj.x !== 0 ||
    adj.y !== 0 ||
    adj.fontPt !== null ||
    adj.widthMm !== null ||
    adj.heightMm !== null ||
    adj.align !== 'original' ||
    adj.wrap !== null
  )
}

export function parseVoucherFieldTemplate(raw: unknown): VoucherFieldTemplate {
  let obj: unknown = raw
  if (typeof raw === 'string') {
    if (!raw.trim()) return emptyVoucherFieldTemplate()
    try {
      obj = JSON.parse(raw)
    } catch {
      return emptyVoucherFieldTemplate()
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return emptyVoucherFieldTemplate()
  }
  const src = obj as Record<string, unknown>
  const knownIds = new Set(reimbursementVoucherTemplateItems.map(item => item.id))
  const fields: Record<string, VoucherFieldAdjustment> = {}
  const rawFields = src.fields
  if (rawFields && typeof rawFields === 'object' && !Array.isArray(rawFields)) {
    for (const [id, entry] of Object.entries(rawFields as Record<string, unknown>)) {
      if (!knownIds.has(id) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const e = entry as Record<string, unknown>
      const align: VoucherFieldAlign =
        e.align === 'left' || e.align === 'center' || e.align === 'right' || e.align === 'original'
          ? e.align
          : 'original'
      const normalized: VoucherFieldAdjustment = {
        x: clampNum(e.x, -50, 50, 0),
        y: clampNum(e.y, -50, 50, 0),
        fontPt: clampNullableNum(e.fontPt, 6, 24),
        widthMm: clampNullableNum(e.widthMm, 1, 225),
        heightMm: clampNullableNum(e.heightMm, 2, 130),
        align,
        wrap: typeof e.wrap === 'boolean' ? e.wrap : null,
      }
      if (isVoucherFieldAdjusted(normalized)) {
        fields[id] = normalized
      }
    }
  }
  const result: VoucherFieldTemplate = { fields }
  if (
    typeof src.background === 'string' &&
    src.background.length <= 1_500_000 &&
    /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(src.background)
  ) {
    result.background = src.background
  }
  return result
}

export function voucherFieldWraps(item: VoucherTemplateItem, adj?: VoucherFieldAdjustment | null): boolean {
  return adj?.wrap ?? Boolean(item.multiline)
}

export function voucherFieldBaseFontPt(item: VoucherTemplateItem, adj?: VoucherFieldAdjustment | null): number {
  return adj?.fontPt != null ? adj.fontPt : item.fontSize
}

export function voucherTemplateItemStyle(
  item: VoucherTemplateItem,
  adj?: VoucherFieldAdjustment | null,
): CSSProperties {
  const defaultAlign: CSSProperties['textAlign'] =
    item.alignment === 1 ? 'center' : item.alignment === 2 ? 'right' : 'left'
  const textAlign: CSSProperties['textAlign'] =
    adj?.align && adj.align !== 'original' ? adj.align : defaultAlign
  const leftMm = pxToTemplateMm(item.left) + (adj?.x ?? 0)
  const topMm = pxToTemplateMm(item.top) + (adj?.y ?? 0)
  const widthMm = adj?.widthMm != null ? adj.widthMm : pxToTemplateMm(item.width)
  const heightMm = adj?.heightMm != null ? adj.heightMm : pxToTemplateMm(item.height)
  const fontSizePt = voucherFieldBaseFontPt(item, adj)
  const wraps = voucherFieldWraps(item, adj)
  return {
    left: `${leftMm.toFixed(2)}mm`,
    top: `${topMm.toFixed(2)}mm`,
    width: `${widthMm.toFixed(2)}mm`,
    height: `${heightMm.toFixed(2)}mm`,
    fontSize: `${fontSizePt}pt`,
    textAlign,
    whiteSpace: wraps ? 'pre-wrap' : 'nowrap',
    wordBreak: wraps ? 'break-word' : undefined,
    overflowWrap: wraps ? 'anywhere' : undefined,
    lineHeight: wraps ? 1.3 : 1.25,
    overflow: 'hidden',
  }
}

export function buildExpenseSubjectSummary(
  rows: ReadonlyArray<{ reimbursementSubject?: string; amount?: number }>,
  total: number,
): string {
  const lines = rows
    .filter(row => row?.reimbursementSubject && Number(row?.amount || 0) > 0)
    .map(row => `${row.reimbursementSubject} ${formatGridAmount(row.amount)}`)
  if (lines.length) lines.push(`汇总 ${formatGridAmount(total)}`)
  return lines.join('\n')
}

const UPPER_DIGITS = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖']

function convertUpperFour(value: number): string {
  const qian = Math.floor(value / 1000)
  const bai = Math.floor((value % 1000) / 100)
  const shi = Math.floor((value % 100) / 10)
  const ge = value % 10
  let text = ''
  if (qian > 0) text += `${UPPER_DIGITS[qian]}仟`
  if (bai > 0) text += `${UPPER_DIGITS[bai]}佰`
  else if (qian > 0 && (shi > 0 || ge > 0)) text += '零'
  if (shi > 0) text += `${UPPER_DIGITS[shi]}拾`
  else if ((qian > 0 || bai > 0) && ge > 0 && !text.endsWith('零')) text += '零'
  if (ge > 0) text += UPPER_DIGITS[ge]
  return text
}

function convertUpperInteger(value: number): string {
  const yi = Math.floor(value / 100000000)
  const wan = Math.floor((value % 100000000) / 10000)
  const rest = value % 10000
  let text = ''
  if (yi > 0) {
    text += `${convertUpperFour(yi)}亿`
    if (wan === 0 && rest > 0) text += '零'
    else if (wan > 0 && wan < 1000) text += '零'
  }
  if (wan > 0) {
    text += `${convertUpperFour(wan)}万`
    if (rest > 0 && rest < 1000) text += '零'
  }
  if (rest > 0) text += convertUpperFour(rest)
  return text || '零'
}

export function toUpperMoney(value: string | number): string {
  const n = Number(String(value).replace(/[¥￥,\s]/g, ''))
  if (!Number.isFinite(n)) return String(value)
  if (n === 0) return '零元整'
  const negative = n < 0
  const amount = Math.abs(Math.round(n * 100) / 100)
  const intPart = Math.floor(amount)
  const cents = Math.round((amount - intPart) * 100)
  const jiao = Math.floor(cents / 10)
  const fen = cents % 10
  let text = negative ? '负' : ''
  if (intPart > 0) text += `${convertUpperInteger(intPart)}元`
  if (jiao > 0) text += `${UPPER_DIGITS[jiao]}角`
  else if (intPart > 0 && fen > 0) text += '零'
  text += fen > 0 ? `${UPPER_DIGITS[fen]}分` : '整'
  return text
}

export function toAccountingMoney(value: string | number): string {
  const n = Number(String(value).replace(/[¥￥,\s]/g, ''))
  if (!Number.isFinite(n)) return String(value)
  return `¥${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

export function datePartsOfText(dateText: string): { year: string; month: string; day: string } {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec((dateText || '').trim())
  if (!m) {
    const d = new Date()
    return { year: String(d.getFullYear()), month: String(d.getMonth() + 1), day: String(d.getDate()) }
  }
  return { year: m[1], month: String(Number(m[2])), day: String(Number(m[3])) }
}

export function voucherTemplateItemText(
  item: VoucherTemplateItem,
  dateText: string,
  voucherData: Record<string, string>,
): string {
  if (item.format === '当前年' || item.format === '当前月' || item.format === '当前日') {
    const parts = datePartsOfText(dateText)
    if (item.format === '当前年') return parts.year
    if (item.format === '当前月') return parts.month
    return parts.day
  }
  const value = voucherData[item.field] || ''
  if (!value || !item.format || item.format === '无') return value
  if (item.format === '大写金额') return toUpperMoney(value)
  if (item.format === '会计专用') return toAccountingMoney(value)
  return value
}
