<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { isRecord } from './api'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'
import { BASE_TRAVEL_OFFSET } from './travel-default-template'
import { renderWorkloadSchoolForms, schoolFormCss, type SchoolFormType, type WorkloadSchoolFormItem } from './travel-school-forms'
import {
  formatCardNoSpaced,
  formatCents,
  validateIcbcCardNumber,
  validateIcbcRemark,
} from '../shared/icbc-payroll'

const props = defineProps<{
  schoolUid: string
  schoolName: string
  roles: string[]
  readOnly?: boolean
}>()
const emit = defineEmits<{ expired: [] }>()

type TabKey = 'generate' | 'cards' | 'logs' | 'batches'
const activeTab = ref<TabKey>('generate')
const busy = ref(false)
const error = ref('')
const notice = ref('')

// School setting: whether to show《学校报销单》&《财务支出审核监督表》overprint controls (default false).
const printFormsEnabled = ref(false)
const savingPrintToggle = ref(false)

// ---- Card master & logs state ----
interface BankCardItem {
  uid: string
  schoolUid: string
  personUid: string | null
  hasIdentity: boolean
  teacherName: string
  cardNo: string
  source: 'import' | 'manual' | 'teacher_self'
  remark: string
  createdAt: string
  updatedAt: string
}
interface BankCardLogItem {
  uid: string
  cardUid: string
  teacherName: string
  oldCardNo: string | null
  newCardNo: string
  source: 'import' | 'manual' | 'teacher_self'
  operator: string
  createdAt: string
}
interface InvalidImportRow {
  rowNumber: number
  teacherName: string
  rawCardNo: string
  rawIdentity: string
  remark: string
  reason: string
}
interface ImportSummary {
  insertedCount: number
  updatedCount: number
  unchangedCount: number
  invalidCount: number
  warnings: string[]
  invalidRows: InvalidImportRow[]
}

const sourceLabels: Record<BankCardItem['source'], string> = {
  teacher_self: '教师自助',
  import: '批量导入',
  manual: '手工维护',
}

const cards = ref<BankCardItem[]>([])
const cardSearch = ref('')
const logs = ref<BankCardLogItem[]>([])
const logsSelfOnly = ref(false)
const importSummary = ref<ImportSummary | null>(null)
const cardImportInputRef = ref<HTMLInputElement | null>(null)

const cardEditor = reactive({
  open: false,
  cardUid: '' as string,
  teacherName: '',
  cardNo: '',
  identity: '',
  remark: '',
  allowSharedCard: false,
  error: '',
  fromMissingQuickAdd: false,
})
const cardEditorLive = computed(() => {
  const raw = cardEditor.cardNo.trim()
  return raw ? validateIcbcCardNumber(raw) : null
})

// ---- Workload generation state ----
interface SheetOption {
  sheetName: string
  headerRowIdx: number
  columns: { colIdx: number; label: string }[]
  nameCol: number
  amountCol: number
  identityCol: number | null
  rowCount: number
  totalCents: number
  totalAmount: string
}
interface WorkloadEntry {
  rowNumber: number
  teacherName: string
  amountCents: number
  identity?: string
}
interface WorkloadAmountError {
  rowNumber: number
  teacherName: string
  rawValue: string
  reason: string
}
interface UploadedWorkloadFile {
  id: string
  fileName: string
  fileBase64: string
  sheets: SheetOption[]
  selectedSheet: string
  selectedNameCol: number
  selectedAmountCol: number
  selectedIdentityCol: number | null
  rowCount: number
  totalCents: number
  totalAmount: string
  amountErrors: WorkloadAmountError[]
  entries: WorkloadEntry[]
}
interface MissingPerson {
  teacherName: string
  amountCents: number
  amount: string
  reason: 'missing' | 'ambiguous'
}
interface AmbiguousPerson {
  teacherName: string
  amountCents: number
  amount: string
  candidates: { cardUid: string; cardNo: string; source: string; remark: string; updatedAt: string }[]
  selectedCardUid: string | null
}
interface BatchPreview {
  totalRows: number
  totalCents: number
  totalAmount: string
  missingPeople: MissingPerson[]
  ambiguousPeople: AmbiguousPerson[]
  droppedZeros: { fileName: string; teacherName: string }[]
  warnings: string[]
  perFileSummaries: { fileName: string; rowCount: number; uniquePeopleCount: number; totalCents: number; totalAmount: string }[]
  uniquePeopleCount: number
  canGenerate: boolean
  blockingErrors: string[]
}
interface BatchRecord {
  uid: string
  batchTitle: string
  options: {
    formMeta?: {
      unitName?: string
      department?: string
      subject?: string
      applicant?: string
      vouchers?: string
      attachments?: string
      formsPerFile?: boolean
    }
  }
  sourceFiles: { fileName: string; rowCount: number; uniquePeopleCount: number; totalAmount: string }[]
  totalRows: number
  totalAmount: string
  missingCount: number
  missing: MissingPerson[]
  outputFiles: { fileName: string; relativePath: string; kind: 'xls' | 'zip' }[]
  outputXlsPath: string
  operator: string
  createdAt: string
}

const workloadFiles = ref<UploadedWorkloadFile[]>([])
const workloadInputRef = ref<HTMLInputElement | null>(null)
const batchOpts = reactive({
  batchTitle: '',
  combineFiles: true,
  mergeByPerson: false,
  dropZero: true,
  remark: '',
})
const ambiguousChoices = reactive<Record<string, string>>({})
const batchPreview = ref<BatchPreview | null>(null)
const batches = ref<BatchRecord[]>([])

const remarkValidation = computed(() => validateIcbcRemark(batchOpts.remark))

// ---- School forms overprint state (reusing travel-school-forms.ts + school travel_settings) ----
const subjectSuggestions = ref<string[]>([])
const formMeta = reactive({
  unitName: props.schoolName,
  department: '',
  subject: '',
  applicant: '',
  vouchers: '',
  attachments: '',
  formsPerFile: false,
})

interface PrintOffsetCfg {
  overprint: boolean
  paper: 'sheet' | 'a4'
  landscape: boolean
  width: number
  height: number
  offsetX: number
  offsetY: number
  scale: number
}
const printCfg = reactive<Record<SchoolFormType, PrintOffsetCfg>>({
  'school-expense': { overprint: true, paper: 'sheet', landscape: false, width: 225, height: 135, offsetX: 0, offsetY: 0, scale: 100 },
  'school-audit': { overprint: true, paper: 'sheet', landscape: false, width: 225, height: 135, offsetX: 0, offsetY: 0, scale: 100 },
})
const printOverprint = ref(true)
const printPaper = ref<'sheet' | 'a4'>('sheet')
const printHtml = ref('')
const printRootRef = ref<HTMLElement | null>(null)

const filteredCards = computed(() => {
  const q = cardSearch.value.trim()
  if (!q) return cards.value
  return cards.value.filter(c => c.teacherName.includes(q) || c.cardNo.includes(q) || c.remark.includes(q))
})

const filteredLogs = computed(() =>
  logsSelfOnly.value ? logs.value.filter(l => l.source === 'teacher_self') : logs.value,
)

function handleApiFailure(failure: unknown) {
  if (failure instanceof SchoolApiError && failure.status === 401) {
    emit('expired')
  } else {
    error.value = describeSchoolError(failure)
  }
}

async function run(work: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await work()
  } catch (failure) {
    handleApiFailure(failure)
  } finally {
    busy.value = false
  }
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const res = String(reader.result ?? '')
      const idx = res.indexOf(',')
      resolve(idx >= 0 ? res.slice(idx + 1) : res)
    }
    reader.onerror = () => reject(new Error('读取本地文件失败'))
    reader.readAsDataURL(file)
  })
}

function triggerBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function base64ToBlob(base64: string, mime: string): Blob {
  const bin = atob(base64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i)
  return new Blob([arr], { type: mime })
}

async function loadInitial() {
  const [settingsRes, cardsRes, logsRes, batchesRes] = await Promise.all([
    schoolRequest(props.schoolUid, 'icbc-payroll/settings'),
    schoolRequest(props.schoolUid, 'icbc-payroll/cards'),
    schoolRequest(props.schoolUid, 'icbc-payroll/cards/logs?limit=200'),
    schoolRequest(props.schoolUid, 'icbc-payroll/batches?limit=50'),
  ])
  if (isRecord(settingsRes) && typeof settingsRes.printFormsEnabled === 'boolean') {
    printFormsEnabled.value = settingsRes.printFormsEnabled
  }
  if (isRecord(cardsRes) && Array.isArray(cardsRes.cards)) cards.value = cardsRes.cards as BankCardItem[]
  if (isRecord(logsRes) && Array.isArray(logsRes.logs)) logs.value = logsRes.logs as BankCardLogItem[]
  if (isRecord(batchesRes) && Array.isArray(batchesRes.batches)) batches.value = batchesRes.batches as BatchRecord[]

  // Load saved school travel print offsets & account subject suggestions (best-effort, non-blocking).
  try {
    const travelData = await schoolRequest(props.schoolUid, 'travel/settings')
    if (isRecord(travelData) && isRecord(travelData.settings)) {
      const ts = travelData.settings as Record<string, string>
      if (ts.unitName) formMeta.unitName = ts.unitName
      if (ts.handlerName && !formMeta.applicant) formMeta.applicant = ts.handlerName
      if (ts.printLayout) {
        const parsed = JSON.parse(ts.printLayout) as Partial<Record<SchoolFormType, Partial<PrintOffsetCfg>>>
        for (const key of ['school-expense', 'school-audit'] as const) {
          const one = parsed[key]
          if (!one) continue
          printCfg[key] = {
            overprint: one.overprint !== false,
            paper: one.paper === 'a4' ? 'a4' : 'sheet',
            landscape: one.landscape === true,
            width: Number(one.width) || 225,
            height: Number(one.height) || 135,
            offsetX: Number(one.offsetX) || 0,
            offsetY: Number(one.offsetY) || 0,
            scale: Number(one.scale) || 100,
          }
        }
        printOverprint.value = printCfg['school-expense'].overprint
        printPaper.value = printCfg['school-expense'].paper
      }
    }
  } catch { /* travel settings optional */ }

  try {
    const subRes = await schoolRequest(props.schoolUid, 'reimbursement/subjects')
    if (isRecord(subRes) && Array.isArray(subRes.subjects)) {
      subjectSuggestions.value = (subRes.subjects as { name?: string }[])
        .map(s => String(s.name ?? '').trim())
        .filter(Boolean)
    }
  } catch { /* subjects optional */ }
}

async function togglePrintForms(nextVal: boolean) {
  if (props.readOnly || savingPrintToggle.value) return
  savingPrintToggle.value = true
  error.value = ''
  try {
    const res = await schoolRequest(props.schoolUid, 'icbc-payroll/settings', {
      method: 'PUT',
      body: { printFormsEnabled: nextVal },
    })
    if (isRecord(res) && typeof res.printFormsEnabled === 'boolean') {
      printFormsEnabled.value = res.printFormsEnabled
      notice.value = nextVal
        ? '已开启《学校报销单》与《财务支出审核监督表》套打功能。'
        : '已关闭报销单与监督表套打功能，界面仅保留工行代发 .xls 生成。'
    }
  } catch (failure) {
    handleApiFailure(failure)
  } finally {
    savingPrintToggle.value = false
  }
}

// ---- Card CRUD & Import/Export ----
function openCardEditor(card?: BankCardItem, presetName = '', fromMissing = false) {
  cardEditor.open = true
  cardEditor.cardUid = card?.uid ?? ''
  cardEditor.teacherName = card?.teacherName ?? presetName
  cardEditor.cardNo = card?.cardNo ?? ''
  cardEditor.identity = ''
  cardEditor.remark = card?.remark ?? ''
  cardEditor.allowSharedCard = false
  cardEditor.error = ''
  cardEditor.fromMissingQuickAdd = fromMissing
}

async function saveCardEditor() {
  cardEditor.error = ''
  const check = validateIcbcCardNumber(cardEditor.cardNo)
  if (!check.ok) {
    cardEditor.error = check.error ?? '工行卡号格式不正确'
    return
  }
  await run(async () => {
    const path = cardEditor.cardUid
      ? `icbc-payroll/cards/${encodeURIComponent(cardEditor.cardUid)}`
      : 'icbc-payroll/cards'
    const res = await schoolRequest(props.schoolUid, path, {
      method: cardEditor.cardUid ? 'PUT' : 'POST',
      body: {
        teacherName: cardEditor.teacherName,
        cardNo: check.cardNo,
        identity: cardEditor.identity.trim() || undefined,
        remark: cardEditor.remark,
        allowSharedCard: cardEditor.allowSharedCard,
      },
    })
    const warnParts: string[] = []
    if (isRecord(res) && typeof res.warning === 'string' && res.warning) warnParts.push(res.warning)
    if (isRecord(res) && typeof res.sharedWarning === 'string' && res.sharedWarning) warnParts.push(res.sharedWarning)
    cardEditor.open = false
    notice.value = warnParts.length ? `银行卡已保存（${warnParts.join('；')}）。` : '银行卡已保存。'
    const [cardsRes, logsRes] = await Promise.all([
      schoolRequest(props.schoolUid, 'icbc-payroll/cards'),
      schoolRequest(props.schoolUid, 'icbc-payroll/cards/logs?limit=200'),
    ])
    if (isRecord(cardsRes) && Array.isArray(cardsRes.cards)) cards.value = cardsRes.cards as BankCardItem[]
    if (isRecord(logsRes) && Array.isArray(logsRes.logs)) logs.value = logsRes.logs as BankCardLogItem[]
    if (cardEditor.fromMissingQuickAdd && workloadFiles.value.length) {
      await refreshBatchPreview()
    }
  })
}

async function onCardImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  await run(async () => {
    const fileBase64 = await fileToBase64(file)
    const res = await schoolRequest(props.schoolUid, 'icbc-payroll/cards/import', {
      method: 'POST',
      body: { fileName: file.name, fileBase64 },
    })
    if (isRecord(res)) {
      importSummary.value = res as unknown as ImportSummary
      notice.value = `导入完成：新增 ${importSummary.value.insertedCount} 条、更新 ${importSummary.value.updatedCount} 条、未变 ${importSummary.value.unchangedCount} 条` +
        (importSummary.value.invalidCount ? `，异常 ${importSummary.value.invalidCount} 条（可一键导出修正表）。` : '，全部校验通过。')
    }
    const [cardsRes, logsRes] = await Promise.all([
      schoolRequest(props.schoolUid, 'icbc-payroll/cards'),
      schoolRequest(props.schoolUid, 'icbc-payroll/cards/logs?limit=200'),
    ])
    if (isRecord(cardsRes) && Array.isArray(cardsRes.cards)) cards.value = cardsRes.cards as BankCardItem[]
    if (isRecord(logsRes) && Array.isArray(logsRes.logs)) logs.value = logsRes.logs as BankCardLogItem[]
  })
}

async function downloadInvalidRowsXlsx() {
  if (!importSummary.value?.invalidRows.length) return
  await run(async () => {
    const res = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/icbc-payroll/cards/import-errors-xlsx`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invalidRows: importSummary.value!.invalidRows }),
    })
    if (res.status === 401) { emit('expired'); return }
    if (!res.ok) throw new Error('导出异常修正表失败')
    triggerBlobDownload(await res.blob(), '待修正教职工银行卡.xlsx')
  })
}

async function exportCardMasterXlsx() {
  await run(async () => {
    const res = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/icbc-payroll/cards/export`, {
      credentials: 'same-origin',
    })
    if (res.status === 401) { emit('expired'); return }
    if (!res.ok) throw new Error('导出卡库失败')
    triggerBlobDownload(await res.blob(), `${props.schoolName}-教职工工行卡库.xlsx`)
  })
}

// ---- Workload Upload, Recalc & Generation ----
async function onWorkloadFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const selected = Array.from(input.files ?? [])
  input.value = ''
  if (!selected.length) return

  await run(async () => {
    for (const file of selected) {
      const fileBase64 = await fileToBase64(file)
      const res = await schoolRequest(props.schoolUid, 'icbc-payroll/workloads/inspect', {
        method: 'POST',
        body: { fileName: file.name, fileBase64 },
      })
      if (!isRecord(res) || !Array.isArray(res.sheets)) throw new Error(`识别「${file.name}」失败`)
      workloadFiles.value.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        fileName: String(res.fileName ?? file.name),
        fileBase64,
        sheets: res.sheets as SheetOption[],
        selectedSheet: String(res.selectedSheet ?? ''),
        selectedNameCol: Number(res.selectedNameCol ?? 0),
        selectedAmountCol: Number(res.selectedAmountCol ?? 1),
        selectedIdentityCol: res.selectedIdentityCol == null ? null : Number(res.selectedIdentityCol),
        rowCount: Number(res.rowCount ?? 0),
        totalCents: Number(res.totalCents ?? 0),
        totalAmount: String(res.totalAmount ?? '0.00'),
        amountErrors: Array.isArray(res.amountErrors) ? res.amountErrors as WorkloadAmountError[] : [],
        entries: Array.isArray(res.entries) ? res.entries as WorkloadEntry[] : [],
      })
    }
    await refreshBatchPreview()
  })
}

function sheetInfoOf(file: UploadedWorkloadFile): SheetOption | undefined {
  return file.sheets.find(s => s.sheetName === file.selectedSheet)
}

async function onChangeSheet(file: UploadedWorkloadFile, nextSheet: string) {
  file.selectedSheet = nextSheet
  const info = file.sheets.find(s => s.sheetName === nextSheet)
  if (info) {
    file.selectedNameCol = info.nameCol
    file.selectedAmountCol = info.amountCol
    file.selectedIdentityCol = info.identityCol
  }
  await recalcFile(file)
}

async function recalcFile(file: UploadedWorkloadFile) {
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'icbc-payroll/workloads/recalc', {
      method: 'POST',
      body: {
        fileName: file.fileName,
        fileBase64: file.fileBase64,
        sheetName: file.selectedSheet,
        nameCol: file.selectedNameCol,
        amountCol: file.selectedAmountCol,
        identityCol: file.selectedIdentityCol,
      },
    })
    if (!isRecord(res)) return
    file.rowCount = Number(res.rowCount ?? 0)
    file.totalCents = Number(res.totalCents ?? 0)
    file.totalAmount = String(res.totalAmount ?? '0.00')
    file.amountErrors = Array.isArray(res.amountErrors) ? res.amountErrors as WorkloadAmountError[] : []
    file.entries = Array.isArray(res.entries) ? res.entries as WorkloadEntry[] : []
    await refreshBatchPreview()
  })
}

function removeWorkloadFile(id: string) {
  workloadFiles.value = workloadFiles.value.filter(f => f.id !== id)
  if (!workloadFiles.value.length) {
    batchPreview.value = null
  } else {
    void run(refreshBatchPreview)
  }
}

function buildFilesPayload(includeBase64: boolean) {
  return workloadFiles.value.map(f => ({
    fileName: f.fileName,
    selectedSheet: f.selectedSheet,
    selectedNameCol: f.selectedNameCol,
    selectedAmountCol: f.selectedAmountCol,
    selectedIdentityCol: f.selectedIdentityCol,
    entries: f.entries,
    amountErrors: f.amountErrors,
    ...(includeBase64 ? { fileBase64: f.fileBase64 } : {}),
  }))
}

async function refreshBatchPreview() {
  if (!workloadFiles.value.length) {
    batchPreview.value = null
    return
  }
  if (!remarkValidation.value.ok) {
    return
  }
  const res = await schoolRequest(props.schoolUid, 'icbc-payroll/batches/preview', {
    method: 'POST',
    body: {
      files: buildFilesPayload(false),
      options: {
        batchTitle: batchOpts.batchTitle,
        combineFiles: batchOpts.combineFiles,
        mergeByPerson: batchOpts.mergeByPerson,
        dropZero: batchOpts.dropZero,
        remark: batchOpts.remark,
        ambiguousChoices: { ...ambiguousChoices },
      },
    },
  })
  if (isRecord(res)) {
    batchPreview.value = res as unknown as BatchPreview
  }
}

watch(
  () => [batchOpts.combineFiles, batchOpts.mergeByPerson, batchOpts.dropZero, batchOpts.remark],
  () => {
    if (workloadFiles.value.length && remarkValidation.value.ok) {
      void run(refreshBatchPreview)
    }
  },
)

async function generateAndDownload() {
  if (!workloadFiles.value.length) return
  if (!remarkValidation.value.ok) {
    error.value = remarkValidation.value.error ?? '工行备注超出限制'
    return
  }
  await run(async () => {
    const res = await schoolRequest(props.schoolUid, 'icbc-payroll/batches/generate', {
      method: 'POST',
      body: {
        files: buildFilesPayload(true),
        options: {
          batchTitle: batchOpts.batchTitle,
          combineFiles: batchOpts.combineFiles,
          mergeByPerson: batchOpts.mergeByPerson,
          dropZero: batchOpts.dropZero,
          remark: batchOpts.remark,
          ambiguousChoices: { ...ambiguousChoices },
          formMeta: { ...formMeta },
        },
      },
    })
    if (!isRecord(res) || typeof res.downloadBase64 !== 'string') {
      throw new Error('生成工行代发文件失败')
    }
    const fileName = String(res.downloadFileName ?? '工行记录.xls')
    const mime = String(res.downloadMime ?? 'application/vnd.ms-excel')
    triggerBlobDownload(base64ToBlob(res.downloadBase64, mime), fileName)
    if (isRecord(res.preview)) batchPreview.value = res.preview as unknown as BatchPreview
    const batchesRes = await schoolRequest(props.schoolUid, 'icbc-payroll/batches?limit=50')
    if (isRecord(batchesRes) && Array.isArray(batchesRes.batches)) batches.value = batchesRes.batches as BatchRecord[]
    notice.value = `已生成并开始下载「${fileName}」，批次与原始工作量表已自动归档。`
  })
}

async function downloadArchivedBatch(batch: BatchRecord) {
  await run(async () => {
    const res = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/icbc-payroll/batches/${encodeURIComponent(batch.uid)}/download`, {
      credentials: 'same-origin',
    })
    if (res.status === 401) { emit('expired'); return }
    if (!res.ok) {
      const data = await res.json().catch(() => null) as { message?: string } | null
      throw new Error(data?.message || '下载归档文件失败')
    }
    const fallbackName = batch.outputFiles.find(f => f.relativePath === batch.outputXlsPath)?.fileName || `${batch.batchTitle}.xls`
    triggerBlobDownload(await res.blob(), fallbackName)
  })
}

// ---- Overprint《学校报销单》&《财务支出审核监督表》----
function fileStemOf(name: string): string {
  return name.replace(/\.(xlsx|xls|csv)$/i, '').trim() || '工作量'
}

function buildCurrentFormItems(): WorkloadSchoolFormItem[] {
  const pv = batchPreview.value
  if (!pv || !pv.perFileSummaries.length) return []
  const unitName = formMeta.unitName.trim() || props.schoolName
  if (formMeta.formsPerFile) {
    return pv.perFileSummaries.map(s => ({
      unitName,
      department: formMeta.department.trim(),
      subject: formMeta.subject.trim(),
      reason: `${fileStemOf(s.fileName)}（共${s.uniquePeopleCount}人）`,
      totalAmount: s.totalCents / 100,
      applicant: formMeta.applicant.trim(),
      vouchers: formMeta.vouchers.trim(),
      attachments: formMeta.attachments.trim(),
    }))
  }
  const title = batchOpts.batchTitle.trim() || (
    pv.perFileSummaries.length === 1
      ? fileStemOf(pv.perFileSummaries[0]!.fileName)
      : `${fileStemOf(pv.perFileSummaries[0]!.fileName)}等${pv.perFileSummaries.length}份`
  )
  return [{
    unitName,
    department: formMeta.department.trim(),
    subject: formMeta.subject.trim(),
    reason: `${title}（共${pv.uniquePeopleCount}人）`,
    totalAmount: pv.totalCents / 100,
    applicant: formMeta.applicant.trim(),
    vouchers: formMeta.vouchers.trim(),
    attachments: formMeta.attachments.trim(),
  }]
}

function buildArchivedBatchFormItems(batch: BatchRecord): WorkloadSchoolFormItem[] {
  const fm = batch.options?.formMeta ?? {}
  const unitName = (fm.unitName || formMeta.unitName || props.schoolName).trim()
  if (fm.formsPerFile && batch.sourceFiles.length > 1) {
    return batch.sourceFiles.map(s => ({
      unitName,
      department: fm.department || formMeta.department,
      subject: fm.subject || formMeta.subject,
      reason: `${fileStemOf(s.fileName)}（共${s.uniquePeopleCount}人）`,
      totalAmount: Number(s.totalAmount) || 0,
      applicant: fm.applicant || formMeta.applicant,
      vouchers: fm.vouchers || formMeta.vouchers,
      attachments: fm.attachments || formMeta.attachments,
    }))
  }
  const peopleCnt = batch.sourceFiles.reduce((sum, s) => sum + s.uniquePeopleCount, 0)
  return [{
    unitName,
    department: fm.department || formMeta.department,
    subject: fm.subject || formMeta.subject,
    reason: `${batch.batchTitle}${peopleCnt ? `（共${peopleCnt}人次）` : ''}`,
    totalAmount: Number(batch.totalAmount) || 0,
    applicant: fm.applicant || formMeta.applicant,
    vouchers: fm.vouchers || formMeta.vouchers,
    attachments: fm.attachments || formMeta.attachments,
  }]
}

function formVarsCss(type: SchoolFormType): string {
  const cfg = printCfg[type]
  const nativeW = 225
  const nativeH = 135
  const manual = (cfg.scale || 100) / 100
  const scaleX = (cfg.width / nativeW) * manual
  const scaleY = (cfg.height / nativeH) * manual
  const rotate = printPaper.value === 'a4' || cfg.landscape
  const effX = BASE_TRAVEL_OFFSET[type].x + cfg.offsetX
  const effY = BASE_TRAVEL_OFFSET[type].y + cfg.offsetY
  return [
    `--tv-page-w:${nativeW}mm`,
    `--tv-page-h:${nativeH}mm`,
    `--tv-offset-x:${effX}mm`,
    `--tv-offset-y:${effY}mm`,
    `--tv-scale-x:${scaleX}`,
    `--tv-scale-y:${scaleY}`,
    `--tv-rotate:${rotate ? '90deg' : '0deg'}`,
    `--tv-rotate-shift:${rotate ? `${cfg.height}mm` : '0mm'}`,
  ].join(';')
}

function installOverprintStyle(useA4: boolean): () => void {
  const style = document.createElement('style')
  style.id = 'icbc-school-print-page'
  const pageRule = useA4 ? 'size: 210mm 297mm; margin: 0;' : 'margin: 0;'
  style.textContent = `
${schoolFormCss}
@media print {
  @page { ${pageRule} }
  @page schoolForm { ${pageRule} }
  body * { visibility: hidden !important; }
  .icbc-print-root, .icbc-print-root * { visibility: visible !important; }
  .icbc-print-root {
    position: absolute !important;
    left: 0 !important;
    top: 0 !important;
    width: 100% !important;
    display: block !important;
    color: #000 !important;
    background: #fff !important;
    z-index: 99999 !important;
  }
  .icbc-print-root .tv-form-group { page-break-after: always; }
  .icbc-print-root .tv-form-group:last-child { page-break-after: auto; }
  .icbc-print-root .school-form {
    width: var(--tv-page-w, 225mm) !important;
    height: var(--tv-page-h, 135mm) !important;
    overflow: hidden !important;
    margin: 0 !important;
    border: none !important;
    transform:
      translate(var(--tv-offset-x, 0mm), var(--tv-offset-y, 0mm))
      translateX(var(--tv-rotate-shift, 0mm))
      rotate(var(--tv-rotate, 0deg))
      scale(var(--tv-scale-x, 1), var(--tv-scale-y, 1));
    transform-origin: top left;
  }
  .icbc-print-root .tv-form-group.tv-overprint * { visibility: hidden !important; }
  .icbc-print-root .tv-form-group.tv-overprint .tv-v { visibility: visible !important; }
  .icbc-print-root .tv-form-group.tv-overprint td { overflow: visible !important; }
}`
  document.body.appendChild(style)
  return () => style.remove()
}

async function printSchoolForms(types: SchoolFormType[], customItems?: WorkloadSchoolFormItem[]) {
  const items = customItems ?? buildCurrentFormItems()
  if (!items.length) {
    error.value = '请先上传工作量原表并完成预览后再打印。'
    return
  }
  const groups = types.map(type => {
    const cls = printOverprint.value ? 'tv-form-group tv-overprint' : 'tv-form-group'
    return `<div class="${cls}" style="${formVarsCss(type)}">${renderWorkloadSchoolForms(type, items)}</div>`
  })
  printHtml.value = groups.join('')
  const cleanup = installOverprintStyle(printPaper.value === 'a4')
  await nextTick()
  await new Promise<void>(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      window.removeEventListener('afterprint', done)
      resolve()
    }
    window.addEventListener('afterprint', done)
    setTimeout(() => window.print(), 60)
    setTimeout(done, 15_000)
  })
  cleanup()
  printHtml.value = ''
}

onMounted(() => { void run(loadInitial) })
</script>

<template>
  <section class="icbc-page" aria-label="工资代发">
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="icbc-topbar">
      <div class="icbc-tabs" role="tablist">
        <button type="button" role="tab" :class="['tab-btn', { active: activeTab === 'generate' }]" @click="activeTab = 'generate'">工行代发生成</button>
        <button type="button" role="tab" :class="['tab-btn', { active: activeTab === 'cards' }]" @click="activeTab = 'cards'">
          教职工工行卡库 <span class="count-pill">{{ cards.length }}</span>
        </button>
        <button type="button" role="tab" :class="['tab-btn', { active: activeTab === 'logs' }]" @click="activeTab = 'logs'">自助换卡日志</button>
        <button type="button" role="tab" :class="['tab-btn', { active: activeTab === 'batches' }]" @click="activeTab = 'batches'">
          历史代发批次 <span class="count-pill">{{ batches.length }}</span>
        </button>
      </div>
      <label class="print-toggle-wrap">
        <input
          type="checkbox"
          :checked="printFormsEnabled"
          :disabled="readOnly || savingPrintToggle"
          @change="togglePrintForms(($event.target as HTMLInputElement).checked)"
        />
        <span>启用《学校报销单》与《审核监督表》套打</span>
      </label>
    </div>

    <!-- Tab 1: Generate ICBC .xls & Overprint Forms -->
    <div v-if="activeTab === 'generate'" class="icbc-stack">
      <section class="icbc-card">
        <div class="card-head">
          <div>
            <h2>第一步：上传各科室原样工作量表</h2>
            <p class="hint">直接上传各科室原始 .xlsx / .xls 表（早晚辅导表、本部月度表、运动会/值班补助表等），自动定位姓名列与最右侧合计/金额列，支持手工调整。</p>
          </div>
          <div>
            <input
              ref="workloadInputRef"
              type="file"
              accept=".xlsx,.xls"
              multiple
              hidden
              @change="onWorkloadFilesSelected"
            />
            <ElButton type="primary" :disabled="busy" @click="workloadInputRef?.click()">添加工作量原表（可多选）</ElButton>
          </div>
        </div>

        <div v-if="!workloadFiles.length" class="empty-drop">
          暂未上传工作量表。点击右上角「添加工作量原表」选择 1 份或多份 Excel 文件。
        </div>

        <div v-else class="file-list">
          <article v-for="file in workloadFiles" :key="file.id" class="file-item">
            <div class="file-head">
              <strong>{{ file.fileName }}</strong>
              <div class="file-meta">
                <span>有效 <b>{{ file.rowCount }}</b> 条</span>
                <span>小计 <b>¥{{ file.totalAmount }}</b></span>
                <ElButton size="small" text type="danger" :disabled="busy" @click="removeWorkloadFile(file.id)">移除</ElButton>
              </div>
            </div>
            <div class="file-selectors">
              <label class="sel-field">
                <span>工作表</span>
                <select :value="file.selectedSheet" :disabled="busy" @change="onChangeSheet(file, ($event.target as HTMLSelectElement).value)">
                  <option v-for="s in file.sheets" :key="s.sheetName" :value="s.sheetName">{{ s.sheetName }}（{{ s.rowCount }}条）</option>
                </select>
              </label>
              <label class="sel-field">
                <span>姓名列</span>
                <select v-model.number="file.selectedNameCol" :disabled="busy" @change="recalcFile(file)">
                  <option v-for="c in sheetInfoOf(file)?.columns ?? []" :key="c.colIdx" :value="c.colIdx">{{ c.label }}</option>
                </select>
              </label>
              <label class="sel-field">
                <span>金额列</span>
                <select v-model.number="file.selectedAmountCol" :disabled="busy" @change="recalcFile(file)">
                  <option v-for="c in sheetInfoOf(file)?.columns ?? []" :key="c.colIdx" :value="c.colIdx">{{ c.label }}</option>
                </select>
              </label>
            </div>
            <div v-if="file.amountErrors.length" class="blocking-box" role="alert">
              <strong>发现 {{ file.amountErrors.length }} 行金额异常（已阻拦生成，请修正原表或更换金额列）：</strong>
              <ul>
                <li v-for="err in file.amountErrors.slice(0, 8)" :key="err.rowNumber">
                  第 {{ err.rowNumber }} 行 {{ err.teacherName }}：{{ err.reason }}
                </li>
              </ul>
            </div>
          </article>
        </div>
      </section>

      <section v-if="workloadFiles.length" class="icbc-card">
        <h2>第二步：代发选项与工行卡核对</h2>
        <div class="options-grid">
          <div class="ui-field">
            <label for="icbc-batch-title">批次标题（可选，用于文件名与报销事由）</label>
            <ElInput id="icbc-batch-title" v-model="batchOpts.batchTitle" placeholder="如：2026年9-11月本部工作量" maxlength="80" />
          </div>
          <div class="ui-field">
            <label for="icbc-remark">
              工行备注（不超过 12 字节，当前
              <span :class="{ 'text-danger': !remarkValidation.ok }">{{ remarkValidation.bytes }}/12</span> 字节）
            </label>
            <ElInput id="icbc-remark" v-model="batchOpts.remark" placeholder="最多 6 个汉字，如：工作量补助" maxlength="12" />
            <p v-if="!remarkValidation.ok" class="ui-error" style="margin:0.25rem 0 0;">{{ remarkValidation.error }}</p>
          </div>
        </div>
        <div class="checks-row">
          <label><input v-model="batchOpts.combineFiles" type="radio" :value="true" /> 合并为 1 份 .xls</label>
          <label><input v-model="batchOpts.combineFiles" type="radio" :value="false" /> 每份表各生成 1 份 .xls（多份打包 .zip）</label>
          <span class="sep">|</span>
          <label><input v-model="batchOpts.mergeByPerson" type="radio" :value="false" /> 同人保留分条</label>
          <label><input v-model="batchOpts.mergeByPerson" type="radio" :value="true" /> 按人合并金额（1人1条）</label>
          <span class="sep">|</span>
          <label><input v-model="batchOpts.dropZero" type="checkbox" /> 自动删去 0 元行</label>
        </div>

        <div v-if="batchPreview" class="preview-box">
          <div class="kpi-strip">
            <div class="kpi"><span>生成总条数</span><strong>{{ batchPreview.totalRows }} 条</strong></div>
            <div class="kpi"><span>实发总金额</span><strong class="money">¥{{ batchPreview.totalAmount }}</strong></div>
            <div class="kpi"><span>实发人数</span><strong>{{ batchPreview.uniquePeopleCount }} 人</strong></div>
            <div class="kpi" :class="{ warn: batchPreview.missingPeople.length > 0 }">
              <span>缺卡 / 待定</span>
              <strong>{{ batchPreview.missingPeople.length }} 条</strong>
            </div>
            <div class="kpi"><span>已剔除 0 元</span><strong>{{ batchPreview.droppedZeros.length }} 条</strong></div>
          </div>

          <div v-if="batchPreview.ambiguousPeople.length" class="warn-panel">
            <strong>同名多卡待确认清单（请选择实际收款卡号，未选则标黄留空）：</strong>
            <div v-for="amb in batchPreview.ambiguousPeople" :key="amb.teacherName" class="amb-row">
              <span><b>{{ amb.teacherName }}</b>（¥{{ amb.amount }}）</span>
              <select
                :value="ambiguousChoices[amb.teacherName] ?? ''"
                @change="ambiguousChoices[amb.teacherName] = ($event.target as HTMLSelectElement).value; void run(refreshBatchPreview)"
              >
                <option value="">-- 请选择该人员工行卡号 --</option>
                <option v-for="c in amb.candidates" :key="c.cardUid" :value="c.cardUid">
                  {{ formatCardNoSpaced(c.cardNo) }}{{ c.remark ? `（${c.remark}）` : '' }}
                </option>
              </select>
            </div>
          </div>

          <div v-if="batchPreview.missingPeople.filter(m => m.reason === 'missing').length" class="warn-panel">
            <strong>缺卡人员及金额清单（生成 .xls 时卡号列将标黄留空）：</strong>
            <div class="missing-list">
              <div v-for="(m, idx) in batchPreview.missingPeople.filter(x => x.reason === 'missing')" :key="m.teacherName + idx" class="missing-item">
                <span>{{ m.teacherName }}：<b>¥{{ m.amount }}</b></span>
                <ElButton v-if="!readOnly" size="small" type="primary" plain @click="openCardEditor(undefined, m.teacherName, true)">立即补录卡号</ElButton>
              </div>
            </div>
          </div>

          <div v-if="batchPreview.droppedZeros.length" class="info-panel">
            <strong>已自动剔除 0 元行（共 {{ batchPreview.droppedZeros.length }} 条）：</strong>
            <span>{{ batchPreview.droppedZeros.map(d => `${d.teacherName}（${d.fileName}）`).join('、') }}</span>
          </div>

          <div v-if="batchPreview.warnings.length" class="info-panel">
            <strong>额外核验提示：</strong>
            <span>{{ batchPreview.warnings.join('；') }}</span>
          </div>

          <div class="action-bar">
            <ElButton
              type="primary"
              size="large"
              :disabled="readOnly || busy || !batchPreview.canGenerate || !remarkValidation.ok"
              @click="generateAndDownload"
            >
              {{ batchOpts.combineFiles || workloadFiles.length === 1 ? '生成并下载工行标准 .xls' : '批量生成并下载 .zip' }}
            </ElButton>
          </div>
        </div>
      </section>

      <!-- Step 3: Optional《学校报销单》&《财务支出审核监督表》Overprint -->
      <section v-if="printFormsEnabled && workloadFiles.length && batchPreview" class="icbc-card">
        <div class="card-head">
          <div>
            <h2>第三步：套打《学校报销单》与《财务支出审核监督表》</h2>
            <p class="hint">自动复用本校在「报账 → 设置」中校准好的报销单/监督表毫米偏移参数，支持套打（仅打填入内容）与整表打印切换。</p>
          </div>
        </div>
        <div class="options-grid three-col">
          <div class="ui-field"><label for="fm-unit">单位名称</label><ElInput id="fm-unit" v-model="formMeta.unitName" /></div>
          <div class="ui-field"><label for="fm-dept">报销部门</label><ElInput id="fm-dept" v-model="formMeta.department" placeholder="如：教务处 / 财务室" /></div>
          <div class="ui-field">
            <label for="fm-sub">会计科目（用于监督表）</label>
            <input id="fm-sub" v-model="formMeta.subject" list="icbc-subject-list" class="plain-input" placeholder="如：绩效工资 / 劳务费" />
            <datalist id="icbc-subject-list">
              <option v-for="s in subjectSuggestions" :key="s" :value="s" />
            </datalist>
          </div>
          <div class="ui-field"><label for="fm-app">报销人 / 经办人</label><ElInput id="fm-app" v-model="formMeta.applicant" /></div>
          <div class="ui-field"><label for="fm-vouch">单据张数</label><ElInput id="fm-vouch" v-model="formMeta.vouchers" placeholder="如：1" /></div>
          <div class="ui-field"><label for="fm-att">附件张数</label><ElInput id="fm-att" v-model="formMeta.attachments" placeholder="如：3" /></div>
        </div>
        <div class="checks-row">
          <label><input v-model="formMeta.formsPerFile" type="radio" :value="false" /> 多表合出 1 套总单</label>
          <label><input v-model="formMeta.formsPerFile" type="radio" :value="true" /> 按原表各出 1 套连打</label>
          <span class="sep">|</span>
          <label><input v-model="printOverprint" type="checkbox" /> 套打模式（隐藏边框与底表文字，仅打填入内容）</label>
          <span class="sep">|</span>
          <label><input v-model="printPaper" type="radio" value="sheet" /> 单据纸</label>
          <label><input v-model="printPaper" type="radio" value="a4" /> A4 横转套打</label>
        </div>
        <div class="action-bar">
          <ElButton type="primary" plain @click="printSchoolForms(['school-expense'])">套打《学校报销单》</ElButton>
          <ElButton type="primary" plain @click="printSchoolForms(['school-audit'])">套打《财务支出审核监督表》</ElButton>
          <ElButton type="primary" @click="printSchoolForms(['school-expense', 'school-audit'])">两张表一起连打</ElButton>
        </div>
      </section>
    </div>

    <!-- Tab 2: School Teacher ICBC Card Master -->
    <div v-if="activeTab === 'cards'" class="icbc-stack">
      <div class="filter-bar">
        <div class="ui-field" style="min-width:220px;">
          <label for="card-search">按姓名、卡号或备注查找</label>
          <ElInput id="card-search" v-model="cardSearch" clearable />
        </div>
        <input ref="cardImportInputRef" type="file" accept=".xlsx,.xls" hidden @change="onCardImportFile" />
        <ElButton type="primary" :disabled="readOnly || busy" @click="openCardEditor()">新增卡号</ElButton>
        <ElButton :disabled="readOnly || busy" @click="cardImportInputRef?.click()">批量导入 (.xlsx/.xls)</ElButton>
        <ElButton :disabled="busy" @click="exportCardMasterXlsx">导出卡库 (.xlsx)</ElButton>
      </div>

      <section v-if="importSummary" class="icbc-card import-summary">
        <div class="card-head">
          <strong>最近一次导入结果：新增 {{ importSummary.insertedCount }} 条，更新 {{ importSummary.updatedCount }} 条，未变 {{ importSummary.unchangedCount }} 条，异常 {{ importSummary.invalidCount }} 条</strong>
          <div class="file-meta">
            <ElButton v-if="importSummary.invalidRows.length" type="warning" size="small" @click="downloadInvalidRowsXlsx">导出异常行修正表 (.xlsx)</ElButton>
            <ElButton size="small" text @click="importSummary = null">关闭</ElButton>
          </div>
        </div>
        <p v-if="importSummary.warnings.length" class="hint">卡段提示：{{ importSummary.warnings.join('；') }}</p>
        <div v-if="importSummary.invalidRows.length" class="ui-table-wrap">
          <table>
            <thead><tr><th>原行号</th><th>姓名</th><th>原卡号</th><th>错误原因</th></tr></thead>
            <tbody>
              <tr v-for="row in importSummary.invalidRows" :key="row.rowNumber + row.teacherName">
                <td>{{ row.rowNumber }}</td>
                <td>{{ row.teacherName || '（空）' }}</td>
                <td><code>{{ row.rawCardNo || '（空）' }}</code></td>
                <td class="text-danger">{{ row.reason }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <div class="ui-table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">姓名</th>
              <th scope="col">工行储蓄卡号</th>
              <th scope="col">身份绑定</th>
              <th scope="col">来源</th>
              <th scope="col">更新时间</th>
              <th scope="col">备注</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in filteredCards" :key="c.uid">
              <th scope="row">{{ c.teacherName }}</th>
              <td><code class="mono-card">{{ formatCardNoSpaced(c.cardNo) }}</code></td>
              <td>{{ c.hasIdentity ? '已绑定身份证（支持自助改卡）' : '按姓名登记' }}</td>
              <td>{{ sourceLabels[c.source] ?? c.source }}</td>
              <td>{{ c.updatedAt.slice(0, 19).replace('T', ' ') }}</td>
              <td>{{ c.remark || '—' }}</td>
              <td><ElButton size="small" text type="primary" :disabled="readOnly || busy" @click="openCardEditor(c)">编辑</ElButton></td>
            </tr>
            <tr v-if="!filteredCards.length">
              <td colspan="7">{{ cards.length ? '没有符合条件的记录。' : '本校暂未登记教职工工行卡号，可批量导入原有《银行卡主库.xlsx》或由教师扫码自助登记。' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 3: Card Change Audit Logs -->
    <div v-if="activeTab === 'logs'" class="icbc-stack">
      <div class="filter-bar">
        <label class="inline-check"><input v-model="logsSelfOnly" type="checkbox" /> 仅看教师自助换卡记录</label>
      </div>
      <div class="ui-table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">教职工姓名</th>
              <th scope="col">原卡号</th>
              <th scope="col">新卡号</th>
              <th scope="col">来源</th>
              <th scope="col">操作人</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="log in filteredLogs" :key="log.uid">
              <td>{{ log.createdAt.slice(0, 19).replace('T', ' ') }}</td>
              <th scope="row">{{ log.teacherName }}</th>
              <td><code class="mono-card">{{ log.oldCardNo ? formatCardNoSpaced(log.oldCardNo) : '首次登记' }}</code></td>
              <td><code class="mono-card">{{ formatCardNoSpaced(log.newCardNo) }}</code></td>
              <td>{{ sourceLabels[log.source] ?? log.source }}</td>
              <td>{{ log.operator }}</td>
            </tr>
            <tr v-if="!filteredLogs.length"><td colspan="6">暂无换卡变更日志。</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Tab 4: Archived Batches -->
    <div v-if="activeTab === 'batches'" class="icbc-stack">
      <div class="ui-table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">生成时间</th>
              <th scope="col">批次标题</th>
              <th scope="col">源表数</th>
              <th scope="col">总条数</th>
              <th scope="col">总金额</th>
              <th scope="col">缺卡数</th>
              <th scope="col">经办人</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="b in batches" :key="b.uid">
              <td>{{ b.createdAt.slice(0, 19).replace('T', ' ') }}</td>
              <th scope="row">{{ b.batchTitle }}</th>
              <td>{{ b.sourceFiles.length }} 份</td>
              <td>{{ b.totalRows }} 条</td>
              <td><b>¥{{ b.totalAmount }}</b></td>
              <td :class="{ 'text-danger': b.missingCount > 0 }">{{ b.missingCount }}</td>
              <td>{{ b.operator }}</td>
              <td class="row-actions">
                <ElButton v-if="b.outputXlsPath" size="small" text type="primary" :disabled="busy" @click="downloadArchivedBatch(b)">下载归档文件</ElButton>
                <ElButton v-if="printFormsEnabled" size="small" text type="primary" @click="printSchoolForms(['school-expense', 'school-audit'], buildArchivedBatchFormItems(b))">复打两张表</ElButton>
              </td>
            </tr>
            <tr v-if="!batches.length"><td colspan="8">暂无历史工行代发批次记录。</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- Side Panel: Add / Edit Card -->
    <SidePanel v-if="cardEditor.open" :title="cardEditor.cardUid ? '编辑教职工工行卡号' : '新增教职工工行卡号'" @close="cardEditor.open = false">
      <form id="icbc-card-form" class="side-form" @submit.prevent="saveCardEditor">
        <p v-if="cardEditor.error" class="ui-error" role="alert">{{ cardEditor.error }}</p>
        <div class="ui-field">
          <label for="ce-name">教职工姓名</label>
          <ElInput id="ce-name" v-model="cardEditor.teacherName" maxlength="64" required />
        </div>
        <div class="ui-field">
          <label for="ce-card">工行储蓄卡号（19 位 62 开头）</label>
          <ElInput id="ce-card" v-model="cardEditor.cardNo" inputmode="numeric" maxlength="25" placeholder="62 开头的 19 位工行实体储蓄卡号" required />
          <p v-if="cardEditorLive && !cardEditorLive.ok" class="ui-error" style="margin:0.25rem 0 0;">{{ cardEditorLive.error }}</p>
          <p v-else-if="cardEditorLive && cardEditorLive.warning" class="hint" style="color:#b45309;">提示：{{ cardEditorLive.warning }}</p>
          <p v-else-if="cardEditorLive && cardEditorLive.ok" class="hint" style="color:#15803d;">校验通过：{{ formatCardNoSpaced(cardEditorLive.cardNo) }}</p>
        </div>
        <div class="ui-field">
          <label for="ce-id">身份证号（可选；校聘/临聘填上后即可扫码自助换卡）</label>
          <ElInput id="ce-id" v-model="cardEditor.identity" maxlength="18" placeholder="18 位身份证号（系统仅存摘要与密文，不回显明文）" />
        </div>
        <div class="ui-field">
          <label for="ce-remark">备注（可选，如区分重名人员：高三语文）</label>
          <ElInput id="ce-remark" v-model="cardEditor.remark" maxlength="200" />
        </div>
        <label class="inline-check">
          <input v-model="cardEditor.allowSharedCard" type="checkbox" />
          <span>允许与本校其他教职工共用同一卡号（特殊代领场景）</span>
        </label>
      </form>
      <template #footer>
        <ElButton type="primary" native-type="submit" form="icbc-card-form" :disabled="busy || !cardEditor.teacherName.trim() || !cardEditor.cardNo.trim()">保存</ElButton>
        <ElButton @click="cardEditor.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- Hidden Print Mount -->
    <div v-if="printHtml" ref="printRootRef" class="icbc-print-root" v-html="printHtml" />
  </section>
</template>

<style scoped>
.icbc-page { display: grid; gap: 0.9rem; max-width: 74rem; }
.icbc-topbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
  padding-bottom: 0.65rem;
}
.icbc-tabs { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.tab-btn {
  border: 1px solid var(--ui-border, #cbd5e1);
  background: #fff;
  color: #334155;
  padding: 0.42rem 0.9rem;
  border-radius: 6px;
  font: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}
.tab-btn.active {
  background: var(--ui-brand, #1f5f99);
  border-color: var(--ui-brand, #1f5f99);
  color: #fff;
  font-weight: 600;
}
.count-pill {
  font-size: 0.76rem;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.12);
}
.tab-btn.active .count-pill { background: rgba(255, 255, 255, 0.25); }
.print-toggle-wrap, .inline-check {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  font-size: 0.9rem;
  cursor: pointer;
}
.icbc-stack { display: grid; gap: 0.9rem; }
.icbc-card {
  display: grid;
  gap: 0.75rem;
  padding: 1rem 1.1rem;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  background: #fff;
}
.icbc-card h2 { margin: 0; font-size: 1rem; color: #0f172a; }
.card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: start; gap: 0.75rem; }
.hint { margin: 0.2rem 0 0; color: #64748b; font-size: 0.86rem; }
.empty-drop {
  padding: 1.4rem;
  border: 1px dashed #cbd5e1;
  border-radius: 8px;
  text-align: center;
  color: #64748b;
  background: #f8fafc;
}
.file-list { display: grid; gap: 0.65rem; }
.file-item {
  display: grid;
  gap: 0.55rem;
  padding: 0.75rem 0.9rem;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
}
.file-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
.file-meta { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; font-size: 0.88rem; }
.file-selectors { display: flex; flex-wrap: wrap; gap: 0.75rem; }
.sel-field { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.86rem; }
.sel-field select, .amb-row select, .plain-input {
  height: 32px;
  padding: 0 8px;
  border: 1px solid #cbd5e1;
  border-radius: 5px;
  background: #fff;
  font: inherit;
}
.plain-input { width: 100%; box-sizing: border-box; }
.blocking-box {
  padding: 0.65rem 0.85rem;
  border: 1px solid #fca5a5;
  border-radius: 6px;
  background: #fef2f2;
  color: #991b1b;
  font-size: 0.86rem;
}
.blocking-box ul { margin: 0.35rem 0 0 1.2rem; padding: 0; }
.options-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 0.75rem; }
.options-grid.three-col { grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); }
.checks-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; font-size: 0.9rem; }
.checks-row label { display: inline-flex; align-items: center; gap: 0.35rem; cursor: pointer; }
.sep { color: #cbd5e1; }
.preview-box { display: grid; gap: 0.75rem; padding-top: 0.5rem; border-top: 1px solid #e2e8f0; }
.kpi-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 0.6rem; }
.kpi {
  padding: 0.65rem 0.8rem;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
  display: grid;
  gap: 0.2rem;
}
.kpi span { font-size: 0.8rem; color: #64748b; }
.kpi strong { font-size: 1.12rem; color: #0f172a; }
.kpi strong.money { color: #1d4ed8; }
.kpi.warn { border-color: #fcd34d; background: #fffbeb; }
.kpi.warn strong { color: #b45309; }
.warn-panel {
  padding: 0.75rem 0.9rem;
  border: 1px solid #fcd34d;
  border-radius: 8px;
  background: #fffbeb;
  display: grid;
  gap: 0.5rem;
  font-size: 0.88rem;
}
.info-panel {
  padding: 0.6rem 0.85rem;
  border: 1px solid #dbeafe;
  border-radius: 8px;
  background: #f0f9ff;
  font-size: 0.86rem;
  color: #1e3a8a;
}
.missing-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 0.45rem; }
.missing-item, .amb-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  padding: 0.35rem 0.55rem;
  border-radius: 6px;
  background: #fff;
  border: 1px solid #fde68a;
}
.action-bar { display: flex; flex-wrap: wrap; gap: 0.65rem; padding-top: 0.25rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.side-form { display: grid; gap: 0.75rem; }
.mono-card { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9rem; }
.text-danger { color: #b91c1c; }
.row-actions { white-space: nowrap; }
.import-summary { background: #f8fafc; }
.icbc-print-root { position: fixed; left: -99999px; top: 0; }
</style>
