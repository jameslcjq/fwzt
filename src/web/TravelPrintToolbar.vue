<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import TravelTemplateEditor from './TravelTemplateEditor.vue'
import {
  escapeFormHtml as esc,
  lastPlaceSegment,
  printedAmount as amt,
  printedValue as v,
  printedValueAt as vAt,
  printedValueFit as vFit,
  rmbUpper,
  toFiniteNumber as numVal,
} from './travel-form-primitives'
import {
  renderSchoolForms,
  travelDateParts,
  type TravelPrintApplication,
  type TravelPrintSchoolSettings,
  type TravelPrintTripLine,
} from './travel-school-forms'
import {
  applyTravelTemplate,
  parseTravelTemplates,
  travelTemplateSample,
  type TravelTemplates,
} from './travel-template-layout'
import { BASE_TRAVEL_OFFSET, defaultTravelTemplates } from './travel-default-template'

type PrintType = 'approval' | 'reimbursement' | 'school-expense' | 'school-audit' | 'all'
type SingleFormType = Exclude<PrintType, 'all'>
type FormPaper = 'sheet' | 'a4'
type FormLayout = {
  overprint: boolean
  landscape: boolean
  paper: FormPaper
  width: number
  height: number
  offsetX: number
  offsetY: number
  scale: number
}

const props = defineProps<{
  schoolUid: string
  schoolSettings: Record<string, string>
  selectedCount: number
  canWrite: boolean
  mode?: 'toolbar' | 'settings'
  hideSettings?: boolean
  loadSelected: () => Promise<TravelPrintApplication[]>
  saveServerSettings: (patch: Record<string, string>) => Promise<void>
}>()

const emit = defineEmits<{
  notice: [message: string]
  error: [message: string]
}>()

const ALL_PRINT_ORDER: SingleFormType[] = ['approval', 'reimbursement', 'school-expense', 'school-audit']
const FORM_LABELS: Record<SingleFormType, string> = {
  approval: '登记单',
  reimbursement: '报销单',
  'school-expense': '学校报销单',
  'school-audit': '财务支出审核监督表',
}
const DEFAULT_ENABLED_FORMS: SingleFormType[] = ['approval', 'reimbursement']
const A4_WIDTH_MM = 210
const A4_HEIGHT_MM = 297
const DEFAULT_OFFSET_VERSION = 8

const FORM_NATIVE_SIZE: Record<SingleFormType, { width: number; height: number }> = {
  approval: { width: 230, height: 140 },
  reimbursement: { width: 230, height: 140 },
  'school-expense': { width: 225, height: 135 },
  'school-audit': { width: 225, height: 135 },
}

// User-facing offsets start at (0, 0); calibrated baseline lives in BASE_TRAVEL_OFFSET.
const DEFAULT_OFFSET: Record<SingleFormType, { x: number; y: number }> = {
  approval: { x: 0, y: 0 },
  reimbursement: { x: 0, y: 0 },
  'school-expense': { x: 0, y: 0 },
  'school-audit': { x: 0, y: 0 },
}

function defaultLayout(type: SingleFormType): FormLayout {
  return {
    overprint: true,
    landscape: false,
    paper: 'sheet',
    width: FORM_NATIVE_SIZE[type].width,
    height: FORM_NATIVE_SIZE[type].height,
    offsetX: DEFAULT_OFFSET[type].x,
    offsetY: DEFAULT_OFFSET[type].y,
    scale: 100,
  }
}

function effectiveScales(type: SingleFormType, layout: FormLayout): { x: number; y: number } {
  const native = FORM_NATIVE_SIZE[type]
  const manual = (layout.scale || 100) / 100
  return {
    x: (layout.width / native.width) * manual,
    y: (layout.height / native.height) * manual,
  }
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return Math.min(max, Math.max(min, num))
}

const enabledForms = ref<SingleFormType[]>([...DEFAULT_ENABLED_FORMS])
const activeForms = computed(() => ALL_PRINT_ORDER.filter(type => enabledForms.value.includes(type)))
const printLayouts = reactive<Record<SingleFormType, FormLayout>>({
  approval: defaultLayout('approval'),
  reimbursement: defaultLayout('reimbursement'),
  'school-expense': defaultLayout('school-expense'),
  'school-audit': defaultLayout('school-audit'),
})
const fieldTemplates = ref<TravelTemplates>(defaultTravelTemplates())
const templateEditorVisible = ref(false)
const printSettingsVisible = ref(false)
const savingSettings = ref(false)
const activeType = ref<SingleFormType>('approval')
const activeLayout = ref<FormLayout>(defaultLayout('approval'))
const printRootRef = ref<HTMLElement | null>(null)
const printHtml = ref('')

// 四张单据纸面样式（供打印与模板编辑器 ShadowDOM 共用，避免 scoped CSS 导致预览失真）。
const TRAVEL_PRINT_DOCUMENT_CSS = `
.travel-print-root .tv-print-pages { display: block; }
.travel-print-root .print-page {
  width: var(--tv-page-w, 210mm);
  height: var(--tv-page-h, 296mm);
  background: #fff;
  color: #000;
  page-break-after: always;
  box-sizing: border-box;
  white-space: nowrap;
  font-family: "Microsoft YaHei", "微软雅黑", "Microsoft YaHei UI", sans-serif;
}
.travel-print-root .print-page:last-child { page-break-after: auto; }
.travel-print-root .sp-half {
  height: 140mm;
  padding: 15.14mm 14.79mm 0 32.86mm;
  box-sizing: border-box;
  overflow: hidden;
}
.travel-print-root .sp-title {
  text-align: center;
  font-size: 20.81pt;
  font-weight: 700;
  line-height: 1.1;
  margin-bottom: 10.41mm;
}
.travel-print-root .sp-table {
  width: 100%;
  border-collapse: collapse;
  table-layout: fixed;
  font-size: 10.41pt;
}
.travel-print-root .sp-table td {
  border: 1px solid #000;
  padding: 0.47mm 1.64mm;
  vertical-align: middle;
  overflow: hidden;
  white-space: nowrap;
}
.travel-print-root .sp-label { text-align: center; }
.travel-print-root .sp-center { text-align: center; }
.travel-print-root .sp-reason { line-height: 1.4; font-size: 9.46pt; padding: 0.95mm 2.19mm; }
.travel-print-root .sp-r-head td { height: 7.57mm; }
.travel-print-root .sp-r-route td { height: 7.47mm; }
.travel-print-root .sp-r-time td { height: 9.08mm; }
.travel-print-root .sp-r-approve td { height: 12.39mm; }
.travel-print-root .sp-r-remark td { height: 8.89mm; }
.travel-print-root .sp-agree { margin-left: 6.57mm; }
.travel-print-root .sp-signer { margin-left: 10.95mm; }
.travel-print-root .sp-approve-date { float: right; margin-right: 8.76mm; }
.travel-print-root .sp-sign { display: flex; margin-top: 2.84mm; font-size: 10.41pt; }
.travel-print-root .sp-sign span:first-child { width: 106.24mm; }
.travel-print-root .sp-date-gap { padding: 0 1.6mm; }
.travel-print-root .sp-footnote { margin-top: 6.62mm; font-size: 9.93pt; }
.travel-print-root .bx-page { padding: 13.13mm 0 0 6.57mm; }
.travel-print-root .bx-title {
  width: 211.6mm;
  text-align: center;
  font-size: 24.24pt;
  font-weight: 700;
  letter-spacing: 1em;
  text-indent: 1em;
  line-height: 1.05;
}
.travel-print-root .bx-info {
  display: flex;
  align-items: baseline;
  width: 211.6mm;
  margin: 4.54mm 0 1.82mm;
  font-size: 11.11pt;
}
.travel-print-root .bx-info-name { width: 86.52mm; }
.travel-print-root .bx-info-date { width: 85.43mm; }
.travel-print-root .bx-info-attach { margin-left: auto; }
.travel-print-root .bx-table {
  border-collapse: collapse;
  table-layout: fixed;
  width: 211.6mm;
  font-size: 10.6pt;
}
.travel-print-root .bx-table td {
  border: 1px solid #000;
  text-align: center;
  vertical-align: middle;
  padding: 0.3mm 0.55mm;
  overflow: hidden;
  line-height: 1.25;
  white-space: nowrap;
}
.travel-print-root .bx-r-top td { height: 7.47mm; }
.travel-print-root .bx-r-group td { height: 10.7mm; }
.travel-print-root .bx-r-sub td { height: 7.47mm; }
.travel-print-root .bx-r-data td { height: 8.47mm; }
.travel-print-root .bx-r-total td { height: 12.52mm; }
.travel-print-root .bx-note-head { font-size: 9.59pt; white-space: nowrap; }
.travel-print-root .bx-mini { font-size: 8.58pt; white-space: nowrap; letter-spacing: -0.02em; }
.travel-print-root .bx-note-cell {
  writing-mode: vertical-rl;
  font-size: 9.09pt;
  padding: 2.02mm 0.88mm;
  letter-spacing: 0.15em;
  line-height: 1.55;
  text-align: start;
}
.travel-print-root .bx-upper { letter-spacing: 0.1em; }
.travel-print-root .bx-line-shift td { position: relative; top: -19.19mm; left: 14.24mm; }
.travel-print-root .bx-line-shift .tv-v { font-size: 8.58pt; }
.travel-print-root td.bx-c-hotel-days { position: relative; left: 9.86mm; }
.travel-print-root td.bx-c-hotel-amount { position: relative; left: 8.76mm; }
.travel-print-root td.bx-c-meal-days { position: relative; left: 5.48mm; }
.travel-print-root td.bx-c-meal-amount { position: relative; left: 3.29mm; }
.travel-print-root td.bx-c-city-days { position: relative; left: 3.29mm; }
.travel-print-root td.bx-c-city-amount { position: relative; left: 1.1mm; }
.travel-print-root td.bx-c-insurance-count { position: relative; left: -7.67mm; }
.travel-print-root td.bx-c-insurance-amount { position: relative; left: -2.19mm; }
.travel-print-root td.bx-c-ticket-count { position: relative; left: -7.67mm; }
.travel-print-root td.bx-c-ticket-amount { position: relative; left: -4.38mm; }
.travel-print-root .bx-top-value { white-space: nowrap; }
.travel-print-root .bx-info-name .tv-v { font-size: 10.1pt; }
.travel-print-root .bx-shift-up td { position: relative; top: -20.2mm; left: 0mm; }
.travel-print-root .bx-date-gap { padding: 0 2.19mm; }
.travel-print-root .bx-footer { display: flex; width: 211.6mm; margin-top: 1.6mm; font-size: 11.11pt; }
.travel-print-root .bx-footer span:first-child { width: 146.76mm; padding-left: 2.19mm; box-sizing: border-box; }
`

function syncFromServerSettings() {
  const rawForms = String(props.schoolSettings.printEnabledForms || '').trim()
  if (rawForms) {
    try {
      const parsed = JSON.parse(rawForms)
      if (Array.isArray(parsed)) {
        const valid = ALL_PRINT_ORDER.filter(type => parsed.includes(type))
        enabledForms.value = valid.length ? valid : [...DEFAULT_ENABLED_FORMS]
      }
    } catch { /* ignore invalid saved value */ }
  } else {
    enabledForms.value = [...DEFAULT_ENABLED_FORMS]
  }

  const rawLayout = String(props.schoolSettings.printLayout || '').trim()
  if (!rawLayout) {
    fieldTemplates.value = defaultTravelTemplates()
    for (const type of ALL_PRINT_ORDER) printLayouts[type] = defaultLayout(type)
    return
  }
  try {
    const saved = JSON.parse(rawLayout) as Partial<Record<SingleFormType, Partial<FormLayout>>> & { offsetVersion?: number; fieldTemplates?: unknown }
    fieldTemplates.value = saved.fieldTemplates ? parseTravelTemplates(saved.fieldTemplates) : defaultTravelTemplates()
    const useDefaultOffset = Number(saved.offsetVersion || 0) !== DEFAULT_OFFSET_VERSION
    for (const type of ALL_PRINT_ORDER) {
      const base = defaultLayout(type)
      const one = saved[type]
      if (!one) { printLayouts[type] = base; continue }
      printLayouts[type] = {
        overprint: one.overprint !== false,
        landscape: one.landscape === true,
        paper: one.paper === 'a4' ? 'a4' : 'sheet',
        width: clampNumber(one.width, base.width, 50, 420),
        height: clampNumber(one.height, base.height, 50, 420),
        offsetX: useDefaultOffset ? base.offsetX : clampNumber(one.offsetX, base.offsetX, -50, 50),
        offsetY: useDefaultOffset ? base.offsetY : clampNumber(one.offsetY, base.offsetY, -50, 50),
        scale: clampNumber(one.scale, 100, 30, 200),
      }
    }
  } catch (cause) {
    emit('error', '读取本校差旅打印设置失败：' + (cause instanceof Error ? cause.message : String(cause)))
  }
}

watch(() => props.schoolSettings, syncFromServerSettings, { deep: true })
onMounted(syncFromServerSettings)

async function persistPrintConfig(templatesOverride?: TravelTemplates) {
  if (!enabledForms.value.length) {
    enabledForms.value = [...DEFAULT_ENABLED_FORMS]
  }
  const templates = parseTravelTemplates(templatesOverride ?? fieldTemplates.value)
  const layoutPayload = {
    approval: { ...printLayouts.approval },
    reimbursement: { ...printLayouts.reimbursement },
    'school-expense': { ...printLayouts['school-expense'] },
    'school-audit': { ...printLayouts['school-audit'] },
    offsetVersion: DEFAULT_OFFSET_VERSION,
    fieldTemplates: templates,
  }
  await props.saveServerSettings({
    printLayout: JSON.stringify(layoutPayload),
    printEnabledForms: JSON.stringify(activeForms.value),
  })
  fieldTemplates.value = templates
}

async function savePrintSettingsAndClose() {
  savingSettings.value = true
  try {
    await persistPrintConfig()
    printSettingsVisible.value = false
    emit('notice', '差旅打印设置已保存。')
  } catch (cause) {
    emit('error', '保存打印设置失败：' + (cause instanceof Error ? cause.message : String(cause)))
  } finally {
    savingSettings.value = false
  }
}

async function saveFieldTemplates(templates: TravelTemplates) {
  await persistPrintConfig(templates)
}

function toggleEnabledForm(type: SingleFormType, checked: boolean) {
  if (checked) {
    if (!enabledForms.value.includes(type)) enabledForms.value = [...enabledForms.value, type]
  } else {
    const next = enabledForms.value.filter(item => item !== type)
    if (!next.length) {
      emit('error', '至少要启用一种单据。')
      return
    }
    enabledForms.value = next
  }
}

const currentSchoolSettings = computed<Record<string, TravelPrintSchoolSettings>>(() => ({
  [props.schoolUid]: {
    unitName: props.schoolSettings.unitName || '',
    approvalTitle: props.schoolSettings.approvalTitle || '',
    reimbursementTitle: props.schoolSettings.reimbursementTitle || '',
    defaultTransport: props.schoolSettings.defaultTransport || '',
    reimbursementSubject: props.schoolSettings.reimbursementSubject || '差旅费',
  },
}))

const TEMPLATE_SAMPLE_SETTINGS: Record<string, TravelPrintSchoolSettings> = {
  '-1': { unitName: '示例学校', reimbursementSubject: '差旅费' },
}

const BX_LINES_FULL = 6
const SCHOOL_LINES_PER_PAGE = 4
const linesPerPage = computed(() => activeForms.value.includes('school-expense') ? SCHOOL_LINES_PER_PAGE : BX_LINES_FULL)
const MAX_SP_ROUTES = 4

type BxEntry = { app: TravelPrintApplication; line: TravelPrintTripLine }
type BxForm = { app: TravelPrintApplication; entries: BxEntry[] }
type PersonGroup = { app: TravelPrintApplication; entries: BxEntry[]; totalAmount: number }

function travelerCountOf(app: TravelPrintApplication): number {
  const value = Math.round(Number(app.traveler_count))
  return Number.isFinite(value) && value >= 1 ? value : 1
}

function datePartsOf(value?: string): { y: number; m: number; d: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''))
  if (!m) return null
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) }
}

/** 出差申请日期：出差开始日期的前一个工作日（遇周六/周日自动再往前顺延到周五）。 */
function previousWorkdayParts(value?: string): { y: number; m: number; d: number } | null {
  const p = datePartsOf(value)
  if (!p) return null
  const dt = new Date(p.y, p.m - 1, p.d)
  dt.setDate(dt.getDate() - 1)
  while (dt.getDay() === 0 || dt.getDay() === 6) {
    dt.setDate(dt.getDate() - 1)
  }
  return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() }
}

function todayParts(): { y: number; m: number; d: number } {
  const d = new Date()
  return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() }
}

function sortedLines(app: TravelPrintApplication): TravelPrintTripLine[] {
  return [...(app.lines || [])].sort((a, b) => String(a.travel_date).localeCompare(String(b.travel_date)))
}

const SP_FIT = {
  unit: 58.05,
  place: 21.9,
  reason: 83.24,
  transport: 94.19,
  remark: 198.24,
  bxPlace: 11.5,
}
const BX_TOP_PLACE_WIDTH_MM = 66.37
const BX_TOP_REASON_WIDTH_MM = 59.36

function vFitTop(text: string, widthMm: number, dx: number, dy: number, basePt = 8.58): string {
  return vFit(text, widthMm, basePt, { dx, dy, className: 'bx-top-value' })
}

function joinShortList(values: string[]): string {
  const items = [...new Set(values.map(one => String(one || '').trim()).filter(Boolean))]
  if (!items.length) return ''
  const shown = items.slice(0, 3).join('、')
  return items.length > 3 ? `${shown}等` : shown
}

function joinTravelPlaces(lines: TravelPrintTripLine[]): string {
  return joinShortList(lines.map(line => lastPlaceSegment(line.end_place)))
}

function lodgingNights(line: TravelPrintTripLine): number {
  if (line.hotel_nights != null && String(line.hotel_nights).trim() !== '') {
    const nights = Number(line.hotel_nights)
    if (Number.isFinite(nights) && nights >= 0) return nights
  }
  return Math.max(numVal(line.days) - 1, 0)
}

function approvalRouteRows(lines: TravelPrintTripLine[]): Array<TravelPrintTripLine | null> {
  const rows: Array<TravelPrintTripLine | null> = new Array(MAX_SP_ROUTES).fill(null)
  const list = lines.slice(0, MAX_SP_ROUTES)
  if (list.length === 1) rows[1] = list[0]
  else list.forEach((line, index) => { rows[index] = line })
  return rows
}

function settingsFor(app: TravelPrintApplication, settingsSource: Record<string, TravelPrintSchoolSettings>): TravelPrintSchoolSettings {
  return settingsSource[String(app.school_id)] || {}
}

function approvalHalfHtml(app: TravelPrintApplication, settingsSource: Record<string, TravelPrintSchoolSettings>): string {
  const settings = settingsFor(app, settingsSource)
  const lines = sortedLines(app)
  const first = lines[0]
  const endDates = lines.map(line => travelDateParts(line.travel_date, line.days).end.join('-')).sort()
  const fp = datePartsOf(first?.travel_date)
  const lp = datePartsOf(endDates.at(-1)) || fp
  const purposes = [...new Set(lines.map(l => String(l.purpose || '').trim()).filter(Boolean))]
  const applyParts = previousWorkdayParts(first?.travel_date) || datePartsOf(app.submitted_at || app.created_at)
  const routes = approvalRouteRows(lines)
  const routeCell = (line: TravelPrintTripLine | null): string =>
    line
      ? `${vFit(lastPlaceSegment(line.start_place), SP_FIT.place, 9.93, { dx: 8.95, dy: -8.03 })} 至 ${vFit(lastPlaceSegment(line.end_place), SP_FIT.place, 9.93, { dx: 8.95, dy: -8.03 })}`
      : '至'
  return `
    <div class="sp-half">
      <div class="sp-title">${esc((settings.approvalTitle || '出差登记单').replace(/审批/g, '登记'))}</div>
      <table class="sp-table">
        <colgroup>
          <col style="width:27.71mm"><col style="width:66.81mm"><col style="width:36.91mm"><col>
        </colgroup>
        <tr class="sp-r-head">
          <td class="sp-label">工作单位</td>
          <td>${vFit(app.unit_name, SP_FIT.unit, 9.93, { dx: 5.48 })}</td>
          <td class="sp-label">出差人</td>
          <td class="sp-center">${v(esc(app.applicant_name))}</td>
        </tr>
        <tr class="sp-r-route">
          <td class="sp-label" rowspan="4">出差地点</td>
          <td class="sp-center">${routeCell(routes[0])}</td>
          <td class="sp-label" rowspan="4">出差事由</td>
          <td class="sp-reason" rowspan="4">${vFit(joinShortList(purposes), SP_FIT.reason, 9.46, { dx: 10.95 })}</td>
        </tr>
        <tr class="sp-r-route"><td class="sp-center">${routeCell(routes[1])}</td></tr>
        <tr class="sp-r-route"><td class="sp-center">${routeCell(routes[2])}</td></tr>
        <tr class="sp-r-route"><td class="sp-center">${routeCell(routes[3])}</td></tr>
        <tr class="sp-r-time">
          <td class="sp-label">出差时间</td>
          <td class="sp-center">自 ${vAt(fp ? fp.m : '', 8.95, -2)} 月 ${vAt(fp ? fp.d : '', 8.95, -2)} 日 至 ${vAt(lp ? lp.m : '', 8.95, -2)}月${vAt(lp ? lp.d : '', 8.95, -2)}日</td>
          <td class="sp-label">拟乘坐的<br>交通工具</td>
          <td class="sp-center">${vFit(app.transport || settings.defaultTransport || '', SP_FIT.transport, 9.93)}</td>
        </tr>
        <tr class="sp-r-approve">
          <td class="sp-label">登记备注</td>
          <td colspan="3">
            <span class="sp-agree"></span>
            <span class="sp-signer">登记人（签字）</span>
            <span class="sp-approve-date"></span>
          </td>
        </tr>
        <tr class="sp-r-remark">
          <td class="sp-label">备　　注</td>
          <td colspan="3">${vFit(app.remark || '', SP_FIT.remark, 9.93)}</td>
        </tr>
      </table>
      <div class="sp-sign">
        <span>申请人：</span>
        <span>申请日期：${vAt(applyParts ? applyParts.y : '', 10.95)}<span class="sp-date-gap"> 年 </span>${vAt(applyParts ? applyParts.m : '', 10.95)}<span class="sp-date-gap"> 月 </span>${vAt(applyParts ? applyParts.d : '', 10.95)}<span class="sp-date-gap"> 日 </span></span>
      </div>
      <div class="sp-footnote">注：出差人员出差前需填写本单，办理差旅费报销手续时作为“差旅费报销单”附件。</div>
    </div>
  `
}

function approvalPagesHtml(list: TravelPrintApplication[], settingsSource: Record<string, TravelPrintSchoolSettings>): string[] {
  const halves = list.map(app => approvalHalfHtml(app, settingsSource))
  const perPage = printLayouts.approval.height >= 2 * FORM_NATIVE_SIZE.approval.height ? 2 : 1
  const pages: string[] = []
  for (let i = 0; i < halves.length; i += perPage) {
    pages.push(`<section class="print-page pg-a4">${halves.slice(i, i + perPage).join('')}</section>`)
  }
  return pages
}

function groupByPerson(list: TravelPrintApplication[]): PersonGroup[] {
  const groups = new Map<string, PersonGroup>()
  for (const app of list) {
    const key = `${app.school_id}|${app.applicant_name}`
    if (!groups.has(key)) groups.set(key, { app, entries: [], totalAmount: 0 })
    const group = groups.get(key)!
    group.totalAmount += numVal(app.total_amount)
    for (const line of app.lines || []) group.entries.push({ app, line })
  }
  for (const group of groups.values()) {
    group.entries.sort((a, b) => String(a.line.travel_date).localeCompare(String(b.line.travel_date)))
  }
  return [...groups.values()]
}

function buildReimbursementForms(list: TravelPrintApplication[]): BxForm[] {
  const forms: BxForm[] = []
  const perPage = linesPerPage.value
  for (const group of groupByPerson(list)) {
    for (let i = 0; i < group.entries.length; i += perPage) {
      forms.push({ app: group.app, entries: group.entries.slice(i, i + perPage) })
    }
  }
  return forms
}

function buildSchoolFormSource(list: TravelPrintApplication[]): TravelPrintApplication[] {
  return groupByPerson(list).map(group => ({
    ...group.app,
    total_amount: group.totalAmount,
    total_days: group.entries.reduce((sum, one) => sum + numVal(one.line.days), 0),
    lines: group.entries.map(one => one.line),
  }))
}

function bxLineRow(entry?: BxEntry): string {
  if (!entry) {
    return `
      <tr class="bx-r-data bx-line-shift">
        <td></td><td></td><td></td><td></td><td></td><td></td><td></td><td colspan="2"></td>
        <td></td><td></td><td></td><td></td><td></td><td></td>
        <td colspan="2"></td><td colspan="2"></td><td></td><td></td>
      </tr>
    `
  }
  const line = entry.line
  const p = datePartsOf(line.travel_date)
  const end = datePartsOf(travelDateParts(line.travel_date, line.days).end.join('-'))
  const cityAmount = numVal(line.allowance_amount) + numVal(line.city_transport_fee)
  const stayDays = lodgingNights(line)
  return `
    <tr class="bx-r-data bx-line-shift">
      <td>${v(p ? p.m : '')}</td><td>${v(p ? p.d : '')}</td><td>${vFit(lastPlaceSegment(line.start_place), SP_FIT.bxPlace, 9.09)}</td>
      <td>${v(end ? end.m : '')}</td><td>${v(end ? end.d : '')}</td><td>${vFit(lastPlaceSegment(line.end_place), SP_FIT.bxPlace, 9.09)}</td>
      <td>${v(String(travelerCountOf(entry.app)))}</td><td colspan="2">${v(amt(line.transport_fee))}</td>
      <td class="bx-c-hotel-days">${v(numVal(line.hotel_fee) ? amt(stayDays) : '')}</td><td class="bx-c-hotel-amount">${v(amt(line.hotel_fee))}</td>
      <td class="bx-c-meal-days">${v(numVal(line.meal_allowance) ? amt(line.days) : '')}</td><td class="bx-c-meal-amount">${v(amt(line.meal_allowance))}</td>
      <td class="bx-c-city-days">${v(cityAmount ? amt(line.days) : '')}</td><td class="bx-c-city-amount">${v(amt(cityAmount))}</td>
      <td colspan="2" class="bx-c-insurance-count"></td><td colspan="2" class="bx-c-insurance-amount">${v(amt(line.insurance_fee))}</td>
      <td class="bx-c-ticket-count"></td><td class="bx-c-ticket-amount">${v(amt(line.ticket_fee))}</td>
    </tr>
  `
}

function bxFormHtml(form: BxForm, settingsSource: Record<string, TravelPrintSchoolSettings>): string {
  const settings = settingsFor(form.app, settingsSource)
  const entries = form.entries
  const lines = entries.map(e => e.line)
  const sum = (fn: (line: TravelPrintTripLine) => number): number => lines.reduce((acc, line) => acc + fn(line), 0)
  const totalDays = sum(l => numVal(l.days))
  const totalStayDays = sum(l => lodgingNights(l))
  const totalTransport = sum(l => numVal(l.transport_fee))
  const totalHotel = sum(l => numVal(l.hotel_fee))
  const totalMeal = sum(l => numVal(l.meal_allowance))
  const totalCity = sum(l => numVal(l.allowance_amount) + numVal(l.city_transport_fee))
  const totalInsurance = sum(l => numVal(l.insurance_fee))
  const totalTicket = sum(l => numVal(l.ticket_fee))
  const totalAmount = totalTransport + totalHotel + totalMeal + totalCity + totalInsurance + totalTicket
  const purposes = [...new Set(lines.map(l => String(l.purpose || '').trim()).filter(Boolean))]
  const topReason = joinShortList(purposes)
  const topPlace = joinTravelPlaces(lines)
  const today = todayParts()
  const rows: string[] = []
  for (let i = 0; i < BX_LINES_FULL; i++) rows.push(bxLineRow(entries[i]))
  return `
    <section class="print-page pg-a4 bx-page">
      <div class="bx-title">${esc(settings.reimbursementTitle || '差旅费报销单')}</div>
      <div class="bx-info">
        <span class="bx-info-name">出差人员姓名：${vAt(esc(form.app.applicant_name), 15.95, -18.2)}</span>
        <span class="bx-info-date">${v(today.y)}<span class="bx-date-gap"> 年 </span>${v(today.m)}<span class="bx-date-gap"> 月 </span>${v(today.d)}<span class="bx-date-gap"> 日 </span>填报</span>
        <span class="bx-info-attach">附件　　　张</span>
      </div>
      <table class="bx-table">
        <colgroup>
          <col style="width:7.12mm"><col style="width:7.56mm"><col style="width:13.25mm">
          <col style="width:7.34mm"><col style="width:7.34mm"><col style="width:13.8mm">
          <col style="width:9.97mm"><col style="width:7.89mm"><col style="width:7.89mm">
          <col style="width:10.19mm"><col style="width:14.57mm"><col style="width:12.81mm">
          <col style="width:12.81mm"><col style="width:10.62mm"><col style="width:12.81mm">
          <col style="width:5.7mm"><col style="width:5.7mm"><col style="width:8.54mm">
          <col style="width:4.27mm"><col style="width:10.51mm"><col style="width:13.03mm">
          <col>
        </colgroup>
        <tr class="bx-r-top">
          <td colspan="2" class="bx-mini">出差地点</td>
          <td colspan="7">${vFitTop(topPlace, BX_TOP_PLACE_WIDTH_MM, 0, -20.2)}</td>
          <td colspan="2">出差事由</td>
          <td colspan="6">${vFitTop(topReason, BX_TOP_REASON_WIDTH_MM, -10.95, -20.2)}</td>
          <td colspan="3">往返天数</td>
          <td></td>
          <td class="bx-note-head">说明</td>
        </tr>
        <tr class="bx-r-group">
          <td colspan="3">起</td>
          <td colspan="3">讫</td>
          <td colspan="3">城 市 间<br>交 通 费</td>
          <td colspan="2">住宿费</td>
          <td colspan="2">伙食补助费</td>
          <td colspan="2">市内交通费</td>
          <td colspan="4">交通保险费</td>
          <td colspan="2">订（退）票费</td>
          <td class="bx-note-cell" rowspan="10">请将交通费、住宿费、保险费、订退票费、出差登记单等凭证粘贴在此单背面。</td>
        </tr>
        <tr class="bx-r-sub">
          <td>月</td><td>日</td><td>地点</td>
          <td>月</td><td>日</td><td>地点</td>
          <td>人数</td><td colspan="2">金额</td>
          <td>天数</td><td>金额</td>
          <td>天数</td><td>金额</td>
          <td>天数</td><td>金额</td>
          <td colspan="2">次数</td><td colspan="2">金额</td>
          <td>次数</td><td>金额</td>
        </tr>
        ${rows.join('')}
        <tr class="bx-r-data bx-line-shift">
          <td colspan="7" class="bx-subtotal-label">小　　　　计</td>
          <td colspan="2">${v(amt(totalTransport))}</td>
          <td class="bx-c-hotel-days">${v(totalHotel ? amt(totalStayDays) : '')}</td><td class="bx-c-hotel-amount">${v(amt(totalHotel))}</td>
          <td class="bx-c-meal-days">${v(totalMeal ? amt(totalDays) : '')}</td><td class="bx-c-meal-amount">${v(amt(totalMeal))}</td>
          <td class="bx-c-city-days">${v(totalCity ? amt(totalDays) : '')}</td><td class="bx-c-city-amount">${v(amt(totalCity))}</td>
          <td colspan="2" class="bx-c-insurance-count"></td><td colspan="2" class="bx-c-insurance-amount">${v(amt(totalInsurance))}</td>
          <td class="bx-c-ticket-count"></td><td class="bx-c-ticket-amount">${v(amt(totalTicket))}</td>
        </tr>
        <tr class="bx-r-total bx-shift-up">
          <td colspan="2">以　上<br>差旅费</td>
          <td colspan="3">合计（大写）</td>
          <td colspan="7" class="bx-upper">${v(esc(rmbUpper(totalAmount)))}</td>
          <td>预借<br>旅费</td>
          <td colspan="2"></td>
          <td>元</td>
          <td colspan="3">收回<br>借款</td>
          <td></td>
          <td>元</td>
        </tr>
      </table>
      <div class="bx-footer">
        <span>批准人意见:</span>
        <span>报销经手人：</span>
      </div>
    </section>
  `
}

function buildPages(type: SingleFormType, list: TravelPrintApplication[], settingsOverride?: Record<string, TravelPrintSchoolSettings>): string {
  const settingsSource = settingsOverride ?? currentSchoolSettings.value
  if (type === 'school-expense' || type === 'school-audit') {
    return renderSchoolForms(type, buildSchoolFormSource(list), settingsSource)
  }
  const pages: string[] = []
  if (type === 'approval') pages.push(...approvalPagesHtml(list, settingsSource))
  if (type === 'reimbursement') pages.push(...buildReimbursementForms(list).map(form => bxFormHtml(form, settingsSource)))
  return `<div class="tv-print-pages">${pages.join('')}</div>`
}

function templatePreviewHtml(type: SingleFormType): string {
  const shell = document.createElement('div')
  shell.className = 'travel-print-root'
  shell.style.setProperty('--tv-page-w', `${FORM_NATIVE_SIZE[type].width}mm`)
  shell.style.setProperty('--tv-page-h', `${FORM_NATIVE_SIZE[type].height}mm`)
  shell.innerHTML = buildPages(type, [travelTemplateSample()], TEMPLATE_SAMPLE_SETTINGS)
  return shell.outerHTML
}

function formCssVars(type: SingleFormType, layout: FormLayout): string {
  const native = FORM_NATIVE_SIZE[type]
  const scales = effectiveScales(type, layout)
  const rotate = layout.paper === 'a4' || layout.landscape
  const effX = BASE_TRAVEL_OFFSET[type].x + layout.offsetX
  const effY = BASE_TRAVEL_OFFSET[type].y + layout.offsetY
  return [
    `--tv-page-w:${native.width}mm`,
    `--tv-page-h:${native.height}mm`,
    `--tv-offset-x:${effX}mm`,
    `--tv-offset-y:${effY}mm`,
    `--tv-scale-x:${scales.x}`,
    `--tv-scale-y:${scales.y}`,
    `--tv-rotate:${rotate ? '90deg' : '0deg'}`,
    `--tv-rotate-shift:${rotate ? `${layout.height}mm` : '0mm'}`,
  ].join(';')
}

function editorOffsetFor(type: SingleFormType): { x: number; y: number } {
  const layout = printLayouts[type]
  return {
    x: BASE_TRAVEL_OFFSET[type].x + layout.offsetX,
    y: BASE_TRAVEL_OFFSET[type].y + layout.offsetY,
  }
}

const printRootStyle = computed(() => {
  const native = FORM_NATIVE_SIZE[activeType.value]
  const scales = effectiveScales(activeType.value, activeLayout.value)
  const rotate = activeLayout.value.paper === 'a4' || activeLayout.value.landscape
  const effX = BASE_TRAVEL_OFFSET[activeType.value].x + activeLayout.value.offsetX
  const effY = BASE_TRAVEL_OFFSET[activeType.value].y + activeLayout.value.offsetY
  return {
    '--tv-page-w': `${native.width}mm`,
    '--tv-page-h': `${native.height}mm`,
    '--tv-offset-x': `${effX}mm`,
    '--tv-offset-y': `${effY}mm`,
    '--tv-scale-x': String(scales.x),
    '--tv-scale-y': String(scales.y),
    '--tv-rotate': rotate ? '90deg' : '0deg',
    '--tv-rotate-shift': rotate ? `${activeLayout.value.height}mm` : '0mm',
  }
})

function installTravelPrintPageStyle(useA4: boolean): () => void {
  const style = document.createElement('style')
  style.id = 'travel-print-page'
  // 单据纸不写 size（保持 auto），完全尊重用户在浏览器打印弹窗里选中的纸张尺寸与方向（如 23cm×13cm / 23cm×14cm），
  // 避免 portrait 把宽>高的自定义单据纸强行竖过来变成 13cm 宽。
  const pageRule = useA4
    ? `size: ${A4_WIDTH_MM}mm ${A4_HEIGHT_MM}mm; margin: 0;`
    : 'margin: 0;'
  style.textContent = `
${TRAVEL_PRINT_DOCUMENT_CSS}
@media print {
  @page { ${pageRule} }
  @page schoolForm { ${pageRule} }
  body * { visibility: hidden !important; }
  .travel-print-root, .travel-print-root * { visibility: visible !important; }
  .travel-print-root {
    position: absolute !important;
    left: 0 !important;
    top: 0 !important;
    width: 100% !important;
    display: block !important;
    color: #000 !important;
    background: #fff !important;
    z-index: 99999 !important;
  }
  .travel-print-root .tv-form-group { page-break-after: always; }
  .travel-print-root .tv-form-group:last-child { page-break-after: auto; }
  .travel-print-root .print-page,
  .travel-print-root .school-form {
    width: var(--tv-page-w, 210mm) !important;
    height: var(--tv-page-h, 296mm) !important;
    overflow: hidden !important;
    margin: 0 !important;
    transform:
      translate(var(--tv-offset-x, 0mm), var(--tv-offset-y, 0mm))
      translateX(var(--tv-rotate-shift, 0mm))
      rotate(var(--tv-rotate, 0deg))
      scale(var(--tv-scale-x, 1), var(--tv-scale-y, 1));
    transform-origin: top left;
  }
  .travel-print-root .tv-form-group.tv-overprint * { visibility: hidden !important; }
  .travel-print-root .tv-form-group.tv-overprint .tv-v { visibility: visible !important; }
  .travel-print-root .tv-form-group.tv-overprint td { overflow: visible !important; }
}`
  document.body.appendChild(style)
  return () => style.remove()
}

function triggerBrowserPrint(): Promise<void> {
  return new Promise(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      window.removeEventListener('afterprint', done)
      resolve()
    }
    window.addEventListener('afterprint', done)
    window.print()
    // Some browsers resolve synchronously right after print dialog closes; add fallback cleanup.
    setTimeout(done, 500)
  })
}

let printing = false

async function printForms(types: SingleFormType[], list: TravelPrintApplication[], templates = fieldTemplates.value, sample = false): Promise<boolean> {
  if (!types.length) return false
  activeType.value = types[0]
  activeLayout.value = printLayouts[types[0]]
  const useA4 = types.every(t => printLayouts[t].paper === 'a4')
  const groupsHtml = types
    .map(type => {
      const layout = printLayouts[type]
      const cls = layout.overprint ? 'tv-form-group tv-overprint' : 'tv-form-group'
      const body = buildPages(type, list, sample ? TEMPLATE_SAMPLE_SETTINGS : undefined)
      return `<div class="${cls}" data-form-type="${type}" style="${formCssVars(type, layout)}">${body}</div>`
    })
    .join('')
  printHtml.value = groupsHtml
  const removeStyle = installTravelPrintPageStyle(useA4)
  try {
    await nextTick()
    const root = printRootRef.value
    if (root) {
      root.classList.add('tv-measuring')
      try {
        await document.fonts.ready
        for (const groupEl of root.querySelectorAll<HTMLElement>('.tv-form-group[data-form-type]')) {
          const formType = groupEl.getAttribute('data-form-type') as SingleFormType | null
          if (!formType) continue
          const tpl = templates.forms[formType]
          if (tpl && (Object.keys(tpl.fields).length || tpl.rowGapMm)) {
            applyTravelTemplate(groupEl, tpl)
          }
        }
      } finally {
        root.classList.remove('tv-measuring')
      }
    }
    await nextTick()
    await triggerBrowserPrint()
    return true
  } catch (cause) {
    emit('error', '打印失败：' + (cause instanceof Error ? cause.message : String(cause)))
    return false
  } finally {
    removeStyle()
    printHtml.value = ''
  }
}

async function printRows(type: PrintType, list: TravelPrintApplication[]) {
  if (printing) return
  if (!list.length) {
    emit('error', '请先勾选需要打印的差旅登记。')
    return
  }
  if (list.some(application => application.status === 'voided')) {
    emit('error', '所选登记包含已作废记录，不能打印报销单，请取消勾选作废记录。')
    return
  }
  printing = true
  try {
    const types = type === 'all' ? activeForms.value : [type]
    await printForms(types, list)
  } finally {
    printing = false
  }
}

async function doPrint(type: PrintType) {
  if (!props.selectedCount) {
    emit('error', '请先勾选需要打印的差旅登记。')
    return
  }
  try {
    const list = await props.loadSelected()
    await printRows(type, list)
  } catch (cause) {
    emit('error', '读取差旅明细失败：' + (cause instanceof Error ? cause.message : String(cause)))
  }
}

async function printSingle(application: TravelPrintApplication) {
  await printRows('reimbursement', [application])
}

async function printTemplateSample(type: SingleFormType, templates: TravelTemplates) {
  if (printing) throw new Error('已有打印任务，请稍后试打')
  printing = true
  try {
    await printForms([type], [travelTemplateSample()], templates, true)
  } finally {
    printing = false
  }
}

defineExpose({ printSingle })
</script>

<template>
  <div class="travel-print-bar">
    <div v-if="mode === 'settings'" class="travel-print-actions">
      <ElButton v-if="canWrite" type="primary" plain @click="templateEditorVisible = true">编辑差旅四种单据模板</ElButton>
    </div>
    <div v-else class="travel-print-actions">
      <ElButton
        v-for="type in activeForms"
        :key="type"
        size="small"
        :disabled="!selectedCount"
        @click="doPrint(type)"
      >打印{{ FORM_LABELS[type] }}</ElButton>
      <ElButton
        v-if="activeForms.length > 1"
        size="small"
        type="primary"
        :disabled="!selectedCount"
        @click="doPrint('all')"
      >全部打印</ElButton>
      <ElButton v-if="canWrite && !hideSettings" size="small" @click="templateEditorVisible = true">编辑四种模板</ElButton>
      <ElButton v-if="canWrite && !hideSettings" size="small" @click="printSettingsVisible = !printSettingsVisible">
        {{ printSettingsVisible ? '收起打印设置' : '打印设置' }}
      </ElButton>
      <span v-if="selectedCount" class="selected-hint">已勾选 {{ selectedCount }} 条</span>
    </div>

    <div v-if="(mode === 'settings' || (printSettingsVisible && !hideSettings)) && canWrite" class="ui-panel print-settings-panel">
      <p class="config-tip">
        浏览器打印窗口中请选择目标打印机，并将“边距”设为“无”、“缩放”设为“100%”。
        针式打印机纸张选单据纸，激光打印机选 A4。对不准请调左右/上下偏移，不要改纸宽、纸高和缩放。
      </p>

      <div class="enabled-forms-row">
        <span class="setting-label">启用单据</span>
        <label v-for="type in ALL_PRINT_ORDER" :key="type" class="check-item">
          <input
            type="checkbox"
            :checked="enabledForms.includes(type)"
            @change="toggleEnabledForm(type, ($event.target as HTMLInputElement).checked)"
          >
          <span>{{ FORM_LABELS[type] }}</span>
        </label>
      </div>

      <div class="ui-table-wrap">
        <table class="travel-print-grid">
          <thead>
            <tr>
              <th>单据</th>
              <th>套打</th>
              <th>纸张</th>
              <th>纸宽 mm</th>
              <th>纸高 mm</th>
              <th>左右 mm</th>
              <th>上下 mm</th>
              <th>缩放 %</th>
              <th>转 90°</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="type in ALL_PRINT_ORDER" :key="type">
              <td>{{ FORM_LABELS[type] }}</td>
              <td><input v-model="printLayouts[type].overprint" type="checkbox"></td>
              <td>
                <select v-model="printLayouts[type].paper" class="grid-select">
                  <option value="sheet">单据纸</option>
                  <option value="a4">A4</option>
                </select>
              </td>
              <td><input v-model.number="printLayouts[type].width" type="number" min="50" max="420" step="1" class="grid-num"></td>
              <td><input v-model.number="printLayouts[type].height" type="number" min="50" max="420" step="1" class="grid-num"></td>
              <td><input v-model.number="printLayouts[type].offsetX" type="number" min="-50" max="50" step="0.5" class="grid-num"></td>
              <td><input v-model.number="printLayouts[type].offsetY" type="number" min="-50" max="50" step="0.5" class="grid-num"></td>
              <td><input v-model.number="printLayouts[type].scale" type="number" min="30" max="200" step="1" class="grid-num"></td>
              <td><input v-model="printLayouts[type].landscape" type="checkbox"></td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="settings-actions">
        <ElButton v-if="mode !== 'settings'" size="small" :disabled="savingSettings" @click="printSettingsVisible = false">取消</ElButton>
        <ElButton size="small" type="primary" :disabled="savingSettings" @click="savePrintSettingsAndClose">
          {{ savingSettings ? '保存中…' : '保存打印设置' }}
        </ElButton>
      </div>
    </div>

    <TravelTemplateEditor
      v-model="templateEditorVisible"
      :templates="fieldTemplates"
      :preview="templatePreviewHtml"
      :preview-css="TRAVEL_PRINT_DOCUMENT_CSS"
      :form-offset="editorOffsetFor"
      :save="saveFieldTemplates"
      :print-sample="printTemplateSample"
    />

    <Teleport to="body">
      <div
        ref="printRootRef"
        class="travel-print-root"
        :style="printRootStyle"
        v-html="printHtml"
      ></div>
    </Teleport>
  </div>
</template>

<style scoped>
.travel-print-bar { display: grid; gap: 0.65rem; }
.travel-print-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.travel-print-actions :deep(.el-button) { margin-left: 0; }
.selected-hint { font-size: 0.85rem; color: var(--ui-text-muted, #5b6573); }
.print-settings-panel { padding: 0.85rem 1rem; display: grid; gap: 0.75rem; }
.config-tip { margin: 0; font-size: 0.85rem; color: var(--ui-text-muted, #5b6573); line-height: 1.5; }
.enabled-forms-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; font-size: 0.9rem; }
.setting-label { font-weight: 600; }
.check-item { display: inline-flex; align-items: center; gap: 0.35rem; cursor: pointer; }
.travel-print-grid { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
.travel-print-grid th, .travel-print-grid td { padding: 0.35rem 0.4rem; text-align: center; white-space: nowrap; }
.travel-print-grid td:first-child { text-align: left; font-weight: 500; }
.grid-select, .grid-num {
  padding: 0.25rem 0.35rem;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 4px;
  font: inherit;
  font-size: 0.85rem;
}
.grid-num { width: 68px; }
.settings-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
.settings-actions :deep(.el-button) { margin-left: 0; }
</style>

<style>
.travel-print-root { display: none; }
.travel-print-root.tv-measuring {
  display: block !important;
  position: fixed;
  left: -10000px;
  top: 0;
  visibility: hidden;
  pointer-events: none;
}
.travel-print-root.tv-measuring .print-page { height: auto !important; }
</style>
