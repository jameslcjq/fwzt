import type { ConfidenceTier, FieldMismatch, InvoiceFields, MergedResult, ParseResult, ParseSource } from './types.js'
import {
  normalizeAmount,
  normalizeCompanyName,
  normalizeDate,
  normalizeInvoiceNo,
  normalizeTaxNo,
} from './patterns.js'

const REQUIRED_FIELDS: Array<keyof InvoiceFields> = ['invoiceNo', 'issueDate', 'sellerName', 'totalAmount']
const TIER1_SOURCES: ParseSource[] = ['ofd', 'pdf', 'qr']
const TIER2_SOURCES: ParseSource[] = ['ocr', 'api']

const FIELD_PREFERRED_SOURCES: Record<string, ParseSource[]> = {
  invoiceCode: ['qr', 'ofd', 'pdf'],
  invoiceNo: ['qr', 'ofd', 'pdf'],
  checkCode: ['qr', 'ofd', 'pdf'],
  issueDate: ['qr', 'ofd', 'pdf'],
  totalAmount: ['qr', 'ofd', 'pdf'],
  totalAmountCn: ['ofd', 'pdf'],
  amountWithoutTax: ['ofd', 'pdf'],
  taxAmount: ['ofd', 'pdf'],
  sellerName: ['ofd', 'pdf', 'qr'],
  sellerTaxNo: ['ofd', 'pdf'],
  sellerAddressPhone: ['ofd', 'pdf'],
  sellerBankAccount: ['ofd', 'pdf'],
  buyerName: ['ofd', 'pdf'],
  buyerTaxNo: ['ofd', 'pdf'],
  buyerAddressPhone: ['ofd', 'pdf'],
  buyerBankAccount: ['ofd', 'pdf'],
  payee: ['ofd', 'pdf'],
  reviewer: ['ofd', 'pdf'],
  drawer: ['ofd', 'pdf'],
  remarks: ['ofd', 'pdf'],
  items: ['ofd', 'pdf'],
  invoiceType: ['qr', 'ofd', 'pdf'],
}

export interface ConfidenceContext {
  bankAccountMatched?: boolean
  hasHistoryMatch?: boolean
  isDuplicate?: boolean
}

function hasPdfText(results: ParseResult[]): boolean {
  const pdfResult = results.find(r => r.source === 'pdf')
  if (!pdfResult) return false
  return (pdfResult.confidence || 0) >= 0.3 && Object.keys(pdfResult.fields || {}).length >= 2
}

function getConfidenceTier(
  results: ParseResult[],
  mismatchCount: number,
  missingRequiredCount: number,
  ctx: ConfidenceContext = {},
): ConfidenceTier {
  const hasOfdOrNativePdf = results.some(
    r => (r.source === 'ofd' || (r.source === 'pdf' && hasPdfText([r]))) && r.confidence >= 0.3,
  )
  const hasQr = results.some(r => r.source === 'qr' && r.confidence > 0)
  const hasAnyOcr = results.some(r => r.source === 'ocr' || r.source === 'api')
  const hasStructuredAmount = results.some(r => TIER1_SOURCES.includes(r.source) && r.fields?.totalAmount)
  const hasStructuredIdentity = results.some(r => TIER1_SOURCES.includes(r.source) && r.fields?.invoiceNo && r.fields?.issueDate)
  const hasStructuredPayee = results.some(r => TIER1_SOURCES.includes(r.source) && r.fields?.sellerName)
  const ocrHasPayee = results.some(r => TIER2_SOURCES.includes(r.source) && r.fields?.sellerName)
  const qrFields = results.find(r => r.source === 'qr')?.fields || {}
  const qrHasCore = Boolean(qrFields.invoiceNo && qrFields.issueDate && qrFields.totalAmount)

  if (ctx.isDuplicate || mismatchCount >= 2) return 'D'
  if (mismatchCount > 0 && hasStructuredAmount) {
    const tier1Mismatch = results.filter(r => TIER1_SOURCES.includes(r.source) && r.fields?.totalAmount).length > 1
    if (tier1Mismatch) return 'D'
  }

  const bankOk = ctx.bankAccountMatched || ctx.hasHistoryMatch
  const payeeFromTier1 = hasStructuredPayee
  const payeeFromOcr = !payeeFromTier1 && ocrHasPayee

  if (mismatchCount === 0 && missingRequiredCount === 0 && bankOk) {
    if (hasOfdOrNativePdf && hasQr && qrHasCore) return 'A+'
    if (hasQr && qrHasCore && hasStructuredAmount && payeeFromOcr && bankOk) return 'A+'
    if (ctx.hasHistoryMatch && hasStructuredAmount && hasStructuredIdentity) return 'A+'
  }

  if (mismatchCount === 0 && missingRequiredCount === 0) {
    if (hasOfdOrNativePdf && hasStructuredPayee && bankOk) return 'A'
    if (hasQr && qrHasCore && hasStructuredAmount && payeeFromOcr) return 'A'
    if (hasQr && qrHasCore && hasStructuredAmount && bankOk) return 'A'
    if (hasOfdOrNativePdf && hasStructuredPayee && !bankOk) return 'B'
  }

  if (hasQr && qrHasCore && mismatchCount === 0) return 'B'
  if (hasAnyOcr && missingRequiredCount <= 1 && mismatchCount === 0) return 'B'
  if ((hasOfdOrNativePdf || hasQr) && missingRequiredCount <= 1) return 'B'
  return 'C'
}

function sourcePriorityWeight(source: ParseSource, fieldKey?: string): number {
  const baseWeight = TIER1_SOURCES.includes(source) ? 0.18 : TIER2_SOURCES.includes(source) ? 0.06 : 0.02
  const preferred = FIELD_PREFERRED_SOURCES[fieldKey || '']
  if (preferred) {
    const idx = preferred.indexOf(source)
    if (idx >= 0) return baseWeight + (preferred.length - idx) * 0.03
    return baseWeight * 0.5
  }
  return baseWeight
}

export function mergeAndValidate(results: ParseResult[], ctx?: ConfidenceContext): MergedResult {
  const useful = results.filter(r => r && r.fields && Object.keys(r.fields).length > 0)
  const fields: Partial<InvoiceFields> = {}
  const mismatch: FieldMismatch[] = []
  const fieldSources: Record<string, ParseSource> = {}

  const keys = new Set<string>()
  useful.forEach(result => Object.keys(result.fields).forEach(key => keys.add(key)))

  for (const key of keys) {
    if (key === 'items') {
      const best = bestValueForKey(useful, key)
      if (best) {
        ;(fields as Record<string, unknown>)[key] = best.value
        fieldSources[key] = best.source
      }
      continue
    }

    const values = collectComparableValues(useful, key)
    if (!values.length) continue

    const groups = groupEquivalentValues(key, values)
    groups.sort((a, b) => b.score - a.score)
    const winner = groups[0]
    ;(fields as Record<string, unknown>)[key] = winner.displayValue
    fieldSources[key] = winner.source

    if (groups.length > 1) {
      mismatch.push({
        field: key,
        values: groups.map(group => ({
          source: group.source,
          value: group.displayValue,
          confidence: group.score,
        })),
      })
    }
  }

  const missingRequiredFields = REQUIRED_FIELDS.filter(field => !fields[field]).map(String)
  const confidence = calculateMergedConfidence(useful, mismatch.length, missingRequiredFields.length)
  const tier = getConfidenceTier(results, mismatch.length, missingRequiredFields.length, ctx || {})
  const verify_source = JSON.stringify(Array.from(new Set(results.map(r => r.source))))
  const verify_status = mismatch.length ? 'conflict' : missingRequiredFields.length ? 'pending' : 'auto'

  return {
    fields,
    results,
    confidence,
    mismatch,
    verify_status,
    verify_source,
    isComplete: missingRequiredFields.length === 0,
    missingRequiredFields,
    meta: { tier, fieldSources },
  }
}

function collectComparableValues(results: ParseResult[], key: string) {
  return results
    .map(result => ({
      source: result.source,
      rawValue: (result.fields as Record<string, unknown>)[key],
      normalizedValue: normalizeFieldValue(key, (result.fields as Record<string, unknown>)[key]),
      confidence: result.confidence || 0,
    }))
    .filter(item => item.rawValue !== undefined && item.rawValue !== null && item.rawValue !== '' && item.normalizedValue !== undefined)
}

function groupEquivalentValues(key: string, values: ReturnType<typeof collectComparableValues>) {
  const groups: Array<{ normalizedValue: unknown; displayValue: unknown; source: ParseSource; score: number }> = []
  for (const value of values) {
    const group = groups.find(g => isSameFieldValue(key, g.normalizedValue, value.normalizedValue))
    if (group) {
      group.score += value.confidence + sourcePriorityWeight(value.source, key)
      if (sourcePriorityWeight(value.source, key) > sourcePriorityWeight(group.source, key)) {
        group.source = value.source
        group.displayValue = value.rawValue
      }
    } else {
      groups.push({
        normalizedValue: value.normalizedValue,
        displayValue: value.rawValue,
        source: value.source,
        score: value.confidence + sourcePriorityWeight(value.source, key),
      })
    }
  }
  return groups
}

function bestValueForKey(results: ParseResult[], key: string): { value: unknown; source: ParseSource } | undefined {
  return results
    .filter(r => (r.fields as Record<string, unknown>)[key] !== undefined)
    .sort((a, b) => (b.confidence + sourcePriorityWeight(b.source, key)) - (a.confidence + sourcePriorityWeight(a.source, key)))
    .map(r => ({ value: (r.fields as Record<string, unknown>)[key], source: r.source }))[0]
}

function normalizeFieldValue(key: string, value: unknown): unknown {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  if (/amount|tax/i.test(key) || ['totalAmount', 'taxAmount', 'amountWithoutTax'].includes(key)) return normalizeAmount(String(value))
  if (/date/i.test(key) || key === 'issueDate') return normalizeDate(String(value)) || String(value).trim()
  if (/taxno/i.test(key) || /TaxNo/.test(key)) return normalizeTaxNo(String(value))
  if (/invoiceNo/i.test(key) || key === 'invoiceNo') return normalizeInvoiceNo(String(value))
  if (/name/i.test(key) || /Name/.test(key)) return normalizeCompanyName(String(value)) || String(value).replace(/\s/g, '')
  if (typeof value === 'string') return value.replace(/\s/g, '').toUpperCase()
  return value
}

function isSameFieldValue(key: string, a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return false
  if (/amount|tax/i.test(key) || ['totalAmount', 'taxAmount', 'amountWithoutTax'].includes(key)) {
    const na = Number(a)
    const nb = Number(b)
    if (Number.isFinite(na) && Number.isFinite(nb)) return Math.abs(na - nb) <= 0.01
  }
  if (/name/i.test(key) || /Name/.test(key)) return levenshtein(String(a), String(b)) <= 2
  return String(a) === String(b)
}

function calculateMergedConfidence(results: ParseResult[], mismatchCount: number, missingCount: number): number {
  if (!results.length) return 0
  const tier1Results = results.filter(r => TIER1_SOURCES.includes(r.source))
  const base = tier1Results.length > 0
    ? tier1Results.reduce((sum, r) => sum + (r.confidence || 0), 0) / tier1Results.length
    : Math.max(...results.map(r => r.confidence || 0))
  const crossSourceBoost = Math.min(0.12, Math.max(0, results.length - 1) * 0.03)
  const tier1Boost = Math.min(0.08, tier1Results.length * 0.04)
  const penalty = mismatchCount * 0.15 + missingCount * 0.10
  return Math.max(0.01, Math.min(0.99, Number((base + crossSourceBoost + tier1Boost - penalty).toFixed(2))))
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0))
  for (let i = 0; i <= m; i += 1) dp[i][0] = i
  for (let j = 0; j <= n; j += 1) dp[0][j] = j
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}
