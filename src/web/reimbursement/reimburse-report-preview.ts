// Real-DOM pagination measurer for 《报账明细表》(ported from E:\工资报账 reimbursementReportPreview.ts).
// Supports full A4 (210×297 mm) and Small Paper / Top-half cut (210×130 mm on A4 feed).

export type ReimbursePaperKind = 'a4' | 'small'

export interface ReimburseDetailPrintLayout {
  paper: ReimbursePaperKind
  fontFamily: string
  scalePercent: number
  offsetXmm: number
  offsetYmm: number
  marginTopBottomMm: number
  marginSideMm: number
}

export interface ReimbursePreviewResult {
  pageCount: number
  error: string
}

const PAPER_WIDTH_MM = 210
const PAPER_HEIGHT_MM = 297
const PIXEL_TOLERANCE = 1.5

export const PRINT_FONT_OPTIONS: ReadonlyArray<{ label: string; value: string; css: string }> = [
  { label: '宋体', value: 'SimSun', css: 'SimSun, "宋体", "NSimSun", serif' },
  { label: '微软雅黑', value: 'Microsoft YaHei', css: '"Microsoft YaHei", "微软雅黑", sans-serif' },
  { label: '仿宋', value: 'FangSong', css: 'FangSong, "仿宋", "FangSong_GB2312", serif' },
  { label: '黑体', value: 'SimHei', css: 'SimHei, "黑体", sans-serif' },
]

export function resolveFontCss(fontValue: string): string {
  return PRINT_FONT_OPTIONS.find(f => f.value === fontValue)?.css ?? 'SimSun, "宋体", serif'
}

export function defaultDetailPrintLayout(paper: ReimbursePaperKind = 'a4'): ReimburseDetailPrintLayout {
  return {
    paper,
    fontFamily: 'SimSun',
    scalePercent: 100,
    offsetXmm: 0,
    offsetYmm: 0,
    marginTopBottomMm: 12,
    marginSideMm: 20,
  }
}

function copyScope(source: Element, target: Element): void {
  for (const attribute of source.attributes) {
    if (attribute.name.startsWith('data-v-')) target.setAttribute(attribute.name, attribute.value)
  }
}

function makeDiv(source: Element, className: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = className
  copyScope(source, el)
  return el
}

function cloneForPaper<T extends Element>(element: T): T {
  const clone = element.cloneNode(true) as T
  clone.removeAttribute('id')
  clone.querySelectorAll('.note-col, .reimburse-no-print').forEach(node => node.remove())
  return clone
}

export function buildPaginatedDetailPages(
  sourceSheet: HTMLElement,
  outputContainer: HTMLElement,
  layout: ReimburseDetailPrintLayout,
): ReimbursePreviewResult {
  const scale = layout.scalePercent / 100
  const areaHeightMm = layout.paper === 'small' ? 130 : PAPER_HEIGHT_MM
  const availableWidthMm = PAPER_WIDTH_MM - 2 * layout.marginSideMm
  if (!(scale > 0) || !(availableWidthMm > 0)) {
    return { pageCount: 0, error: '报表缩放比例或左右页边距无效' }
  }
  const originalTable = sourceSheet.querySelector<HTMLTableElement>('table')
  const originalBody = originalTable?.tBodies[0]
  if (!originalTable || !originalBody) {
    return { pageCount: 0, error: '未找到报表明细行' }
  }

  const measuring = makeDiv(sourceSheet, 'reimbursement-preview-measuring')
  Object.assign(measuring.style, {
    position: 'fixed',
    left: '-100000px',
    top: '0',
    visibility: 'hidden',
    width: '210mm',
  })
  document.body.appendChild(measuring)
  const pages: HTMLElement[] = []

  try {
    const createPage = () => {
      const page = sourceSheet.cloneNode(false) as HTMLElement
      page.removeAttribute('id')
      page.className = 'rb-print-preview-page'
      page.dataset.paper = layout.paper
      Object.assign(page.style, {
        width: `${PAPER_WIDTH_MM}mm`,
        height: `${PAPER_HEIGHT_MM}mm`,
        boxSizing: 'border-box',
        padding: '0',
        margin: '0',
        border: '0',
        position: 'relative',
        background: '#fff',
        color: '#000',
        pageBreakAfter: 'always',
      })
      const area = makeDiv(sourceSheet, 'rb-print-report-area')
      Object.assign(area.style, {
        position: 'relative',
        width: `${PAPER_WIDTH_MM}mm`,
        height: `${areaHeightMm}mm`,
      })
      const position = makeDiv(sourceSheet, 'rb-print-report-position')
      Object.assign(position.style, {
        position: 'absolute',
        left: `${layout.marginSideMm + layout.offsetXmm}mm`,
        top: `${layout.marginTopBottomMm + layout.offsetYmm}mm`,
        width: `${availableWidthMm}mm`,
      })
      const content = makeDiv(sourceSheet, 'rb-print-report-content')
      Object.assign(content.style, {
        width: `${availableWidthMm / scale}mm`,
        zoom: String(scale),
        fontFamily: resolveFontCss(layout.fontFamily),
      })
      for (const child of sourceSheet.children) {
        if (child === originalTable) break
        content.appendChild(cloneForPaper(child))
      }
      const table = originalTable.cloneNode(false) as HTMLTableElement
      for (const child of originalTable.children) {
        if (child.tagName !== 'TBODY' && child.tagName !== 'TFOOT') {
          table.appendChild(cloneForPaper(child))
        }
      }
      const body = originalBody.cloneNode(false) as HTMLTableSectionElement
      table.appendChild(body)
      content.appendChild(table)
      position.appendChild(content)
      area.appendChild(position)
      page.appendChild(area)
      measuring.appendChild(page)
      pages.push(page)
      return { page, area, content, table, body }
    }

    let current = createPage()
    const rows = [...originalBody.rows]
    const groups: HTMLTableRowElement[][] = rows.map(row => [row])
    if (rows.length > 1 && rows.at(-1)!.classList.contains('report-total-row')) {
      groups.splice(-2, 2, [rows.at(-2)!, rows.at(-1)!])
    }

    const fitsHeight = (): boolean => {
      const bounds = current.area.getBoundingClientRect()
      if (!bounds.width) return true
      const pixelsPerMm = bounds.width / PAPER_WIDTH_MM
      const bottom = bounds.top + (areaHeightMm - layout.marginTopBottomMm) * pixelsPerMm
      return current.content.getBoundingClientRect().bottom <= bottom + PIXEL_TOLERANCE
    }

    for (const group of groups) {
      const clones = group.map(row => cloneForPaper(row))
      current.body.append(...clones)
      if (fitsHeight()) continue
      clones.forEach(row => row.remove())
      if (!current.body.rows.length) {
        return {
          pageCount: 0,
          error: '单行内容超出当前纸张有效高度，请切换为「整张 A4」或适当调小缩放百分比/边距',
        }
      }
      current = createPage()
      current.body.append(...clones)
      if (!fitsHeight()) {
        return {
          pageCount: 0,
          error: '末行与合计超出当前纸张有效高度，请切换为「整张 A4」或适当调小缩放百分比',
        }
      }
    }

    pages.forEach((page, index) => {
      if (index === pages.length - 1) page.style.pageBreakAfter = 'auto'
      const badge = makeDiv(sourceSheet, 'rb-page-badge reimburse-no-print')
      badge.textContent = `第 ${index + 1} / ${pages.length} 页${layout.paper === 'small' ? ' · 顶部 210×130 mm 裁剪' : ' · A4'} · ${layout.scalePercent}%`
      page.appendChild(badge)
    })

    outputContainer.replaceChildren(...pages)
    return { pageCount: pages.length, error: '' }
  } finally {
    measuring.remove()
  }
}
