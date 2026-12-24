// Shared ICBC debit card validation, GBK remark byte-length check, and formatting helpers
// used by both server APIs and Vue web pages.

export const ICBC_COMMON_BINS = new Set<string>([
  '622202', '622203', '622208', '622200', '622201',
  '621225', '621226', '621227', '621288', '621281', '621212',
  '621558', '621559',
  '621720', '621721', '621722', '621723', '621724',
  '621670', '620058', '620200', '620302', '620402',
  '622210', '622215', '622230', '622235',
])

const SCIENTIFIC_NOTATION_RE = /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i

export interface CardValidationResult {
  ok: boolean
  cardNo: string
  error?: string
  warning?: string
}

export function luhnCheck(cardNo: string): boolean {
  if (!/^\d+$/.test(cardNo)) return false
  let sum = 0
  let doubleNext = false
  for (let i = cardNo.length - 1; i >= 0; i -= 1) {
    let digit = cardNo.charCodeAt(i) - 48
    if (doubleNext) {
      digit *= 2
      if (digit > 9) digit -= 9
    }
    sum += digit
    doubleNext = !doubleNext
  }
  return sum % 10 === 0
}

export function cleanCardInput(raw: unknown): string {
  if (raw === null || raw === undefined) return ''
  return String(raw).replace(/[\s\u00a0\-—–]+/g, '').trim()
}

export function validateIcbcCardNumber(
  raw: unknown,
  options?: { isNumericCell?: boolean },
): CardValidationResult {
  const rawStr = raw === null || raw === undefined ? '' : String(raw).trim()
  if (!rawStr) {
    return { ok: false, cardNo: '', error: '请输入工行储蓄卡号' }
  }
  if (SCIENTIFIC_NOTATION_RE.test(rawStr.replace(/\s+/g, ''))) {
    return {
      ok: false,
      cardNo: '',
      error: '检测到科学计数法（如 6.222E+18），尾号已丢失精度，请先将单元格设为文本格式（@）后重新填写完整 19 位卡号',
    }
  }
  const cleaned = cleanCardInput(rawStr)
  if (options?.isNumericCell && cleaned.length >= 16) {
    return {
      ok: false,
      cardNo: '',
      error: '该单元格为数值格式，16 位以上卡号会丢失末位精度，请先在表格中设为文本格式（@）后再导入',
    }
  }
  if (!cleaned) {
    return { ok: false, cardNo: '', error: '请输入工行储蓄卡号' }
  }
  if (cleaned.startsWith('0')) {
    return {
      ok: false,
      cardNo: '',
      error: '请勿填写 0 开头的数字人民币钱包号，请填写 62 开头的工行实体储蓄卡号',
    }
  }
  if (!/^\d+$/.test(cleaned)) {
    return { ok: false, cardNo: '', error: '银行卡号只能包含数字（可带空格或短横线分隔）' }
  }
  if (cleaned.length !== 19) {
    return { ok: false, cardNo: '', error: `银行卡号长度应为 19 位纯数字，当前为 ${cleaned.length} 位` }
  }
  if (!cleaned.startsWith('62')) {
    return { ok: false, cardNo: '', error: '请填写 62 开头的 19 位工行实体储蓄卡号' }
  }
  if (!luhnCheck(cleaned)) {
    return { ok: false, cardNo: '', error: '银行卡号校验位不正确，请仔细核对每一位数字' }
  }
  const bin = cleaned.slice(0, 6)
  if (!ICBC_COMMON_BINS.has(bin)) {
    return {
      ok: true,
      cardNo: cleaned,
      warning: `卡段 ${bin} 非常见工行借记卡号段，请确认确为本人有效工行储蓄卡`,
    }
  }
  return { ok: true, cardNo: cleaned }
}

export function formatCardNoSpaced(cardNo: string): string {
  const c = cleanCardInput(cardNo)
  if (c.length !== 19) return c
  return `${c.slice(0, 4)} ${c.slice(4, 8)} ${c.slice(8, 12)} ${c.slice(12, 16)} ${c.slice(16)}`
}

export function maskCardNo(cardNo: string): string {
  const c = cleanCardInput(cardNo)
  if (c.length < 10) return c
  return `${c.slice(0, 6)}${'*'.repeat(c.length - 10)}${c.slice(-4)}`
}

// Estimates GBK encoded byte length for ICBC batch payroll remarks (limit <= 12 bytes).
// Rejects supplementary-plane characters (such as emojis) unsupported by GBK.
export function gbkByteLength(text: string): { ok: boolean; bytes: number; error?: string } {
  let bytes = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp > 0xffff) {
      return { ok: false, bytes, error: '工行备注不支持表情符号或特殊扩展字符' }
    }
    bytes += cp <= 0x7f ? 1 : 2
  }
  return { ok: true, bytes }
}

export function validateIcbcRemark(raw: unknown): { ok: boolean; value: string; bytes: number; error?: string } {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value) return { ok: true, value: '', bytes: 0 }
  const measured = gbkByteLength(value)
  if (!measured.ok) return { ok: false, value, bytes: measured.bytes, error: measured.error }
  if (measured.bytes > 12) {
    return {
      ok: false,
      value,
      bytes: measured.bytes,
      error: `工行备注「${value}」占 ${measured.bytes} 字节，超出 12 字节上限（最多 6 个汉字或 12 个英文/数字）`,
    }
  }
  return { ok: true, value, bytes: measured.bytes }
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : ''
  const abs = Math.abs(Math.round(cents))
  const yuan = Math.floor(abs / 100)
  const fen = abs % 100
  return `${sign}${yuan}.${String(fen).padStart(2, '0')}`
}
