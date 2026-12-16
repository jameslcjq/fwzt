<script setup lang="ts">
import { ElAutocomplete, ElButton, ElInput, ElOption, ElSelect } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { defaultSubjectSummary, parseInvoiceDate } from '../../shared/reimbursement'
import { isRecord } from '../api'
import { confirmAction } from '../dialog'
import ToastNotice from '../ToastNotice.vue'
import ReimburseReportModal from './ReimburseReportModal.vue'
import {
  formatCurrency,
  handleReimburseError,
  localTodayText,
  reimburseRequest,
  reimburseUpload,
  type BankAccountItem,
  type ReimburseInvoiceItem,
  type ReimbursePackage,
  type SubjectItem,
} from './reimburse-api'

const props = defineProps<{
  schoolUid: string
  roles: string[]
  readOnly?: boolean
}>()

const emit = defineEmits<{ expired: [] }>()

const isCashier = computed(() => props.roles.includes('school_cashier') || props.roles.includes('school_invoice'))
const isLedger = computed(() => props.roles.includes('school_ledger') || props.roles.includes('school_invoice'))
const canCreateOrDelete = computed(() => !props.readOnly && isCashier.value)
const canWrite = computed(() => !props.readOnly && (isCashier.value || isLedger.value))
const canExecuteReimburse = computed(() => !props.readOnly && isLedger.value)
const loadedItems = ref<ReimburseInvoiceItem[]>([])
const notesFilter = ref<'all' | 'with' | 'without'>('all')
const notesKeyword = ref('')
const items = computed(() => {
  if (!isCashier.value) return loadedItems.value
  const search = notesFilter.value === 'without' ? '' : notesKeyword.value.trim().toLowerCase()
  return loadedItems.value.filter(row => {
    const notes = row.notes?.trim() ?? ''
    if (notesFilter.value === 'with' && !notes) return false
    if (notesFilter.value === 'without' && notes) return false
    return !search || notes.toLowerCase().includes(search)
  })
})
const subjects = ref<SubjectItem[]>([])
const bankAccounts = ref<BankAccountItem[]>([])
const selectedUids = ref<string[]>([])
const keyword = ref('')
const showAllColumns = ref(false)
const floatingRow = ref<ReimburseInvoiceItem | null>(null)
const floatingPos = reactive({ top: 0, left: 0 })
const busy = ref(false)
const uploading = ref(false)
const dragActive = ref(false)
const error = ref('')
const notice = ref('')
const uploadBanner = ref<Array<{ fileName: string; kind: string; message: string; errors?: string[] }>>([])

watch(items, visibleItems => {
  const visible = new Set(visibleItems.map(row => row.uid))
  selectedUids.value = selectedUids.value.filter(uid => visible.has(uid))
  if (floatingRow.value && !visible.has(floatingRow.value.uid)) floatingRow.value = null
}, { flush: 'sync' })

const fileUploadInput = ref<HTMLInputElement | null>(null)
const singleAttachInput = ref<HTMLInputElement | null>(null)

// ---- Single create / edit modal (with left attachment preview when available) ----
const formModal = reactive({
  open: false,
  uid: '',
  seqNo: 0,
  hasAttachment: false,
  fileMimeType: '' as string | null,
  fileName: '' as string | null,
  payee_type: 'vendor' as 'vendor' | 'advance' | 'personal',
  payee_name: '',
  reimburser_name: '',
  payee_bank: '',
  payee_account: '',
  invoice_date: '',
  invoice_no: '',
  invoice_code: '',
  reimbursement_subject: '',
  pay_amount: '',
  total_amount: '',
  summary: '',
  remark: '',
  notes: '',
})

// ---- Same-payee batch entry modal ----
interface BatchEntryLine {
  key: number
  invoice_date: string
  pay_amount: string
  reimbursement_subject: string
  summary: string
  invoice_no: string
  remark: string
  notes: string
}
let batchLineKey = 0
const batchEntry = reactive({
  open: false,
  payee_type: 'vendor' as 'vendor' | 'advance',
  payee_name: '',
  payee_bank: '',
  payee_account: '',
  lines: [] as BatchEntryLine[],
})

// ---- Soft-duplicate inspection modal ----
const dupModal = reactive({
  open: false,
  current: null as ReimburseInvoiceItem | null,
  matches: [] as ReimburseInvoiceItem[],
})

// ---- Batch Reimbursement Preparation & Report Preview ----
interface DraftReimburseRow {
  uid: string
  seqNo: number
  invoiceNo: string
  payeeName: string
  payeeBank: string
  payeeAccount: string
  reimbursementSubject: string
  deptEcoClass: string
  summary: string
  reimbursedAmount: number
  remainingAmount: number
  amount: number
  hasBankConflict: boolean
}

const draftModal = reactive({
  open: false,
  date: localTodayText(),
  rows: [] as DraftReimburseRow[],
})

const reportModalOpen = ref(false)
const activePackage = ref<ReimbursePackage | null>(null)

const allSelected = computed(
  () => items.value.length > 0 && items.value.every(row => selectedUids.value.includes(row.uid)),
)
const selectedTotal = computed(() =>
  items.value
    .filter(row => selectedUids.value.includes(row.uid))
    .reduce((sum, row) => sum + Number(row.remaining_amount ?? row.pay_amount ?? 0), 0),
)
const draftTotal = computed(() =>
  draftModal.rows.reduce((sum, row) => sum + (Number.isFinite(row.amount) ? row.amount : 0), 0),
)

interface BankSuggestion extends BankAccountItem {
  value: string
}

function queryBankSuggestions(queryString: string, cb: (results: BankSuggestion[]) => void) {
  const terms = queryString.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) {
    cb([])
    return
  }
  const matched = bankAccounts.value
    .filter(b => {
      const hay = `${b.payee_name} ${b.payee_account} ${b.payee_bank}`.toLowerCase()
      return terms.every(t => hay.includes(t))
    })
    .slice(0, 20)
    .map(b => ({ ...b, value: b.payee_name }))
  cb(matched)
}

function handleFormBankSelect(item: Record<string, unknown>) {
  pickBankForForm(item as unknown as BankAccountItem)
}

function handleBatchBankSelect(item: Record<string, unknown>) {
  pickBankForBatch(item as unknown as BankAccountItem)
}

function attachmentUrl(uid: string): string {
  return `/api/schools/${encodeURIComponent(props.schoolUid)}/reimbursement/invoices/${encodeURIComponent(uid)}/file`
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (failure) {
    error.value = handleReimburseError(failure, () => emit('expired'))
  } finally {
    busy.value = false
  }
}

async function loadAll() {
  const q = keyword.value.trim() ? `&q=${encodeURIComponent(keyword.value.trim())}` : ''
  const [invRes, subjRes, bankRes] = await Promise.all([
    reimburseRequest(props.schoolUid, `invoices?status=pending${q}`),
    reimburseRequest(props.schoolUid, 'subjects'),
    reimburseRequest(props.schoolUid, 'bank-accounts'),
  ])
  if (isRecord(invRes) && Array.isArray(invRes.items)) {
    loadedItems.value = invRes.items as ReimburseInvoiceItem[]
  }
  if (isRecord(subjRes) && Array.isArray(subjRes.items)) subjects.value = subjRes.items as SubjectItem[]
  if (isRecord(bankRes) && Array.isArray(bankRes.items)) bankAccounts.value = bankRes.items as BankAccountItem[]
}

function toggleAll(checked: boolean) {
  selectedUids.value = checked ? items.value.map(i => i.uid) : []
}

function toggleOne(uid: string, checked: boolean) {
  if (checked) {
    if (!selectedUids.value.includes(uid)) selectedUids.value = [...selectedUids.value, uid]
  } else {
    selectedUids.value = selectedUids.value.filter(id => id !== uid)
  }
}

// ---- Upload PDF / OFD / Image / Excel ----
function triggerFileUpload() {
  fileUploadInput.value?.click()
}

async function processUploadedFiles(fileList: FileList | File[]) {
  const files = Array.from(fileList)
  if (!files.length || uploading.value) return
  uploading.value = true
  error.value = ''
  uploadBanner.value = []
  try {
    const res = (await reimburseUpload(props.schoolUid, 'invoices/upload', files)) as {
      results?: Array<{ fileName: string; kind: string; message: string; errors?: string[] }>
    }
    const results = res?.results ?? []
    uploadBanner.value = results
    const okCount = results.filter(r => r.kind !== 'rejected').length
    if (okCount > 0) {
      notice.value = `已完成 ${okCount}/${results.length} 个文件的解析与入库。`
    }
    await loadAll()
  } catch (failure) {
    error.value = handleReimburseError(failure, () => emit('expired'))
  } finally {
    uploading.value = false
  }
}

function onUploadInputChange(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length) void processUploadedFiles(input.files)
  input.value = ''
}

function onDropFiles(event: DragEvent) {
  dragActive.value = false
  if (!canCreateOrDelete.value) return
  if (event.dataTransfer?.files?.length) {
    void processUploadedFiles(event.dataTransfer.files)
  }
}

function syncMobile() {
  void run(async () => {
    const res = (await reimburseRequest(props.schoolUid, 'invoices/sync-mobile', { method: 'POST', body: {} })) as {
      syncedInvoices: number
      skippedDuplicates: number
    }
    if (res.syncedInvoices > 0) {
      notice.value = `已从手机扫码小程序同步 ${res.syncedInvoices} 张新发票${res.skippedDuplicates ? `（跳过重复 ${res.skippedDuplicates} 张）` : ''}。`
    } else {
      notice.value = res.skippedDuplicates
        ? `没有新的待报扫码发票（已跳过重复 ${res.skippedDuplicates} 张）。`
        : '当前没有新的手机扫码发票。'
    }
    await loadAll()
  })
}

// ---- Create & Edit Single Invoice ----
function openNewModal() {
  Object.assign(formModal, {
    open: true,
    uid: '',
    seqNo: 0,
    hasAttachment: false,
    fileMimeType: null,
    fileName: null,
    payee_type: 'vendor',
    payee_name: '',
    reimburser_name: '',
    payee_bank: '',
    payee_account: '',
    invoice_date: '',
    invoice_no: '',
    invoice_code: '',
    reimbursement_subject: '',
    pay_amount: '',
    total_amount: '',
    summary: '',
    remark: '',
    notes: '',
  })
  error.value = ''
}

function openEditModal(row: ReimburseInvoiceItem) {
  floatingRow.value = null
  Object.assign(formModal, {
    open: true,
    uid: row.uid,
    seqNo: row.seq_no,
    hasAttachment: row.has_attachment,
    fileMimeType: row.file_mime_type,
    fileName: row.file_name,
    payee_type: row.payee_type || 'vendor',
    payee_name: row.payee_name ?? row.seller_name ?? '',
    reimburser_name: row.reimburser_name ?? '',
    payee_bank: row.payee_bank ?? '',
    payee_account: row.payee_account ?? '',
    invoice_date: row.invoice_date ?? '',
    invoice_no: row.invoice_no ?? '',
    invoice_code: row.invoice_code ?? '',
    reimbursement_subject: row.reimbursement_subject ?? '',
    pay_amount: row.pay_amount != null ? String(row.pay_amount) : '',
    total_amount: row.total_amount != null ? String(row.total_amount) : '',
    summary: row.summary ?? '',
    remark: row.remark ?? '',
    notes: row.notes ?? '',
  })
  error.value = ''
}

function pickBankForForm(b: BankAccountItem) {
  if (formModal.payee_type === 'advance') {
    formModal.reimburser_name = b.payee_name
  }
  formModal.payee_name = b.payee_name
  formModal.payee_bank = b.payee_bank
  formModal.payee_account = b.payee_account
}

function onFormSubjectChange() {
  const subj = subjects.value.find(s => s.name === formModal.reimbursement_subject)
  if (!subj) return
  if (!formModal.summary.trim() || formModal.summary.startsWith('支付')) {
    formModal.summary = subj.default_summary || defaultSubjectSummary(subj.name)
  }
}

function normalizeFormDateBlur() {
  const raw = formModal.invoice_date.trim()
  if (!raw) return
  const res = parseInvoiceDate(raw)
  if (res.ok) formModal.invoice_date = res.value
}

function normalizeFormDateInput(val: string) {
  if (/^\d{8}$/.test(val.trim())) {
    const res = parseInvoiceDate(val.trim())
    if (res.ok) formModal.invoice_date = res.value
  }
}

function normalizeBatchDateBlur(line: BatchEntryLine) {
  const raw = line.invoice_date.trim()
  if (!raw) return
  const res = parseInvoiceDate(raw)
  if (res.ok) line.invoice_date = res.value
}

function normalizeBatchDateInput(line: BatchEntryLine, val: string) {
  if (/^\d{8}$/.test(val.trim())) {
    const res = parseInvoiceDate(val.trim())
    if (res.ok) line.invoice_date = res.value
  }
}

function saveSingleInvoice() {
  void run(async () => {
    // Clear bank conflict tag once user explicitly saves verified bank info
    let cleanNotes = formModal.notes.trim()
    if (formModal.payee_bank.trim() && formModal.payee_account.trim()) {
      cleanNotes = cleanNotes
        .split('\n')
        .filter(line => !line.includes('[银行账号需核对]') && !line.includes('[银行账号缺失]') && !line.includes('[银行账号新记录]'))
        .join('\n')
        .trim()
    }
    const payload = {
      payee_type: formModal.payee_type,
      payee_name: formModal.payee_type === 'advance' ? formModal.reimburser_name.trim() : formModal.payee_name.trim(),
      reimburser_name: formModal.payee_type === 'advance' ? formModal.reimburser_name.trim() : '',
      payee_bank: formModal.payee_bank.trim(),
      payee_account: formModal.payee_account.trim(),
      invoice_date: formModal.invoice_date.trim(),
      invoice_no: formModal.invoice_no.trim(),
      invoice_code: formModal.invoice_code.trim(),
      reimbursement_subject: formModal.reimbursement_subject.trim(),
      pay_amount: formModal.pay_amount,
      total_amount: formModal.total_amount || formModal.pay_amount,
      summary: formModal.summary.trim(),
      remark: formModal.remark.trim(),
      notes: cleanNotes,
      payee_match_status: formModal.payee_bank.trim() && formModal.payee_account.trim() ? 'matched' : 'missing',
    }
    if (formModal.uid) {
      await reimburseRequest(props.schoolUid, `invoices/${encodeURIComponent(formModal.uid)}`, { method: 'PUT', body: payload })
      notice.value = `第 #${formModal.seqNo} 号发票已更新。`
    } else {
      await reimburseRequest(props.schoolUid, 'invoices', { method: 'POST', body: payload })
      notice.value = '发票已登记入库。'
    }
    formModal.open = false
    await loadAll()
  })
}

function uploadAttachmentToCurrent(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || !formModal.uid) return
  void run(async () => {
    const updated = (await reimburseUpload(
      props.schoolUid,
      `invoices/${encodeURIComponent(formModal.uid)}/file`,
      [file],
    )) as ReimburseInvoiceItem
    formModal.hasAttachment = updated.has_attachment
    formModal.fileMimeType = updated.file_mime_type
    formModal.fileName = updated.file_name
    notice.value = '电子发票附件已上传。'
    await loadAll()
  })
}

async function removeInvoice(row: ReimburseInvoiceItem) {
  const ok = await confirmAction({
    title: `删除第 #${row.seq_no} 号发票（${row.actual_payee || '未填收款人'}）？`,
    message: '删除后不可恢复；已产生报账记录的发票不可删除。',
    confirm: '删除发票',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, `invoices/${encodeURIComponent(row.uid)}`, { method: 'DELETE' })
    notice.value = `已删除第 #${row.seq_no} 号发票。`
    await loadAll()
  })
}

// ---- Same-payee Batch Entry ----
function newBatchLine(): BatchEntryLine {
  batchLineKey += 1
  return {
    key: batchLineKey,
    invoice_date: '',
    pay_amount: '',
    reimbursement_subject: '',
    summary: '',
    invoice_no: '',
    remark: '',
    notes: '',
  }
}

function openBatchEntryModal() {
  Object.assign(batchEntry, {
    open: true,
    payee_type: 'vendor',
    payee_name: '',
    payee_bank: '',
    payee_account: '',
    lines: [newBatchLine(), newBatchLine(), newBatchLine()],
  })
  error.value = ''
}

function pickBankForBatch(b: BankAccountItem) {
  batchEntry.payee_name = b.payee_name
  batchEntry.payee_bank = b.payee_bank
  batchEntry.payee_account = b.payee_account
}

function onBatchLineSubjectChange(line: BatchEntryLine) {
  const subj = subjects.value.find(s => s.name === line.reimbursement_subject)
  if (!subj) return
  if (!line.summary.trim() || line.summary.startsWith('支付')) {
    line.summary = subj.default_summary || defaultSubjectSummary(subj.name)
  }
}

function submitBatchEntry() {
  const nonEmpty = batchEntry.lines.filter(l => l.pay_amount.trim() || l.reimbursement_subject.trim() || l.invoice_no.trim())
  if (!batchEntry.payee_name.trim()) {
    error.value = '请先填写共同收款人名称。'
    return
  }
  if (!nonEmpty.length) {
    error.value = '请至少填写一行发票金额与科目。'
    return
  }
  void run(async () => {
    const payloadItems = nonEmpty.map(l => ({
      payee_type: batchEntry.payee_type,
      payee_name: batchEntry.payee_name.trim(),
      reimburser_name: batchEntry.payee_type === 'advance' ? batchEntry.payee_name.trim() : '',
      payee_bank: batchEntry.payee_bank.trim(),
      payee_account: batchEntry.payee_account.trim(),
      invoice_date: l.invoice_date.trim(),
      pay_amount: l.pay_amount.trim(),
      reimbursement_subject: l.reimbursement_subject.trim(),
      summary: l.summary.trim(),
      invoice_no: l.invoice_no.trim(),
      remark: l.remark.trim(),
      notes: l.notes.trim(),
    }))
    const res = (await reimburseRequest(props.schoolUid, 'invoices/batch-entry', {
      method: 'POST',
      body: { items: payloadItems },
    })) as { count: number }
    batchEntry.open = false
    notice.value = `已批量登记 ${res.count} 张发票。`
    await loadAll()
  })
}

// ---- Soft-duplicate inspection ----
function openDupDetail(row: ReimburseInvoiceItem) {
  void run(async () => {
    const res = (await reimburseRequest(
      props.schoolUid,
      `invoices/${encodeURIComponent(row.uid)}/duplicates`,
    )) as { current: ReimburseInvoiceItem | null; matches: ReimburseInvoiceItem[] }
    dupModal.current = res.current
    dupModal.matches = res.matches || []
    dupModal.open = true
  })
}

// ---- Batch Reimbursement Flow (Draft -> Preview/Print -> Confirm) ----
function openReimburseDraft() {
  if (!selectedUids.value.length) return
  if (selectedUids.value.length > 100) {
    error.value = '单次报账最多勾选 100 张发票，请分批办理。'
    return
  }
  const subjectMap = new Map(subjects.value.map(s => [s.name, s]))
  const chosen = items.value.filter(i => selectedUids.value.includes(i.uid))
  draftModal.date = localTodayText()
  draftModal.rows = chosen.map(row => {
    const subjName = row.reimbursement_subject || ''
    const subjInfo = subjectMap.get(subjName)
    return {
      uid: row.uid,
      seqNo: row.seq_no,
      invoiceNo: row.invoice_no || '',
      payeeName: row.actual_payee || row.payee_name || '',
      payeeBank: row.payee_bank || '',
      payeeAccount: row.payee_account || '',
      reimbursementSubject: subjName,
      deptEcoClass: row.dept_eco_class || subjInfo?.dept_eco_class || '',
      summary: row.summary || subjInfo?.default_summary || defaultSubjectSummary(subjName),
      reimbursedAmount: row.reimbursed_amount || 0,
      remainingAmount: row.remaining_amount || Number(row.pay_amount || 0),
      amount: row.remaining_amount || Number(row.pay_amount || 0),
      hasBankConflict: row.payee_match_status === 'bank_conflict' || Boolean(row.notes?.includes('[银行账号需核对]')),
    }
  })
  draftModal.open = true
  error.value = ''
}

function onDraftSubjectChange(row: DraftReimburseRow) {
  const subj = subjects.value.find(s => s.name === row.reimbursementSubject)
  if (!subj) return
  row.deptEcoClass = subj.dept_eco_class
  if (!row.summary.trim() || row.summary.startsWith('支付')) {
    row.summary = subj.default_summary || defaultSubjectSummary(subj.name)
  }
}

function removeDraftRow(uid: string) {
  draftModal.rows = draftModal.rows.filter(r => r.uid !== uid)
  if (!draftModal.rows.length) draftModal.open = false
}

function buildOverridesMap() {
  const overrides: Record<string, { amount: number; reimbursementSubject: string; summary: string; deptEcoClass: string }> = {}
  for (const r of draftModal.rows) {
    overrides[r.uid] = {
      amount: Number(r.amount),
      reimbursementSubject: r.reimbursementSubject,
      summary: r.summary,
      deptEcoClass: r.deptEcoClass,
    }
  }
  return overrides
}

function generatePreviewPackage() {
  void run(async () => {
    const pkg = (await reimburseRequest(props.schoolUid, 'batches/invoice/preview', {
      method: 'POST',
      body: {
        invoiceUids: draftModal.rows.map(r => r.uid),
        date: draftModal.date,
        overrides: buildOverridesMap(),
      },
    })) as ReimbursePackage
    activePackage.value = pkg
    draftModal.open = false
    reportModalOpen.value = true
  })
}

function confirmBatchInDb() {
  const pkg = activePackage.value
  if (!pkg) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'batches/invoice/confirm', {
      method: 'POST',
      body: {
        invoiceUids: pkg.detailRows.map(r => r.uid),
        date: pkg.date,
        batchNo: pkg.batchNo,
        expectedFingerprint: pkg.reportFingerprint,
        overrides: buildOverridesMap(),
      },
    })
    reportModalOpen.value = false
    activePackage.value = null
    selectedUids.value = []
    notice.value = `报账批次 ${pkg.batchNo} 已生成并归档入库！可在「已报发票」随时重打报表或下载导入表。`
    await loadAll()
  })
}

function onRowClick(row: ReimburseInvoiceItem, event: MouseEvent) {
  const target = event.target as HTMLElement | null
  if (target?.closest('input, button, a, label')) return
  if (floatingRow.value?.uid === row.uid) {
    floatingRow.value = null
    return
  }
  const tr = event.currentTarget as HTMLElement | null
  const rect = tr?.getBoundingClientRect()
  const cardWidth = Math.min(540, window.innerWidth - 32)
  const cardHeight = 250
  const left = Math.max(16, Math.min(window.innerWidth - cardWidth - 16, event.clientX - cardWidth / 2))
  const top = rect
    ? rect.top > cardHeight + 16
      ? rect.top - cardHeight - 8
      : Math.min(window.innerHeight - cardHeight - 16, rect.bottom + 8)
    : Math.max(16, event.clientY + 12)
  floatingPos.left = Math.round(left)
  floatingPos.top = Math.round(Math.max(12, top))
  floatingRow.value = row
}

function closeFloatingPopover() {
  floatingRow.value = null
}

function onGlobalPointerDown(event: MouseEvent) {
  if (!floatingRow.value) return
  const target = event.target as HTMLElement | null
  if (target?.closest('.rb-row-popover') || target?.closest('.rb-table tbody tr')) return
  floatingRow.value = null
}

function onGlobalKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape' && floatingRow.value) {
    floatingRow.value = null
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onGlobalPointerDown)
  document.addEventListener('keydown', onGlobalKeyDown)
  void run(loadAll)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onGlobalPointerDown)
  document.removeEventListener('keydown', onGlobalKeyDown)
})
</script>

<template>
  <section
    class="rb-invoice-page"
    aria-label="发票登记"
    @dragover.prevent="dragActive = canCreateOrDelete"
    @dragleave.self="dragActive = false"
    @drop.prevent="onDropFiles"
  >
    <p v-if="error && !formModal.open && !batchEntry.open && !draftModal.open" class="ui-error" role="alert" style="white-space: pre-wrap">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <!-- Upload result banner -->
    <div v-if="uploadBanner.length" class="rb-upload-results">
      <div class="rb-upload-head">
        <strong>文件上传解析结果（{{ uploadBanner.length }} 个文件）</strong>
        <ElButton size="small" link @click="uploadBanner = []">收起</ElButton>
      </div>
      <ul>
        <li v-for="(res, idx) in uploadBanner" :key="idx" :class="res.kind === 'rejected' ? 'is-err' : 'is-ok'">
          <b>{{ res.fileName }}：</b>{{ res.message }}
          <pre v-if="res.errors?.length" class="rb-err-lines">{{ res.errors.slice(0, 10).join('\n') }}</pre>
        </li>
      </ul>
    </div>

    <!-- Top Action Bar & Right-Side Electronic Invoice Upload Zone -->
    <div v-if="canCreateOrDelete" class="rb-top-bar">
      <div class="rb-action-left">
        <ElButton type="primary" :disabled="busy" @click="openNewModal">新增发票</ElButton>
        <ElButton :disabled="busy" @click="openBatchEntryModal">批量录入</ElButton>
        <ElButton :disabled="busy" @click="syncMobile">同步手机扫码发票</ElButton>
      </div>

      <div class="rb-upload-half" :class="{ active: dragActive }">
        <input
          ref="fileUploadInput"
          type="file"
          multiple
          accept=".pdf,.ofd,.png,.jpg,.jpeg,.bmp,.webp"
          hidden
          @change="onUploadInputChange"
        >
        <ElButton type="primary" plain :loading="uploading" @click="triggerFileUpload">
          上传电子发票（PDF · OFD · 图片）
        </ElButton>
        <span class="rb-drop-hint">支持拖拽 PDF / OFD 到页面自动识别</span>
      </div>
    </div>

    <!-- Filter & Batch Reimburse Bar -->
    <div class="rb-filter-bar">
      <div class="rb-search-box">
        <ElInput
          v-model="keyword"
          clearable
          placeholder="搜登记号 / 发票号 / 收款人 / 销方 / 科目 / 摘要"
          style="width: 280px"
          @keyup.enter="run(loadAll)"
        />
        <ElButton :disabled="busy" @click="run(loadAll)">查询</ElButton>
        <ElSelect v-if="isCashier" v-model="notesFilter" aria-label="备注筛选" style="width: 125px">
          <ElOption label="全部备注" value="all" />
          <ElOption label="有备注" value="with" />
          <ElOption label="无备注" value="without" />
        </ElSelect>
        <ElInput v-if="isCashier && notesFilter !== 'without'" v-model="notesKeyword" clearable
          aria-label="搜索人工备注" placeholder="搜索人工备注" style="width: 170px" />
      </div>

      <div class="rb-batch-bar">
        <label class="rb-cols-toggle">
          <input v-model="showAllColumns" type="checkbox">
          <span>展开全部列</span>
        </label>
        <span v-if="canExecuteReimburse && selectedUids.length" class="rb-sel-stat">
          已勾选 <b>{{ selectedUids.length }}</b> 张，待报合计 <b>{{ formatCurrency(selectedTotal) }}</b>
        </span>
        <ElButton
          v-if="canExecuteReimburse"
          type="primary"
          :disabled="!selectedUids.length || busy"
          @click="openReimburseDraft"
        >生成报账表{{ selectedUids.length ? `（${selectedUids.length}）` : '' }}</ElButton>
      </div>
    </div>

    <p v-if="!items.length && !busy" class="ui-empty">
      {{ keyword.trim() || (isCashier && (notesFilter !== 'all' || notesKeyword.trim())) ? '没有符合查询条件的待报销发票。' : '当前没有待报销发票。可点击「新增发票」「批量录入」、上传 PDF/OFD 电子发票，或点「同步手机扫码发票」拉取小程序登记的发票；已报完的发票在「已报发票」查看。' }}
    </p>

    <div v-else class="ui-table-wrap">
      <table class="rb-table">
        <thead>
          <tr>
            <th v-if="canExecuteReimburse" style="width: 38px">
              <input
                type="checkbox"
                :checked="allSelected"
                aria-label="全选待报发票"
                @change="toggleAll(($event.target as HTMLInputElement).checked)"
              >
            </th>
            <th style="width: 92px">登记号</th>
            <th>实际收款人</th>
            <th v-if="showAllColumns" style="width: 112px">开票日期</th>
            <th style="width: 130px">记账科目</th>
            <th style="width: 128px; text-align: right">金额</th>
            <th v-if="showAllColumns">收款开户行 / 账号</th>
            <th>摘要 / 提醒</th>
            <th v-if="showAllColumns" style="width: 140px">发票号</th>
            <th style="width: 120px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in items"
            :key="row.uid"
            class="rb-clickable-row"
            :class="{
              'has-warn': Boolean(row.dup_warning_uid) || row.payee_match_status === 'bank_conflict' || !row.payee_account || !row.invoice_date,
              'is-inspecting': floatingRow?.uid === row.uid,
            }"
            @click="onRowClick(row, $event)"
          >
            <td v-if="canExecuteReimburse">
              <input
                type="checkbox"
                :checked="selectedUids.includes(row.uid)"
                :aria-label="`勾选第 ${row.seq_no} 号发票`"
                @change="toggleOne(row.uid, ($event.target as HTMLInputElement).checked)"
              >
            </td>
            <td class="mono">#{{ row.seq_no }}</td>
            <td>
              <div class="strong">{{ row.actual_payee || '（待补收款人）' }}</div>
              <small v-if="row.payee_type === 'advance' && row.seller_name" class="muted">销方：{{ row.seller_name }}</small>
            </td>
            <td v-if="showAllColumns" class="mono">{{ row.invoice_date || '待补日期' }}</td>
            <td>{{ row.reimbursement_subject || '待选科目' }}</td>
            <td class="money">
              <span class="strong">{{ row.pay_amount != null ? formatCurrency(row.pay_amount) : '待填' }}</span>
              <small v-if="row.reimbursed_amount > 0" class="installment-tag">
                已报 {{ formatCurrency(row.reimbursed_amount) }} · 剩 {{ formatCurrency(row.remaining_amount) }}
              </small>
            </td>
            <td v-if="showAllColumns">
              <template v-if="row.payee_bank && row.payee_account">
                <div>{{ row.payee_bank }}</div>
                <small class="mono muted">{{ row.payee_account }}</small>
              </template>
              <span v-else class="tag-warn">缺银行账号</span>
            </td>
            <td>
              <div>{{ row.summary || row.remark || '—' }}</div>
              <div class="rb-tags-line">
                <span v-if="!showAllColumns && (!row.payee_bank || !row.payee_account)" class="tag-warn">缺银行账号</span>
                <span v-if="!showAllColumns && !row.invoice_date" class="tag-warn">缺开票日期</span>
                <button
                  v-if="row.dup_warning_uid"
                  type="button"
                  class="tag-dup"
                  @click="openDupDetail(row)"
                >疑似重复 · 点此核对</button>
                <span v-if="row.notes" class="note-inline">{{ row.notes }}</span>
              </div>
            </td>
            <td v-if="showAllColumns" class="mono">{{ row.invoice_no || '—' }}</td>
            <td class="row-actions">
              <ElButton size="small" link type="primary" @click="openEditModal(row)">
                {{ canWrite ? (row.has_attachment ? '预览/编辑' : '编辑') : '查看' }}
              </ElButton>
              <ElButton v-if="canCreateOrDelete && row.reimbursed_amount === 0" size="small" link type="danger" @click="removeInvoice(row)">
                删除
              </ElButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Click-to-float full invoice detail card -->
    <Teleport to="body">
      <div
        v-if="floatingRow"
        class="rb-row-popover"
        role="dialog"
        aria-label="发票完整详情"
        :style="{ top: `${floatingPos.top}px`, left: `${floatingPos.left}px` }"
      >
        <header class="rb-pop-head">
          <strong>#{{ floatingRow.seq_no }} {{ floatingRow.actual_payee || '（未填收款人）' }}</strong>
          <div class="rb-pop-actions">
            <ElButton size="small" link type="primary" @click="openEditModal(floatingRow)">
              {{ canWrite ? '编辑' : '查看详情' }}
            </ElButton>
            <button type="button" class="rb-pop-x" aria-label="关闭" @click="closeFloatingPopover">×</button>
          </div>
        </header>
        <dl class="rb-pop-grid">
          <div><dt>开票日期</dt><dd class="mono">{{ floatingRow.invoice_date || '待补日期' }}</dd></div>
          <div><dt>发票号码</dt><dd class="mono">{{ floatingRow.invoice_no || '—' }}</dd></div>
          <div><dt>记账科目</dt><dd>{{ floatingRow.reimbursement_subject || '待选科目' }}</dd></div>
          <div>
            <dt>金额</dt>
            <dd class="strong">
              {{ floatingRow.pay_amount != null ? formatCurrency(floatingRow.pay_amount) : '待填' }}
              <span v-if="floatingRow.reimbursed_amount > 0" class="rb-pop-sub">
                （已报 {{ formatCurrency(floatingRow.reimbursed_amount) }}，剩余 {{ formatCurrency(floatingRow.remaining_amount) }}）
              </span>
            </dd>
          </div>
          <div class="span-2"><dt>收款开户行</dt><dd>{{ floatingRow.payee_bank || '（未填）' }}</dd></div>
          <div class="span-2"><dt>银行账号</dt><dd class="mono rb-pop-copy">{{ floatingRow.payee_account || '（未填）' }}</dd></div>
          <div v-if="floatingRow.payee_type === 'advance' && floatingRow.seller_name" class="span-2"><dt>原销方</dt><dd>{{ floatingRow.seller_name }}</dd></div>
          <div class="span-2"><dt>摘要</dt><dd>{{ floatingRow.summary || '—' }}</dd></div>
          <div v-if="floatingRow.remark" class="span-2"><dt>发票内容</dt><dd>{{ floatingRow.remark }}</dd></div>
          <div v-if="floatingRow.notes" class="span-2"><dt>备注</dt><dd>{{ floatingRow.notes }}</dd></div>
        </dl>
      </div>
    </Teleport>

    <!-- Modal 1: Single Invoice Create / Edit + Split Attachment Preview -->
    <div v-if="formModal.open" class="rb-dialog-backdrop" @click.self="formModal.open = false">
      <section class="rb-edit-dialog" :class="{ 'with-preview': formModal.hasAttachment }" role="dialog" aria-modal="true">
        <header class="rb-dialog-head">
          <h2>{{ formModal.uid ? `发票详情与编辑（#${formModal.seqNo}）` : '手工登记发票' }}</h2>
          <button type="button" class="rb-x" @click="formModal.open = false">×</button>
        </header>

        <div class="rb-edit-split">
          <div v-if="formModal.hasAttachment && formModal.uid" class="rb-preview-pane">
            <iframe
              v-if="formModal.fileMimeType === 'application/pdf'"
              :src="attachmentUrl(formModal.uid)"
              class="rb-preview-frame"
              title="PDF 发票预览"
            />
            <img
              v-else-if="formModal.fileMimeType?.startsWith('image/')"
              :src="attachmentUrl(formModal.uid)"
              class="rb-preview-img"
              alt="发票图片预览"
            >
            <div v-else class="rb-ofd-box">
              <p>已存档电子文件：<b>{{ formModal.fileName || '电子发票.ofd' }}</b></p>
              <a :href="attachmentUrl(formModal.uid)" target="_blank" rel="noopener" class="rb-dl-link">下载原文件查看</a>
            </div>
          </div>

          <form class="rb-form-pane" @submit.prevent="saveSingleInvoice">
            <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

            <div class="rb-grid-2">
              <div class="ui-field">
                <label>付款类型</label>
                <select v-model="formModal.payee_type" :disabled="!canWrite" class="rb-select">
                  <option value="vendor">直接支付（付给供应商/单位）</option>
                  <option value="advance">个人垫付（付给本校垫付报销人）</option>
                </select>
              </div>
              <div class="ui-field">
                <label>开票日期 *（支持输 8 位数字如 20260915）</label>
                <ElInput
                  v-model="formModal.invoice_date"
                  :disabled="!canWrite"
                  placeholder="支持输 8 位数字如 20260915"
                  @input="normalizeFormDateInput"
                  @blur="normalizeFormDateBlur"
                />
              </div>
            </div>

            <div class="ui-field">
              <label>{{ formModal.payee_type === 'advance' ? '实际报销人姓名 *' : '实际收款人（供应商） *' }}</label>
              <ElAutocomplete
                v-if="formModal.payee_type === 'advance'"
                v-model="formModal.reimburser_name"
                :fetch-suggestions="queryBankSuggestions"
                :trigger-on-focus="false"
                :disabled="!canWrite"
                clearable
                placeholder="输入姓名、卡号尾号或开户行模糊查找，也可直接输入新收款人"
                style="width: 100%"
                @select="handleFormBankSelect"
              >
                <template #default="{ item }">
                  <div class="rb-ac-row">
                    <span class="rb-ac-name">{{ item.payee_name }}</span>
                    <span class="rb-ac-meta">{{ item.payee_account }} · {{ item.payee_bank }}</span>
                  </div>
                </template>
              </ElAutocomplete>
              <ElAutocomplete
                v-else
                v-model="formModal.payee_name"
                :fetch-suggestions="queryBankSuggestions"
                :trigger-on-focus="false"
                :disabled="!canWrite"
                clearable
                placeholder="输入收款单位、姓名、账号或开户行模糊查找，也可直接输入新收款人"
                style="width: 100%"
                @select="handleFormBankSelect"
              >
                <template #default="{ item }">
                  <div class="rb-ac-row">
                    <span class="rb-ac-name">{{ item.payee_name }}</span>
                    <span class="rb-ac-meta">{{ item.payee_account }} · {{ item.payee_bank }}</span>
                  </div>
                </template>
              </ElAutocomplete>
            </div>

            <div class="rb-grid-2">
              <div class="ui-field">
                <label>支付金额（元） *</label>
                <ElInput v-model="formModal.pay_amount" :disabled="!canWrite" placeholder="0.00" />
              </div>
              <div class="ui-field">
                <label>记账科目 *</label>
                <ElSelect
                  v-model="formModal.reimbursement_subject"
                  :disabled="!canWrite"
                  filterable
                  clearable
                  placeholder="输入关键字模糊查找记账科目"
                  style="width: 100%"
                  @change="onFormSubjectChange"
                >
                  <ElOption
                    v-for="s in subjects"
                    :key="s.uid"
                    :label="`${s.is_common ? '★ ' : ''}${s.name}${s.dept_eco_class ? ` (${s.dept_eco_class})` : ''}`"
                    :value="s.name"
                  />
                </ElSelect>
              </div>
            </div>

            <div class="rb-grid-2">
              <div class="ui-field">
                <label>收款人银行账号 *</label>
                <ElInput v-model="formModal.payee_account" :disabled="!canWrite" placeholder="银行卡号或对公账号（首次登记自动入库）" />
              </div>
              <div class="ui-field">
                <label>收款人开户行 *</label>
                <ElInput v-model="formModal.payee_bank" :disabled="!canWrite" placeholder="开户银行全称" />
              </div>
            </div>

            <div class="rb-grid-2">
              <div class="ui-field">
                <label>报账摘要 *</label>
                <ElInput v-model="formModal.summary" :disabled="!canWrite" placeholder="选科目后自动生成，可修改" />
              </div>
              <div class="ui-field">
                <label>发票号码（选填，用于全国唯一硬查重）</label>
                <ElInput v-model="formModal.invoice_no" :disabled="!canWrite" placeholder="电子发票自动带出" />
              </div>
            </div>

            <div class="ui-field">
              <label>发票内容明细（票面货物/服务名称）</label>
              <ElInput v-model="formModal.remark" :disabled="!canWrite" type="textarea" :rows="2" />
            </div>

            <div class="ui-field">
              <label>人工备注（核对提醒等）</label>
              <ElInput v-model="formModal.notes" :disabled="!canWrite" type="textarea" :rows="2" />
            </div>

            <div class="rb-dialog-foot">
              <div>
                <template v-if="canCreateOrDelete && formModal.uid">
                  <input
                    ref="singleAttachInput"
                    type="file"
                    accept=".pdf,.ofd,.png,.jpg,.jpeg,.bmp,.webp"
                    hidden
                    @change="uploadAttachmentToCurrent"
                  >
                  <ElButton size="small" @click="singleAttachInput?.click()">
                    {{ formModal.hasAttachment ? '更换电子附件' : '上传电子附件' }}
                  </ElButton>
                </template>
              </div>
              <div class="rb-foot-right">
                <ElButton @click="formModal.open = false">关闭</ElButton>
                <ElButton v-if="canWrite" type="primary" native-type="submit" :loading="busy">保存发票</ElButton>
              </div>
            </div>
          </form>
        </div>
      </section>
    </div>

    <!-- Modal 2: Same-Payee Batch Entry -->
    <div v-if="batchEntry.open" class="rb-dialog-backdrop" @click.self="batchEntry.open = false">
      <section class="rb-batch-dialog" role="dialog" aria-modal="true" aria-label="同收款人批量录入">
        <header class="rb-dialog-head">
          <h2>同收款人批量录入多张发票</h2>
          <button type="button" class="rb-x" @click="batchEntry.open = false">×</button>
        </header>
        <div class="rb-batch-body">
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <div class="rb-grid-4">
            <div class="ui-field">
              <label>付款类型</label>
              <select v-model="batchEntry.payee_type" class="rb-select">
                <option value="vendor">直接支付（供应商）</option>
                <option value="advance">个人垫付（报销人）</option>
              </select>
            </div>
            <div class="ui-field">
              <label>共同收款人 *</label>
              <ElAutocomplete
                v-model="batchEntry.payee_name"
                :fetch-suggestions="queryBankSuggestions"
                :trigger-on-focus="false"
                clearable
                placeholder="输入姓名/单位/账号模糊查找"
                style="width: 100%"
                @select="handleBatchBankSelect"
              >
                <template #default="{ item }">
                  <div class="rb-ac-row">
                    <span class="rb-ac-name">{{ item.payee_name }}</span>
                    <span class="rb-ac-meta">{{ item.payee_account }} · {{ item.payee_bank }}</span>
                  </div>
                </template>
              </ElAutocomplete>
            </div>
            <div class="ui-field">
              <label>银行账号</label>
              <ElInput v-model="batchEntry.payee_account" placeholder="银行账号（首次登记自动入库）" />
            </div>
            <div class="ui-field">
              <label>开户行</label>
              <ElInput v-model="batchEntry.payee_bank" placeholder="开户银行" />
            </div>
          </div>

          <div class="ui-table-wrap">
            <table class="rb-table">
              <thead>
                <tr>
                  <th style="width: 48px">#</th>
                  <th style="width: 145px">开票日期 *</th>
                  <th style="width: 125px">金额（元） *</th>
                  <th style="width: 180px">记账科目 *</th>
                  <th>摘要</th>
                  <th style="width: 160px">发票号（选填）</th>
                  <th style="width: 64px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(line, idx) in batchEntry.lines" :key="line.key">
                  <td>{{ idx + 1 }}</td>
                  <td><ElInput v-model="line.invoice_date" size="small" placeholder="20260915" @input="(v: string) => normalizeBatchDateInput(line, v)" @blur="normalizeBatchDateBlur(line)" /></td>
                  <td><ElInput v-model="line.pay_amount" size="small" placeholder="0.00" /></td>
                  <td>
                    <ElSelect
                      v-model="line.reimbursement_subject"
                      size="small"
                      filterable
                      clearable
                      placeholder="搜科目"
                      style="width: 100%"
                      @change="onBatchLineSubjectChange(line)"
                    >
                      <ElOption
                        v-for="s in subjects"
                        :key="s.uid"
                        :label="`${s.is_common ? '★ ' : ''}${s.name}`"
                        :value="s.name"
                      />
                    </ElSelect>
                  </td>
                  <td><ElInput v-model="line.summary" size="small" placeholder="默认随科目生成" /></td>
                  <td><ElInput v-model="line.invoice_no" size="small" placeholder="选填" /></td>
                  <td>
                    <ElButton
                      v-if="batchEntry.lines.length > 1"
                      size="small"
                      link
                      type="danger"
                      @click="batchEntry.lines.splice(idx, 1)"
                    >移除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <ElButton size="small" @click="batchEntry.lines.push(newBatchLine())">+ 再加一行</ElButton>
        </div>
        <footer class="rb-dialog-foot">
          <span></span>
          <div class="rb-foot-right">
            <ElButton @click="batchEntry.open = false">取消</ElButton>
            <ElButton type="primary" :loading="busy" @click="submitBatchEntry">全部保存入库</ElButton>
          </div>
        </footer>
      </section>
    </div>

    <!-- Modal 3: Soft Duplicate Comparison -->
    <div v-if="dupModal.open" class="rb-dialog-backdrop" @click.self="dupModal.open = false">
      <section class="rb-dup-dialog" role="dialog" aria-modal="true" aria-label="疑似重复发票核对">
        <header class="rb-dialog-head">
          <h2>疑似重复发票核对（同收款人 + 同开票日期 + 同金额）</h2>
          <button type="button" class="rb-x" @click="dupModal.open = false">×</button>
        </header>
        <div class="rb-batch-body">
          <p v-if="dupModal.current">
            <b>当前发票 #{{ dupModal.current.seq_no }}：</b>
            {{ dupModal.current.actual_payee }} · 开票日期 {{ dupModal.current.invoice_date }} · 金额 {{ formatCurrency(dupModal.current.pay_amount) }}
          </p>
          <div class="ui-table-wrap">
            <table class="rb-table">
              <thead>
                <tr>
                  <th>登记号</th>
                  <th>收款人</th>
                  <th>开票日期</th>
                  <th>金额</th>
                  <th>发票号码</th>
                  <th>状态 / 归档批次</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="m in dupModal.matches" :key="m.uid">
                  <td class="mono">#{{ m.seq_no }}</td>
                  <td>{{ m.actual_payee }}</td>
                  <td class="mono">{{ m.invoice_date }}</td>
                  <td class="money">{{ formatCurrency(m.pay_amount) }}</td>
                  <td class="mono">{{ m.invoice_no || '—' }}</td>
                  <td>{{ m.batch_no ? `已报销（批次 ${m.batch_no}）` : m.status }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <footer class="rb-dialog-foot">
          <span>如确认为同一天真实开具的两张同额发票可正常保留；如属重复录入可删除其中一张。</span>
          <ElButton type="primary" @click="dupModal.open = false">知道了</ElButton>
        </footer>
      </section>
    </div>

    <!-- Modal 4: Reimburse Batch Preparation (supports partial/installment reimbursement) -->
    <div v-if="draftModal.open" class="rb-dialog-backdrop" @click.self="draftModal.open = false">
      <section class="rb-batch-dialog" role="dialog" aria-modal="true" aria-label="准备生成报账表">
        <header class="rb-dialog-head">
          <h2>准备生成报账批次（支持分批报销）</h2>
          <button type="button" class="rb-x" @click="draftModal.open = false">×</button>
        </header>
        <div class="rb-batch-body">
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <div class="rb-draft-top">
            <label>
              <span>报账日期：</span>
              <input v-model="draftModal.date" type="date" class="rb-date-input">
            </label>
            <span>共 <b>{{ draftModal.rows.length }}</b> 张发票，本次报账合计 <b>{{ formatCurrency(draftTotal) }}</b></span>
          </div>

          <div class="ui-table-wrap">
            <table class="rb-table">
              <thead>
                <tr>
                  <th>编号</th>
                  <th>收款人</th>
                  <th style="width: 175px">记账科目 *</th>
                  <th>摘要 *</th>
                  <th style="width: 90px">经济分类</th>
                  <th style="width: 95px; text-align: right">累计已报</th>
                  <th style="width: 95px; text-align: right">剩余可报</th>
                  <th style="width: 125px; text-align: right">本次报账金额 *</th>
                  <th>收款账号</th>
                  <th style="width: 58px">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in draftModal.rows" :key="r.uid">
                  <td class="mono">#{{ r.seqNo }}</td>
                  <td class="strong">{{ r.payeeName || '缺收款人' }}</td>
                  <td>
                    <select v-model="r.reimbursementSubject" class="rb-select-sm" @change="onDraftSubjectChange(r)">
                      <option value="">选择科目</option>
                      <option v-for="s in subjects" :key="s.uid" :value="s.name">{{ s.name }}</option>
                    </select>
                  </td>
                  <td><ElInput v-model="r.summary" size="small" /></td>
                  <td class="mono">{{ r.deptEcoClass || '—' }}</td>
                  <td class="money">{{ formatCurrency(r.reimbursedAmount) }}</td>
                  <td class="money">{{ formatCurrency(r.remainingAmount) }}</td>
                  <td class="money">
                    <input
                      v-model.number="r.amount"
                      type="number"
                      min="0.01"
                      :max="r.remainingAmount"
                      step="0.01"
                      class="rb-amt-input"
                    >
                  </td>
                  <td>
                    <span v-if="r.hasBankConflict" class="tag-warn">账号冲突待核对</span>
                    <span v-else-if="r.payeeBank && r.payeeAccount" class="mono">{{ r.payeeBank }} / {{ r.payeeAccount }}</span>
                    <span v-else class="tag-warn">缺银行账号</span>
                  </td>
                  <td>
                    <ElButton size="small" link type="danger" @click="removeDraftRow(r.uid)">移除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <footer class="rb-dialog-foot">
          <span class="muted">若某张发票本次只报一部分，将「本次报账金额」改小即可，余款自动留在待报发票中下次继续报。</span>
          <div class="rb-foot-right">
            <ElButton @click="draftModal.open = false">取消</ElButton>
            <ElButton type="primary" :loading="busy" @click="generatePreviewPackage">生成报账表预览</ElButton>
          </div>
        </footer>
      </section>
    </div>

    <!-- Modal 5: Paginated Print Preview & Final Confirm -->
    <ReimburseReportModal
      v-model="reportModalOpen"
      :school-uid="schoolUid"
      :pkg="activePackage"
      :confirmable="true"
      :confirm-busy="busy"
      :can-write-settings="canExecuteReimburse"
      @confirm="confirmBatchInDb"
      @expired="emit('expired')"
    />
  </section>
</template>

<style scoped>
.rb-invoice-page { display: grid; gap: 0.9rem; }
.rb-top-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  justify-content: space-between;
  gap: 0.75rem;
}
.rb-action-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.rb-action-left :deep(.el-button) { margin-left: 0; }
.rb-upload-half {
  flex: 1 1 360px;
  max-width: 52%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  padding: 0.55rem 0.9rem;
  border: 1.5px dashed #94a3b8;
  border-radius: 10px;
  background: #f8fafc;
  transition: border-color 0.15s, background 0.15s;
}
.rb-upload-half.active {
  border-color: #0f766e;
  background: #f0fdfa;
}
.rb-drop-hint { font-size: 0.83rem; color: #64748b; }
@media (max-width: 900px) {
  .rb-upload-half { max-width: 100%; }
}

.rb-upload-results {
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 0.7rem 1rem;
  font-size: 0.88rem;
}
.rb-upload-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.4rem; }
.rb-upload-results ul { margin: 0; padding-left: 1.2rem; display: grid; gap: 4px; }
.rb-upload-results li.is-err { color: #b91c1c; }
.rb-upload-results li.is-ok { color: #0f766e; }
.rb-err-lines { margin: 4px 0 0; font-size: 0.8rem; white-space: pre-wrap; color: #991b1b; }

.rb-filter-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; }
.rb-search-box, .rb-batch-bar { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
.rb-cols-toggle { display: inline-flex; align-items: center; gap: 4px; font-size: 0.85rem; color: #475569; cursor: pointer; user-select: none; }
.rb-sel-stat { font-size: 0.9rem; color: #0f172a; }

.rb-table { width: 100%; border-collapse: collapse; font-size: 0.89rem; }
.rb-table th, .rb-table td { padding: 0.48rem 0.65rem; border-bottom: 1px solid var(--ui-border, #e2e8f0); text-align: left; vertical-align: middle; }
.rb-table th { background: #f8fafc; font-weight: 600; color: #334155; white-space: nowrap; }
.rb-table tr.rb-clickable-row { cursor: pointer; transition: background-color 0.12s; }
.rb-table tr.rb-clickable-row:hover { background: #f8fafc; }
.rb-table tr.has-warn { background: #fffbeb; }
.rb-table tr.is-inspecting { background: #ecfeff; }
.rb-table td.strong, .rb-table span.strong { font-weight: 600; }

.rb-row-popover {
  position: fixed;
  z-index: 65;
  width: min(540px, calc(100vw - 32px));
  background: #fff;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  box-shadow: 0 14px 36px rgba(15, 23, 42, 0.22);
  padding: 12px 14px;
  font-size: 0.86rem;
  color: #0f172a;
}
.rb-pop-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  padding-bottom: 8px;
  margin-bottom: 8px;
  border-bottom: 1px solid #e2e8f0;
}
.rb-pop-head strong { font-size: 0.94rem; }
.rb-pop-actions { display: flex; align-items: center; gap: 6px; }
.rb-pop-x { border: 0; background: none; font-size: 20px; line-height: 1; cursor: pointer; color: #64748b; padding: 0 4px; }
.rb-pop-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px 14px;
}
.rb-pop-grid > div { display: flex; gap: 6px; align-items: baseline; }
.rb-pop-grid > div.span-2 { grid-column: span 2; }
.rb-pop-grid dt { flex: 0 0 74px; color: #64748b; font-size: 0.82rem; }
.rb-pop-grid dd { margin: 0; word-break: break-all; }
.rb-pop-copy { user-select: all; color: #0f766e; font-weight: 600; }
.rb-pop-sub { font-size: 0.8rem; color: #0369a1; font-weight: 400; }
.rb-table td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.84rem; }
.rb-table td.money { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.muted { color: #64748b; font-size: 0.82rem; display: block; }
.installment-tag { display: block; font-size: 0.76rem; color: #0369a1; }
.tag-warn { display: inline-block; padding: 1px 6px; border-radius: 4px; background: #fef2f2; color: #b91c1c; font-size: 0.78rem; }
.rb-tags-line { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
.tag-dup {
  border: 1px solid #f59e0b;
  background: #fef3c7;
  color: #b45309;
  font-size: 0.76rem;
  border-radius: 4px;
  padding: 1px 6px;
  cursor: pointer;
}
.note-inline { font-size: 0.78rem; color: #92400e; white-space: pre-wrap; }
.row-actions { display: flex; gap: 0.4rem; white-space: nowrap; }

/* Dialogs */
.rb-dialog-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.rb-edit-dialog {
  width: min(94vw, 760px);
  max-height: 90vh;
  background: #fff;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
  display: grid;
  grid-template-rows: auto 1fr;
  overflow: hidden;
}
.rb-edit-dialog.with-preview {
  width: min(96vw, 1280px);
}
.rb-batch-dialog, .rb-dup-dialog {
  width: min(96vw, 1160px);
  max-height: 90vh;
  background: #fff;
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25);
  display: grid;
  grid-template-rows: auto 1fr auto;
  overflow: hidden;
}
.rb-dup-dialog { width: min(94vw, 820px); }
.rb-dialog-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 18px;
  border-bottom: 1px solid #e2e8f0;
}
.rb-dialog-head h2 { margin: 0; font-size: 1.05rem; }
.rb-x { border: 0; background: none; font-size: 22px; cursor: pointer; color: #64748b; }
.rb-edit-split {
  display: grid;
  grid-template-columns: 1fr;
  overflow: hidden;
}
.with-preview .rb-edit-split {
  grid-template-columns: 1.1fr 1fr;
}
.rb-preview-pane {
  background: #1e293b;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 480px;
  overflow: auto;
}
.rb-preview-frame { width: 100%; height: 100%; min-height: 540px; border: 0; background: #fff; }
.rb-preview-img { max-width: 100%; max-height: 76vh; object-fit: contain; }
.rb-ofd-box { color: #f8fafc; text-align: center; padding: 2rem; }
.rb-dl-link { color: #38bdf8; text-decoration: underline; }
.rb-form-pane {
  padding: 16px 20px;
  overflow-y: auto;
  display: grid;
  gap: 0.75rem;
}
.rb-batch-body { padding: 16px 20px; overflow-y: auto; display: grid; gap: 0.85rem; }
.rb-grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 0.75rem; }
.rb-grid-4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.75rem; }
.rb-select {
  width: 100%;
  padding: 0.45rem 0.6rem;
  border: 1px solid #dcdfe6;
  border-radius: 4px;
  font: inherit;
  font-size: 0.9rem;
  background: #fff;
}
.rb-select-sm {
  width: 100%;
  padding: 4px 6px;
  border: 1px solid #dcdfe6;
  border-radius: 4px;
  font: inherit;
  font-size: 0.84rem;
  background: #fff;
}
.rb-payee-chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 4px; }
.rb-chip {
  border: 1px solid #cbd5e1;
  background: #f8fafc;
  color: #334155;
  border-radius: 999px;
  padding: 2px 10px;
  font-size: 0.78rem;
  cursor: pointer;
}
.rb-chip:hover { border-color: #0f766e; color: #0f766e; }
.rb-draft-top { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.75rem; }
.rb-date-input, .rb-amt-input {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 4px;
  font: inherit;
}
.rb-amt-input { width: 105px; text-align: right; }
.rb-dialog-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  padding: 12px 18px;
  border-top: 1px solid #e2e8f0;
  background: #f8fafc;
}
.rb-foot-right { display: flex; gap: 8px; }
@media (max-width: 900px) {
  .with-preview .rb-edit-split, .rb-grid-2, .rb-grid-4 { grid-template-columns: 1fr; }
}
</style>

<style>
.rb-ac-row {
  display: flex;
  flex-direction: column;
  line-height: 1.35;
  padding: 4px 0;
}
.rb-ac-name {
  font-weight: 600;
  color: #0f172a;
}
.rb-ac-meta {
  font-size: 12px;
  color: #64748b;
}
</style>
