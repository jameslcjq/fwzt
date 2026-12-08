// 差旅纸质单据的公共小工具：转义、套打值包装、人民币大写（移植自工资报账桌面端）。

const ADMIN_SUFFIX = /(?:壮族自治区|回族自治区|维吾尔自治区|特别行政区|自治区|自治县|自治州|街道|地区|盟|旗|省|市|区|县|镇|乡)$/u

export function lastPlaceSegment(value: unknown): string {
  const parts = String(value ?? '').trim().split(/\s+/).filter(Boolean)
  const last = parts.length ? parts[parts.length - 1] : ''
  const trimmed = last.replace(ADMIN_SUFFIX, '')
  return trimmed || last
}

export function printedValueAt(content: unknown, dx = 0, dy = 0): string {
  const text = String(content ?? '')
  if (text === '') return ''
  if (!dx && !dy) return printedValue(text)
  return `<span class="tv-v" style="position:relative;left:${dx}mm;top:${dy}mm">${text}</span>`
}

const MM_PER_PT = 0.3528

export function textUnits(text: string): number {
  return [...text].reduce((sum, ch) => sum + ((ch.charCodeAt(0) < 256) ? 0.5 : 1), 0)
}

export function fitFontPt(text: string, widthMm: number, basePt: number, minPt = 6): number {
  const units = textUnits(text)
  if (!units || !(widthMm > 0)) return basePt
  const fit = widthMm / (units * MM_PER_PT)
  return Math.max(minPt, Math.min(basePt, Math.floor(fit * 2) / 2))
}

export function clipToWidth(text: string, widthMm: number, pt: number): string {
  if (!(widthMm > 0) || !(pt > 0)) return text
  const budget = widthMm / (pt * MM_PER_PT)
  if (textUnits(text) <= budget) return text
  let used = 1
  let kept = ''
  for (const ch of text) {
    const width = (ch.charCodeAt(0) < 256) ? 0.5 : 1
    if (used + width > budget) break
    used += width
    kept += ch
  }
  return kept + '…'
}

export function printedValueFit(
  content: unknown,
  widthMm: number,
  basePt: number,
  options: { minPt?: number; dx?: number; dy?: number; className?: string } = {},
): string {
  const raw = String(content ?? '')
  if (raw === '') return ''
  const { minPt = 6, dx = 0, dy = 0, className = '' } = options
  const pt = fitFontPt(raw, widthMm, basePt, minPt)
  const text = escapeFormHtml(clipToWidth(raw, widthMm, pt))
  const shift = dx || dy ? `position:relative;left:${dx}mm;top:${dy}mm;` : ''
  return `<span class="tv-v${className ? ' ' + className : ''}" style="${shift}font-size:${pt}pt">${text}</span>`
}

export function toFiniteNumber(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

export function printedAmount(value: unknown): string {
  const n = toFiniteNumber(value)
  if (n === 0) return ''
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

export function escapeFormHtml(value: unknown): string {
  return String(value ?? '').replace(
    /[&<>"']/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!),
  )
}

export function printedValue(content: unknown): string {
  const text = String(content ?? '')
  return text === '' ? '' : `<span class="tv-v">${text}</span>`
}

export function rmbUpper(value: number): string {
  const cents = Math.round(toFiniteNumber(value) * 100)
  if (cents <= 0) return '零元整'
  const D = '零壹贰叁肆伍陆柒捌玖'
  const U1 = ['', '拾', '佰', '仟']
  const U2 = ['', '万', '亿']
  let yuanPart = Math.floor(cents / 100)
  const jiao = Math.floor((cents % 100) / 10)
  const fen = cents % 10
  let text = ''
  let sec = 0
  let needZero = false
  while (yuanPart > 0) {
    const part = yuanPart % 10000
    if (part > 0) {
      let partText = ''
      let p = part
      let zero = false
      for (let i = 0; p > 0; i++) {
        const d = p % 10
        if (d === 0) {
          if (partText) zero = true
        } else {
          partText = D[d] + U1[i] + (zero ? '零' : '') + partText
          zero = false
        }
        p = Math.floor(p / 10)
      }
      text = partText + U2[sec] + (needZero ? '零' : '') + text
      needZero = part < 1000
    } else if (text) {
      needZero = true
    }
    yuanPart = Math.floor(yuanPart / 10000)
    sec += 1
  }
  let result = (text || '零') + '元'
  if (jiao === 0 && fen === 0) return result + '整'
  if (jiao > 0) result += D[jiao] + '角'
  else result += '零'
  if (fen > 0) result += D[fen] + '分'
  return result
}
