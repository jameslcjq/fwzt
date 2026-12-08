import { extname } from 'node:path'
import { bufferLooksLikeOfd, parseOfdBuffer } from './ofd-parser.js'
import { parsePdfBuffer } from './pdf-parser.js'
import type { FileSniffResult, MergedResult, ParseResult } from './types.js'
import { mergeAndValidate } from './validator.js'

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp', '.tif', '.tiff'])

export function sniffBuffer(buffer: Buffer, fileName: string): FileSniffResult {
  const ext = extname(fileName || '').toLowerCase()
  const head = buffer.subarray(0, 16)
  const magicHex = head.toString('hex')
  const ascii = head.toString('ascii')
  const isPdf = ascii.startsWith('%PDF')
  const isZipLike = magicHex.startsWith('504b0304') || magicHex.startsWith('504b0506') || magicHex.startsWith('504b0708')
  const isOfd = !isPdf && (ext === '.ofd' || (isZipLike && bufferLooksLikeOfd(buffer)))
  const isImage =
    !isPdf &&
    !isOfd &&
    (magicHex.startsWith('89504e47') ||
      magicHex.startsWith('ffd8ff') ||
      magicHex.startsWith('424d') ||
      magicHex.startsWith('52494646') ||
      IMAGE_EXTS.has(ext))
  return { ext, magicHex, isPdf, isZipLike, isOfd, isImage }
}

export async function parseInvoiceBuffer(buffer: Buffer, fileName: string): Promise<{
  sniff: FileSniffResult
  merged: MergedResult
}> {
  const sniff = sniffBuffer(buffer, fileName)
  const results: ParseResult[] = []

  if (sniff.isPdf) {
    results.push(await parsePdfBuffer(buffer))
  } else if (sniff.isOfd) {
    results.push(parseOfdBuffer(buffer, fileName))
  } else if (sniff.isImage) {
    results.push({
      source: 'manual',
      fields: {},
      confidence: 0,
      errors: ['图片发票已保存附件，请对照右侧预览手工填写票面信息'],
      meta: { ...sniff },
    })
  } else {
    results.push({
      source: 'manual',
      fields: {},
      confidence: 0,
      errors: [`不支持自动解析的文件格式：${sniff.ext || '未知'}`],
      meta: { ...sniff },
    })
  }

  return { sniff, merged: mergeAndValidate(results) }
}

export * from './types.js'
export * from './validator.js'
