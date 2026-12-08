import { calculateFieldConfidence, extractFieldsFromText, normalizeText } from './patterns.js'
import type { ParseResult } from './types.js'

interface PdfParseResult {
  numpages: number
  text: string
  info?: Record<string, unknown>
}

// Directly require pdf-parse/lib/pdf-parse.js to avoid pdf-parse/index.js debug self-test behavior.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse/lib/pdf-parse.js') as (buffer: Buffer) => Promise<PdfParseResult>

export async function parsePdfBuffer(buffer: Buffer): Promise<ParseResult> {
  try {
    const parsed = await pdfParse(buffer)
    const rawText = normalizeText(parsed.text || '')
    if (!rawText) {
      return {
        source: 'pdf',
        fields: {},
        confidence: 0.05,
        rawText,
        errors: ['PDF 未抽取到文本（可能是扫描图片版 PDF），请对照预览手工补录票面信息'],
        meta: { pages: parsed.numpages, info: parsed.info },
      }
    }
    const fields = extractFieldsFromText(rawText, 'pdf')
    return {
      source: 'pdf',
      fields,
      confidence: calculateFieldConfidence(fields, 'pdf'),
      rawText,
      errors: [],
      meta: { pages: parsed.numpages, info: parsed.info },
    }
  } catch (error) {
    return {
      source: 'pdf',
      fields: {},
      confidence: 0,
      errors: [error instanceof Error ? error.message : String(error)],
    }
  }
}
