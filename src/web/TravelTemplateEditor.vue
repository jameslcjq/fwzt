<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { confirmAction } from './dialog'
import { computeSnap, type BoxMm, type SnapGuide } from './template-snap'
import {
  applyTravelTemplate, collectTemplateFields, defaultFieldAdjustment, emptyTravelTemplates,
  moveTemplateField, parseTravelTemplates, MM_PX, TRAVEL_TEMPLATE_TYPES,
  type FieldAdjustment, type TravelTemplates, type TravelTemplateType, type TemplateFieldGroup,
} from './travel-template-layout'
import { defaultTravelTemplates } from './travel-default-template'

const props = defineProps<{
  modelValue: boolean
  templates: TravelTemplates
  preview: (type: TravelTemplateType) => string
  previewCss: string
  formOffset?: (type: TravelTemplateType) => { x: number; y: number }
  save: (templates: TravelTemplates) => Promise<void>
  printSample: (type: TravelTemplateType, templates: TravelTemplates) => Promise<void>
}>()
const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

const labels: Record<TravelTemplateType, string> = {
  approval: '出差登记单',
  reimbursement: '差旅费报销单',
  'school-expense': '学校报销单',
  'school-audit': '财务支出审核监督表',
}
const draft = ref(emptyTravelTemplates())
const active = ref<TravelTemplateType>('approval')
const selected = ref('')
const selectedIds = ref<string[]>([])
const showGrid = ref(false)
const bgOpacity = ref(100)
const fields = ref<Array<{ key: string; label: string; value: string }>>([])
const host = ref<HTMLElement>()
const dirty = ref(false)
const busy = ref(false)
const error = ref('')
const statusNotice = ref('')
const search = ref('')
const zoom = ref(100)
let shadow: ShadowRoot | undefined
let paper: HTMLElement | undefined
let groups: TemplateFieldGroup[] = []
let drag:
  | {
      kind: 'move' | 'resize-e' | 'resize-s' | 'resize-se' | 'marquee'
      pointer: number
      clientX: number
      clientY: number
      field: FieldAdjustment
      startW: number
      startH: number
      scale: number
      groupStarts?: Array<{ key: string; field: FieldAdjustment }>
      marqueeBase?: string[]
    }
  | undefined

const adjustment = computed(() => draft.value.forms[active.value].fields[selected.value] || defaultFieldAdjustment())
const selectedDefaults = ref<{ fontPt: number | null; widthMm: number | null; heightMm: number | null }>({
  fontPt: null,
  widthMm: null,
  heightMm: null,
})
const filteredFields = computed(() => fields.value.filter(field => `${field.label} ${field.value}`.includes(search.value)))
const size = computed(() => active.value.startsWith('school') ? { width: 225, height: 135 } : { width: 230, height: 140 })

watch(() => props.modelValue, async visible => {
  if (!visible) {
    stopDrag()
    window.removeEventListener('keydown', onKeyDown)
    return
  }
  draft.value = parseTravelTemplates(props.templates)
  dirty.value = false
  error.value = ''
  statusNotice.value = ''
  selected.value = ''
  selectedIds.value = []
  window.addEventListener('keydown', onKeyDown)
  await nextTick()
  renderPreview()
})
watch(active, async () => { selected.value = ''; selectedIds.value = []; search.value = ''; stopDrag(); await nextTick(); renderPreview() })
watch([showGrid, bgOpacity], () => { renderAdjustments() })

function renderPreview() {
  if (!props.modelValue || !host.value) return
  try {
    shadow = host.value.shadowRoot || host.value.attachShadow({ mode: 'open' })
    shadow.replaceChildren()
    const offset = props.formOffset ? props.formOffset(active.value) : { x: 0, y: 0 }
    const style = document.createElement('style')
    style.textContent = props.previewCss + `
      :host {display:block;position:relative;background:white;width:${size.value.width}mm;height:${size.value.height}mm;--tv-page-w:${size.value.width}mm;--tv-page-h:${size.value.height}mm;overflow:visible;}
      .travel-print-root {display:block!important;position:relative!important;left:0!important;top:0!important;margin:0!important;width:${size.value.width}mm;height:${size.value.height}mm;pointer-events:auto;}
      .travel-print-root .print-page,.school-form {margin:0!important;width:${size.value.width}mm!important;height:${size.value.height}mm!important;overflow:visible!important;transform:translate(${offset.x}mm, ${offset.y}mm);transform-origin:top left;}
      .travel-print-root * {pointer-events:none;}
      .travel-print-root td {overflow:visible!important;}
      .tv-v {cursor:move;outline:1px dashed #6aa1c5;user-select:none;touch-action:none;pointer-events:auto!important;}
      .tv-v[data-template-placeholder] {pointer-events:none!important;}
      .tv-v:not([data-template-output]) {position:relative;z-index:5;}
      .tv-v[data-template-output] {z-index:10!important;}
      [data-template-selected] {outline:2px solid #1767ae!important;background:#edf6ff;z-index:15!important;}
      .vte-resize-handle {position:absolute;width:9px;height:9px;background:#1767ae;border:1.5px solid #fff;border-radius:2px;box-shadow:0 1px 3px rgba(0,0,0,.35);z-index:20;box-sizing:border-box;touch-action:none;pointer-events:auto!important;}
      .vte-resize-handle[data-resize="e"] {cursor:ew-resize;}
      .vte-resize-handle[data-resize="s"] {cursor:ns-resize;}
      .vte-resize-handle[data-resize="se"] {cursor:nwse-resize;}
      .vte-snap-guide {position:absolute;pointer-events:none;z-index:25;}
      .vte-snap-guide.is-x {top:0;bottom:0;width:0;border-left:1px dashed #ef4444;}
      .vte-snap-guide.is-y {left:0;right:0;height:0;border-top:1px dashed #ef4444;}
      .vte-marquee {position:absolute;border:1.5px solid #2563eb;background:rgba(37,99,235,.12);pointer-events:none;z-index:26;box-sizing:border-box;}
      .vte-grid-overlay {position:absolute;inset:0;pointer-events:none;z-index:1;background-image:linear-gradient(to right, rgba(37,99,235,.14) 1px, transparent 1px),linear-gradient(to bottom, rgba(37,99,235,.14) 1px, transparent 1px);background-size:5mm 5mm;}
      .vte-bottom-image {position:absolute;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none;}
      :host(.vte-with-image) .print-page,:host(.vte-with-image) .school-form {background:transparent!important;}
      :host(.vte-with-image) .travel-print-root * {visibility:hidden;}
      :host(.vte-with-image) .travel-print-root .tv-v, :host(.vte-with-image) .travel-print-root .vte-resize-handle, :host(.vte-with-image) .travel-print-root .vte-snap-guide {visibility:visible;}
    `
    shadow.append(style)
    const content = document.createElement('div')
    content.innerHTML = props.preview(active.value)
    content.querySelectorAll('.print-page,.school-form').forEach((page, index) => { if (index) page.remove() })
    content.querySelectorAll('.sp-half').forEach((page, index) => { if (index) page.remove() })
    shadow.append(content)
    paper = content.querySelector<HTMLElement>('.travel-print-root') || undefined
    if (!paper) throw new Error('缺少模板预览区域')
    groups = collectTemplateFields(paper)
    fields.value = groups.map(group => ({ key: group.key, label: group.label, value: group.values.map(value => value.textContent).join(' ').slice(0, 35) }))
    renderAdjustments()
    shadow.addEventListener('pointerdown', startDrag)
    error.value = ''
  } catch (cause) {
    error.value = `模板预览失败：${cause instanceof Error ? cause.message : String(cause)}`
  }
}

function renderAdjustments() {
  if (!paper || !shadow) return
  applyTravelTemplate(paper, draft.value.forms[active.value])
  shadow.querySelector('.vte-bottom-image')?.remove()
  shadow.querySelector('.vte-grid-overlay')?.remove()
  const background = draft.value.forms[active.value].background
  host.value?.classList.toggle('vte-with-image', !!background)
  if (background) {
    const image = document.createElement('img')
    image.className = 'vte-bottom-image'
    image.alt = '仅预览的空白单据底图'
    image.src = background
    image.style.opacity = String(bgOpacity.value / 100)
    shadow.insertBefore(image, paper.parentElement)
  }
  if (showGrid.value) {
    const grid = document.createElement('div')
    grid.className = 'vte-grid-overlay'
    shadow.appendChild(grid)
  }
  highlight()
}

function renderSnapGuides(guides: readonly SnapGuide[]) {
  if (!shadow) return
  shadow.querySelectorAll('.vte-snap-guide').forEach(el => el.remove())
  for (const g of guides) {
    const line = document.createElement('div')
    line.className = `vte-snap-guide ${g.axis === 'x' ? 'is-x' : 'is-y'}`
    if (g.axis === 'x') line.style.left = `${g.posMm}mm`
    else line.style.top = `${g.posMm}mm`
    shadow.appendChild(line)
  }
}

function highlight() {
  if (!paper) return
  paper.querySelectorAll('[data-template-selected]').forEach(element => element.removeAttribute('data-template-selected'))
  paper.querySelectorAll('.vte-resize-handle').forEach(handle => handle.remove())
  for (const key of selectedIds.value) {
    const g = groups.find(item => item.key === key)
    if (!g) continue
    const outs = Array.from(paper.querySelectorAll<HTMLElement>('[data-template-output]')).filter(el => el.getAttribute('data-template-output') === g.key)
    for (const el of outs.length ? outs : g.values) el.setAttribute('data-template-selected', '')
  }
  if (selectedIds.value.length !== 1) return
  const group = groups.find(item => item.key === selected.value)
  if (!group) return
  const outputs = Array.from(paper.querySelectorAll<HTMLElement>('[data-template-output]')).filter(element => element.getAttribute('data-template-output') === group.key)
  const targets = outputs.length ? outputs : group.values

  // Place E / S / SE drag-resize handles around the selected target bounding box
  const pageRect = group.page.getBoundingClientRect()
  const pageWidth = group.page.offsetWidth
  if (!pageWidth || !pageRect.width || !targets.length) return
  const scale = pageRect.width / pageWidth
  const rects = targets.map(el => el.getBoundingClientRect())
  const left = (Math.min(...rects.map(r => r.left)) - pageRect.left) / scale
  const top = (Math.min(...rects.map(r => r.top)) - pageRect.top) / scale
  const right = (Math.max(...rects.map(r => r.right)) - pageRect.left) / scale
  const bottom = (Math.max(...rects.map(r => r.bottom)) - pageRect.top) / scale
  group.page.style.position = 'relative'
  const specs: Array<{ dir: 'e' | 's' | 'se'; x: number; y: number; title: string }> = [
    { dir: 'e', x: right - 4.5, y: (top + bottom) / 2 - 4.5, title: '拖动调整宽度' },
    { dir: 's', x: (left + right) / 2 - 4.5, y: bottom - 4.5, title: '拖动调整高度' },
    { dir: 'se', x: right - 4.5, y: bottom - 4.5, title: '拖动调整宽和高' },
  ]
  for (const spec of specs) {
    const handle = document.createElement('span')
    handle.className = 'vte-resize-handle'
    handle.setAttribute('data-resize', spec.dir)
    handle.setAttribute('data-resize-key', group.key)
    handle.title = spec.title
    handle.style.left = `${spec.x}px`
    handle.style.top = `${spec.y}px`
    group.page.appendChild(handle)
  }
}

function measureDefaultMetrics(key: string): { fontPt: number | null; widthMm: number | null; heightMm: number | null } {
  const group = groups.find(item => item.key === key)
  if (!group || !group.values.length || !host.value) return { fontPt: null, widthMm: null, heightMm: null }
  const css = getComputedStyle(group.values[0])
  const fontPx = parseFloat(css.fontSize)
  const fontPt = Number.isFinite(fontPx) && fontPx > 0 ? Math.round((fontPx * 72 / 96) * 10) / 10 : null
  const scale = host.value.getBoundingClientRect().width / (size.value.width * MM_PX)
  if (!scale) return { fontPt, widthMm: null, heightMm: null }
  const rects = group.values.map(el => el.getBoundingClientRect())
  const wPx = Math.max(...rects.map(r => r.right)) - Math.min(...rects.map(r => r.left))
  const hPx = Math.max(...rects.map(r => r.bottom)) - Math.min(...rects.map(r => r.top))
  return {
    fontPt,
    widthMm: wPx > 0 ? Math.round((wPx / (MM_PX * scale)) * 10) / 10 : null,
    heightMm: hPx > 0 ? Math.round((hPx / (MM_PX * scale)) * 10) / 10 : null,
  }
}

function select(key: string) {
  selected.value = key
  selectedIds.value = key ? [key] : []
  selectedDefaults.value = key ? measureDefaultMetrics(key) : { fontPt: null, widthMm: null, heightMm: null }
  highlight()
}

function toggleSelect(key: string) {
  if (selectedIds.value.includes(key)) {
    if (selectedIds.value.length > 1) {
      selectedIds.value = selectedIds.value.filter(k => k !== key)
      selected.value = selectedIds.value[0] || ''
    }
  } else {
    selectedIds.value = [...selectedIds.value, key]
    if (!selected.value) selected.value = key
  }
  selectedDefaults.value = selected.value ? measureDefaultMetrics(selected.value) : { fontPt: null, widthMm: null, heightMm: null }
  highlight()
}

function setFieldByKey(key: string, patch: Partial<FieldAdjustment>, rerender = true) {
  if (!key || busy.value) return
  const base = draft.value.forms[active.value].fields[key] || defaultFieldAdjustment()
  draft.value.forms[active.value].fields[key] = { ...base, ...patch }
  dirty.value = true
  statusNotice.value = ''
  if (rerender) renderAdjustments()
}

function setField(patch: Partial<FieldAdjustment>) {
  if (!selectedIds.value.length || busy.value) return
  for (const key of selectedIds.value) {
    setFieldByKey(key, patch, false)
  }
  renderAdjustments()
}

function measureBoxMm(key: string): BoxMm | null {
  const group = groups.find(item => item.key === key)
  if (!group || !paper || !host.value) return null
  const outputs = Array.from(paper.querySelectorAll<HTMLElement>('[data-template-output]')).filter(el => el.getAttribute('data-template-output') === key)
  const targets = outputs.length ? outputs : group.values
  if (!targets.length) return null
  const hostRect = host.value.getBoundingClientRect()
  const scale = hostRect.width / (size.value.width * MM_PX)
  if (!scale) return null
  const rects = targets.map(el => el.getBoundingClientRect())
  const left = (Math.min(...rects.map(r => r.left)) - hostRect.left) / (MM_PX * scale)
  const top = (Math.min(...rects.map(r => r.top)) - hostRect.top) / (MM_PX * scale)
  const right = (Math.max(...rects.map(r => r.right)) - hostRect.left) / (MM_PX * scale)
  const bottom = (Math.max(...rects.map(r => r.bottom)) - hostRect.top) / (MM_PX * scale)
  return { id: key, left, top, width: Math.max(2, right - left), height: Math.max(2, bottom - top) }
}

function alignSelected(action: 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height' | 'font') {
  if (selectedIds.value.length < 2 || busy.value) return
  const anchorKey = selectedIds.value[0]
  const anchorBox = measureBoxMm(anchorKey)
  if (!anchorBox) return
  const anchorAdj = draft.value.forms[active.value].fields[anchorKey] || defaultFieldAdjustment()
  const anchorEffectiveFont = anchorAdj.fontPt ?? measureDefaultMetrics(anchorKey).fontPt
  for (const key of selectedIds.value.slice(1)) {
    const box = measureBoxMm(key)
    if (!box) continue
    const cur = draft.value.forms[active.value].fields[key] || defaultFieldAdjustment()
    if (action === 'left') {
      const nextX = Math.round(Math.max(-50, Math.min(50, cur.x + (anchorBox.left - box.left))) * 10) / 10
      setFieldByKey(key, { x: nextX }, false)
    } else if (action === 'right') {
      const targetLeft = anchorBox.left + anchorBox.width - box.width
      const nextX = Math.round(Math.max(-50, Math.min(50, cur.x + (targetLeft - box.left))) * 10) / 10
      setFieldByKey(key, { x: nextX }, false)
    } else if (action === 'top') {
      const nextY = Math.round(Math.max(-50, Math.min(50, cur.y + (anchorBox.top - box.top))) * 10) / 10
      setFieldByKey(key, { y: nextY }, false)
    } else if (action === 'bottom') {
      const targetTop = anchorBox.top + anchorBox.height - box.height
      const nextY = Math.round(Math.max(-50, Math.min(50, cur.y + (targetTop - box.top))) * 10) / 10
      setFieldByKey(key, { y: nextY }, false)
    } else if (action === 'width') {
      setFieldByKey(key, { widthMm: Math.round(anchorBox.width * 10) / 10 }, false)
    } else if (action === 'height') {
      setFieldByKey(key, { heightMm: Math.round(anchorBox.height * 10) / 10 }, false)
    } else if (action === 'font') {
      setFieldByKey(key, { fontPt: anchorEffectiveFont }, false)
    }
  }
  renderAdjustments()
}

function distributeSelected(axis: 'x' | 'y') {
  if (selectedIds.value.length < 3 || busy.value) return
  const boxes = selectedIds.value
    .map(key => {
      const box = measureBoxMm(key)
      return box ? { key, box } : null
    })
    .filter((entry): entry is { key: string; box: BoxMm } => entry !== null)
  if (boxes.length < 3) return
  if (axis === 'x') {
    boxes.sort((a, b) => a.box.left - b.box.left)
    const first = boxes[0].box
    const last = boxes[boxes.length - 1].box
    const totalW = boxes.reduce((sum, e) => sum + e.box.width, 0)
    const gap = (last.left + last.width - first.left - totalW) / (boxes.length - 1)
    let cursor = first.left + first.width + gap
    for (let i = 1; i < boxes.length - 1; i += 1) {
      const { key, box } = boxes[i]
      const cur = draft.value.forms[active.value].fields[key] || defaultFieldAdjustment()
      const nextX = Math.round(Math.max(-50, Math.min(50, cur.x + (cursor - box.left))) * 10) / 10
      setFieldByKey(key, { x: nextX }, false)
      cursor += box.width + gap
    }
  } else {
    boxes.sort((a, b) => a.box.top - b.box.top)
    const first = boxes[0].box
    const last = boxes[boxes.length - 1].box
    const totalH = boxes.reduce((sum, e) => sum + e.box.height, 0)
    const gap = (last.top + last.height - first.top - totalH) / (boxes.length - 1)
    let cursor = first.top + first.height + gap
    for (let i = 1; i < boxes.length - 1; i += 1) {
      const { key, box } = boxes[i]
      const cur = draft.value.forms[active.value].fields[key] || defaultFieldAdjustment()
      const nextY = Math.round(Math.max(-50, Math.min(50, cur.y + (cursor - box.top))) * 10) / 10
      setFieldByKey(key, { y: nextY }, false)
      cursor += box.height + gap
    }
  }
  renderAdjustments()
}

function onKeyDown(event: KeyboardEvent) {
  if (!props.modelValue || busy.value || !selectedIds.value.length) return
  const tag = (event.target as HTMLElement | null)?.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
  const step = event.shiftKey ? 0.1 : 0.5
  let dx = 0
  let dy = 0
  if (event.key === 'ArrowLeft') dx = -step
  else if (event.key === 'ArrowRight') dx = step
  else if (event.key === 'ArrowUp') dy = -step
  else if (event.key === 'ArrowDown') dy = step
  else return
  event.preventDefault()
  for (const key of selectedIds.value) {
    const cur = draft.value.forms[active.value].fields[key] || defaultFieldAdjustment()
    setFieldByKey(key, moveTemplateField(cur, dx, dy), false)
  }
  renderAdjustments()
}

function parseInputNum(event: Event, nullable: boolean): number | null {
  const raw = (event.target as HTMLInputElement).value.trim()
  if (raw === '') return nullable ? null : 0
  const n = Number(raw)
  return Number.isFinite(n) ? n : (nullable ? null : 0)
}

function setNumber(key: 'x' | 'y' | 'fontPt' | 'widthMm' | 'heightMm', event: Event) {
  if (key === 'x' || key === 'y') {
    const val = parseInputNum(event, false) ?? 0
    setField({ [key]: Math.max(-50, Math.min(50, val)) })
    return
  }
  const val = parseInputNum(event, true)
  if (val === null) { setField({ [key]: null }); return }
  const clamped = key === 'fontPt' ? Math.max(6, Math.min(24, val)) : key === 'widthMm' ? Math.max(1, Math.min(220, val)) : Math.max(2, Math.min(140, val))
  setField({ [key]: Math.round(clamped * 10) / 10 })
}

function setWrap(event: Event) {
  setField({ wrap: (event.target as HTMLInputElement).checked })
}

function setAlign(event: Event) {
  const value = (event.target as HTMLSelectElement).value
  if (value === 'original' || value === 'left' || value === 'center' || value === 'right') {
    setField({ align: value })
  }
}

function measureGroupBoxMm(key: string): { w: number; h: number } {
  const group = groups.find(item => item.key === key)
  if (!group || !paper || !host.value) return { w: 20, h: 6 }
  const outputs = Array.from(paper.querySelectorAll<HTMLElement>('[data-template-output]')).filter(el => el.getAttribute('data-template-output') === key)
  const targets = outputs.length ? outputs : group.values
  if (!targets.length) return { w: 20, h: 6 }
  const scale = host.value.getBoundingClientRect().width / (size.value.width * MM_PX)
  const rects = targets.map(el => el.getBoundingClientRect())
  const wPx = Math.max(...rects.map(r => r.right)) - Math.min(...rects.map(r => r.left))
  const hPx = Math.max(...rects.map(r => r.bottom)) - Math.min(...rects.map(r => r.top))
  return {
    w: Math.max(2, Math.round((wPx / (MM_PX * scale)) * 10) / 10),
    h: Math.max(2, Math.round((hPx / (MM_PX * scale)) * 10) / 10),
  }
}

function renderMarquee(rect: { left: number; top: number; width: number; height: number } | null) {
  if (!shadow) return
  shadow.querySelector('.vte-marquee')?.remove()
  if (!rect || (rect.width < 1 && rect.height < 1)) return
  const box = document.createElement('div')
  box.className = 'vte-marquee'
  box.style.left = `${rect.left}mm`
  box.style.top = `${rect.top}mm`
  box.style.width = `${rect.width}mm`
  box.style.height = `${rect.height}mm`
  shadow.appendChild(box)
}

function startDrag(event: Event) {
  const pointer = event as PointerEvent
  if (busy.value || pointer.button !== 0 || !host.value) return
  const path = pointer.composedPath()
  const handle = path.find(node => node instanceof HTMLElement && node.classList.contains('vte-resize-handle')) as HTMLElement | undefined
  if (handle) {
    const dir = handle.getAttribute('data-resize') as 'e' | 's' | 'se' | null
    const key = handle.getAttribute('data-resize-key') || selected.value
    if (!dir || !key) return
    select(key)
    pointer.preventDefault()
    const measured = measureGroupBoxMm(key)
    drag = {
      kind: `resize-${dir}`,
      pointer: pointer.pointerId,
      clientX: pointer.clientX,
      clientY: pointer.clientY,
      field: { ...adjustment.value },
      startW: adjustment.value.widthMm ?? measured.w,
      startH: adjustment.value.heightMm ?? measured.h,
      scale: host.value.getBoundingClientRect().width / (size.value.width * MM_PX),
    }
    window.addEventListener('pointermove', moveDrag)
    window.addEventListener('pointerup', stopDrag)
    window.addEventListener('pointercancel', stopDrag)
    window.addEventListener('blur', stopDrag)
    return
  }

  const target = path.find(node => node instanceof HTMLElement && node.classList.contains('tv-v')) as HTMLElement | undefined
  if (!target) {
    // Empty paper space: start rubber-band marquee selection
    pointer.preventDefault()
    const hostRect = host.value.getBoundingClientRect()
    const scale = hostRect.width / (size.value.width * MM_PX)
    if (!scale) return
    const startX = (pointer.clientX - hostRect.left) / (MM_PX * scale)
    const startY = (pointer.clientY - hostRect.top) / (MM_PX * scale)
    const keepBase = pointer.ctrlKey || pointer.metaKey ? [...selectedIds.value] : []
    if (!keepBase.length) select('')
    drag = {
      kind: 'marquee',
      pointer: pointer.pointerId,
      clientX: pointer.clientX,
      clientY: pointer.clientY,
      field: defaultFieldAdjustment(),
      startW: startX,
      startH: startY,
      scale,
      marqueeBase: keepBase,
    }
    window.addEventListener('pointermove', moveDrag)
    window.addEventListener('pointerup', stopDrag)
    window.addEventListener('pointercancel', stopDrag)
    window.addEventListener('blur', stopDrag)
    return
  }
  const key = target.getAttribute('data-template-output') || groups.find(group => group.values.includes(target))?.key
  if (!key) return
  if (pointer.ctrlKey || pointer.metaKey) {
    pointer.preventDefault()
    toggleSelect(key)
    return
  }
  if (selectedIds.value.length >= 2 && selectedIds.value.includes(key)) {
    selected.value = key
  } else {
    select(key)
  }
  pointer.preventDefault()
  const measured = measureBoxMm(key)
  const groupStarts =
    selectedIds.value.length >= 2
      ? selectedIds.value.map(k => ({ key: k, field: { ...(draft.value.forms[active.value].fields[k] || defaultFieldAdjustment()) } }))
      : undefined
  drag = {
    kind: 'move',
    pointer: pointer.pointerId,
    clientX: pointer.clientX,
    clientY: pointer.clientY,
    field: { ...adjustment.value },
    startW: measured?.left ?? 0,
    startH: measured?.top ?? 0,
    scale: host.value.getBoundingClientRect().width / (size.value.width * MM_PX),
    groupStarts,
  }
  window.addEventListener('pointermove', moveDrag)
  window.addEventListener('pointerup', stopDrag)
  window.addEventListener('pointercancel', stopDrag)
  window.addEventListener('blur', stopDrag)
}

function moveDrag(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointer) return
  if (drag.kind === 'marquee' && host.value) {
    const hostRect = host.value.getBoundingClientRect()
    const curX = Math.max(0, Math.min(size.value.width, (event.clientX - hostRect.left) / (MM_PX * drag.scale)))
    const curY = Math.max(0, Math.min(size.value.height, (event.clientY - hostRect.top) / (MM_PX * drag.scale)))
    const left = Math.min(drag.startW, curX)
    const top = Math.min(drag.startH, curY)
    const width = Math.abs(curX - drag.startW)
    const height = Math.abs(curY - drag.startH)
    renderMarquee({ left, top, width, height })
    if (width >= 1.5 || height >= 1.5) {
      const hits: string[] = []
      for (const g of groups) {
        const b = measureBoxMm(g.key)
        if (b && b.left < left + width && b.left + b.width > left && b.top < top + height && b.top + b.height > top) {
          hits.push(g.key)
        }
      }
      const merged = [...new Set([...(drag.marqueeBase ?? []), ...hits])]
      selectedIds.value = merged
      selected.value = merged[0] || ''
      selectedDefaults.value = selected.value ? measureDefaultMetrics(selected.value) : { fontPt: null, widthMm: null, heightMm: null }
      highlight()
    }
    return
  }
  const dxMm = (event.clientX - drag.clientX) / (MM_PX * drag.scale)
  const dyMm = (event.clientY - drag.clientY) / (MM_PX * drag.scale)
  if (drag.kind === 'move') {
    if (drag.groupStarts && drag.groupStarts.length >= 2) {
      renderSnapGuides([])
      for (const entry of drag.groupStarts) {
        setFieldByKey(entry.key, moveTemplateField(entry.field, dxMm, dyMm), false)
      }
      renderAdjustments()
      return
    }
    let nextField = moveTemplateField(drag.field, dxMm, dyMm)
    if (!event.altKey && selected.value) {
      const curBox = measureBoxMm(selected.value)
      if (curBox) {
        const others = groups
          .map(g => g.key)
          .filter(k => k !== selected.value)
          .map(measureBoxMm)
          .filter((b): b is BoxMm => b !== null)
        const candidate: BoxMm = {
          id: selected.value,
          left: drag.startW + (nextField.x - drag.field.x),
          top: drag.startH + (nextField.y - drag.field.y),
          width: curBox.width,
          height: curBox.height,
        }
        const snapped = computeSnap(candidate, others, 1.0)
        nextField = moveTemplateField(nextField, snapped.dx, snapped.dy)
        setField(nextField)
        renderSnapGuides(snapped.guides)
        return
      }
    }
    renderSnapGuides([])
    setField(nextField)
    return
  }
  renderSnapGuides([])
  const patch: Partial<FieldAdjustment> = {}
  if (drag.kind === 'resize-e' || drag.kind === 'resize-se') {
    patch.widthMm = Math.round(Math.max(4, Math.min(220, drag.startW + dxMm)) * 10) / 10
  }
  if (drag.kind === 'resize-s' || drag.kind === 'resize-se') {
    patch.heightMm = Math.round(Math.max(3, Math.min(140, drag.startH + dyMm)) * 10) / 10
  }
  setField(patch)
}

function stopDrag() {
  drag = undefined
  renderSnapGuides([])
  renderMarquee(null)
  window.removeEventListener('pointermove', moveDrag)
  window.removeEventListener('pointerup', stopDrag)
  window.removeEventListener('pointercancel', stopDrag)
  window.removeEventListener('blur', stopDrag)
}
onBeforeUnmount(() => {
  stopDrag()
  window.removeEventListener('keydown', onKeyDown)
})

async function close() {
  if (busy.value) return
  if (dirty.value) {
    const ok = await confirmAction({
      title: '关闭模板编辑？',
      message: '有未保存的模板调整，放弃这些调整并关闭？',
      confirm: '放弃调整',
      danger: true,
    })
    if (!ok) return
  }
  stopDrag()
  emit('update:modelValue', false)
}

async function save() {
  busy.value = true
  error.value = ''
  statusNotice.value = ''
  try {
    const templates = parseTravelTemplates(draft.value)
    await props.save(templates)
    dirty.value = false
    statusNotice.value = '四张模板已保存，本校财务下次打印自动使用。'
  } catch (cause) {
    error.value = `保存失败，调整仍保留：${cause instanceof Error ? cause.message : String(cause)}`
  } finally {
    busy.value = false
  }
}

async function printSample() {
  busy.value = true
  error.value = ''
  try {
    await props.printSample(active.value, parseTravelTemplates(draft.value))
  } catch (cause) {
    error.value = `试打失败：${cause instanceof Error ? cause.message : String(cause)}`
  } finally {
    busy.value = false
  }
}

async function resetForm() {
  const ok = await confirmAction({
    title: '恢复本张默认？',
    message: '恢复本张单据的标准默认排版并移除参考底图？保存后生效。',
    confirm: '恢复默认',
    danger: true,
  })
  if (!ok) return
  draft.value.forms[active.value] = defaultTravelTemplates().forms[active.value]
  dirty.value = true
  statusNotice.value = ''
  renderAdjustments()
}

function resetField() {
  delete draft.value.forms[active.value].fields[selected.value]
  dirty.value = true
  statusNotice.value = ''
  renderAdjustments()
}

function setRowGap(event: Event) {
  const raw = (event.target as HTMLInputElement).value.trim()
  const val = raw === '' ? 0 : Number(raw)
  draft.value.forms[active.value].rowGapMm = Number.isFinite(val) ? Math.max(-3, Math.min(8, val)) : 0
  dirty.value = true
  statusNotice.value = ''
  renderAdjustments()
}

async function uploadBackground(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  busy.value = true
  error.value = ''
  try {
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 5 * 1024 * 1024) {
      throw new Error('请选择 5MB 以内的 PNG/JPEG 空白单据图片')
    }
    const url = URL.createObjectURL(file)
    const image = new Image()
    try {
      image.src = url
      await image.decode()
      if (image.width > 10000 || image.height > 10000) throw new Error('图片尺寸过大')
      const ratio = Math.min(1, 1600 / Math.max(image.width, image.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(image.width * ratio)
      canvas.height = Math.round(image.height * ratio)
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('无法处理底图')
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      const background = canvas.toDataURL('image/jpeg', 0.85)
      if (background.length > 1400000) throw new Error('图片内容过大，请裁剪空白单据后重试')
      draft.value.forms[active.value].background = background
      dirty.value = true
      statusNotice.value = ''
      renderAdjustments()
    } finally {
      URL.revokeObjectURL(url)
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    busy.value = false
    input.value = ''
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="vte-backdrop travel-template-dialog" role="dialog" aria-modal="true" aria-labelledby="vte-title">
      <div class="vte-dialog">
        <header class="vte-head">
          <h3 id="vte-title">四种单据模板编辑</h3>
          <ElButton size="small" :disabled="busy" @click="close">关闭</ElButton>
        </header>

        <div class="vte-body">
          <div class="template-tools">
            <div class="template-tabs" role="tablist">
              <button
                v-for="type in TRAVEL_TEMPLATE_TYPES"
                :key="type"
                type="button"
                role="tab"
                class="template-tab"
                :class="{ active: active === type }"
                :aria-selected="active === type"
                :disabled="busy"
                @click="active = type"
              >{{ labels[type] }}</button>
            </div>
            <label class="zoom-label">显示比例
              <select v-model.number="zoom" class="vte-select">
                <option :value="75">75%</option>
                <option :value="100">100%</option>
                <option :value="125">125%</option>
              </select>
            </label>
            <label class="zoom-label">
              <input v-model="showGrid" type="checkbox">
              <span>5mm 网格</span>
            </label>
            <label v-if="draft.forms[active].background" class="zoom-label">底图透明度
              <input v-model.number="bgOpacity" type="range" min="20" max="100" step="5" style="width: 78px">
              <span>{{ bgOpacity }}%</span>
            </label>
            <ElButton size="small" :disabled="busy" @click="resetForm">恢复本张默认</ElButton>
          </div>

          <div v-if="selectedIds.length >= 2" class="multi-align-bar">
            <span>已多选 <b>{{ selectedIds.length }}</b> 项（右侧改字号/宽高/对齐会同时应用到全部选中项）：</span>
            <ElButton size="small" @click="alignSelected('left')">左对齐</ElButton>
            <ElButton size="small" @click="alignSelected('right')">右对齐</ElButton>
            <ElButton size="small" @click="alignSelected('top')">顶对齐</ElButton>
            <ElButton size="small" @click="alignSelected('bottom')">底对齐</ElButton>
            <ElButton size="small" @click="alignSelected('width')">同宽</ElButton>
            <ElButton size="small" @click="alignSelected('height')">同高</ElButton>
            <ElButton size="small" @click="alignSelected('font')">同步字号</ElButton>
            <ElButton v-if="selectedIds.length >= 3" size="small" @click="distributeSelected('x')">水平分布</ElButton>
            <ElButton v-if="selectedIds.length >= 3" size="small" @click="distributeSelected('y')">垂直分布</ElButton>
            <ElButton size="small" link @click="select(selected)">取消多选</ElButton>
          </div>

          <p class="template-note">在空白处按住鼠标可拉框多选（或按住 Ctrl 点选），选中多个后可一起拖动、对齐、分布、统一改字号与宽高；方向键微调 0.5mm（Shift+方向键 0.1mm）。</p>
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <p v-if="statusNotice" class="vte-success" role="status">{{ statusNotice }}</p>

          <div class="template-workspace">
            <div class="template-canvas-scroll">
              <div class="template-paper-space" :style="{ width: `${(size.width + 60) * zoom / 100 + 30}mm`, height: `${(size.height + 40) * zoom / 100 + 30}mm` }">
                <div ref="host" class="template-paper" :style="{ width: `${size.width}mm`, height: `${size.height}mm`, transform: `scale(${zoom / 100})` }"></div>
              </div>
            </div>

            <aside class="template-properties">
              <ElInput v-model="search" placeholder="查找字段或示例内容" clearable />
              <select class="template-field-list" :value="selected" size="7" aria-label="模板字段" @change="select(($event.target as HTMLSelectElement).value)">
                <option v-for="field in filteredFields" :key="field.key" :value="field.key">{{ field.label }} · {{ field.value }}</option>
              </select>

              <div class="prop-grid">
                <label class="prop-row"><span>左右 mm</span><input type="number" step="0.5" min="-50" max="50" :disabled="busy || !selected" :value="adjustment.x" @input="setNumber('x', $event)"></label>
                <label class="prop-row"><span>上下 mm</span><input type="number" step="0.5" min="-50" max="50" :disabled="busy || !selected" :value="adjustment.y" @input="setNumber('y', $event)"></label>
                <label class="prop-row"><span>字号 pt</span><input type="number" step="0.5" min="6" max="24" :placeholder="selectedDefaults.fontPt != null ? `默认 ${selectedDefaults.fontPt}` : '原字号'" :disabled="busy || !selected" :value="adjustment.fontPt ?? ''" @input="setNumber('fontPt', $event)"></label>
                <label class="prop-row"><span>宽度 mm</span><input type="number" step="0.5" min="1" max="220" :placeholder="selectedDefaults.widthMm != null ? `默认 ${selectedDefaults.widthMm}` : '原宽度'" :disabled="busy || !selected" :value="adjustment.widthMm ?? ''" @input="setNumber('widthMm', $event)"></label>
                <label class="prop-row"><span>高度 mm</span><input type="number" step="0.5" min="2" max="140" :placeholder="selectedDefaults.heightMm != null ? `默认 ${selectedDefaults.heightMm}` : '原高度'" :disabled="busy || !selected" :value="adjustment.heightMm ?? ''" @input="setNumber('heightMm', $event)"></label>
                <label class="prop-row"><span>对齐</span>
                  <select class="vte-select" :disabled="busy || !selected" :value="adjustment.align" @change="setAlign">
                    <option value="original">保持原样</option>
                    <option value="left">左对齐</option>
                    <option value="center">居中</option>
                    <option value="right">右对齐</option>
                  </select>
                </label>
                <label class="prop-check"><input type="checkbox" :disabled="busy || !selected" :checked="adjustment.wrap" @change="setWrap"><span>允许自动换行</span></label>
                <div><ElButton size="small" :disabled="!selected || busy" @click="resetField">恢复选中字段</ElButton></div>
              </div>

              <p class="template-note">正数向右／向下；选中蓝框后可直接拖动右边、底边或右下角蓝点缩放宽高。文字超出占位框时默认自动缩小字号；勾选「允许自动换行」则先按框宽折行，超出框高再缩小。</p>

              <template v-if="active === 'reimbursement' || active === 'school-expense'">
                <label class="prop-row"><span>明细行距增量 mm</span><input type="number" step="0.5" min="-3" max="8" :disabled="busy" :value="draft.forms[active].rowGapMm || 0" @input="setRowGap"></label>
                <p class="template-note">第一行不动，后续各行逐行增加间距；不增加明细行数，合计位置单独调。</p>
              </template>

              <label class="template-image-label">参考底图（仅预览）
                <input type="file" accept="image/png,image/jpeg" :disabled="busy" @change="uploadBackground">
              </label>
              <p class="template-note">请使用裁剪好的空白单据图片，按本张纸张比例铺满。不要上传已填人员资料的单据。</p>
            </aside>
          </div>
        </div>

        <footer class="vte-foot">
          <span class="template-note">{{ dirty ? '有未保存调整' : '已保存状态' }} · 按本校保存，本校财务通用</span>
          <div class="vte-foot-actions">
            <ElButton :disabled="busy || !!error" @click="printSample">试打当前草稿（虚构数据）</ElButton>
            <ElButton :disabled="busy" @click="close">关闭</ElButton>
            <ElButton type="primary" :disabled="busy || !!error" @click="save">{{ busy ? '保存中…' : '保存全部四张模板' }}</ElButton>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.vte-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2000;
  background: rgba(15, 23, 42, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 2vh 2vw;
}
.vte-dialog {
  width: 96vw;
  max-width: 1400px;
  max-height: 94vh;
  background: var(--ui-surface, #fff);
  border-radius: 10px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.vte-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 18px;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
}
.vte-head h3 { margin: 0; font-size: 1rem; }
.vte-body {
  padding: 12px 18px;
  overflow: auto;
  flex: 1;
  min-height: 0;
}
.vte-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 18px;
  border-top: 1px solid var(--ui-border, #e2e8f0);
  background: var(--ui-bg-subtle, #f8fafc);
}
.vte-foot-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.vte-foot-actions :deep(.el-button) { margin-left: 0; }
.template-tools { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; }
.template-tabs { display: inline-flex; border: 1px solid var(--ui-border-strong, #cbd5e1); border-radius: 6px; overflow: hidden; }
.template-tab {
  border: 0;
  background: #fff;
  padding: 6px 12px;
  font: inherit;
  font-size: 13px;
  cursor: pointer;
  color: var(--ui-text, #1e293b);
}
.template-tab + .template-tab { border-left: 1px solid var(--ui-border-strong, #cbd5e1); }
.template-tab.active { background: var(--ui-primary, #1f5f99); color: #fff; font-weight: 600; }
.zoom-label { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; }
.vte-select {
  padding: 4px 8px;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 4px;
  font: inherit;
  font-size: 13px;
  background: #fff;
}
.template-note { font-size: 12px; color: #667085; line-height: 1.5; margin: 6px 0; }
.vte-success { margin: 6px 0; padding: 6px 10px; border-radius: 6px; background: #ecfdf5; color: #065f46; font-size: 13px; }
.template-workspace { display: grid; grid-template-columns: minmax(0, 1fr) 310px; gap: 16px; height: 64vh; min-height: 400px; margin-top: 6px; }
.template-canvas-scroll { overflow: auto; background: #e8edf2; border: 1px solid #d0d7df; border-radius: 6px; }
.template-paper-space { padding: 15mm; box-sizing: border-box; }
.template-paper { transform-origin: top left; box-shadow: 0 2px 10px #0002; }
.template-properties { overflow: auto; padding: 2px 6px; display: flex; flex-direction: column; gap: 6px; }
.template-field-list { width: 100%; border: 1px solid #d0d7df; border-radius: 4px; font-size: 12px; }
.template-field-list option { padding: 4px 6px; }
.prop-grid { display: grid; gap: 8px; margin-top: 4px; }
.prop-row { display: grid; grid-template-columns: 86px minmax(0, 1fr); align-items: center; gap: 8px; font-size: 13px; }
.prop-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; cursor: pointer; }
.multi-align-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; padding: 6px 10px; border: 1px solid #bfdbfe; border-radius: 6px; background: #eff6ff; font-size: 13px; }
.multi-align-bar :deep(.el-button) { margin-left: 0; }
.prop-row input {
  width: 100%;
  box-sizing: border-box;
  padding: 5px 8px;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 4px;
  font: inherit;
  font-size: 13px;
}
.template-image-label { display: block; font-size: 13px; margin-top: 8px; font-weight: 500; }
.template-image-label input { display: block; width: 100%; margin-top: 6px; font-size: 12px; }
@media (max-width: 900px) {
  .template-workspace { grid-template-columns: 1fr; height: auto; }
  .template-canvas-scroll { height: 48vh; }
}
@media print { .travel-template-dialog { display: none !important; } }
</style>
