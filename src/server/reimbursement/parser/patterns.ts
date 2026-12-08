import type { InvoiceFields, InvoiceItem, ParseSource } from './types.js'

const MONEY_RE = /(?:[￥¥]\s*)[-+]?(?:\d{1,3}(?:,\d{3})+|\d{1,8})(?:\.\d{1,2})?|[-+]?(?:\d{1,3}(?:,\d{3})+|\d{1,8})\.\d{1,2}/
const DATE_RE = /(?:^|[^\d])((?:19|20)\d{2})\s*(?:年|[-/. ])?\s*(\d{1,2})\s*(?:月|[-/. ])?\s*(\d{1,2})\s*日?(?!\d)/
const TAX_NO_RE = /[A-Z0-9]{15,20}/i
const INVOICE_NO_RE = /\d{8,20}/
const CHECK_CODE_RE = /\d{6,30}/

const NOISE_WORDS = new Set([
  '名称',
  '纳税人识别号',
  '统一社会信用代码',
  '地址、电话',
  '地址电话',
  '开户行及账号',
  '开户银行及账号',
  '购买方',
  '销售方',
  '销方',
  '购方',
])

export function normalizeText(input: string): string {
  return (input || '')
    .replace(/\u0000/g, '')
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xff10 + 0x30))
    .replace(/[Ａ-Ｚａ-ｚ]/g, ch => String.fromCharCode(ch.charCodeAt(0) - (ch >= 'ａ' ? 0xff41 : 0xff21) + (ch >= 'ａ' ? 0x61 : 0x41)))
    .replace(/\r/g, '\n')
    .replace(/[\t\f\v]+/g, ' ')
    .replace(/[：]/g, ':')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[．。]/g, '.')
    .replace(/[，]/g, ',')
    .replace(/[　]+/g, ' ')
    .replace(/[ ]{2,}/g, ' ')
    .replace(/\n[ ]+/g, '\n')
    .replace(/[ ]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/购\s*买\s*方\s*信\s*息/g, '购买方信息')
    .replace(/销\s*售\s*方\s*信\s*息/g, '销售方信息')
    .trim()
}

export function normalizeAmount(input?: string | number | null): string | undefined {
  if (input === undefined || input === null) return undefined
  const match = String(input).replace(/,/g, '').match(/[-+]?\d+(?:\.\d+)?/)
  if (!match) return undefined
  const n = Number(match[0])
  if (!Number.isFinite(n)) return undefined
  return n.toFixed(2)
}

export function normalizeDate(input?: string | null): string | undefined {
  if (!input) return undefined
  const text = String(input).trim()
  const match = text.match(DATE_RE)
  if (!match) return undefined
  const y = match[1]
  const month = Number(match[2])
  const day = Number(match[3])
  if (!isValidDate(Number(y), month, day)) return undefined
  const m = String(month).padStart(2, '0')
  const d = String(day).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function normalizeTaxNo(input?: string | null): string | undefined {
  if (!input) return undefined
  const match = String(input).toUpperCase().replace(/\s/g, '').match(TAX_NO_RE)
  return match?.[0]
}

export function normalizeInvoiceNo(input?: string | null): string | undefined {
  if (!input) return undefined
  const match = String(input).replace(/\s/g, '').match(INVOICE_NO_RE)
  return match?.[0]
}

export function normalizeCompanyName(input?: string | null): string | undefined {
  if (!input) return undefined
  let text = String(input)
    .replace(/^(名称|销方名称|销售方名称|购买方名称|购方名称|代开企业名称|代开企业)[:：]?/, '')
    .replace(/纳税人识别号.*$/g, '')
    .replace(/统一社会信用代码.*$/g, '')
    .replace(/[\s:：]+$/g, '')
    .trim()
  text = cleanupLineValue(text)
  if (!text || NOISE_WORDS.has(text)) return undefined
  return text
}

export function cleanupLineValue(input: string): string {
  return String(input || '')
    .replace(/^[\s:：]+/g, '')
    .replace(/[\s:：]+$/g, '')
    .replace(/^[-—_]+/g, '')
    .replace(/[-—_]+$/g, '')
    .trim()
}

export function extractFieldsFromText(rawText: string, _source: ParseSource): Partial<InvoiceFields> {
  const text = normalizeText(rawText)
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  const fields: Partial<InvoiceFields> = {}

  fields.invoiceType = detectInvoiceType(text)

  const isDigitalInvoice = /电子发票\s*[（(]\s*(普通|专用)\s*发票\s*[）)]/.test(text)
  if (isDigitalInvoice) {
    Object.assign(fields, extractDigitalInvoiceFields(text))
  }

  const generic: Partial<InvoiceFields> = {}
  generic.issueDate = normalizeDate(findNearDate(text, ['开票日期', '填开日期', '开具日期']))
  generic.invoiceCode = firstMatchAfterKeywords(text, ['发票代码'], /\d{10,12}/)
  generic.invoiceNo = normalizeInvoiceNo(firstMatchAfterKeywords(text, ['发票号码', '发票号', '号码'], INVOICE_NO_RE))
  generic.checkCode = firstMatchAfterKeywords(text, ['校验码'], CHECK_CODE_RE)
  generic.machineCode = firstMatchAfterKeywords(text, ['机器编号', '机打代码', '机器号码'], /[A-Z0-9-]{6,30}/i)

  const totalAmount = findTotalAmount(text)
  generic.totalAmount = normalizeAmount(totalAmount)
  generic.totalAmountCn = firstMatchAfterKeywords(text, ['价税合计(大写)', '大写'], /[零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整]+/)

  const amountAndTax = extractTotalAmountAndTax(lines)
  generic.amountWithoutTax = normalizeAmount(amountAndTax.amountWithoutTax) || normalizeAmount(firstMatchAfterKeywords(text, ['金额合计', '合计金额', '不含税金额'], MONEY_RE))
  generic.taxAmount = normalizeAmount(amountAndTax.taxAmount) || normalizeAmount(firstMatchAfterKeywords(text, ['税额合计', '合计税额'], MONEY_RE))

  const buyerSection = sliceSection(text, ['购买方', '购方', '购买方信息'], ['销售方', '销方', '销售方信息', '货物或应税劳务'])
  const sellerSection = sliceSection(text, ['销售方', '销方', '销售方信息', '代开企业名称', '代开企业'], ['备注', '收款人', '复核', '开票人'])
  const buyer = buyerSection ? extractPartyFields(buyerSection, 'buyer') : {}
  const seller = extractPartyFields(sellerSection || text, 'seller')
  Object.assign(generic, buyer, seller)
  if (!generic.sellerName) {
    generic.sellerName = normalizeCompanyName(labeledValue(text, ['代开企业名称', '代开企业']))
  }

  generic.payee = generic.sellerName
  generic.reviewer = extractPerson(text, ['复核', '复核人'])
  generic.drawer = extractPerson(text, ['开票人'])
  generic.remarks = extractRemarks(text)

  const items = extractInvoiceItemsFromText(text)
  if (items.length) generic.items = items

  for (const [key, value] of Object.entries(generic) as Array<[keyof InvoiceFields, unknown]>) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    if (fields[key]) continue
    fields[key] = value as never
  }

  if (fields.invoiceType?.includes('数电') || isDigitalInvoice) {
    if (!fields.invoiceCode) delete fields.invoiceCode
    if (!fields.checkCode) delete fields.checkCode
  }

  return removeEmpty(fields)
}

function extractDigitalInvoiceFields(text: string): Partial<InvoiceFields> {
  const result: Partial<InvoiceFields> = {}
  result.invoiceType = /专用发票/.test(text) ? '数电票(电子专用发票)' : '数电票(电子普通发票)'

  const drawerMatches = Array.from(text.matchAll(/开票人[:：]/g))
  const valueStart = drawerMatches.length ? drawerMatches[drawerMatches.length - 1].index! + drawerMatches[drawerMatches.length - 1][0].length : 0
  const valueBlock = text.slice(valueStart)
  const lines = valueBlock.split('\n').map(l => l.trim()).filter(Boolean)

  const TAX_ID = /^[0-9A-Z]{15,20}$/
  const INVOICE_NO = /^\d{18,22}$/
  const DATE_LINE = /^(\d{4})\D?\s*年?\s*(\d{1,2})\D?\s*月?\s*(\d{1,2})/
  const PURE_MONEY = /[¥￥]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?/
  const CN_AMOUNT = /[零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整]+/
  const MONEY_NUM_SRC = '(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d{1,2})?'

  type State = 'invoiceNo' | 'date' | 'buyerName' | 'buyerTax' | 'sellerName' | 'sellerTax' | 'done'
  let state: State = 'invoiceNo'

  for (const line of lines) {
    if (state === 'invoiceNo') {
      if (INVOICE_NO.test(line)) {
        result.invoiceNo = line
        state = 'date'
      }
      continue
    }
    if (state === 'date') {
      if (DATE_LINE.test(line)) {
        const yearMonthDay = line.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/)
        if (yearMonthDay) {
          result.issueDate = `${yearMonthDay[1]}-${yearMonthDay[2].padStart(2, '0')}-${yearMonthDay[3].padStart(2, '0')}`
          state = 'buyerName'
        }
      }
      continue
    }
    if (state === 'buyerName') {
      if (TAX_ID.test(line) && line.length >= 15) {
        result.buyerTaxNo = line.toUpperCase()
        state = 'sellerName'
        continue
      }
      if (looksLikePartyName(line)) {
        result.buyerName = line
        state = 'buyerTax'
      }
      continue
    }
    if (state === 'buyerTax') {
      if (TAX_ID.test(line)) {
        result.buyerTaxNo = line.toUpperCase()
        state = 'sellerName'
      } else if (looksLikePartyName(line)) {
        result.sellerName = line
        state = 'sellerTax'
      }
      continue
    }
    if (state === 'sellerName') {
      if (TAX_ID.test(line)) {
        result.sellerTaxNo = line.toUpperCase()
        state = 'done'
        continue
      }
      if (looksLikePartyName(line)) {
        result.sellerName = line
        state = 'sellerTax'
      }
      continue
    }
    if (state === 'sellerTax') {
      if (TAX_ID.test(line)) {
        result.sellerTaxNo = line.toUpperCase()
        state = 'done'
      }
      continue
    }
    if (state === 'done') break
  }

  const parseMoneyCapture = (raw: string): string => Number(raw.replace(/,/g, '')).toFixed(2)
  const moneyRow = valueBlock.match(
    new RegExp(`[¥￥]\\s*(${MONEY_NUM_SRC})(?![\\d.,])\\s*[¥￥]\\s*(${MONEY_NUM_SRC})(?![\\d.,])`),
  )
  if (moneyRow) {
    result.amountWithoutTax = parseMoneyCapture(moneyRow[1])
    result.taxAmount = parseMoneyCapture(moneyRow[2])
  }

  const cnRow = valueBlock.match(
    new RegExp(`(${CN_AMOUNT.source})[^¥￥\\d]*[¥￥]\\s*(${MONEY_NUM_SRC})(?![\\d.,])`),
  )
  if (cnRow) {
    result.totalAmountCn = cnRow[1]
    const smallVal = parseMoneyCapture(cnRow[2])
    const cnVal = parseChineseAmount(cnRow[1])
    result.totalAmount = cnVal && Math.abs(Number(smallVal) - Number(cnVal)) >= 0.01 ? undefined : smallVal
  } else {
    const standaloneCn = valueBlock.match(CN_AMOUNT)?.[0]
    const parsedStandaloneCn = parseChineseAmount(standaloneCn)
    if (standaloneCn && parsedStandaloneCn) {
      result.totalAmountCn = standaloneCn
      const allMoney = Array.from(
        valueBlock.matchAll(new RegExp(`[¥￥]\\s*(${MONEY_NUM_SRC})(?![\\d.,])`, 'g')),
      ).map(m => parseMoneyCapture(m[1]))
      const matchingSmall = allMoney.find(val => Math.abs(Number(val) - Number(parsedStandaloneCn)) < 0.01)
      if (matchingSmall) result.totalAmount = matchingSmall
      else if (allMoney.length === 0) result.totalAmount = parsedStandaloneCn
    } else {
      const allMoney = Array.from(
        valueBlock.matchAll(new RegExp(`[¥￥]\\s*(${MONEY_NUM_SRC})(?![\\d.,])`, 'g')),
      ).map(m => parseMoneyCapture(m[1]))
      if (allMoney.length) result.totalAmount = allMoney[allMoney.length - 1]
    }
  }

  if (result.sellerTaxNo) {
    const taxIdx = lines.indexOf(result.sellerTaxNo)
    const itemLines: string[] = []
    for (let i = taxIdx + 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (/^代开发票|^土地增值税|^完税凭证|^跨地\(/.test(line)) break
      if (PURE_MONEY.test(line) && !/[一-龥]/.test(line)) continue
      if (CN_AMOUNT.test(line) && !/工程|维修|服务|建筑/.test(line)) continue
      if (!result.drawer && /^[一-龥·]{2,6}$/.test(line)) {
        result.drawer = line
        continue
      }
      if (result.drawer && line === result.drawer) continue
      if (/[一-龥]/.test(line) && line.length >= 2) itemLines.push(line)
    }
    if (itemLines.length) {
      result.items = [{ name: itemLines.join(' / ') }]
    }
  }

  return result
}

function looksLikePartyName(line: string): boolean {
  if (!line || line.length < 2 || line.length > 60) return false
  if (/^\d/.test(line) || /^[¥￥]/.test(line) || /年|月|日/.test(line) || /^[A-Z0-9]+$/.test(line)) return false
  if (/[零壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整]/.test(line)) return false
  return (line.match(/[一-龥]/g) || []).length >= 2
}

export function calculateFieldConfidence(fields: Partial<InvoiceFields>, source: ParseSource): number {
  const required = ['invoiceNo', 'issueDate', 'sellerName', 'totalAmount'] as Array<keyof InvoiceFields>
  const present = required.filter(k => Boolean(fields[k])).length
  const optionalBoost = ['buyerName', 'sellerTaxNo', 'amountWithoutTax', 'taxAmount', 'items']
    .filter(k => Boolean(fields[k as keyof InvoiceFields])).length
  const sourceBase = source === 'ofd' ? 0.45 : source === 'pdf' ? 0.4 : 0.3
  const score = sourceBase + present * 0.1 + optionalBoost * 0.03
  return Math.max(0.05, Math.min(0.98, Number(score.toFixed(2))))
}

function detectInvoiceType(text: string): string | undefined {
  if (/数电|全面数字化|电子发票/.test(text) && /普通发票/.test(text)) return '数电票/电子普通发票'
  if (/数电|全面数字化|电子发票/.test(text) && /专用发票/.test(text)) return '数电票/电子专用发票'
  if (/增值税电子普通发票/.test(text)) return '增值税电子普通发票'
  if (/增值税电子专用发票/.test(text)) return '增值税电子专用发票'
  if (/增值税专用发票/.test(text)) return '增值税专用发票'
  if (/增值税普通发票/.test(text)) return '增值税普通发票'
  if (/机动车销售统一发票/.test(text)) return '机动车销售统一发票'
  if (/通用电子发票/.test(text)) return '通用电子发票'
  return undefined
}

function findTotalAmount(text: string): string | undefined {
  const normalized = normalizeText(text)
  const smallAmount = labelledMoneyAfterKeywords(normalized, ['价税合计(小写)', '价税合计 小写', '(小写)', '小写'])
  const cnAmount = extractChineseTotalAmount(normalized)
  if (smallAmount && cnAmount && Number(smallAmount) !== Number(cnAmount)) return undefined
  if (smallAmount) return smallAmount
  if (cnAmount) return cnAmount
  if (/小写/.test(normalized)) return undefined
  return findAmountByPriority(normalized, ['价税合计', '合计金额'])
}

function findAmountByPriority(text: string, keywords: string[]): string | undefined {
  for (const keyword of keywords) {
    const value = firstMatchAfterKeywords(text, [keyword], MONEY_RE, 140)
    if (value) return value
  }
  return undefined
}

function firstMatchAfterKeywords(text: string, keywords: string[], regex: RegExp, windowSize = 120): string | undefined {
  const normalized = normalizeText(text)
  for (const keyword of keywords) {
    const idx = normalized.indexOf(keyword)
    if (idx < 0) continue
    const window = normalized.slice(idx + keyword.length, idx + keyword.length + windowSize)
    const match = window.match(regex)
    if (match) return cleanupLineValue(match[0])
  }
  return undefined
}

function findNearDate(text: string, keywords: string[], windowSize = 180): string | undefined {
  for (const keyword of keywords) {
    const idx = text.indexOf(keyword)
    if (idx < 0) continue
    const window = text.slice(Math.max(0, idx - windowSize), idx + keyword.length + windowSize)
    const match = firstValidDate(window)
    if (match) return match
  }
  return firstValidDate(text)
}

function firstValidDate(text: string): string | undefined {
  const regex = new RegExp(DATE_RE.source, 'g')
  for (const match of text.matchAll(regex)) {
    if (normalizeDate(match[0])) return match[0]
  }
  return undefined
}

function labelledMoneyAfterKeywords(text: string, keywords: string[]): string | undefined {
  for (const keyword of keywords) {
    const idx = text.indexOf(keyword)
    if (idx < 0) continue
    const window = text.slice(idx + keyword.length, idx + keyword.length + 180)
    const match = window.match(new RegExp(`^[\\s:：)）]*(${MONEY_RE.source})(?![\\d.,])`))
    const value = match ? normalizeAmount(match[1]) : undefined
    if (value) return value
  }
  return undefined
}

function extractChineseTotalAmount(text: string): string | undefined {
  const window = firstWindowAfterKeywords(text, ['价税合计(大写)', '价税合计 大写', '大写'], 120)
  const match = window?.match(/[零〇壹贰叁肆伍陆柒捌玖一二三四五六七八九两拾十佰百仟千万亿圆元角分整]+/)
  return parseChineseAmount(match?.[0])
}

function firstWindowAfterKeywords(text: string, keywords: string[], windowSize: number): string | undefined {
  for (const keyword of keywords) {
    const idx = text.indexOf(keyword)
    if (idx >= 0) return text.slice(idx + keyword.length, idx + keyword.length + windowSize)
  }
  return undefined
}

function parseChineseAmount(value?: string): string | undefined {
  if (!value || !/[圆元]/.test(value)) return undefined
  const [integerPart, decimalPart = ''] = value.replace(/整.*/, '').split(/[圆元]/)
  const integer = parseChineseInteger(integerPart)
  if (integer === undefined) return undefined
  const jiao = chineseDigit(decimalPart.match(/([零〇壹贰叁肆伍陆柒捌玖一二三四五六七八九两])角/)?.[1])
  const fen = chineseDigit(decimalPart.match(/([零〇壹贰叁肆伍陆柒捌玖一二三四五六七八九两])分/)?.[1])
  const amount = integer + (jiao ?? 0) / 10 + (fen ?? 0) / 100
  return Number.isFinite(amount) ? amount.toFixed(2) : undefined
}

function parseChineseInteger(value: string): number | undefined {
  if (!value) return 0
  let total = 0
  let section = 0
  let digit = 0
  for (const ch of value) {
    const num = chineseDigit(ch)
    if (num !== undefined) {
      digit = num
      continue
    }
    const unit = chineseUnit(ch)
    if (!unit) continue
    if (unit < 10000) {
      section += (digit || 1) * unit
    } else {
      section += digit
      total += section * unit
      section = 0
    }
    digit = 0
  }
  return total + section + digit
}

function chineseDigit(ch?: string): number | undefined {
  if (!ch) return undefined
  const digits: Record<string, number> = {
    零: 0, 〇: 0, 壹: 1, 一: 1, 贰: 2, 二: 2, 两: 2, 叁: 3, 三: 3, 肆: 4, 四: 4,
    伍: 5, 五: 5, 陆: 6, 六: 6, 柒: 7, 七: 7, 捌: 8, 八: 8, 玖: 9, 九: 9,
  }
  return digits[ch]
}

function chineseUnit(ch: string): number | undefined {
  const units: Record<string, number> = { 拾: 10, 十: 10, 佰: 100, 百: 100, 仟: 1000, 千: 1000, 万: 10000, 亿: 100000000 }
  return units[ch]
}

function isValidDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

function sliceSection(text: string, starts: string[], ends: string[]): string | undefined {
  const startIndices = starts.map(s => text.indexOf(s)).filter(i => i >= 0).sort((a, b) => a - b)
  if (!startIndices.length) return undefined
  const start = startIndices[0]
  let end = text.length
  for (const e of ends) {
    const idx = text.indexOf(e, start + 1)
    if (idx > start && idx < end) end = idx
  }
  return text.slice(start, end)
}

function extractPartyFields(section: string, type: 'buyer' | 'seller'): Partial<InvoiceFields> {
  const prefix = type === 'buyer' ? 'buyer' : 'seller'
  const result: Partial<InvoiceFields> = {}
  const lines = normalizeText(section).split('\n').map(l => l.trim()).filter(Boolean)
  const compact = lines.join('\n')

  const nameLabels = type === 'buyer'
    ? ['名称', '购买方名称', '购方名称']
    : ['名称', '销售方名称', '销方名称', '代开企业名称', '代开企业']
  const nameByLabel = labeledValue(compact, nameLabels)
  const taxByLabel = labeledValue(compact, ['纳税人识别号', '统一社会信用代码', '税号'])
  const addressPhone = labeledValue(compact, ['地址、电话', '地址电话'])
  const bankAccount = labeledValue(compact, ['开户行及账号', '开户银行及账号'])

  const name = normalizeCompanyName(nameByLabel) || guessCompanyName(lines)
  const taxNo = normalizeTaxNo(taxByLabel || compact)

  if (name) result[`${prefix}Name` as keyof InvoiceFields] = name as never
  if (taxNo) result[`${prefix}TaxNo` as keyof InvoiceFields] = taxNo as never
  if (addressPhone) result[`${prefix}AddressPhone` as keyof InvoiceFields] = cleanupLineValue(addressPhone) as never
  if (bankAccount) result[`${prefix}BankAccount` as keyof InvoiceFields] = cleanupLineValue(bankAccount) as never

  return result
}

function labeledValue(text: string, labels: string[]): string | undefined {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    for (const label of labels) {
      const pattern = new RegExp(`^${escapeRegExp(label)}\\s*[:：]?\\s*(.+)$`)
      const match = line.match(pattern)
      if (match?.[1]) return cleanupLineValue(match[1])
      if (line === label || line.endsWith(`${label}:`)) {
        const next = lines[i + 1]
        if (next && !NOISE_WORDS.has(next)) return cleanupLineValue(next)
      }
    }
  }
  return undefined
}

function guessCompanyName(lines: string[]): string | undefined {
  const candidates = lines
    .map(cleanupLineValue)
    .filter(line => line.length >= 4)
    .filter(line => !NOISE_WORDS.has(line))
    .filter(line => !DATE_RE.test(line))
    .filter(line => !MONEY_RE.test(line))
    .filter(line => !TAX_NO_RE.test(line))
    .filter(line => /(公司|学校|中心|单位|厂|店|局|院|社|集团|银行|合作社|事务所|经营部)/.test(line))
  return normalizeCompanyName(candidates[0])
}

function extractPerson(text: string, labels: string[]): string | undefined {
  const value = labeledValue(text, labels)
  if (!value) return undefined
  const cleaned = cleanupLineValue(value).split(/[\s,，]/)[0]
  if (cleaned.length > 12) return undefined
  return cleaned
}

function extractRemarks(text: string): string | undefined {
  const section = sliceSection(text, ['备注'], ['收款人', '复核', '开票人'])
  if (!section) return undefined
  const cleaned = section.replace(/^备注[:：]?/, '').trim()
  return cleaned ? cleaned.slice(0, 500) : undefined
}

function extractTotalAmountAndTax(lines: string[]): { amountWithoutTax?: string; taxAmount?: string } {
  const joined = lines.join('\n')
  const totalLine = lines.find(l => /合计/.test(l) && MONEY_RE.test(l))
  const target = totalLine || firstLineAfter(joined, '合计') || ''
  const amounts = Array.from(target.matchAll(new RegExp(MONEY_RE.source, 'g'))).map(m => m[0])
  if (amounts.length >= 2) return { amountWithoutTax: amounts[0], taxAmount: amounts[1] }
  return {}
}

function firstLineAfter(text: string, keyword: string): string | undefined {
  const idx = text.indexOf(keyword)
  if (idx < 0) return undefined
  return text.slice(idx, idx + 160).split('\n').slice(0, 3).join(' ')
}

function extractInvoiceItemsFromText(text: string): InvoiceItem[] {
  const lines = normalizeText(text).split('\n').map(l => l.trim()).filter(Boolean)
  const headerIdx = lines.findIndex(l => /(货物|劳务|服务名称|项目名称|规格型号|单位|数量|单价|税率)/.test(l))
  if (headerIdx < 0) return []

  const items: InvoiceItem[] = []
  for (const line of lines.slice(headerIdx + 1, headerIdx + 20)) {
    if (/合计|价税合计|备注|销售方/.test(line)) break
    const amounts = Array.from(line.matchAll(new RegExp(MONEY_RE.source, 'g'))).map(m => normalizeAmount(m[0])).filter(Boolean) as string[]
    if (!amounts.length) continue
    const name = cleanupLineValue(line.replace(new RegExp(MONEY_RE.source, 'g'), '').replace(/\d+%/g, ''))
    if (!name || name.length < 2) continue
    items.push({
      name: name.slice(0, 80),
      amount: amounts.length >= 2 ? amounts[amounts.length - 2] : amounts[0],
      taxAmount: amounts.length >= 2 ? amounts[amounts.length - 1] : undefined,
      taxRate: line.match(/\d+(?:\.\d+)?%/)?.[0],
    })
  }
  return items.slice(0, 50)
}

function removeEmpty<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    out[key] = value
  }
  return out as T
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
