<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { confirmAction } from '../dialog'
import { computeSnap, type BoxMm, type SnapGuide } from '../template-snap'
import { fitElementTextToBox } from '../template-text-fit'
import voucherBgUrl from './reimbursement-voucher.background.jpg'
import {
  defaultVoucherFieldAdjustment,
  emptyVoucherFieldTemplate,
  isVoucherFieldAdjusted,
  parseVoucherFieldTemplate,
  pxToTemplateMm,
  reimbursementVoucherTemplateItems,
  VOUCHER_FIELD_LABELS,
  VOUCHER_FIELD_ORDER,
  VOUCHER_SAMPLE_FIELD_VALUES,
  voucherFieldBaseFontPt,
  voucherFieldWraps,
  voucherTemplateItemStyle,
  type VoucherFieldAdjustment,
  type VoucherFieldAlign,
  type VoucherFieldTemplate,
  type VoucherTemplateItem,
} from './reimburse-api'

const PAPER_WIDTH_MM = 230
const PAPER_HEIGHT_MM = 132

const props = defineProps<{
  modelValue: boolean
  template: VoucherFieldTemplate
  fontCss: string
  save: (template: VoucherFieldTemplate) => Promise<void>
  printSample: (template: VoucherFieldTemplate) => Promise<void>
}>()

const emit = defineEmits<{ 'update:modelValue': [value: boolean] }>()

const draft = ref<VoucherFieldTemplate>(emptyVoucherFieldTemplate())
const selected = ref('')
const selectedIds = ref<string[]>([])
const snapGuides = ref<SnapGuide[]>([])
const marquee = ref<{ left: number; top: number; width: number; height: number } | null>(null)
const showGrid = ref(false)
const bgOpacity = ref(100)
const search = ref('')
const zoom = ref(100)
const dirty = ref(false)
const busy = ref(false)
const error = ref('')
const statusNotice = ref('')
const paperRef = ref<HTMLElement | null>(null)

let drag:
  | {
      kind: 'move' | 'resize-e' | 'resize-s' | 'resize-se' | 'marquee'
      pointer: number
      clientX: number
      clientY: number
      startX: number
      startY: number
      startW: number
      startH: number
      pxPerMm: number
      groupStarts?: Array<{ id: string; x: number; y: number }>
      marqueeBase?: string[]
    }
  | undefined

const orderedItems = computed<VoucherTemplateItem[]>(() => {
  const map = new Map(reimbursementVoucherTemplateItems.map(item => [item.id, item]))
  const list: VoucherTemplateItem[] = []
  for (const id of VOUCHER_FIELD_ORDER) {
    const found = map.get(id)
    if (found) list.push(found)
  }
  for (const item of reimbursementVoucherTemplateItems) {
    if (!VOUCHER_FIELD_ORDER.includes(item.id)) list.push(item)
  }
  return list
})

const filteredItems = computed(() => {
  const kw = search.value.trim().toLowerCase()
  return orderedItems.value.filter(item => {
    if (!kw) return true
    const label = VOUCHER_FIELD_LABELS[item.id] || item.field
    const sample = VOUCHER_SAMPLE_FIELD_VALUES[item.id] || ''
    return `${label} ${sample}`.toLowerCase().includes(kw)
  })
})

const selectedItem = computed(() => orderedItems.value.find(item => item.id === selected.value) || null)

const adjustment = computed<VoucherFieldAdjustment>(() => {
  if (!selected.value) return defaultVoucherFieldAdjustment()
  return draft.value.fields[selected.value] || defaultVoucherFieldAdjustment()
})

const activeBgUrl = computed(() => draft.value.background || voucherBgUrl)

const selectedWraps = computed(() => {
  if (!selectedItem.value) return false
  return voucherFieldWraps(selectedItem.value, draft.value.fields[selectedItem.value.id])
})

function fitAllCanvasFields() {
  void nextTick(() => {
    const paper = paperRef.value
    if (!paper) return
    const itemMap = new Map(orderedItems.value.map(item => [item.id, item]))
    for (const el of paper.querySelectorAll<HTMLElement>('.voucher-field-box[data-field-id]')) {
      const id = el.getAttribute('data-field-id') || ''
      const item = itemMap.get(id)
      if (!item) continue
      const adj = draft.value.fields[id]
      fitElementTextToBox(el, voucherFieldBaseFontPt(item, adj), {
        wrap: voucherFieldWraps(item, adj),
      })
    }
  })
}

watch(
  () => props.modelValue,
  visible => {
    if (!visible) {
      stopDrag()
      return
    }
    draft.value = parseVoucherFieldTemplate(props.template)
    selected.value = ''
    selectedIds.value = []
    snapGuides.value = []
    search.value = ''
    dirty.value = false
    error.value = ''
    statusNotice.value = ''
    fitAllCanvasFields()
    window.addEventListener('keydown', onKeyDown)
  },
)

watch(
  () => props.modelValue,
  visible => {
    if (!visible) window.removeEventListener('keydown', onKeyDown)
  },
)

watch(() => [draft.value, zoom.value], fitAllCanvasFields, { deep: true })

function fieldLabel(item: VoucherTemplateItem): string {
  return VOUCHER_FIELD_LABELS[item.id] || item.field
}

function fieldSample(item: VoucherTemplateItem): string {
  return VOUCHER_SAMPLE_FIELD_VALUES[item.id] || item.field
}

function defaultWidthText(item: VoucherTemplateItem | null): string {
  if (!item) return '原宽度'
  return `原宽 ${pxToTemplateMm(item.width).toFixed(1)}`
}

function defaultHeightText(item: VoucherTemplateItem | null): string {
  if (!item) return '原高度'
  return `原高 ${pxToTemplateMm(item.height).toFixed(1)}`
}

function boxMmOf(item: VoucherTemplateItem): BoxMm {
  const adj = draft.value.fields[item.id]
  return {
    id: item.id,
    left: pxToTemplateMm(item.left) + (adj?.x ?? 0),
    top: pxToTemplateMm(item.top) + (adj?.y ?? 0),
    width: adj?.widthMm ?? pxToTemplateMm(item.width),
    height: adj?.heightMm ?? pxToTemplateMm(item.height),
  }
}

function setFieldById(id: string, patch: Partial<VoucherFieldAdjustment>) {
  if (!id || busy.value) return
  const base = draft.value.fields[id] || defaultVoucherFieldAdjustment()
  const next: VoucherFieldAdjustment = { ...base, ...patch }
  if (isVoucherFieldAdjusted(next)) {
    draft.value.fields[id] = next
  } else {
    delete draft.value.fields[id]
  }
  dirty.value = true
  statusNotice.value = ''
}

function setField(patch: Partial<VoucherFieldAdjustment>) {
  if (!selectedIds.value.length || busy.value) return
  for (const id of selectedIds.value) {
    setFieldById(id, patch)
  }
}

function selectSingle(id: string) {
  selected.value = id
  selectedIds.value = id ? [id] : []
}

function toggleSelect(id: string, multi: boolean) {
  if (!multi) {
    selectSingle(id)
    return
  }
  if (selectedIds.value.includes(id)) {
    if (selectedIds.value.length > 1) {
      selectedIds.value = selectedIds.value.filter(x => x !== id)
      selected.value = selectedIds.value[0] || ''
    }
  } else {
    selectedIds.value = [...selectedIds.value, id]
    if (!selected.value) selected.value = id
  }
}

function alignSelected(action: 'left' | 'right' | 'top' | 'bottom' | 'width' | 'height' | 'font') {
  if (selectedIds.value.length < 2 || busy.value) return
  const itemMap = new Map(orderedItems.value.map(it => [it.id, it]))
  const anchorItem = itemMap.get(selectedIds.value[0])
  if (!anchorItem) return
  const anchorBox = boxMmOf(anchorItem)
  const anchorFont = voucherFieldBaseFontPt(anchorItem, draft.value.fields[anchorItem.id])
  for (const id of selectedIds.value.slice(1)) {
    const item = itemMap.get(id)
    if (!item) continue
    const curBox = boxMmOf(item)
    if (action === 'left') {
      const nextX = Math.round(Math.max(-50, Math.min(50, anchorBox.left - pxToTemplateMm(item.left))) * 10) / 10
      setFieldById(id, { x: nextX })
    } else if (action === 'right') {
      const targetLeft = anchorBox.left + anchorBox.width - curBox.width
      const nextX = Math.round(Math.max(-50, Math.min(50, targetLeft - pxToTemplateMm(item.left))) * 10) / 10
      setFieldById(id, { x: nextX })
    } else if (action === 'top') {
      const nextY = Math.round(Math.max(-50, Math.min(50, anchorBox.top - pxToTemplateMm(item.top))) * 10) / 10
      setFieldById(id, { y: nextY })
    } else if (action === 'bottom') {
      const targetTop = anchorBox.top + anchorBox.height - curBox.height
      const nextY = Math.round(Math.max(-50, Math.min(50, targetTop - pxToTemplateMm(item.top))) * 10) / 10
      setFieldById(id, { y: nextY })
    } else if (action === 'width') {
      setFieldById(id, { widthMm: Math.round(anchorBox.width * 10) / 10 })
    } else if (action === 'height') {
      setFieldById(id, { heightMm: Math.round(anchorBox.height * 10) / 10 })
    } else if (action === 'font') {
      setFieldById(id, { fontPt: anchorFont })
    }
  }
}

function distributeSelected(axis: 'x' | 'y') {
  if (selectedIds.value.length < 3 || busy.value) return
  const itemMap = new Map(orderedItems.value.map(it => [it.id, it]))
  const boxes = selectedIds.value
    .map(id => {
      const item = itemMap.get(id)
      return item ? { item, box: boxMmOf(item) } : null
    })
    .filter((entry): entry is { item: VoucherTemplateItem; box: BoxMm } => entry !== null)
  if (boxes.length < 3) return
  if (axis === 'x') {
    boxes.sort((a, b) => a.box.left - b.box.left)
    const first = boxes[0].box
    const last = boxes[boxes.length - 1].box
    const totalW = boxes.reduce((sum, e) => sum + e.box.width, 0)
    const gap = (last.left + last.width - first.left - totalW) / (boxes.length - 1)
    let cursor = first.left + first.width + gap
    for (let i = 1; i < boxes.length - 1; i += 1) {
      const { item, box } = boxes[i]
      const nextX = Math.round(Math.max(-50, Math.min(50, cursor - pxToTemplateMm(item.left))) * 10) / 10
      setFieldById(item.id, { x: nextX })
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
      const { item, box } = boxes[i]
      const nextY = Math.round(Math.max(-50, Math.min(50, cursor - pxToTemplateMm(item.top))) * 10) / 10
      setFieldById(item.id, { y: nextY })
      cursor += box.height + gap
    }
  }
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
  for (const id of selectedIds.value) {
    const cur = draft.value.fields[id] || defaultVoucherFieldAdjustment()
    setFieldById(id, {
      x: Math.round(Math.max(-50, Math.min(50, cur.x + dx)) * 10) / 10,
      y: Math.round(Math.max(-50, Math.min(50, cur.y + dy)) * 10) / 10,
    })
  }
}

function parseInputNum(event: Event, nullable: boolean): number | null {
  const raw = (event.target as HTMLInputElement).value.trim()
  if (raw === '') return nullable ? null : 0
  const n = Number(raw)
  return Number.isFinite(n) ? n : nullable ? null : 0
}

function setNumber(key: 'x' | 'y' | 'fontPt' | 'widthMm' | 'heightMm', event: Event) {
  if (key === 'x' || key === 'y') {
    const val = parseInputNum(event, false) ?? 0
    setField({ [key]: Math.round(Math.max(-50, Math.min(50, val)) * 10) / 10 })
    return
  }
  const val = parseInputNum(event, true)
  if (val === null) {
    setField({ [key]: null })
    return
  }
  const clamped =
    key === 'fontPt'
      ? Math.max(6, Math.min(24, val))
      : key === 'widthMm'
        ? Math.max(1, Math.min(225, val))
        : Math.max(2, Math.min(130, val))
  setField({ [key]: Math.round(clamped * 10) / 10 })
}

function setWrap(event: Event) {
  if (!selectedItem.value) return
  const checked = (event.target as HTMLInputElement).checked
  const defaultWrap = Boolean(selectedItem.value.multiline)
  setField({ wrap: checked === defaultWrap ? null : checked })
}

function setAlign(event: Event) {
  const value = (event.target as HTMLSelectElement).value as VoucherFieldAlign
  if (value === 'original' || value === 'left' || value === 'center' || value === 'right') {
    setField({ align: value })
  }
}

function startMarquee(event: PointerEvent) {
  if (busy.value || event.button !== 0 || !paperRef.value) return
  event.preventDefault()
  const rect = paperRef.value.getBoundingClientRect()
  const pxPerMm = rect.width / PAPER_WIDTH_MM
  if (!Number.isFinite(pxPerMm) || pxPerMm <= 0) return
  const startX = (event.clientX - rect.left) / pxPerMm
  const startY = (event.clientY - rect.top) / pxPerMm
  const keepBase = event.ctrlKey || event.metaKey ? [...selectedIds.value] : []
  if (!keepBase.length) selectSingle('')
  marquee.value = { left: startX, top: startY, width: 0, height: 0 }
  drag = {
    kind: 'marquee',
    pointer: event.pointerId,
    clientX: event.clientX,
    clientY: event.clientY,
    startX,
    startY,
    startW: 0,
    startH: 0,
    pxPerMm,
    marqueeBase: keepBase,
  }
  window.addEventListener('pointermove', moveDrag)
  window.addEventListener('pointerup', stopDrag)
  window.addEventListener('pointercancel', stopDrag)
  window.addEventListener('blur', stopDrag)
}

function startPointerOp(
  itemId: string,
  kind: 'move' | 'resize-e' | 'resize-s' | 'resize-se',
  event: PointerEvent,
) {
  if (busy.value || event.button !== 0 || !paperRef.value) return
  const item = orderedItems.value.find(it => it.id === itemId)
  if (!item) return
  if (kind === 'move' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    event.stopPropagation()
    toggleSelect(itemId, true)
    return
  }
  // Keep multi-selection intact when dragging an already-selected item
  if (kind === 'move' && selectedIds.value.length >= 2 && selectedIds.value.includes(itemId)) {
    selected.value = itemId
  } else {
    selectSingle(itemId)
  }
  event.preventDefault()
  event.stopPropagation()
  const rect = paperRef.value.getBoundingClientRect()
  const pxPerMm = rect.width / PAPER_WIDTH_MM
  if (!Number.isFinite(pxPerMm) || pxPerMm <= 0) return
  const current = draft.value.fields[itemId] || defaultVoucherFieldAdjustment()
  const groupStarts =
    kind === 'move' && selectedIds.value.length >= 2
      ? selectedIds.value.map(id => {
          const adj = draft.value.fields[id] || defaultVoucherFieldAdjustment()
          return { id, x: adj.x, y: adj.y }
        })
      : undefined
  drag = {
    kind,
    pointer: event.pointerId,
    clientX: event.clientX,
    clientY: event.clientY,
    startX: current.x,
    startY: current.y,
    startW: current.widthMm ?? Math.round(pxToTemplateMm(item.width) * 10) / 10,
    startH: current.heightMm ?? Math.round(pxToTemplateMm(item.height) * 10) / 10,
    pxPerMm,
    groupStarts,
  }
  window.addEventListener('pointermove', moveDrag)
  window.addEventListener('pointerup', stopDrag)
  window.addEventListener('pointercancel', stopDrag)
  window.addEventListener('blur', stopDrag)
}

function moveDrag(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointer) return
  if (drag.kind === 'marquee' && paperRef.value) {
    const rect = paperRef.value.getBoundingClientRect()
    const curX = Math.max(0, Math.min(PAPER_WIDTH_MM, (event.clientX - rect.left) / drag.pxPerMm))
    const curY = Math.max(0, Math.min(PAPER_HEIGHT_MM, (event.clientY - rect.top) / drag.pxPerMm))
    const left = Math.min(drag.startX, curX)
    const top = Math.min(drag.startY, curY)
    const width = Math.abs(curX - drag.startX)
    const height = Math.abs(curY - drag.startY)
    marquee.value = { left, top, width, height }
    if (width >= 1.5 || height >= 1.5) {
      const hits = orderedItems.value
        .filter(it => {
          const b = boxMmOf(it)
          return b.left < left + width && b.left + b.width > left && b.top < top + height && b.top + b.height > top
        })
        .map(it => it.id)
      const merged = [...new Set([...(drag.marqueeBase ?? []), ...hits])]
      selectedIds.value = merged
      selected.value = merged[0] || ''
    }
    return
  }
  const dxMm = (event.clientX - drag.clientX) / drag.pxPerMm
  const dyMm = (event.clientY - drag.clientY) / drag.pxPerMm
  if (drag.kind === 'move') {
    if (drag.groupStarts && drag.groupStarts.length >= 2) {
      snapGuides.value = []
      for (const entry of drag.groupStarts) {
        setFieldById(entry.id, {
          x: Math.round(Math.max(-50, Math.min(50, entry.x + dxMm)) * 10) / 10,
          y: Math.round(Math.max(-50, Math.min(50, entry.y + dyMm)) * 10) / 10,
        })
      }
      return
    }
    let nextX = Math.round(Math.max(-50, Math.min(50, drag.startX + dxMm)) * 10) / 10
    let nextY = Math.round(Math.max(-50, Math.min(50, drag.startY + dyMm)) * 10) / 10
    const curItem = selectedItem.value
    if (curItem && !event.altKey) {
      const others = orderedItems.value.filter(it => it.id !== curItem.id).map(boxMmOf)
      const candidate: BoxMm = {
        id: curItem.id,
        left: pxToTemplateMm(curItem.left) + nextX,
        top: pxToTemplateMm(curItem.top) + nextY,
        width: drag.startW,
        height: drag.startH,
      }
      const snapped = computeSnap(candidate, others, 1.0)
      nextX = Math.round(Math.max(-50, Math.min(50, nextX + snapped.dx)) * 10) / 10
      nextY = Math.round(Math.max(-50, Math.min(50, nextY + snapped.dy)) * 10) / 10
      snapGuides.value = snapped.guides
    } else {
      snapGuides.value = []
    }
    setField({ x: nextX, y: nextY })
    return
  }
  snapGuides.value = []
  const patch: Partial<VoucherFieldAdjustment> = {}
  if (drag.kind === 'resize-e' || drag.kind === 'resize-se') {
    patch.widthMm = Math.round(Math.max(4, Math.min(225, drag.startW + dxMm)) * 10) / 10
  }
  if (drag.kind === 'resize-s' || drag.kind === 'resize-se') {
    patch.heightMm = Math.round(Math.max(3, Math.min(130, drag.startH + dyMm)) * 10) / 10
  }
  setField(patch)
}

function stopDrag() {
  drag = undefined
  snapGuides.value = []
  marquee.value = null
  window.removeEventListener('pointermove', moveDrag)
  window.removeEventListener('pointerup', stopDrag)
  window.removeEventListener('pointercancel', stopDrag)
  window.removeEventListener('blur', stopDrag)
}

onBeforeUnmount(() => {
  stopDrag()
  window.removeEventListener('keydown', onKeyDown)
})

function resetField() {
  if (!selected.value || busy.value) return
  delete draft.value.fields[selected.value]
  dirty.value = true
  statusNotice.value = ''
}

function clearCustomBackground() {
  if (!draft.value.background || busy.value) return
  delete draft.value.background
  dirty.value = true
  statusNotice.value = ''
}

async function resetAll() {
  const ok = await confirmAction({
    title: '恢复默认凭证模板？',
    message: '恢复所有字段的默认位置、字号和宽度，并恢复内置默认底图？保存后生效。',
    confirm: '恢复默认',
    danger: true,
  })
  if (!ok) return
  draft.value = emptyVoucherFieldTemplate()
  dirty.value = true
  statusNotice.value = ''
}

async function uploadBackground(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  busy.value = true
  error.value = ''
  try {
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 5 * 1024 * 1024) {
      throw new Error('请选择 5MB 以内的 PNG/JPEG 空白凭证单据图片')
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
      if (background.length > 1_400_000) throw new Error('图片内容过大，请裁剪空白单据后重试')
      draft.value.background = background
      dirty.value = true
      statusNotice.value = ''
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

async function handlePrintSample() {
  busy.value = true
  error.value = ''
  try {
    await props.printSample(parseVoucherFieldTemplate(draft.value))
  } catch (cause) {
    error.value = `试打失败：${cause instanceof Error ? cause.message : String(cause)}`
  } finally {
    busy.value = false
  }
}

async function handleSave() {
  busy.value = true
  error.value = ''
  statusNotice.value = ''
  try {
    const normalized = parseVoucherFieldTemplate(draft.value)
    await props.save(normalized)
    draft.value = parseVoucherFieldTemplate(normalized)
    dirty.value = false
    statusNotice.value = '报销凭证模板已保存，本校财务下次预览和套打自动使用。'
  } catch (cause) {
    error.value = `保存失败，调整仍保留：${cause instanceof Error ? cause.message : String(cause)}`
  } finally {
    busy.value = false
  }
}

async function handleClose() {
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
</script>

<template>
  <Teleport to="body">
    <div
      v-if="modelValue"
      class="vte-backdrop voucher-template-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="vte-voucher-title"
    >
      <div class="vte-dialog">
        <header class="vte-head">
          <h3 id="vte-voucher-title">报销凭证汇总表模板编辑（230×132mm 套打）</h3>
          <ElButton size="small" :disabled="busy" @click="handleClose">关闭</ElButton>
        </header>

        <div class="vte-body">
          <div class="template-tools">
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
            <label class="zoom-label">底图透明度
              <input v-model.number="bgOpacity" type="range" min="20" max="100" step="5" style="width: 78px">
              <span>{{ bgOpacity }}%</span>
            </label>
            <ElButton size="small" :disabled="busy" @click="resetAll">恢复默认模板</ElButton>
            <ElButton v-if="draft.background" size="small" :disabled="busy" @click="clearCustomBackground">恢复内置底图</ElButton>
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
            <ElButton size="small" link @click="selectSingle(selected)">取消多选</ElButton>
          </div>

          <p class="template-note">
            在空白处按住鼠标可拉框多选（或按住 Ctrl 点选），选中多个后可一起拖动、对齐、分布、统一改字号与宽高；方向键微调 0.5mm（Shift+方向键 0.1mm）。
          </p>
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <p v-if="statusNotice" class="vte-success" role="status">{{ statusNotice }}</p>

          <div class="template-workspace">
            <div class="template-canvas-scroll">
              <div
                class="template-paper-space"
                :style="{
                  width: `${(PAPER_WIDTH_MM * zoom) / 100 + 30}mm`,
                  height: `${(PAPER_HEIGHT_MM * zoom) / 100 + 30}mm`,
                }"
              >
                <div
                  ref="paperRef"
                  class="template-paper voucher-paper"
                  :class="{ 'with-grid': showGrid }"
                  :style="{
                    width: `${PAPER_WIDTH_MM}mm`,
                    height: `${PAPER_HEIGHT_MM}mm`,
                    transform: `scale(${zoom / 100})`,
                    fontFamily: fontCss,
                  }"
                  @pointerdown.self="startMarquee"
                >
                  <img
                    class="voucher-bg-img"
                    :src="activeBgUrl"
                    alt=""
                    :style="{ opacity: bgOpacity / 100 }"
                  >
                  <div
                    v-if="marquee && (marquee.width >= 1 || marquee.height >= 1)"
                    class="vte-marquee"
                    :style="{
                      left: `${marquee.left}mm`,
                      top: `${marquee.top}mm`,
                      width: `${marquee.width}mm`,
                      height: `${marquee.height}mm`,
                    }"
                  />
                  <div
                    v-for="(g, idx) in snapGuides"
                    :key="idx"
                    class="snap-guide"
                    :class="g.axis === 'x' ? 'is-x' : 'is-y'"
                    :style="g.axis === 'x' ? { left: `${g.posMm}mm` } : { top: `${g.posMm}mm` }"
                  />
                  <div
                    v-for="item in orderedItems"
                    :key="item.id"
                    :data-field-id="item.id"
                    class="voucher-field-box"
                    :class="{
                      'is-multiline': voucherFieldWraps(item, draft.fields[item.id]),
                      'is-selected': selectedIds.includes(item.id),
                      'is-adjusted': isVoucherFieldAdjusted(draft.fields[item.id]),
                    }"
                    :style="voucherTemplateItemStyle(item, draft.fields[item.id])"
                    :title="fieldLabel(item)"
                    @pointerdown="startPointerOp(item.id, 'move', $event)"
                  >
                    {{ fieldSample(item) }}
                    <template v-if="selected === item.id && selectedIds.length === 1">
                      <span class="resize-handle is-e" title="拖动调整宽度" @pointerdown="startPointerOp(item.id, 'resize-e', $event)" />
                      <span class="resize-handle is-s" title="拖动调整高度" @pointerdown="startPointerOp(item.id, 'resize-s', $event)" />
                      <span class="resize-handle is-se" title="拖动调整宽和高" @pointerdown="startPointerOp(item.id, 'resize-se', $event)" />
                    </template>
                  </div>
                </div>
              </div>
            </div>

            <aside class="template-properties">
              <ElInput v-model="search" placeholder="查找字段或示例内容" clearable />
              <select
                class="template-field-list"
                :value="selected"
                size="9"
                aria-label="凭证模板字段"
                @change="selectSingle(($event.target as HTMLSelectElement).value)"
              >
                <option v-for="item in filteredItems" :key="item.id" :value="item.id">
                  {{ isVoucherFieldAdjusted(draft.fields[item.id]) ? '★ ' : '' }}{{ fieldLabel(item) }} · {{ fieldSample(item).replace(/\n/g, ' / ').slice(0, 22) }}
                </option>
              </select>

              <div class="prop-grid">
                <label class="prop-row">
                  <span>左右 mm</span>
                  <input
                    type="number"
                    step="0.5"
                    min="-50"
                    max="50"
                    :disabled="busy || !selected"
                    :value="adjustment.x"
                    @input="setNumber('x', $event)"
                  >
                </label>
                <label class="prop-row">
                  <span>上下 mm</span>
                  <input
                    type="number"
                    step="0.5"
                    min="-50"
                    max="50"
                    :disabled="busy || !selected"
                    :value="adjustment.y"
                    @input="setNumber('y', $event)"
                  >
                </label>
                <label class="prop-row">
                  <span>字号 pt</span>
                  <input
                    type="number"
                    step="0.5"
                    min="6"
                    max="24"
                    :placeholder="selectedItem ? `原字号 ${selectedItem.fontSize}` : '原字号'"
                    :disabled="busy || !selected"
                    :value="adjustment.fontPt ?? ''"
                    @input="setNumber('fontPt', $event)"
                  >
                </label>
                <label class="prop-row">
                  <span>宽度 mm</span>
                  <input
                    type="number"
                    step="0.5"
                    min="1"
                    max="225"
                    :placeholder="defaultWidthText(selectedItem)"
                    :disabled="busy || !selected"
                    :value="adjustment.widthMm ?? ''"
                    @input="setNumber('widthMm', $event)"
                  >
                </label>
                <label class="prop-row">
                  <span>高度 mm</span>
                  <input
                    type="number"
                    step="0.5"
                    min="2"
                    max="130"
                    :placeholder="defaultHeightText(selectedItem)"
                    :disabled="busy || !selected"
                    :value="adjustment.heightMm ?? ''"
                    @input="setNumber('heightMm', $event)"
                  >
                </label>
                <label class="prop-row">
                  <span>对齐</span>
                  <select class="vte-select" :disabled="busy || !selected" :value="adjustment.align" @change="setAlign">
                    <option value="original">保持原样</option>
                    <option value="left">左对齐</option>
                    <option value="center">居中</option>
                    <option value="right">右对齐</option>
                  </select>
                </label>
                <label class="prop-check">
                  <input
                    type="checkbox"
                    :disabled="busy || !selected"
                    :checked="selectedWraps"
                    @change="setWrap"
                  >
                  <span>允许自动换行</span>
                </label>
                <div>
                  <ElButton size="small" :disabled="!selected || busy" @click="resetField">恢复选中字段</ElButton>
                </div>
              </div>

              <p class="template-note">正数向右／向下；选中蓝框后可直接拖动右边、底边或右下角蓝点缩放宽高。文字超出占位框时默认自动缩小字号；勾选「允许自动换行」则先按框宽折行，超出框高再缩小。</p>

              <label class="template-image-label">参考底图（仅预览，不打印）
                <input type="file" accept="image/png,image/jpeg" :disabled="busy" @change="uploadBackground">
              </label>
              <p class="template-note">如果本校使用的空白《报销凭证》纸与内置底图版式不同，可拍照裁剪后上传作为对齐参考。</p>
            </aside>
          </div>
        </div>

        <footer class="vte-foot">
          <span class="template-note">{{ dirty ? '有未保存调整' : '已保存状态' }} · 按本校保存，本校财务通用</span>
          <div class="vte-foot-actions">
            <ElButton :disabled="busy" @click="handlePrintSample">试打当前草稿（虚构数据）</ElButton>
            <ElButton :disabled="busy" @click="handleClose">关闭</ElButton>
            <ElButton type="primary" :disabled="busy" @click="handleSave">{{ busy ? '保存中…' : '保存凭证模板' }}</ElButton>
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
.template-tools { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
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
.voucher-paper {
  position: relative;
  background-color: #fff;
  overflow: hidden;
  color: #000;
}
.voucher-bg-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  z-index: 0;
}
.voucher-paper.with-grid::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 1;
  background-image:
    linear-gradient(to right, rgba(37, 99, 235, 0.14) 1px, transparent 1px),
    linear-gradient(to bottom, rgba(37, 99, 235, 0.14) 1px, transparent 1px);
  background-size: 5mm 5mm;
}
.snap-guide {
  position: absolute;
  pointer-events: none;
  z-index: 5;
}
.snap-guide.is-x {
  top: 0;
  bottom: 0;
  width: 0;
  border-left: 1px dashed #ef4444;
}
.snap-guide.is-y {
  left: 0;
  right: 0;
  height: 0;
  border-top: 1px dashed #ef4444;
}
.vte-marquee {
  position: absolute;
  border: 1.5px solid #2563eb;
  background: rgba(37, 99, 235, 0.12);
  pointer-events: none;
  z-index: 6;
  box-sizing: border-box;
}
.multi-align-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  padding: 6px 10px;
  border: 1px solid #bfdbfe;
  border-radius: 6px;
  background: #eff6ff;
  font-size: 13px;
}
.multi-align-bar :deep(.el-button) { margin-left: 0; }
.voucher-field-box {
  position: absolute;
  color: #000;
  white-space: nowrap;
  line-height: 1.25;
  cursor: move;
  outline: 1px dashed #6aa1c5;
  background: rgba(255, 255, 255, 0.35);
  user-select: none;
  touch-action: none;
  box-sizing: border-box;
}
.voucher-field-box.is-multiline {
  white-space: pre-wrap;
  line-height: 1.35;
}
.voucher-field-box.is-adjusted {
  outline-color: #0f766e;
}
.voucher-field-box.is-selected {
  outline: 2px solid #1767ae !important;
  background: rgba(237, 246, 255, 0.88);
  z-index: 2;
  overflow: visible !important;
}
.resize-handle {
  position: absolute;
  width: 9px;
  height: 9px;
  background: #1767ae;
  border: 1.5px solid #fff;
  border-radius: 2px;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
  z-index: 4;
}
.resize-handle.is-e {
  right: -5px;
  top: 50%;
  transform: translateY(-50%);
  cursor: ew-resize;
}
.resize-handle.is-s {
  bottom: -5px;
  left: 50%;
  transform: translateX(-50%);
  cursor: ns-resize;
}
.resize-handle.is-se {
  right: -5px;
  bottom: -5px;
  cursor: nwse-resize;
}
.prop-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  cursor: pointer;
}
.template-properties { overflow: auto; padding: 2px 6px; display: flex; flex-direction: column; gap: 6px; }
.template-field-list { width: 100%; border: 1px solid #d0d7df; border-radius: 4px; font-size: 12px; }
.template-field-list option { padding: 4px 6px; }
.prop-grid { display: grid; gap: 8px; margin-top: 4px; }
.prop-row { display: grid; grid-template-columns: 76px minmax(0, 1fr); align-items: center; gap: 8px; font-size: 13px; }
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
@media print { .voucher-template-dialog { display: none !important; } }
</style>
