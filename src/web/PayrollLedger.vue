<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import QrCodeBox from './QrCodeBox.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'
import { describeSchoolError, SchoolApiError, schoolRequest } from './school-api'
import {
  annualReportColumns,
  financeHrFieldCatalog,
  payrollDeductionColumns,
  payrollEarningColumns,
  payrollRemarkColumns,
  payrollSummaryColumns,
} from '../shared/payroll'

const props = defineProps<{ schoolUid: string; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

type Tab = 'ledger' | 'adjustments' | 'reconcile' | 'hrRoster' | 'annual'
const tab = ref<Tab>('ledger')
const busy = ref(false)
const error = ref('')
const notice = ref('')

interface PeriodSummary {
  periodUid: string
  period: string
  status: 'draft' | 'published'
  sourceKind: string
  sourceNote: string
  publishedAt: string | null
  publishedByName: string | null
  updatedAt: string
  updatedByName: string
  rowCount: number
  totalNetPay: number
}

interface PayrollRow {
  rowUid: string
  personUid: string | null
  personName: string
  categoryCode: string
  categoryName: string
  batchCode: string
  batchName: string
  departmentName: string
  departmentOrder: number | null
  values: Record<string, string | number | null>
  netPay: number
  executionPostLevel: string | null
  executionSalaryGrade: string | null
  updatedAt: string
}

interface PeriodDetail extends PeriodSummary {
  rows: PayrollRow[]
}

const periods = ref<PeriodSummary[]>([])
const activePeriod = ref('')
const detail = ref<PeriodDetail | null>(null)
const keyword = ref('')

const filteredRows = computed(() => {
  const rows = detail.value?.rows ?? []
  const q = keyword.value.trim()
  if (!q) return rows
  return rows.filter(r => r.personName.includes(q) || r.departmentName.includes(q) || r.categoryName.includes(q))
})

// ---- Import preview ----
const fileInput = ref<HTMLInputElement>()
const importState = reactive({
  open: false,
  fileName: '',
  dataBase64: '',
  targetPeriod: '',
  preview: null as null | {
    period: string
    previousPeriod: string | null
    existingStatus: string | null
    rowCount: number
    skippedSummaryRows: number
    totalNetPay: number
    matchedHr: number
    unmatchedHr: number
    diff: {
      addedCount: number
      removedCount: number
      changedCount: number
      added: { name: string; netPay: number }[]
      removed: { name: string; prevNetPay: number }[]
      changed: { name: string; prevNetPay: number; nextNetPay: number; changedFields: string[] }[]
    }
  },
})

// ---- Carry forward ----
const carryState = reactive({
  open: false,
  sourcePeriod: '',
  targetPeriod: '',
})

// ---- Teacher Self-Service QR & Link (read-only for finance) ----
const selfLink = reactive({
  open: false,
  slug: '',
  enabled: true,
})
const selfServiceUrl = computed(() =>
  selfLink.slug ? `${window.location.origin}/hr/self?s=${encodeURIComponent(selfLink.slug)}` : '',
)

async function openSelfLinkPanel() {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'self-service/settings')
    if (isRecord(res) && typeof res.slug === 'string') {
      selfLink.slug = res.slug
      selfLink.enabled = Boolean(res.enabled)
      selfLink.open = true
    } else {
      throw new Error('暂未获取到本校自助查询链接')
    }
  })
}

async function copySelfServiceUrl() {
  if (!selfServiceUrl.value) return
  try {
    await navigator.clipboard.writeText(selfServiceUrl.value)
    notice.value = '已复制教师自助查询链接，可直接发送到学校教师群。'
  } catch {
    error.value = '浏览器不支持自动复制，请手动全选上方地址复制。'
  }
}

// ---- Row editor ----
const editingRow = ref<PayrollRow | null>(null)
const editValues = reactive<Record<string, string | number>>({})

// ---- Salary Adjustments (migration 043) ----
interface AdjustmentBatchSummary {
  batchUid: string
  title: string
  effectivePeriod: string
  description: string
  status: 'draft' | 'published'
  sourceFileName: string
  publishedAt: string | null
  publishedByName: string | null
  updatedAt: string
  updatedByName: string
  rowCount: number
  totalAmount: number
  totalMonthlyDelta: number
}
interface AdjustmentRow {
  rowUid: string
  personUid: string | null
  personName: string
  sheetName: string
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
  values: Record<string, string | number | null>
  rowOrder: number
  updatedAt: string
}
interface AdjustmentBatchDetail extends AdjustmentBatchSummary {
  columns: string[]
  rows: AdjustmentRow[]
}
interface AdjustmentPreview {
  suggestedTitle: string
  suggestedPeriod: string
  suggestedDescription: string
  columns: string[]
  primaryRowCount: number
  skippedSummaryRows: number
  matchedHr: number
  unmatchedHr: number
  totalAmount: number
  totalMonthlyDelta: number
  categories: { name: string; count: number }[]
  supplemental: {
    sheetName: string
    personName: string
    matchStatus: 'matched_active' | 'matched_inactive' | 'ambiguous' | 'unmatched'
    monthlyDelta: number | null
    totalAmount: number | null
    remark: string
  }[]
}
const adjBatches = ref<AdjustmentBatchSummary[]>([])
const activeAdjUid = ref('')
const adjDetail = ref<AdjustmentBatchDetail | null>(null)
const adjKeyword = ref('')
const adjFileInput = ref<HTMLInputElement>()
const adjImport = reactive({
  open: false,
  fileName: '',
  dataBase64: '',
  title: '',
  effectivePeriod: '',
  description: '',
  includeSupplemental: true,
  preview: null as AdjustmentPreview | null,
})
const filteredAdjRows = computed(() => {
  const rows = adjDetail.value?.rows ?? []
  const q = adjKeyword.value.trim()
  if (!q) return rows
  return rows.filter(r => r.personName.includes(q) || r.changeCategory.includes(q) || r.remark.includes(q) || r.sheetName.includes(q))
})
const adjSupplementalMatchedCount = computed(() =>
  (adjImport.preview?.supplemental ?? []).filter(s => s.matchStatus === 'matched_active' || s.matchStatus === 'matched_inactive').length,
)
const adjSupplementalStatusText: Record<AdjustmentPreview['supplemental'][number]['matchStatus'], string> = {
  matched_active: '在册唯一匹配（可导入）',
  matched_inactive: '历史在册匹配（可导入，已离校不开放原校自助）',
  ambiguous: '重名冲突（跳过，需补身份证号）',
  unmatched: '人事未建档（跳过，需补身份证号）',
}

// ---- Reconcile & promotions ----
interface ReconcileData {
  period: string | null
  pendingCashout: { personUid: string; name: string; hrPostLevel: string; appointedSince: string; payrollPostLevel: string; postWage?: number }[]
  payrollAhead: { personUid: string; name: string; hrPostLevel: string; payrollPostLevel: string | null; hrSalaryGrade: string; payrollSalaryGrade: string | null }[]
  highRiskRetiredPaid: { personUid: string; name: string; hrStatus: string; netPay?: number }[]
  activeNotPaid: { personUid: string; name: string; hrStatus: string; postLevel: string }[]
  paidNoHrRecord: { rowUid: string; name: string; categoryName: string; netPay?: number }[]
}
interface PromotionItem {
  personUid: string; name: string; fromLevel: string; toLevel: string; category: string
  appointedSince: string; yearsRequired: number; unqualifiedYears: number; dueMonth: string
  status: 'due_this_year' | 'reached' | 'overdue'
}
const reconcileData = ref<ReconcileData | null>(null)
const promotionItems = ref<PromotionItem[]>([])
const promotionYear = ref(new Date().getFullYear())

// ---- Finance read-only HR roster ----
const hrRosterFields = ref<string[]>([])
const hrRosterRows = ref<{ personUid: string; name: string; fields: Record<string, string | number | null> }[]>([])
const hrKeyword = ref('')
const fieldLabelMap = new Map(financeHrFieldCatalog.map(f => [f.key, f.label]))
const filteredHrRows = computed(() => {
  const q = hrKeyword.value.trim()
  if (!q) return hrRosterRows.value
  return hrRosterRows.value.filter(r => r.name.includes(q))
})

// ---- Annual report ----
interface AnnualReport {
  reportUid: string
  year: number
  basePeriod: string
  totalPerformance: number
  totalHeadTeacher: number
  totalOvertime: number
  defaultCompulsoryEdu: '是' | '否'
  rows: Record<string, string | number | null>[]
  updatedByName: string
  updatedAt: string
}
const annualForm = reactive({
  year: new Date().getFullYear(),
  basePeriod: '',
  totalPerformance: 0,
  totalHeadTeacher: 0,
  totalOvertime: 0,
  defaultCompulsoryEdu: '是' as '是' | '否',
})
const annualReport = ref<AnnualReport | null>(null)
const annualEditableCols = new Set([
  '民族', '是否在编', '工龄(年）', '不计算工龄的大专以上学龄（年）',
  '是否属于义务教育教师', '奖励性绩效工资', '教师课后延时补贴（元/年）', '备注', '说明',
])

const fmtMoney = (v: unknown) => {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? n.toFixed(2) : '0.00'
}

async function run(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await work()
  } catch (err) {
    if (err instanceof SchoolApiError && err.status === 401) { emit('expired'); return }
    error.value = describeSchoolError(err)
  } finally {
    busy.value = false
  }
}

async function loadPeriods(selectPeriod?: string) {
  const res = await schoolRequest(props.schoolUid, 'payroll-ledger/periods')
  const list = isRecord(res) && Array.isArray(res.periods) ? (res.periods as PeriodSummary[]) : []
  periods.value = list
  const next = selectPeriod && list.some(p => p.period === selectPeriod)
    ? selectPeriod
    : (activePeriod.value && list.some(p => p.period === activePeriod.value) ? activePeriod.value : (list[0]?.period ?? ''))
  activePeriod.value = next
  if (!annualForm.basePeriod && list[0]) annualForm.basePeriod = list[0].period
  if (next) {
    const d = await schoolRequest(props.schoolUid, 'payroll-ledger/periods/' + encodeURIComponent(next))
    detail.value = isRecord(d) ? (d as unknown as PeriodDetail) : null
  } else {
    detail.value = null
  }
}

async function onPeriodChange() {
  if (!activePeriod.value) { detail.value = null; return }
  await run(async () => {
    const d = await schoolRequest(props.schoolUid, 'payroll-ledger/periods/' + encodeURIComponent(activePeriod.value))
    detail.value = isRecord(d) ? (d as unknown as PeriodDetail) : null
  })
}

async function loadReconcile() {
  await run(async () => {
    const query = activePeriod.value ? '?period=' + encodeURIComponent(activePeriod.value) : ''
    const [rec, promo] = await Promise.all([
      schoolRequest(props.schoolUid, 'payroll-ledger/reconcile' + query),
      schoolRequest(props.schoolUid, `payroll-ledger/grade-promotions?year=${promotionYear.value}`),
    ])
    reconcileData.value = isRecord(rec) ? (rec as unknown as ReconcileData) : null
    promotionItems.value = isRecord(promo) && Array.isArray(promo.items) ? (promo.items as PromotionItem[]) : []
  })
}

async function loadHrRoster() {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/hr-roster')
    if (isRecord(res)) {
      hrRosterFields.value = Array.isArray(res.visibleFields) ? (res.visibleFields as string[]) : []
      hrRosterRows.value = Array.isArray(res.rows) ? (res.rows as typeof hrRosterRows.value) : []
    }
  })
}

async function loadAnnualReport() {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, `payroll-ledger/annual-reports/${annualForm.year}`)
    if (isRecord(res) && isRecord(res.report)) {
      const r = res.report as unknown as AnnualReport
      annualReport.value = r
      annualForm.basePeriod = r.basePeriod
      annualForm.totalPerformance = r.totalPerformance
      annualForm.totalHeadTeacher = r.totalHeadTeacher
      annualForm.totalOvertime = r.totalOvertime
      annualForm.defaultCompulsoryEdu = r.defaultCompulsoryEdu
    } else {
      annualReport.value = null
    }
  })
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

async function onFileSelected(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  if (fileInput.value) fileInput.value.value = ''
  await run(async () => {
    const dataBase64 = arrayBufferToBase64(await file.arrayBuffer())
    const preview = await schoolRequest(props.schoolUid, 'payroll-ledger/import/preview', {
      method: 'POST',
      body: { fileName: file.name, dataBase64, period: importState.targetPeriod || undefined },
    })
    importState.fileName = file.name
    importState.dataBase64 = dataBase64
    importState.preview = preview as typeof importState.preview
    importState.open = true
  })
}

async function commitImport() {
  if (!importState.dataBase64) return
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/import/commit', {
      method: 'POST',
      body: {
        fileName: importState.fileName,
        dataBase64: importState.dataBase64,
        period: importState.preview?.period || importState.targetPeriod || undefined,
      },
    }) as { period: string; rowCount: number }
    importState.open = false
    importState.preview = null
    importState.dataBase64 = ''
    notice.value = `已导入 ${res.period} 月工资明细（共 ${res.rowCount} 条，当前为草稿，核对无误后请发布）。`
    await loadPeriods(res.period)
  })
}

function nextMonthOf(period: string): string {
  if (!/^\d{4}-\d{2}$/.test(period)) {
    const d = new Date()
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
  }
  const y = Number(period.slice(0, 4))
  const m = Number(period.slice(5, 7))
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

function openCarryForward() {
  carryState.sourcePeriod = activePeriod.value || periods.value[0]?.period || ''
  carryState.targetPeriod = nextMonthOf(carryState.sourcePeriod)
  carryState.open = true
}

async function doCarryForward() {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/carry-forward', {
      method: 'POST',
      body: { sourcePeriod: carryState.sourcePeriod, targetPeriod: carryState.targetPeriod },
    }) as { period: string; rowCount: number; clearedOneTimeCount: number }
    carryState.open = false
    notice.value = res.clearedOneTimeCount > 0
      ? `已沿用生成 ${res.period} 月工资草稿（${res.rowCount} 条，已自动清零 ${res.clearedOneTimeCount} 人的一次性补发/补扣）。`
      : `已沿用生成 ${res.period} 月工资草稿（${res.rowCount} 条）。`
    await loadPeriods(res.period)
  })
}

async function togglePublish(nextStatus: 'draft' | 'published') {
  if (!detail.value) return
  const period = detail.value.period
  const ok = await confirmAction({
    title: nextStatus === 'published' ? `发布 ${period} 月工资条` : `撤回 ${period} 月工资为草稿`,
    message: nextStatus === 'published'
      ? `发布后，本校教师可在扫码自助查询页和“我的工资”中查看自己的 ${period} 月工资明细。`
      : `撤回后，教师将暂时看不到 ${period} 月工资条，财务可继续修改或重新导入。`,
    confirm: nextStatus === 'published' ? '确认发布' : '撤回为草稿',
    danger: nextStatus === 'draft',
  })
  if (!ok) return
  await run(async () => {
    await schoolRequest(props.schoolUid, `payroll-ledger/periods/${encodeURIComponent(period)}/status`, {
      method: 'PUT',
      body: { status: nextStatus },
    })
    notice.value = nextStatus === 'published' ? `${period} 月工资已发布，教师现在可以查询。` : `${period} 月工资已撤回为草稿。`
    await loadPeriods(period)
  })
}

function openEditRow(row: PayrollRow) {
  editingRow.value = row
  for (const k of Object.keys(editValues)) delete editValues[k]
  for (const col of [...payrollEarningColumns, ...payrollDeductionColumns, ...payrollSummaryColumns, ...payrollRemarkColumns]) {
    editValues[col] = row.values[col] ?? (payrollRemarkColumns.includes(col) ? '' : 0)
  }
}

async function saveEditRow() {
  if (!editingRow.value || !detail.value) return
  const period = detail.value.period
  const rowUid = editingRow.value.rowUid
  await run(async () => {
    await schoolRequest(props.schoolUid, `payroll-ledger/periods/${encodeURIComponent(period)}/rows/${encodeURIComponent(rowUid)}`, {
      method: 'PUT',
      body: { values: { ...editValues } },
    })
    editingRow.value = null
    notice.value = '已保存该人员工资明细修改。'
    await loadPeriods(period)
  })
}

async function removeRow(row: PayrollRow) {
  if (!detail.value) return
  const ok = await confirmAction({
    title: `移除 ${row.personName} 的本月工资行`,
    message: `确定从 ${detail.value.period} 月草稿中移除 ${row.personName} 的这条工资明细吗？`,
    confirm: '确认移除',
    danger: true,
  })
  if (!ok) return
  const period = detail.value.period
  await run(async () => {
    await schoolRequest(props.schoolUid, `payroll-ledger/periods/${encodeURIComponent(period)}/rows/${encodeURIComponent(row.rowUid)}`, {
      method: 'DELETE',
    })
    notice.value = `已移除 ${row.personName}。`
    await loadPeriods(period)
  })
}

async function generateAnnual() {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/annual-reports/generate', {
      method: 'POST',
      body: { ...annualForm },
    }) as { report: AnnualReport }
    annualReport.value = res.report
    notice.value = `已生成 ${res.report.year} 年工资年报（共 ${res.report.rows.length} 人）。可在表格中微调后保存并导出 Excel。`
  })
}

async function saveAnnualRows() {
  if (!annualReport.value) return
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, `payroll-ledger/annual-reports/${annualReport.value!.year}/rows`, {
      method: 'PUT',
      body: { rows: annualReport.value!.rows },
    }) as { report: AnnualReport }
    annualReport.value = res.report
    notice.value = `已保存 ${res.report.year} 年工资年报微调结果。`
  })
}

async function exportAnnualExcel() {
  if (!annualReport.value) return
  const year = annualReport.value.year
  await run(async () => {
    const res = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/payroll-ledger/annual-reports/${year}/export`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (res.status === 401) { emit('expired'); return }
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { message?: string } | null
      throw new Error(body?.message || '导出工资年报失败')
    }
    const blob = await res.blob()
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${year}年工资年报.xlsx`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  })
}

function switchTab(next: Tab) {
  tab.value = next
  if (next === 'adjustments') void loadAdjustments()
  else if (next === 'reconcile') void loadReconcile()
  else if (next === 'hrRoster') void loadHrRoster()
  else if (next === 'annual') void loadAnnualReport()
}

async function loadAdjustments(selectUid?: string) {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/adjustments')
    const list = isRecord(res) && Array.isArray(res.batches) ? (res.batches as AdjustmentBatchSummary[]) : []
    adjBatches.value = list
    const next = selectUid && list.some(b => b.batchUid === selectUid)
      ? selectUid
      : (activeAdjUid.value && list.some(b => b.batchUid === activeAdjUid.value) ? activeAdjUid.value : (list[0]?.batchUid ?? ''))
    activeAdjUid.value = next
    if (next) {
      const d = await schoolRequest(props.schoolUid, 'payroll-ledger/adjustments/' + encodeURIComponent(next))
      adjDetail.value = isRecord(d) ? (d as unknown as AdjustmentBatchDetail) : null
    } else {
      adjDetail.value = null
    }
  })
}

async function onAdjBatchChange() {
  if (!activeAdjUid.value) { adjDetail.value = null; return }
  await run(async () => {
    const d = await schoolRequest(props.schoolUid, 'payroll-ledger/adjustments/' + encodeURIComponent(activeAdjUid.value))
    adjDetail.value = isRecord(d) ? (d as unknown as AdjustmentBatchDetail) : null
  })
}

async function onAdjFileSelected(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  if (adjFileInput.value) adjFileInput.value.value = ''
  await run(async () => {
    const dataBase64 = arrayBufferToBase64(await file.arrayBuffer())
    const preview = await schoolRequest(props.schoolUid, 'payroll-ledger/adjustments/import/preview', {
      method: 'POST',
      body: { fileName: file.name, dataBase64 },
    }) as AdjustmentPreview
    adjImport.fileName = file.name
    adjImport.dataBase64 = dataBase64
    adjImport.preview = preview
    adjImport.title = preview.suggestedTitle
    adjImport.effectivePeriod = preview.suggestedPeriod
    adjImport.description = preview.suggestedDescription
    adjImport.includeSupplemental = true
    adjImport.open = true
  })
}

async function commitAdjImport() {
  if (!adjImport.dataBase64) return
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'payroll-ledger/adjustments/import/commit', {
      method: 'POST',
      body: {
        fileName: adjImport.fileName,
        dataBase64: adjImport.dataBase64,
        title: adjImport.title,
        effectivePeriod: adjImport.effectivePeriod,
        description: adjImport.description,
        includeSupplemental: adjImport.includeSupplemental,
      },
    }) as { batchUid: string; rowCount: number }
    adjImport.open = false
    adjImport.preview = null
    adjImport.dataBase64 = ''
    notice.value = `已导入工资变动明细（共 ${res.rowCount} 条，当前为草稿，核对无误后请发布）。`
    await loadAdjustments(res.batchUid)
  })
}

async function toggleAdjPublish(nextStatus: 'draft' | 'published') {
  if (!adjDetail.value) return
  const b = adjDetail.value
  const ok = await confirmAction({
    title: nextStatus === 'published' ? `发布「${b.title}」` : `撤回「${b.title}」为草稿`,
    message: nextStatus === 'published'
      ? '发布后，本校教师可在扫码自助查询页的“工资查询”及“我的工资”中查看本人本次工资变动明细。'
      : '撤回后，教师将暂时看不到该批次的工资变动明细。',
    confirm: nextStatus === 'published' ? '确认发布' : '撤回为草稿',
    danger: nextStatus === 'draft',
  })
  if (!ok) return
  await run(async () => {
    await schoolRequest(props.schoolUid, `payroll-ledger/adjustments/${encodeURIComponent(b.batchUid)}/status`, {
      method: 'PUT',
      body: { status: nextStatus },
    })
    notice.value = nextStatus === 'published' ? '工资变动明细已发布，教师现在可以查询。' : '已撤回为草稿。'
    await loadAdjustments(b.batchUid)
  })
}

async function deleteAdjBatch() {
  if (!adjDetail.value) return
  const b = adjDetail.value
  const ok = await confirmAction({
    title: `删除草稿「${b.title}」`,
    message: '确定彻底删除该未发布的工资变动草稿批次吗？删除后需重新上传导入。',
    confirm: '确认删除',
    danger: true,
  })
  if (!ok) return
  await run(async () => {
    await schoolRequest(props.schoolUid, `payroll-ledger/adjustments/${encodeURIComponent(b.batchUid)}`, {
      method: 'DELETE',
    })
    notice.value = '已删除该草稿批次。'
    activeAdjUid.value = ''
    await loadAdjustments()
  })
}

watch(() => props.schoolUid, () => {
  periods.value = []
  activePeriod.value = ''
  detail.value = null
  adjBatches.value = []
  activeAdjUid.value = ''
  adjDetail.value = null
  selfLink.open = false
  selfLink.slug = ''
  reconcileData.value = null
  promotionItems.value = []
  hrRosterFields.value = []
  hrRosterRows.value = []
  annualReport.value = null
  annualForm.basePeriod = ''
  void run(async () => { await loadPeriods() })
})

onMounted(() => {
  void run(async () => { await loadPeriods() })
})
</script>

<template>
  <section class="payroll-page" aria-label="工资管理">
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="pl-tabs" role="tablist">
      <button type="button" role="tab" :class="['pl-tab', tab === 'ledger' ? 'is-active' : '']" @click="switchTab('ledger')">月度工资台账</button>
      <button type="button" role="tab" :class="['pl-tab', tab === 'adjustments' ? 'is-active' : '']" @click="switchTab('adjustments')">工资变动明细</button>
      <button type="button" role="tab" :class="['pl-tab', tab === 'reconcile' ? 'is-active' : '']" @click="switchTab('reconcile')">人薪核对与晋档提醒</button>
      <button type="button" role="tab" :class="['pl-tab', tab === 'hrRoster' ? 'is-active' : '']" @click="switchTab('hrRoster')">人事信息（只读）</button>
      <button type="button" role="tab" :class="['pl-tab', tab === 'annual' ? 'is-active' : '']" @click="switchTab('annual')">工资年报</button>
    </div>

    <!-- Tab 1: Monthly Payroll Ledger -->
    <div v-if="tab === 'ledger'" class="pl-section">
      <div class="pl-toolbar">
        <div class="pl-toolbar-left">
          <label for="pl-period">办理月份</label>
          <select id="pl-period" v-model="activePeriod" class="pl-select" @change="onPeriodChange">
            <option v-if="!periods.length" value="">暂无月份</option>
            <option v-for="p in periods" :key="p.period" :value="p.period">
              {{ p.period }}（{{ p.status === 'published' ? '已发布' : '草稿' }} · {{ p.rowCount }}人）
            </option>
          </select>
          <span v-if="detail" :class="['pl-badge', detail.status === 'published' ? 'is-ok' : 'is-draft']">
            {{ detail.status === 'published' ? '已发布（教师可查）' : '草稿（仅财务可见）' }}
          </span>
          <span v-if="detail" class="ui-muted">实发合计：<strong>{{ fmtMoney(detail.totalNetPay) }}</strong> 元</span>
        </div>
        <div class="pl-toolbar-right">
          <input ref="fileInput" type="file" accept=".xlsx,.xls,.csv" hidden @change="onFileSelected">
          <ElButton :disabled="busy" @click="openSelfLinkPanel">教师查询二维码</ElButton>
          <ElButton v-if="!readOnly" type="primary" :disabled="busy" @click="fileInput?.click()">导入工资表</ElButton>
          <ElButton v-if="!readOnly && periods.length" :disabled="busy" @click="openCarryForward">沿用上月生成本月</ElButton>
          <ElButton v-if="!readOnly && detail && detail.status === 'draft'" type="success" :disabled="busy" @click="togglePublish('published')">发布工资条</ElButton>
          <ElButton v-if="!readOnly && detail && detail.status === 'published'" :disabled="busy" @click="togglePublish('draft')">撤回为草稿</ElButton>
        </div>
      </div>

      <p v-if="detail?.sourceNote" class="ui-muted" style="margin:0.25rem 0 0.75rem;font-size:0.86rem;">来源说明：{{ detail.sourceNote }}</p>

      <div v-if="detail" style="margin-bottom:0.75rem;max-width:260px;">
        <ElInput v-model="keyword" placeholder="按姓名/部门搜索…" clearable size="small" />
      </div>

      <div v-if="detail" class="ui-table-wrap">
        <table class="pl-table">
          <thead>
            <tr>
              <th>序号</th>
              <th>姓名</th>
              <th>类别/批次</th>
              <th>执行岗位/薪级</th>
              <th>岗位工资</th>
              <th>薪级工资</th>
              <th>岗位津贴</th>
              <th>生活补贴</th>
              <th>住房补贴</th>
              <th>补发工资</th>
              <th>补扣工资</th>
              <th>代扣工资</th>
              <th>实发合计</th>
              <th v-if="!readOnly && detail.status === 'draft'">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in filteredRows" :key="row.rowUid">
              <td>{{ idx + 1 }}</td>
              <td><strong>{{ row.personName }}</strong></td>
              <td>{{ row.categoryName }}/{{ row.batchName }}</td>
              <td>
                <span>{{ row.executionPostLevel || '—' }}</span>
                <span v-if="row.executionSalaryGrade" class="ui-muted"> / {{ row.executionSalaryGrade }}</span>
              </td>
              <td class="num">{{ fmtMoney(row.values['岗位工资']) }}</td>
              <td class="num">{{ fmtMoney(row.values['薪级工资']) }}</td>
              <td class="num">{{ fmtMoney(row.values['岗位津贴']) }}</td>
              <td class="num">{{ fmtMoney(row.values['生活补贴']) }}</td>
              <td class="num">{{ fmtMoney(row.values['住房补贴']) }}</td>
              <td class="num">{{ fmtMoney(row.values['补发工资']) }}</td>
              <td class="num">{{ fmtMoney(row.values['补扣工资']) }}</td>
              <td class="num">{{ fmtMoney(row.values['代扣工资']) }}</td>
              <td class="num"><strong>{{ fmtMoney(row.netPay) }}</strong></td>
              <td v-if="!readOnly && detail.status === 'draft'" class="actions">
                <ElButton size="small" link type="primary" @click="openEditRow(row)">编辑</ElButton>
                <ElButton size="small" link type="danger" @click="removeRow(row)">移除</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="pl-empty">
        <p>还没有建立月度工资台账。</p>
        <p class="ui-muted">点击右上角“导入工资表”，直接上传财政导出的工资明细表（.xlsx / .xls / .csv）即可建账；以后没变化的月份点“沿用上月生成本月”即可。</p>
      </div>
    </div>

    <!-- Tab 1.5: Salary Adjustments -->
    <div v-else-if="tab === 'adjustments'" class="pl-section">
      <div class="pl-toolbar">
        <div class="pl-toolbar-left">
          <label for="pl-adj-batch">变动批次</label>
          <select id="pl-adj-batch" v-model="activeAdjUid" class="pl-select" style="max-width:26rem;" @change="onAdjBatchChange">
            <option v-if="!adjBatches.length" value="">暂无变动批次</option>
            <option v-for="b in adjBatches" :key="b.batchUid" :value="b.batchUid">
              {{ b.effectivePeriod ? b.effectivePeriod + ' · ' : '' }}{{ b.title }}（{{ b.status === 'published' ? '已发布' : '草稿' }} · {{ b.rowCount }}人）
            </option>
          </select>
          <span v-if="adjDetail" :class="['pl-badge', adjDetail.status === 'published' ? 'is-ok' : 'is-draft']">
            {{ adjDetail.status === 'published' ? '已发布（教师可查）' : '草稿（仅财务可见）' }}
          </span>
          <span v-if="adjDetail" class="ui-muted">
            月增减合计：<strong>{{ fmtMoney(adjDetail.totalMonthlyDelta) }}</strong> 元 · 本次变动总额：<strong>{{ fmtMoney(adjDetail.totalAmount) }}</strong> 元
          </span>
        </div>
        <div class="pl-toolbar-right">
          <input ref="adjFileInput" type="file" accept=".xlsx,.xls,.csv" hidden @change="onAdjFileSelected">
          <ElButton :disabled="busy" @click="openSelfLinkPanel">教师查询二维码</ElButton>
          <ElButton v-if="!readOnly" type="primary" :disabled="busy" @click="adjFileInput?.click()">导入工资变动表</ElButton>
          <ElButton v-if="!readOnly && adjDetail && adjDetail.status === 'draft'" type="success" :disabled="busy" @click="toggleAdjPublish('published')">发布给教师</ElButton>
          <ElButton v-if="!readOnly && adjDetail && adjDetail.status === 'published'" :disabled="busy" @click="toggleAdjPublish('draft')">撤回为草稿</ElButton>
          <ElButton v-if="!readOnly && adjDetail && adjDetail.status === 'draft'" type="danger" plain :disabled="busy" @click="deleteAdjBatch">删除草稿</ElButton>
        </div>
      </div>

      <p v-if="adjDetail?.description" class="ui-muted" style="margin:0.25rem 0 0.75rem;font-size:0.86rem;">{{ adjDetail.description }}</p>

      <div v-if="adjDetail" style="margin-bottom:0.75rem;max-width:280px;">
        <ElInput v-model="adjKeyword" placeholder="按姓名/变动类别/备注搜索…" clearable size="small" />
      </div>

      <div v-if="adjDetail" class="ui-table-wrap">
        <table class="pl-table">
          <thead>
            <tr>
              <th>序号</th>
              <th>姓名</th>
              <th>变动类别</th>
              <th v-for="col in adjDetail.columns.filter(c => c !== '变动类别')" :key="col">{{ col }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in filteredAdjRows" :key="row.rowUid">
              <td>{{ idx + 1 }}</td>
              <td><strong>{{ row.personName }}</strong></td>
              <td>{{ row.changeCategory || row.sheetName || '—' }}</td>
              <td v-for="col in adjDetail.columns.filter(c => c !== '变动类别')" :key="col" :class="typeof row.values[col] === 'number' ? 'num' : ''">
                {{ typeof row.values[col] === 'number' ? fmtMoney(row.values[col]) : (row.values[col] ?? '—') }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-else class="pl-empty">
        <p>还没有导入工资变动（调资）明细。</p>
        <p class="ui-muted">点击右上角“导入工资变动表”，上传含姓名与 18 位身份证号码的 Excel 调资明细表；核对无误后点击“发布给教师”，本校教师即可在扫码自助查询页查看本人变动明细。</p>
      </div>
    </div>

    <!-- Tab 2: Reconciliation & Grade Promotion Reminders -->
    <div v-else-if="tab === 'reconcile'" class="pl-section">
      <div v-if="reconcileData && reconcileData.period">
        <h2 class="pl-sub">人薪核对清单（基准月份：{{ reconcileData.period }}）</h2>
        <p class="ui-muted">按地区工资标准对照表自动反推执行岗位与执行薪级，并与人事档案比对（只提示，不自动修改人事档案）。</p>

        <div class="pl-cards">
          <div class="pl-card">
            <h3>高风险：已退休/调出仍在发（{{ reconcileData.highRiskRetiredPaid.length }}）</h3>
            <ul v-if="reconcileData.highRiskRetiredPaid.length">
              <li v-for="r in reconcileData.highRiskRetiredPaid" :key="r.personUid">
                <strong>{{ r.name }}</strong>（人事：{{ r.hrStatus }}，实发：{{ fmtMoney(r.netPay) }}）
              </li>
            </ul>
            <p v-else class="ui-muted">无异常。</p>
          </div>
          <div class="pl-card">
            <h3>已聘未兑资 / 待兑现（{{ reconcileData.pendingCashout.length }}）</h3>
            <ul v-if="reconcileData.pendingCashout.length">
              <li v-for="r in reconcileData.pendingCashout" :key="r.personUid">
                <strong>{{ r.name }}</strong>：人事已聘 {{ r.hrPostLevel }}（{{ r.appointedSince || '未填时间' }}），当前工资按 {{ r.payrollPostLevel }} 执行
              </li>
            </ul>
            <p v-else class="ui-muted">无待兑现人员。</p>
          </div>
          <div class="pl-card">
            <h3>工资已调档、人事待更新（{{ reconcileData.payrollAhead.length }}）</h3>
            <ul v-if="reconcileData.payrollAhead.length">
              <li v-for="r in reconcileData.payrollAhead" :key="r.personUid">
                <strong>{{ r.name }}</strong>：人事（{{ r.hrPostLevel || '未填' }}/{{ r.hrSalaryGrade || '未填' }}）→ 工资（{{ r.payrollPostLevel || '未匹配' }}/{{ r.payrollSalaryGrade || '未匹配' }}）
              </li>
            </ul>
            <p v-else class="ui-muted">无差异。</p>
          </div>
          <div class="pl-card">
            <h3>名单差异（在职未发 {{ reconcileData.activeNotPaid.length }} / 未建档 {{ reconcileData.paidNoHrRecord.length }}）</h3>
            <p v-if="reconcileData.activeNotPaid.length"><strong>人事在职、本月未发：</strong>{{ reconcileData.activeNotPaid.map(r => r.name).join('、') }}</p>
            <p v-if="reconcileData.paidNoHrRecord.length"><strong>工资有、人事未建档：</strong>{{ reconcileData.paidNoHrRecord.map(r => r.name).join('、') }}</p>
            <p v-if="!reconcileData.activeNotPaid.length && !reconcileData.paidNoHrRecord.length" class="ui-muted">名单完全一致。</p>
          </div>
        </div>
      </div>
      <p v-else class="ui-muted">导入至少一个月工资表后，这里会自动呈现人薪核对清单。</p>

      <h2 class="pl-sub" style="margin-top:1.5rem;">{{ promotionYear }} 年专业技术岗晋小档提醒（只读）</h2>
      <table v-if="promotionItems.length" class="pl-table">
        <thead><tr><th>姓名</th><th>大类</th><th>当前级别</th><th>拟进级别</th><th>聘用时间</th><th>满期月份</th><th>状态</th></tr></thead>
        <tbody>
          <tr v-for="item in promotionItems" :key="item.personUid">
            <td>{{ item.name }}</td>
            <td>{{ item.category }}</td>
            <td>{{ item.fromLevel }}</td>
            <td><strong>{{ item.toLevel }}</strong></td>
            <td>{{ item.appointedSince }}</td>
            <td>{{ item.dueMonth }}</td>
            <td>{{ item.status === 'overdue' ? '往年超期未进' : item.status === 'reached' ? '已满年限' : '年内将满' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="ui-muted">{{ promotionYear }} 年暂无应进小档的专业技术岗人员。</p>
    </div>

    <!-- Tab 3: Finance Read-only HR Roster -->
    <div v-else-if="tab === 'hrRoster'" class="pl-section">
      <div class="pl-toolbar">
        <p class="ui-muted" style="margin:0;">以下人事信息由学校人事维护，财务仅可只读查看；显示哪些列由教育局管理员在“人事设置 → 财务与晋档设置”中统一配置。</p>
        <ElInput v-model="hrKeyword" placeholder="按姓名搜索…" clearable size="small" style="max-width:220px;" />
      </div>
      <div class="ui-table-wrap" style="margin-top:0.75rem;">
        <table class="pl-table">
          <thead>
            <tr>
              <th>序号</th>
              <th v-for="key in hrRosterFields" :key="key">{{ fieldLabelMap.get(key) ?? key }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, idx) in filteredHrRows" :key="row.personUid">
              <td>{{ idx + 1 }}</td>
              <td v-for="key in hrRosterFields" :key="key">{{ row.fields[key] ?? '—' }}</td>
            </tr>
            <tr v-if="!filteredHrRows.length"><td :colspan="hrRosterFields.length + 1" class="ui-muted">暂无本校在册人员。</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 4: Annual Payroll Report (42 columns) -->
    <div v-else class="pl-section">
      <div class="pl-annual-bar">
        <label>年度 <input v-model.number="annualForm.year" type="number" min="2020" max="2099" style="width:5.5rem;" @change="loadAnnualReport"></label>
        <label>基准月份
          <select v-model="annualForm.basePeriod" class="pl-select">
            <option v-for="p in periods" :key="p.period" :value="p.period">{{ p.period }}</option>
          </select>
        </label>
        <label>奖励性绩效总额 <input v-model.number="annualForm.totalPerformance" type="number" step="1" style="width:7rem;"></label>
        <label>班主任津贴总额 <input v-model.number="annualForm.totalHeadTeacher" type="number" step="1" style="width:7rem;"></label>
        <label>课后延时补贴总额 <input v-model.number="annualForm.totalOvertime" type="number" step="1" style="width:7rem;"></label>
        <label>义务教育教师默认
          <select v-model="annualForm.defaultCompulsoryEdu" class="pl-select">
            <option value="是">是</option>
            <option value="否">否</option>
          </select>
        </label>
        <ElButton v-if="!readOnly" type="primary" :disabled="busy || !annualForm.basePeriod" @click="generateAnnual">生成工资年报</ElButton>
        <ElButton v-if="!readOnly && annualReport" :disabled="busy" @click="saveAnnualRows">保存微调</ElButton>
        <ElButton v-if="annualReport" type="success" @click="exportAnnualExcel">导出 Excel</ElButton>
      </div>

      <div v-if="annualReport" class="ui-table-wrap" style="margin-top:0.75rem;">
        <p class="ui-muted" style="margin:0 0 0.5rem;font-size:0.86rem;">
          共 {{ annualReport.rows.length }} 人（基准月份：{{ annualReport.basePeriod }}，最近更新：{{ annualReport.updatedByName }}）。浅黄底色列支持直接修改，改完点击“保存微调”。
        </p>
        <table class="pl-table">
          <thead>
            <tr><th v-for="col in annualReportColumns" :key="col">{{ col }}</th></tr>
          </thead>
          <tbody>
            <tr v-for="(row, rIdx) in annualReport.rows" :key="rIdx">
              <td v-for="col in annualReportColumns" :key="col" :class="annualEditableCols.has(col) ? 'is-editable' : ''">
                <input
                  v-if="!readOnly && annualEditableCols.has(col)"
                  v-model="row[col]"
                  class="pl-cell-input"
                >
                <span v-else>{{ row[col] ?? '' }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else class="ui-muted" style="margin-top:1rem;">选择基准月份并填写年度总额后，点击“生成工资年报”即可一键生成 42 列标准年报。</p>
    </div>

    <!-- SidePanel: Teacher Self-Service QR & Link -->
    <SidePanel v-if="selfLink.open" title="教师自助查询二维码与链接" @close="selfLink.open = false">
      <div class="pl-preview" style="display:grid;gap:0.85rem;">
        <p class="ui-muted" style="margin:0;">
          将下方二维码或链接发到学校教师群，教师输入<strong>本人姓名 + 完整 18 位身份证号码</strong>即可查询已发布的月度工资条与工资变动明细。
        </p>
        <p style="margin:0;">
          <strong>自助链接状态：</strong>
          <span :class="['pl-badge', selfLink.enabled ? 'is-ok' : 'is-draft']">
            {{ selfLink.enabled ? '已开启' : '已暂停（如需开启请联系学校人事）' }}
          </span>
        </p>
        <QrCodeBox
          :url="selfServiceUrl"
          caption="微信扫码即可自助查询本人月度工资与工资变动明细"
          download-name="教师工资自助查询二维码"
        />
        <div class="ui-field">
          <label>本校专属自助查询地址</label>
          <ElInput :model-value="selfServiceUrl" readonly />
        </div>
        <div style="display:flex;gap:0.5rem;">
          <ElButton type="primary" :disabled="!selfServiceUrl" @click="copySelfServiceUrl">复制链接</ElButton>
          <ElButton @click="selfLink.open = false">关闭</ElButton>
        </div>
      </div>
    </SidePanel>

    <!-- SidePanel: Adjustment Import Preview -->
    <SidePanel v-if="adjImport.open && adjImport.preview" title="导入工资变动表预览" @close="adjImport.open = false">
      <div class="pl-preview">
        <p><strong>文件：</strong>{{ adjImport.fileName }}</p>
        <p>
          <strong>主表解析：</strong>共 {{ adjImport.preview.primaryRowCount }} 人（自动跳过 {{ adjImport.preview.skippedSummaryRows }} 行合计），
          已匹配本校在册人事 {{ adjImport.preview.matchedHr }} 人，未匹配 {{ adjImport.preview.unmatchedHr }} 人
        </p>
        <p>
          <strong>金额汇总：</strong>当月月增减合计 {{ fmtMoney(adjImport.preview.totalMonthlyDelta) }} 元，本次变动总金额 {{ fmtMoney(adjImport.preview.totalAmount) }} 元
        </p>
        <p v-if="adjImport.preview.categories.length" class="ui-muted">
          变动类别：{{ adjImport.preview.categories.map(c => `${c.name} ${c.count}人`).join('、') }}
        </p>

        <div class="ui-field" style="margin-top:0.75rem;">
          <label>展示标题（教师端可见）</label>
          <ElInput v-model="adjImport.title" placeholder="例如 2026年12月在编人员工资变动明细表" />
        </div>
        <div class="ui-field" style="margin-top:0.65rem;">
          <label>生效月份（YYYY-MM，选填）</label>
          <ElInput v-model="adjImport.effectivePeriod" placeholder="例如 2026-12" />
        </div>
        <div class="ui-field" style="margin-top:0.65rem;">
          <label>说明文字（教师端可见，选填）</label>
          <ElInput v-model="adjImport.description" type="textarea" :rows="3" placeholder="例如：变动月数均含12月当月……" />
        </div>

        <div v-if="adjImport.preview.supplemental.length" class="pl-diff">
          <h3>补充工作表（不含身份证号列，共 {{ adjImport.preview.supplemental.length }} 人）</h3>
          <label v-if="adjSupplementalMatchedCount > 0" style="display:flex;align-items:center;gap:0.4rem;margin-bottom:0.5rem;font-size:0.86rem;cursor:pointer;">
            <input v-model="adjImport.includeSupplemental" type="checkbox">
            <span>同时导入其中按本校人事唯一匹配到身份证号的 {{ adjSupplementalMatchedCount }} 人</span>
          </label>
          <ul>
            <li v-for="(s, idx) in adjImport.preview.supplemental" :key="idx">
              <strong>{{ s.personName }}</strong>（{{ adjSupplementalStatusText[s.matchStatus] }}）
              <span v-if="s.totalAmount != null"> · 总金额 {{ fmtMoney(s.totalAmount) }} 元</span>
              <span v-if="s.remark" class="ui-muted"> · {{ s.remark }}</span>
            </li>
          </ul>
        </div>

        <div style="margin-top:1rem;display:flex;gap:0.5rem;">
          <ElButton type="primary" :disabled="busy" @click="commitAdjImport">确认导入为草稿</ElButton>
          <ElButton @click="adjImport.open = false">取消</ElButton>
        </div>
      </div>
    </SidePanel>

    <!-- SidePanel: Import Preview -->
    <SidePanel v-if="importState.open && importState.preview" title="导入工资表预览" @close="importState.open = false">
      <div class="pl-preview">
        <p><strong>文件：</strong>{{ importState.fileName }}</p>
        <p><strong>识别月份：</strong>{{ importState.preview.period }}（{{ importState.preview.rowCount }} 条明细，自动跳过 {{ importState.preview.skippedSummaryRows }} 行合计）</p>
        <p><strong>实发合计：</strong>{{ fmtMoney(importState.preview.totalNetPay) }} 元</p>
        <p><strong>人事对人：</strong>已匹配本校人事 {{ importState.preview.matchedHr }} 人，未建档 {{ importState.preview.unmatchedHr }} 人</p>
        <p v-if="importState.preview.existingStatus === 'published'" class="ui-error">该月工资已发布，需先撤回为草稿才能重新导入。</p>
        <div v-if="importState.preview.previousPeriod" class="pl-diff">
          <h3>与上月（{{ importState.preview.previousPeriod }}）对比</h3>
          <p>新增 {{ importState.preview.diff.addedCount }} 人，减少 {{ importState.preview.diff.removedCount }} 人，金额变动 {{ importState.preview.diff.changedCount }} 人。</p>
          <ul v-if="importState.preview.diff.changed.length">
            <li v-for="c in importState.preview.diff.changed.slice(0, 15)" :key="c.name">
              {{ c.name }}：{{ fmtMoney(c.prevNetPay) }} → {{ fmtMoney(c.nextNetPay) }}（{{ c.changedFields.slice(0, 4).join('、') }}）
            </li>
          </ul>
        </div>
        <div style="margin-top:1rem;display:flex;gap:0.5rem;">
          <ElButton type="primary" :disabled="busy || importState.preview.existingStatus === 'published'" @click="commitImport">确认导入为草稿</ElButton>
          <ElButton @click="importState.open = false">取消</ElButton>
        </div>
      </div>
    </SidePanel>

    <!-- SidePanel: Carry Forward -->
    <SidePanel v-if="carryState.open" title="沿用上月生成本月工资" @close="carryState.open = false">
      <div class="pl-preview">
        <p class="ui-muted">复制来源月份的全部人员与常驻工资项，并自动清零上月一次性的“补发工资”和“补扣工资”。</p>
        <div class="ui-field">
          <label>来源月份</label>
          <select v-model="carryState.sourcePeriod" class="pl-select">
            <option v-for="p in periods" :key="p.period" :value="p.period">{{ p.period }}</option>
          </select>
        </div>
        <div class="ui-field" style="margin-top:0.75rem;">
          <label>目标月份（YYYY-MM）</label>
          <ElInput v-model="carryState.targetPeriod" placeholder="例如 2026-12" />
        </div>
        <div style="margin-top:1rem;display:flex;gap:0.5rem;">
          <ElButton type="primary" :disabled="busy" @click="doCarryForward">生成本月草稿</ElButton>
          <ElButton @click="carryState.open = false">取消</ElButton>
        </div>
      </div>
    </SidePanel>

    <!-- SidePanel: Edit Row -->
    <SidePanel v-if="editingRow" :title="`编辑工资明细 · ${editingRow.personName}`" @close="editingRow = null">
      <form class="pl-edit-form" @submit.prevent="saveEditRow">
        <h3>应发项</h3>
        <div class="pl-edit-grid">
          <label v-for="col in payrollEarningColumns" :key="col">
            <span>{{ col }}</span>
            <input v-model.number="editValues[col]" type="number" step="0.01">
          </label>
        </div>
        <h3>扣款项</h3>
        <div class="pl-edit-grid">
          <label v-for="col in payrollDeductionColumns" :key="col">
            <span>{{ col }}</span>
            <input v-model.number="editValues[col]" type="number" step="0.01">
          </label>
        </div>
        <h3>汇总与备注</h3>
        <div class="pl-edit-grid">
          <label v-for="col in payrollSummaryColumns" :key="col">
            <span>{{ col }}</span>
            <input v-model.number="editValues[col]" type="number" step="0.01">
          </label>
          <label v-for="col in payrollRemarkColumns" :key="col">
            <span>{{ col }}</span>
            <input v-model="editValues[col]" type="text">
          </label>
        </div>
        <div style="margin-top:1rem;display:flex;gap:0.5rem;">
          <ElButton type="primary" native-type="submit" :disabled="busy">保存修改</ElButton>
          <ElButton @click="editingRow = null">取消</ElButton>
        </div>
      </form>
    </SidePanel>
  </section>
</template>

<style scoped>
.pl-tabs { display: flex; gap: 0.5rem; border-bottom: 1px solid var(--ui-border, #e5e7eb); margin-bottom: 1rem; flex-wrap: wrap; }
.pl-tab { padding: 0.5rem 0.9rem; border: none; background: transparent; cursor: pointer; font-size: 0.95rem; border-bottom: 2px solid transparent; color: var(--ui-muted, #64748b); }
.pl-tab.is-active { color: var(--ui-primary, #1d4ed8); border-bottom-color: var(--ui-primary, #1d4ed8); font-weight: 600; }
.pl-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.75rem; margin-bottom: 0.75rem; }
.pl-toolbar-left, .pl-toolbar-right { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
.pl-select { padding: 0.35rem 0.6rem; border: 1px solid var(--ui-border, #cbd5e1); border-radius: 6px; background: #fff; }
.pl-badge { padding: 0.2rem 0.55rem; border-radius: 999px; font-size: 0.8rem; }
.pl-badge.is-ok { background: #dcfce7; color: #166534; }
.pl-badge.is-draft { background: #fef3c7; color: #92400e; }
.pl-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; white-space: nowrap; }
.pl-table th, .pl-table td { border: 1px solid var(--ui-border, #e5e7eb); padding: 0.4rem 0.55rem; text-align: left; }
.pl-table th { background: #f8fafc; font-weight: 600; }
.pl-table td.num { text-align: right; font-variant-numeric: tabular-nums; }
.pl-empty { padding: 2rem 1rem; text-align: center; border: 1px dashed var(--ui-border, #cbd5e1); border-radius: 8px; }
.pl-sub { margin: 0 0 0.5rem; font-size: 1rem; }
.pl-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 0.75rem; margin-top: 0.75rem; }
.pl-card { border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; padding: 0.85rem; background: #fff; }
.pl-card h3 { margin: 0 0 0.5rem; font-size: 0.94rem; }
.pl-card ul { margin: 0; padding-left: 1.15rem; font-size: 0.88rem; }
.pl-annual-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.6rem 0.9rem; padding: 0.75rem; background: #f8fafc; border-radius: 8px; border: 1px solid var(--ui-border, #e5e7eb); }
.pl-annual-bar label { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.88rem; }
.pl-table td.is-editable { background: #fffbeb; padding: 0.15rem 0.25rem; }
.pl-cell-input { width: 6.5rem; border: 1px solid #d1d5db; border-radius: 4px; padding: 0.2rem 0.35rem; font-size: 0.85rem; background: #fff; }
.pl-edit-form h3 { margin: 0.75rem 0 0.4rem; font-size: 0.92rem; }
.pl-edit-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem 0.75rem; }
.pl-edit-grid label { display: flex; flex-direction: column; gap: 0.2rem; font-size: 0.84rem; }
.pl-edit-grid input { padding: 0.3rem 0.45rem; border: 1px solid #cbd5e1; border-radius: 4px; }
.pl-preview p { margin: 0.35rem 0; font-size: 0.9rem; }
.pl-diff { margin-top: 0.75rem; padding: 0.75rem; background: #f8fafc; border-radius: 6px; }
</style>
