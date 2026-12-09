// 差旅四张单据的字段级套打模板解析与应用（移植自工资报账桌面端）。
import { fitElementTextToBox } from './template-text-fit'
import type { TravelPrintApplication } from './travel-school-forms'

export const TRAVEL_TEMPLATE_TYPES = ['approval', 'reimbursement', 'school-expense', 'school-audit'] as const
export type TravelTemplateType = typeof TRAVEL_TEMPLATE_TYPES[number]
export type FieldAdjustment = {
  x: number
  y: number
  fontPt: number | null
  widthMm: number | null
  heightMm: number | null
  align: 'original' | 'left' | 'center' | 'right'
  wrap: boolean
}
export type TravelFieldTemplate = { fields: Record<string, FieldAdjustment>; background?: string; rowGapMm?: number }
export type TravelTemplates = { version: 1; forms: Record<TravelTemplateType, TravelFieldTemplate> }
export const MM_PX = 96 / 25.4
export const defaultFieldAdjustment = (): FieldAdjustment => ({
  x: 0,
  y: 0,
  fontPt: null,
  widthMm: null,
  heightMm: null,
  align: 'original',
  wrap: false,
})

export function emptyTravelTemplates(): TravelTemplates {
  return { version: 1, forms: { approval: { fields: {} }, reimbursement: { fields: {} }, 'school-expense': { fields: {} }, 'school-audit': { fields: {} } } }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('打印模板结构无效')
  return value as Record<string, unknown>
}
function number(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error('打印模板数值超出允许范围')
  return value
}

/** 只接受数值排版，不接受自定义 HTML、CSS、字段绑定或计算公式。 */
export function parseTravelTemplates(value: unknown): TravelTemplates {
  if (value === undefined) return emptyTravelTemplates()
  const raw = object(value)
  if (raw.version !== 1) throw new Error('打印模板版本不受支持，请保留原配置并联系维护人员')
  const forms = object(raw.forms)
  const result = emptyTravelTemplates()
  for (const type of TRAVEL_TEMPLATE_TYPES) {
    const form = object(forms[type])
    const fields = object(form.fields)
    if (form.rowGapMm !== undefined) result.forms[type].rowGapMm = number(form.rowGapMm, -3, 8)
    if (Object.keys(fields).length > 300) throw new Error('模板字段过多')
    for (const [key, rawField] of Object.entries(fields)) {
      if (!/^(?:(?:div|table|tbody|tr|td|span|section):[1-9]\d{0,2})(?:\/(?:div|table|tbody|tr|td|span|section):[1-9]\d{0,2}){0,11}$/.test(key)) {
        throw new Error('模板字段位置无效')
      }
      const field = object(rawField)
      const align = field.align
      if (align !== 'original' && align !== 'left' && align !== 'center' && align !== 'right') throw new Error('模板对齐方式无效')
      result.forms[type].fields[key] = {
        x: number(field.x, -50, 50), y: number(field.y, -50, 50),
        fontPt: field.fontPt === null ? null : number(field.fontPt, 6, 24),
        widthMm: field.widthMm === null ? null : number(field.widthMm, 1, 220),
        heightMm: field.heightMm === undefined || field.heightMm === null ? null : number(field.heightMm, 2, 140),
        align,
        wrap: field.wrap === true,
      }
    }
    if (form.background !== undefined) {
      if (typeof form.background !== 'string' || form.background.length > 1400000 || !/^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(form.background)) {
        throw new Error('模板底图只允许不超过 1MB 的 PNG/JPEG 图片')
      }
      result.forms[type].background = form.background
    }
  }
  return result
}

export function moveTemplateField(field: FieldAdjustment, x: number, y: number): FieldAdjustment {
  const clamp = (n: number) => Math.round(Math.max(-50, Math.min(50, n)) * 10) / 10
  return { ...field, x: clamp(field.x + x), y: clamp(field.y + y) }
}

/** 编辑器专用虚构数据，只传给原打印生成函数，绝不调用业务保存/导入接口。 */
export function travelTemplateSample(): TravelPrintApplication {
  const lines = Array.from({ length: 6 }, (_, i) => ({
    travel_date: `2026-09-${10 + i}`, start_place: '示例甲地', end_place: '示例乙地',
    purpose: '示例培训', days: 2, hotel_nights: 1, allowance_standard: 80, allowance_amount: 160,
    transport_fee: 120, hotel_fee: 180, meal_allowance: 200, city_transport_fee: 20, insurance_fee: 5,
    meeting_fee: 10, ticket_fee: 5, line_amount: 700, sort_order: i,
  }))
  return {
    uid: 'sample', application_no: '模板预览示例', school_id: '-1', school_name: '示例学校', unit_name: '示例学校',
    applicant_name: '示例人员', department: '示例部门', transport: '汽车', traveler_count: 1, status: 'registered',
    total_days: 12, total_amount: 4200, remark: '仅用于模板预览', created_at: '2026-09-10', lines,
  }
}

export type TemplateFieldGroup = { key: string; label: string; element: HTMLElement; values: HTMLElement[]; page: HTMLElement }
const PAGE_SELECTOR = '.sp-half, .bx-page, .school-form'

function fieldPath(element: HTMLElement, page: HTMLElement): string {
  const parts: string[] = []
  let node: HTMLElement | null = element
  while (node && node !== page) {
    const siblings = Array.from(node.parentElement!.children).filter(sibling => sibling.tagName === node!.tagName && !sibling.hasAttribute('data-template-output'))
    parts.unshift(`${node.tagName.toLowerCase()}:${siblings.indexOf(node) + 1}`)
    node = node.parentElement
  }
  return parts.join('/')
}

export function collectTemplateFields(root: HTMLElement): TemplateFieldGroup[] {
  const groups: TemplateFieldGroup[] = []
  for (const page of root.querySelectorAll<HTMLElement>(PAGE_SELECTOR)) {
    const parents = new Map<HTMLElement, HTMLElement[]>()
    for (const value of page.querySelectorAll<HTMLElement>('.tv-v:not([data-template-output])')) {
      const parent = value.closest<HTMLElement>('td') || value.parentElement!
      const values = parents.get(parent) || []
      values.push(value)
      parents.set(parent, values)
    }
    for (const [element, values] of parents) {
      const cell = element.closest('td')
      const row = cell?.parentElement
      const fixed = element.cloneNode(true) as HTMLElement
      fixed.querySelectorAll('.tv-v').forEach(value => value.remove())
      let label = (fixed.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 30)
      if (!label && cell && row) {
        const cells = Array.from(row.children)
        const index = cells.indexOf(cell)
        const previous = cells[index - 1]
        if (previous && !previous.querySelector('.tv-v')) label = (previous.textContent || '').replace(/\s+/g, '').slice(0, 20)
        if (!label) label = `第 ${Array.from(row.parentElement!.children).indexOf(row) + 1} 行 · 第 ${index + 1} 格`
      }
      const baseLabel = label || '填写内容'
      if (values.length <= 1) {
        groups.push({ key: fieldPath(element, page), label: baseLabel, element, values, page })
      } else {
        const isRouteRow = Boolean(row?.classList.contains('sp-r-route'))
        values.forEach((value, idx) => {
          const subLabel =
            isRouteRow && values.length === 2
              ? (idx === 0 ? '出差地点 · 起点' : '出差地点 · 至点')
              : `${baseLabel} · 第 ${idx + 1} 项`
          groups.push({ key: fieldPath(value, page), label: subLabel, element, values: [value], page })
        })
      }
    }
  }
  return groups
}

const originalOpacity = new WeakMap<HTMLElement, { value: string; priority: string }>()

export function clearTemplateLayout(root: HTMLElement): void {
  root.querySelectorAll('[data-template-output]').forEach(value => value.remove())
  for (const value of root.querySelectorAll<HTMLElement>('[data-template-placeholder]')) {
    const opacity = originalOpacity.get(value)
    if (opacity?.value) value.style.setProperty('opacity', opacity.value, opacity.priority)
    else value.style.removeProperty('opacity')
    value.removeAttribute('data-template-placeholder')
    originalOpacity.delete(value)
  }
}

/** 保留原值占位，用绝对定位的文字层调整排版，字号/宽度不会撑高原表格或改变分页。 */
export function applyTravelTemplate(root: HTMLElement, template: TravelFieldTemplate): void {
  clearTemplateLayout(root)
  const groups = collectTemplateFields(root)
  for (const group of groups) {
    const rows = Array.from(group.page.querySelectorAll('tr.sf-trip, tr.bx-r-data.bx-line-shift')).filter(row => !row.querySelector('.bx-subtotal-label'))
    const row = group.element.closest('tr')
    const rowIndex = row ? rows.indexOf(row) : -1
    const rowShift = rowIndex > 0 ? rowIndex * (template.rowGapMm || 0) : 0
    const saved = template.fields[group.key] ?? template.fields[fieldPath(group.element, group.page)]
    const adjustment = saved || (rowShift ? defaultFieldAdjustment() : undefined)
    if (!adjustment) continue
    const pageRect = group.page.getBoundingClientRect()
    const pageWidth = group.page.offsetWidth
    if (!pageWidth || !pageRect.width) throw new Error('无法测量打印模板，请重新打开预览')
    const scale = pageRect.width / pageWidth
    group.page.style.position = 'relative'
    const items = group.values.map(value => ({ value, rect: value.getBoundingClientRect(), css: getComputedStyle(value) }))
    const left = Math.min(...items.map(item => item.rect.left))
    const right = Math.max(...items.map(item => item.rect.right))
    const widthScale = adjustment.widthMm === null || right <= left ? 1 : adjustment.widthMm * MM_PX * scale / (right - left)
    for (const { value, rect, css } of items) {
      const output = root.ownerDocument.createElement('span')
      output.className = 'tv-v'
      output.setAttribute('data-template-output', group.key)
      output.textContent = value.textContent
      const widthPx = rect.width / scale * widthScale
      const heightPx = adjustment.heightMm !== null ? adjustment.heightMm * MM_PX : rect.height / scale
      const baseFontPt = adjustment.fontPt !== null ? adjustment.fontPt : (parseFloat(css.fontSize) || 13.33) * 72 / 96
      Object.assign(output.style, {
        position: 'absolute', display: 'block', margin: '0', padding: '0', border: '0', boxSizing: 'border-box',
        whiteSpace: adjustment.wrap ? 'pre-wrap' : 'nowrap',
        wordBreak: adjustment.wrap ? 'break-word' : 'normal',
        overflowWrap: adjustment.wrap ? 'anywhere' : 'normal',
        left: `${(left - pageRect.left + (rect.left - left) * widthScale) / scale + adjustment.x * MM_PX}px`,
        top: `${(rect.top - pageRect.top) / scale + (adjustment.y + rowShift) * MM_PX}px`,
        width: `${widthPx}px`,
        height: `${heightPx}px`,
        lineHeight: adjustment.wrap ? '1.25' : `${heightPx}px`,
        fontFamily: css.fontFamily, fontWeight: css.fontWeight, fontStyle: css.fontStyle, color: css.color,
        fontSize: `${baseFontPt}pt`,
        textAlign: adjustment.align === 'original' ? css.textAlign : adjustment.align,
        overflow: 'hidden', zIndex: '2',
      })
      originalOpacity.set(value, { value: value.style.getPropertyValue('opacity'), priority: value.style.getPropertyPriority('opacity') })
      value.style.setProperty('opacity', '0', 'important')
      value.setAttribute('data-template-placeholder', '')
      group.page.appendChild(output)
      fitElementTextToBox(output, baseFontPt, { wrap: adjustment.wrap })
    }
  }
}
