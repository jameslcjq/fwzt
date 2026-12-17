import AdmZip from 'adm-zip'
import { inflateRawSync } from 'node:zlib'
import { XMLParser } from 'fast-xml-parser'
import { calculateFieldConfidence, extractFieldsFromText, normalizeText } from './patterns.js'
import type { InvoiceFields, InvoiceItem, ParseResult } from './types.js'

const MAX_ARCHIVE_ENTRIES = 512
const MAX_ARCHIVE_ENTRY_BYTES = 10 * 1024 * 1024
const MAX_ARCHIVE_TOTAL_BYTES = 32 * 1024 * 1024

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  ignoreDeclaration: true,
  removeNSPrefix: true,
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
})

export function assertSafeZipEntries(entries: AdmZip.IZipEntry[], label: string): void {
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new Error(`${label}包含的文件过多（${entries.length} 个），已拒绝解析`)
  }
  let total = 0
  for (const entry of entries) {
    if (entry.isDirectory) continue
    const size = Number(entry.header?.size ?? 0)
    const compressedSize = Number(entry.header?.compressedSize ?? 0)
    if (
      !Number.isFinite(size) || size < 0 || size > MAX_ARCHIVE_ENTRY_BYTES ||
      !Number.isFinite(compressedSize) || compressedSize < 0 || compressedSize > MAX_ARCHIVE_ENTRY_BYTES
    ) {
      throw new Error(`${label}内单文件解压体积超过安全上限，已拒绝解析`)
    }
    total += size
    if (total > MAX_ARCHIVE_TOTAL_BYTES) {
      throw new Error(`${label}解压总大小超过安全上限，已拒绝解析`)
    }
  }
}

function safeDecompressEntry(entry: AdmZip.IZipEntry, remainingBudget: number, label: string): Buffer {
  const cap = Math.min(MAX_ARCHIVE_ENTRY_BYTES, remainingBudget)
  if (cap < 0) {
    throw new Error(`${label}解压总大小超过安全上限，已拒绝解析`)
  }
  const method = entry.header?.method ?? 0
  const compressed = entry.getCompressedData()
  if (compressed.length > MAX_ARCHIVE_ENTRY_BYTES) {
    throw new Error(`${label}内单文件体积超过安全上限，已拒绝解析`)
  }
  if (method === 0) {
    if (compressed.length > cap) {
      throw new Error(`${label}内文件真实解压体积超过安全上限，已拒绝解析`)
    }
    return compressed
  }
  if (method === 8) {
    try {
      return inflateRawSync(compressed, { maxOutputLength: cap })
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : ''
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new Error(`${label}内文件真实解压体积超过安全上限，已拒绝解析`)
      }
      throw new Error(`${label}内压缩流损坏，无法解压`)
    }
  }
  throw new Error(`${label}使用了不支持的压缩算法（method=${method}）`)
}

export function bufferLooksLikeOfd(buffer: Buffer): boolean {
  try {
    const zip = new AdmZip(buffer)
    const entries = zip.getEntries()
    assertSafeZipEntries(entries, 'OFD 发票')
    return entries.some(entry => /(^|\/)OFD\.xml$/i.test(entry.entryName) || /Doc_\d+\//i.test(entry.entryName))
  } catch {
    return false
  }
}

export function parseOfdBuffer(buffer: Buffer, fileName = 'invoice.ofd'): ParseResult {
  const errors: string[] = []
  try {
    const zip = new AdmZip(buffer)
    const allEntries = zip.getEntries()
    assertSafeZipEntries(allEntries, 'OFD 发票')
    const xmlEntries = allEntries.filter(e => !e.isDirectory && e.entryName.toLowerCase().endsWith('.xml'))

    if (!xmlEntries.length) {
      return {
        source: 'ofd',
        fields: {},
        confidence: 0,
        errors: ['OFD 内未找到 XML 文件，文件可能损坏或不是标准 OFD'],
      }
    }

    const parsedDocs: Array<{ name: string; xml: string; data?: unknown }> = []
    let actualTotalBytes = 0
    for (const entry of xmlEntries) {
      const rawBuf = safeDecompressEntry(entry, MAX_ARCHIVE_TOTAL_BYTES - actualTotalBytes, 'OFD 发票')
      actualTotalBytes += rawBuf.length
      const xml = rawBuf.toString('utf8')
      try {
        parsedDocs.push({ name: entry.entryName, xml, data: xmlParser.parse(xml) })
      } catch (error) {
        errors.push(`${entry.entryName} XML 解析失败：${error instanceof Error ? error.message : String(error)}`)
        parsedDocs.push({ name: entry.entryName, xml })
      }
    }

    const customFields = extractStructuredCustomData(parsedDocs)
    const pageTexts = parsedDocs.flatMap(doc => collectTextNodes(doc.data)).filter(Boolean)
    const rawTextFromTags = parsedDocs.map(doc => xmlToPlainText(doc.xml)).join('\n')
    const rawText = normalizeText([...pageTexts, rawTextFromTags].join('\n'))
    const coreCount = ['invoiceNo', 'issueDate', 'sellerName', 'totalAmount']
      .filter(k => Boolean((customFields as Record<string, unknown>)[k])).length
    const textFields = coreCount >= 4 ? {} : extractFieldsFromText(rawText, 'ofd')
    const fields = mergeFields(textFields, customFields)

    return {
      source: 'ofd',
      fields,
      confidence: calculateFieldConfidence(fields, 'ofd'),
      rawText,
      errors,
      meta: {
        xmlCount: xmlEntries.length,
        fileName,
        hasCustomData: Object.keys(customFields).length > 0,
      },
    }
  } catch (error) {
    return {
      source: 'ofd',
      fields: {},
      confidence: 0,
      errors: [error instanceof Error ? error.message : String(error)],
    }
  }
}

function extractStructuredCustomData(docs: Array<{ name: string; xml: string; data?: unknown }>): Partial<InvoiceFields> {
  const fields: Partial<InvoiceFields> = {}
  const exactCandidates: Record<string, string> = {}
  const pathEntries: Array<{ path: string; leaf: string; value: string }> = []

  for (const doc of docs) {
    collectStructuredEntries(doc.data, exactCandidates, pathEntries)
    collectCustomDataAttributesFromXml(doc.xml, exactCandidates)
  }

  const get = (...keys: string[]) => lookupExactOrScoped(exactCandidates, pathEntries, keys)
  const getScoped = (scopeRe: RegExp, leafKeys: string[], directKeys: string[]) =>
    lookupExactOrScoped(exactCandidates, pathEntries, directKeys) ?? lookupByPathScope(pathEntries, scopeRe, leafKeys)

  fields.invoiceType = get('发票类型', '票种', 'invoiceType', 'invoicetypecode') || undefined
  fields.invoiceCode = digits(get('发票代码', 'invoiceCode', 'fpdm'), 10, 12)
  fields.invoiceNo = digits(get('发票号码', '发票号', 'invoiceNo', 'fphm'), 8, 20)
  fields.issueDate = dateLike(get('开票日期', '填开日期', 'issueDate', 'kprq'))
  fields.checkCode = digits(get('校验码', 'checkCode', 'jym'), 6, 30)
  fields.buyerName = getScoped(
    /(?:^|\/)(?:buyer|purchaser|gmf|购买方|购方)(?:\/|$)/i,
    ['name', 'mc', '名称', 'buyername', 'gfmc'],
    ['购买方名称', '购方名称', 'buyerName', 'gfmc'],
  )
  fields.buyerTaxNo = taxNoLike(
    getScoped(
      /(?:^|\/)(?:buyer|purchaser|gmf|购买方|购方)(?:\/|$)/i,
      ['taxid', 'taxno', 'nsrsbh', '税号', '纳税人识别号', 'buyertaxid', 'buyertaxno', 'gfsh'],
      ['购买方纳税人识别号', '购方税号', 'buyerTaxNo', 'buyerTaxId', 'gfsh'],
    ),
  )
  fields.sellerName = getScoped(
    /(?:^|\/)(?:seller|vendor|xsf|销售方|销方)(?:\/|$)/i,
    ['name', 'mc', '名称', 'sellername', 'xfmc'],
    ['销售方名称', '销方名称', '代开企业名称', '代开企业', 'sellerName', 'xfmc'],
  )
  fields.sellerTaxNo = taxNoLike(
    getScoped(
      /(?:^|\/)(?:seller|vendor|xsf|销售方|销方)(?:\/|$)/i,
      ['taxid', 'taxno', 'nsrsbh', '税号', '纳税人识别号', 'sellertaxid', 'sellertaxno', 'xfsh'],
      ['销售方纳税人识别号', '销方税号', 'sellerTaxNo', 'sellerTaxId', 'xfsh'],
    ),
  )
  fields.amountWithoutTax = moneyLike(
    get('合计金额', '不含税金额', 'amountWithoutTax', 'taxexclusiveamount', 'totalamountwithouttax', 'hjje'),
  )
  fields.taxAmount = moneyLike(get('合计税额', 'taxAmount', 'totaltaxamount', 'hjse'))
  fields.totalAmount = moneyLike(get('价税合计', '价税合计小写', 'totalAmount', 'taxinclusiveamount', 'jshj'))
  fields.totalAmountCn = get('价税合计大写', '大写金额', 'totalAmountCn', 'jshjdx')
  fields.drawer = get('开票人', 'drawer', 'issuer', 'kpr')
  fields.reviewer = get('复核人', 'reviewer', 'checker', 'fhr')
  fields.payee = fields.sellerName
  fields.remarks = get('备注', 'remarks', 'note', 'bz')

  const items = extractItemsFromStructured(exactCandidates, pathEntries)
  if (items.length) fields.items = items

  return compact(fields)
}

function collectStructuredEntries(
  node: unknown,
  exactOut: Record<string, string>,
  pathOut: Array<{ path: string; leaf: string; value: string }>,
  ancestors: string[] = [],
): void {
  if (node === null || node === undefined) return
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    const value = String(node).trim()
    if (!value || value.length > 500 || ancestors.length === 0) return
    const leaf = normalizeKey(ancestors[ancestors.length - 1])
    const fullPath = ancestors.map(normalizeKey).filter(Boolean).join('/')
    if (leaf && fullPath) pathOut.push({ path: fullPath, leaf, value })
    return
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) => collectStructuredEntries(item, exactOut, pathOut, [...ancestors, String(idx)]))
    return
  }
  if (typeof node === 'object') {
    const record = node as Record<string, unknown>
    const attrName = stringValue(record['@_Name'] ?? record['@_name'] ?? record['@_Key'] ?? record['@_key'])
    const attrValue = stringValue(record['@_Value'] ?? record['@_value'] ?? record['#text'])
    if (attrName && attrValue) exactOut[normalizeKey(attrName)] = attrValue
    for (const [key, value] of Object.entries(record)) {
      if (key.startsWith('@_') || key === '#text') continue
      collectStructuredEntries(value, exactOut, pathOut, [...ancestors, stripXmlNamespace(key)])
    }
  }
}

function stripXmlNamespace(tag: string): string {
  const idx = tag.indexOf(':')
  return idx >= 0 ? tag.slice(idx + 1) : tag
}

function collectCustomDataAttributesFromXml(xml: string, out: Record<string, string>): void {
  const attrPairs = xml.matchAll(/(?:Name|Key|name|key)=["']([^"']+)["'][^>]*(?:Value|value)=["']([^"']+)["']/g)
  for (const match of attrPairs) {
    out[normalizeKey(match[1])] = decodeXml(match[2])
  }
  const customTags = xml.matchAll(/<(?:[^>\/\s:]+:)?CustomDatum[^>]*\bName=["']([^"']+)["'][^>]*>([^<]{1,500})<\/(?:[^>\/\s:]+:)?CustomDatum>/gi)
  for (const match of customTags) {
    const val = decodeXml(match[2]).trim()
    if (val) out[normalizeKey(match[1])] = val
  }
}

function collectTextNodes(node: unknown): string[] {
  const values: string[] = []
  const walk = (current: unknown, key = '') => {
    if (current === null || current === undefined) return
    if (typeof current === 'string' || typeof current === 'number') {
      const value = String(current).trim()
      if (value && !key.startsWith('@_')) values.push(value)
      return
    }
    if (Array.isArray(current)) {
      current.forEach(item => walk(item, key))
      return
    }
    if (typeof current === 'object') {
      for (const [childKey, childValue] of Object.entries(current as Record<string, unknown>)) {
        if (childKey.startsWith('@_')) continue
        walk(childValue, childKey)
      }
    }
  }
  walk(node)
  return values
}

function xmlToPlainText(xml: string): string {
  return decodeXml(
    xml
      .replace(/<\?xml[^>]*>/g, ' ')
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
      .replace(/<[^>]+>/g, '\n')
      .replace(/\n{2,}/g, '\n'),
  )
}

function extractItemsFromStructured(
  exactCandidates: Record<string, string>,
  pathEntries: Array<{ path: string; leaf: string; value: string }>,
): InvoiceItem[] {
  const rows: Record<string, InvoiceItem> = {}
  const assignField = (idx: string, fieldHint: string, value: string) => {
    rows[idx] ||= {}
    if (/名称|项目|货物|劳务|service|name|item|xmmc/i.test(fieldHint)) rows[idx].name ||= value
    else if (/规格|型号|spec/i.test(fieldHint)) rows[idx].spec = value
    else if (/单位|measurement|unit/i.test(fieldHint) && !/price|单价/i.test(fieldHint)) rows[idx].unit = value
    else if (/数量|quantity|sl/i.test(fieldHint) && !/税率|rate|slv/i.test(fieldHint)) rows[idx].quantity = value
    else if (/单价|unitprice|price|dj/i.test(fieldHint)) rows[idx].unitPrice = moneyLike(value) || value
    else if (/金额|amount|je/i.test(fieldHint) && !/税|tax|se/i.test(fieldHint)) rows[idx].amount = moneyLike(value) || value
    else if (/税率|taxrate|rate|slv/i.test(fieldHint)) rows[idx].taxRate = value
    else if (/税额|taxamount|tax|se/i.test(fieldHint)) rows[idx].taxAmount = moneyLike(value) || value
  }

  for (const [key, value] of Object.entries(exactCandidates)) {
    const idx = key.match(/(?:明细|项目|item|mx|sp).*?(\d+)/i)?.[1] || key.match(/_(\d+)$/)?.[1]
    if (idx) assignField(idx, key, value)
  }
  let fallbackGoodsSeq = 0
  for (const entry of pathEntries) {
    if (!/(?:^|\/)(?:goodsinfo|goodsinfos|item|items|detail|mx|明细|项目)(?:\/|$)/i.test(entry.path)) continue
    const segIdx = entry.path.match(/\/(\d+)\/[^/]+$/)?.[1]
    const idx = segIdx ?? String(fallbackGoodsSeq)
    if (!segIdx && /item|name|xmmc|名称/.test(entry.leaf) && rows[idx]?.name) {
      fallbackGoodsSeq += 1
      assignField(String(fallbackGoodsSeq), entry.leaf, entry.value)
    } else {
      assignField(idx, entry.leaf, entry.value)
    }
  }
  return Object.values(rows).filter(item => item.name || item.amount).slice(0, 100)
}

function isNonHeaderScope(pathText: string): boolean {
  return /(?:^|\/)(?:goodsinfo|goodsinfos|item|items|detail|mx|明细)(?:\/|$)/i.test(pathText)
}

function lookupExactOrScoped(
  exactCandidates: Record<string, string>,
  pathEntries: Array<{ path: string; leaf: string; value: string }>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const normalized = normalizeKey(key)
    if (!normalized) continue
    if (exactCandidates[normalized]) return exactCandidates[normalized]
    const fromPath = pathEntries.find(
      entry => !isNonHeaderScope(entry.path) && (entry.leaf === normalized || entry.path.endsWith(`/${normalized}`)),
    )
    if (fromPath) return fromPath.value
  }
  return undefined
}

function lookupByPathScope(
  pathEntries: Array<{ path: string; leaf: string; value: string }>,
  scopeRe: RegExp,
  leafKeys: string[],
): string | undefined {
  const normalizedLeaves = new Set(leafKeys.map(normalizeKey).filter(Boolean))
  for (const entry of pathEntries) {
    if (isNonHeaderScope(entry.path)) continue
    if (scopeRe.test(entry.path) && normalizedLeaves.has(entry.leaf)) return entry.value
  }
  return undefined
}

function normalizeKey(key: string): string {
  return String(key || '').replace(/^@_/, '').replace(/[\s:_.-]/g, '').toLowerCase()
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).trim()
    return text || undefined
  }
  return undefined
}

function digits(input?: string, min = 1, max = 30): string | undefined {
  if (!input) return undefined
  return String(input).replace(/\s/g, '').match(new RegExp(`\\d{${min},${max}}`))?.[0]
}

function taxNoLike(input?: string): string | undefined {
  if (!input) return undefined
  return String(input).toUpperCase().replace(/\s/g, '').match(/[A-Z0-9]{15,20}/)?.[0]
}

function moneyLike(input?: string): string | undefined {
  if (!input) return undefined
  const match = String(input).replace(/,/g, '').match(/[-+]?\d+(?:\.\d+)?/)
  if (!match) return undefined
  const num = Number(match[0])
  return Number.isFinite(num) ? num.toFixed(2) : undefined
}

function dateLike(input?: string): string | undefined {
  if (!input) return undefined
  const match = String(input).match(/(\d{4})\D?(\d{1,2})\D?(\d{1,2})/)
  if (!match) return undefined
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`
}

function mergeFields(primary: Partial<InvoiceFields>, secondary: Partial<InvoiceFields>): Partial<InvoiceFields> {
  const merged: Partial<InvoiceFields> = { ...primary }
  for (const [key, value] of Object.entries(secondary) as Array<[keyof InvoiceFields, unknown]>) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    merged[key] = value as never
  }
  return compact(merged)
}

function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value) && value.length === 0) continue
    out[key] = value
  }
  return out as T
}

function decodeXml(input: string): string {
  return String(input || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}
