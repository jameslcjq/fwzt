<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import InvoiceBatchEntry, { type BatchInitial } from './InvoiceBatchEntry.vue'
import InvoicePayeeManager from './InvoicePayeeManager.vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'
import { formatTime } from './format-time'

// Invoice registrations of this school (D-38, decided 2026-11-17: the browser can register and process invoices too).
// Everything goes through the embedded legacy invoice module's own web API (/api/fpgl/web/*), which takes the school from
// the X-School-Uid header and applies its own rules: who may register, the registration lock once finance has started,
// version checks, the final review, attachments. The platform session decides who reaches it. The legacy roles are:
// 人事 → 登记员 (registers, may correct its own registration until finance starts), 财务 and 管理员 → finance processing.
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()
const canWrite = computed(() => !props.readOnly)
const isFinance = computed(() => !props.readOnly && props.roles.includes('school_invoice'))
const isRegistrar = computed(() => false)

const columns: { key: string; label: string; format?: (value: unknown) => string }[] = [
  { key: 'display_payee', label: '收款人' },
  { key: 'display_amount', label: '金额（元）' },
  { key: 'account_subject', label: '记账科目' },
  { key: 'display_summary', label: '摘要' },
  { key: 'invoice_no', label: '发票号码' },
  { key: 'state', label: '状态' },
  { key: 'created_at', label: '登记时间', format: value => formatTime(typeof value === 'string' ? value : null) },
]
function nonEmptyText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value).trim()
}
function displayActualPayee(row: Record<string, unknown>): string {
  const payee = nonEmptyText(row.payee_name)
  const seller = nonEmptyText(row.seller_name)
  const reimburser = nonEmptyText(row.reimburser_name)
  return row.payee_type === 'advance' ? (reimburser || payee || seller) : (payee || seller)
}
function defaultSubjectSummary(subjectName: string): string {
  const name = subjectName.trim()
  if (!name) return ''
  const matched = subjects.value.find(item => item.name === name)
  return matched?.default_summary?.trim() || `支付${name}`
}
function displayInvoiceAmount(row: Record<string, unknown>): string {
  const raw = row.pay_amount !== null && row.pay_amount !== undefined && row.pay_amount !== ''
    ? row.pay_amount
    : row.total_amount
  if (raw === null || raw === undefined || raw === '') return ''
  const num = Number(raw)
  return Number.isFinite(num) ? num.toFixed(2) : String(raw)
}
function displayInvoiceSummary(row: Record<string, unknown>): string {
  const summary = nonEmptyText(row.summary)
  if (summary) return summary
  const subject = nonEmptyText(row.account_subject)
  if (subject) return defaultSubjectSummary(subject)
  return nonEmptyText(row.remark)
}
function cellText(col: { key: string; format?: (value: unknown) => string }, row: Record<string, unknown>) {
  const value = row[col.key]
  if (col.format) return col.format(value)
  return value === null || value === undefined || value === '' ? '—' : String(value)
}
interface Item { registration: Record<string, unknown>; version: number; stage: string; finance: Record<string, unknown> | null }
const items = ref<Item[]>([])
const total = ref(0)
const keyword = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const stageNames: Record<string, string> = { submitted: '已登记', finance_processing: '财务处理中', finalized: '已终审' }
const statusNames: Record<string, string> = { pending: '待核对', buyer_mismatch: '购方与本校不符', pulled: '已取回', imported: '已入账', duplicate: '重复', rejected: '已退回', error: '处理出错' }
const isDesktopSynced = (item: Item) => item.registration.status === 'imported' || Boolean(item.registration.desktop_invoice_id && String(item.registration.desktop_invoice_id).trim())
const isLocked = (item: Item) => item.stage === 'finalized' || isDesktopSynced(item)
const current = (item: Item) => ({ ...item.registration, ...(item.finance ?? {}) })
const rows = computed(() => items.value.map(item => {
  const merged = current(item)
  const status = typeof item.registration.status === 'string' ? item.registration.status : ''
  const suffix = item.stage === 'submitted' && status && status !== 'pending'
    ? '（' + (statusNames[status] ?? status) + '）'
    : isDesktopSynced(item) ? '（已入账）' : ''
  return {
    ...merged,
    display_payee: displayActualPayee(merged),
    display_amount: displayInvoiceAmount(merged),
    display_summary: displayInvoiceSummary(merged),
    state: (stageNames[item.stage] ?? item.stage) + suffix,
  }
}))

class InvoiceError extends Error { constructor(readonly status: number, message: string) { super(message) } }
async function call(path: string, options: { method?: string; body?: unknown; form?: FormData } = {}) {
  const response = await fetch('/api/fpgl/web/' + path, {
    method: options.method ?? 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'X-School-Uid': props.schoolUid, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  })
  if (response.status === 401) { emit('expired'); throw new InvoiceError(401, '登录已失效') }
  const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) {
    const message = isRecord(value) && typeof value.error === 'string' && /[一-龥]/.test(value.error) ? value.error
      : isRecord(value) && typeof value.message === 'string' ? value.message
      : response.status === 403 ? '当前岗位或授权不能办理发票。' : '暂时无法办理，请稍后再试。'
    throw new InvoiceError(response.status, message)
  }
  return value
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) { if (!(failure instanceof InvoiceError && failure.status === 401)) error.value = failure instanceof Error ? failure.message : '暂时无法办理。' } finally { busy.value = false }
}
const requestId = (prefix: string) => prefix + '-' + crypto.randomUUID()

async function load() {
  const query = keyword.value.trim() ? '?q=' + encodeURIComponent(keyword.value.trim()) : ''
  const value = await call('invoices' + query)
  if (!isRecord(value) || !Array.isArray(value.items) || typeof value.total !== 'number') throw new Error('发票列表读取失败')
  items.value = value.items as Item[]
  total.value = value.total
}

// ---- Registration form (centered modal, matching desktop layout) ----
interface Subject { name: string; default_summary: string | null }
interface PayeeOption { payee_name: string; payee_bank: string; payee_account: string }
const subjects = ref<Subject[]>([])
const payees = ref<PayeeOption[]>([])
const payeeManagerOpen = ref(false)
const batchEntryOpen = ref(false)
const batchInitial = ref<BatchInitial>({})
const payeeDropdownOpen = ref(false)
const subjectDropdownOpen = ref(false)
const subjectQuery = ref('')
const previousSubject = ref('')
const editing = ref<{ mode: 'new' | 'registration'; item: Item | null } | null>(null)
const blank = () => ({
  payee_type: 'vendor',
  issue_date: '',
  payee_name: '',
  payee_bank: '',
  payee_account: '',
  account_subject: '',
  pay_amount: '' as string | number,
  summary: '',
  notes: '',
  remark: '',
})
const form = reactive(blank())

const filteredSubjects = computed(() => {
  const q = subjectQuery.value.trim().toLowerCase()
  if (!q) return subjects.value
  return subjects.value.filter(item => item.name.toLowerCase().includes(q) || (item.default_summary ?? '').toLowerCase().includes(q))
})

async function loadSubjects() {
  if (subjects.value.length) return
  const value = await call('subjects')
  if (isRecord(value) && Array.isArray(value.items)) subjects.value = value.items as Subject[]
}

async function fetchPayees(q = '') {
  try {
    const query = q.trim() ? '?q=' + encodeURIComponent(q.trim()) : ''
    const value = await call('payees' + query)
    payees.value = isRecord(value) && Array.isArray(value.items) ? (value.items as PayeeOption[]) : []
  } catch {
    payees.value = []
  }
}

function startNew() {
  void run(async () => {
    await Promise.all([loadSubjects(), fetchPayees('')])
    Object.assign(form, blank())
    previousSubject.value = ''
    subjectQuery.value = ''
    payeeDropdownOpen.value = false
    subjectDropdownOpen.value = false
    editing.value = { mode: 'new', item: null }
  })
}

function openBatchEntry(carryCurrent = false) {
  void run(async () => {
    await loadSubjects()
    batchInitial.value = carryCurrent
      ? { payee_type: form.payee_type, payee_name: form.payee_name, payee_bank: form.payee_bank, payee_account: form.payee_account }
      : {}
    if (carryCurrent) editing.value = null
    batchEntryOpen.value = true
  })
}

function startRegistrationEdit(item: Item) {
  void run(async () => {
    await Promise.all([loadSubjects(), fetchPayees('')])
    const value = item.registration
    const rawDate = String(value.issue_date ?? '').trim().replaceAll('-', '')
    Object.assign(form, blank(), {
      payee_type: value.payee_type === 'advance' ? 'advance' : 'vendor',
      issue_date: rawDate,
      payee_name: String(value.payee_name ?? value.reimburser_name ?? ''),
      payee_bank: String(value.payee_bank ?? ''),
      payee_account: String(value.payee_account ?? ''),
      account_subject: String(value.account_subject ?? ''),
      pay_amount: value.pay_amount === null || value.pay_amount === undefined ? '' : Number(value.pay_amount),
      summary: String(value.summary ?? ''),
      notes: String(value.notes ?? ''),
      remark: String(value.remark ?? ''),
    })
    previousSubject.value = form.account_subject
    subjectQuery.value = form.account_subject
    payeeDropdownOpen.value = false
    subjectDropdownOpen.value = false
    editing.value = { mode: 'registration', item }
  })
}

function shouldReplaceSummary(currentText: string, prevSubj: string, nextSubj: string): boolean {
  const cur = currentText.trim()
  if (!cur) return true
  if (!prevSubj || prevSubj === nextSubj) return false
  return cur === defaultSubjectSummary(prevSubj) || cur === `支付${prevSubj}`
}

function selectSubject(subject: Subject) {
  const prev = previousSubject.value
  form.account_subject = subject.name
  subjectQuery.value = subject.name
  subjectDropdownOpen.value = false
  if (shouldReplaceSummary(form.summary, prev, subject.name)) {
    form.summary = defaultSubjectSummary(subject.name)
  }
  previousSubject.value = subject.name
}

function onSubjectInput(val: string) {
  subjectQuery.value = val
  subjectDropdownOpen.value = true
  const exact = subjects.value.find(item => item.name === val.trim())
  form.account_subject = exact ? exact.name : val.trim()
}

function closeSubjectDropdown() {
  setTimeout(() => { subjectDropdownOpen.value = false }, 160)
}

function pickFinanceSubject() {
  const fallback = defaultSubjectSummary(finance.account_subject)
  if (fallback && !finance.summary.trim()) finance.summary = fallback
}

let payeeTimer: ReturnType<typeof setTimeout> | undefined
function openPayeeDropdown() {
  payeeDropdownOpen.value = true
  void fetchPayees(form.payee_name)
}
function searchPayees() {
  payeeDropdownOpen.value = true
  clearTimeout(payeeTimer)
  payeeTimer = setTimeout(() => { void fetchPayees(form.payee_name) }, 180)
}
function closePayeeDropdown() {
  setTimeout(() => { payeeDropdownOpen.value = false }, 160)
}
function usePayee(payee: PayeeOption) {
  Object.assign(form, {
    payee_name: payee.payee_name,
    payee_bank: payee.payee_bank,
    payee_account: payee.payee_account,
  })
  payeeDropdownOpen.value = false
}

function registrationValues() {
  const amount = (value: string | number) => value === '' ? null : Number(value)
  const text = (value: string) => value.trim() || null
  const payeeName = form.payee_name.trim()
  return {
    payee_type: form.payee_type,
    payee_name: payeeName,
    payee_bank: text(form.payee_bank),
    payee_account: text(form.payee_account),
    reimburser_name: form.payee_type === 'advance' ? (payeeName || null) : null,
    pay_amount: amount(form.pay_amount),
    issue_date: form.issue_date.trim().replaceAll('-', ''),
    account_subject: form.account_subject.trim(),
    summary: form.summary.trim(),
    notes: text(form.notes),
    remark: text(form.remark),
  }
}
function saveRegistration() {
  if (!editing.value) return
  const target = editing.value
  void run(async () => {
    if (target.mode === 'new') {
      await call('invoices', { method: 'POST', body: { requestId: requestId('web-new'), values: registrationValues() } })
      notice.value = '发票已登记。'
    } else if (target.item) {
      const result = await call('invoices/' + encodeURIComponent(String(target.item.registration.id)) + '/workflow', { method: 'POST',
        body: { requestId: requestId('web-reg'), baseVersion: target.item.version, operation: 'registration-save', values: registrationValues() } })
      notice.value = isRecord(result) && result.unchanged ? '内容没有变化。' : '登记已更正。'
    }
    editing.value = null
    await load()
  })
}

// ---- Detail, history, finance processing, attachments ----
const detail = ref<{ item: Item; history: Record<string, unknown>[]; attachments: Record<string, unknown>[] } | null>(null)
const finance = reactive({ account_subject: '', summary: '', pay_amount: '' as string | number, notes: '' })
const operationNames: Record<string, string> = { baseline: '原始登记', 'registration-save': '更正登记', 'finance-save': '财务处理', 'finance-finalize': '终审', 'conflict-resolve': '处理冲突', 'attachment-add': '添加附件', 'report-status': '报账回执', 'report-resolve': '处理报账冲突' }
async function openDetail(id: string) {
  const [item, history, attachments] = await Promise.all([call('invoices/' + encodeURIComponent(id)), call('invoices/' + encodeURIComponent(id) + '/history'),
    call('invoices/' + encodeURIComponent(id) + '/attachments')])
  if (!isRecord(item)) throw new Error('发票读取失败')
  detail.value = { item: item as unknown as Item, history: Array.isArray(history) ? history.filter(isRecord) : [], attachments: Array.isArray(attachments) ? attachments.filter(isRecord) : [] }
  const values = current(detail.value.item)
  const amountVal = values.pay_amount !== null && values.pay_amount !== undefined && values.pay_amount !== ''
    ? Number(values.pay_amount)
    : (values.total_amount !== null && values.total_amount !== undefined && values.total_amount !== '' ? Number(values.total_amount) : '')
  Object.assign(finance, {
    account_subject: String(values.account_subject ?? ''),
    summary: String(values.summary ?? '') || displayInvoiceSummary(values),
    pay_amount: amountVal,
    notes: String(values.notes ?? ''),
  })
}
function showDetail(item: Item) {
  const id = String(item.registration.id)
  if (detail.value && String(detail.value.item.registration.id) === id) {
    detail.value = null
    return
  }
  void run(async () => { await loadSubjects(); await openDetail(id) })
}
async function saveFinance(finalize: boolean) {
  const open = detail.value
  if (!open) return
  if (finalize && !await confirmAction({ title: '终审这张发票？', message: '终审后不能再在网页上修改，之后的更正要按报账更正规则办理。', confirm: '终审' })) return
  void run(async () => {
    const values = { account_subject: finance.account_subject, summary: finance.summary.trim(), pay_amount: finance.pay_amount === '' ? null : Number(finance.pay_amount), notes: finance.notes.trim() || null }
    const result = await call('invoices/' + encodeURIComponent(String(open.item.registration.id)) + '/workflow', { method: 'POST',
      body: { requestId: requestId(finalize ? 'web-final' : 'web-fin'), baseVersion: open.item.version, operation: finalize ? 'finance-finalize' : 'finance-save', values } })
    if (isRecord(result) && result.conflictId) error.value = '发票已被他人修改，已记为冲突，请刷新后核对。'
    else notice.value = finalize ? '已终审。' : isRecord(result) && result.unchanged ? '内容没有变化。' : '财务处理已保存。'
    await openDetail(String(open.item.registration.id))
    await load()
  })
}
const fileInput = ref<HTMLInputElement>()
function uploadAttachment() {
  const open = detail.value
  const file = fileInput.value?.files?.[0]
  if (!open || !file) return
  void run(async () => {
    const data = new FormData()
    data.append('baseVersion', String(open.item.version))
    data.append('requestId', requestId('web-file'))
    data.append('file', file, file.name)
    await call('invoices/' + encodeURIComponent(String(open.item.registration.id)) + '/attachments', { method: 'POST', form: data })
    if (fileInput.value) fileInput.value.value = ''
    notice.value = '附件已上传。'
    await openDetail(String(open.item.registration.id))
  })
}
function downloadAttachment(attachment: Record<string, unknown>) {
  const open = detail.value
  if (!open) return
  void run(async () => {
    const response = await fetch('/api/fpgl/web/invoices/' + encodeURIComponent(String(open.item.registration.id)) + '/attachments/' + encodeURIComponent(String(attachment.id)),
      { credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'X-School-Uid': props.schoolUid } })
    if (!response.ok) throw new Error('附件下载失败')
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = String(attachment.file_name ?? '附件')
    link.click()
    URL.revokeObjectURL(url)
  })
}
const detailValues = computed(() => {
  if (!detail.value) return []
  const values = current(detail.value.item)
  const labels: [string, string][] = [['payee_type', '付款方式'], ['payee_name', '收款人'], ['payee_bank', '开户行'], ['payee_account', '收款账号'], ['reimburser_name', '垫付人'],
    ['pay_amount', '付款金额（元）'], ['issue_date', '开票日期'], ['account_subject', '记账科目'], ['summary', '摘要'], ['notes', '备注'], ['remark', '发票内容'], ['invoice_no', '发票号码'],
    ['seller_name', '销售方'], ['total_amount', '价税合计（元）']]
  return labels.map(([key, label]) => [label, key === 'payee_type' ? (values[key] === 'advance' ? '个人垫付' : '直接支付') : values[key] === null || values[key] === undefined || values[key] === '' ? '—' : String(values[key])])
})

onMounted(() => { void run(async () => { await loadSubjects().catch(() => {}); await load() }) })
</script>

<template>
  <section class="invoice-page" aria-labelledby="invoice-title">
    <h2 id="invoice-title" class="page-subtitle">发票登记</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error && !editing && !detail" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <form class="filter-bar" @submit.prevent="run(load)">
      <div class="ui-field"><label for="invoice-keyword">关键字</label><ElInput id="invoice-keyword" v-model="keyword" clearable :disabled="busy" placeholder="发票号码、销售方、收款人" /></div>
      <ElButton native-type="submit" :disabled="busy">查询</ElButton>
      <ElButton v-if="canWrite" type="primary" :disabled="busy" @click="startNew">新增登记</ElButton>
      <ElButton v-if="canWrite" :disabled="busy" @click="openBatchEntry(false)">批量录入</ElButton>
      <ElButton v-if="isFinance" :disabled="busy" @click="payeeManagerOpen = true">收款账户管理</ElButton>
    </form>

    <InvoiceBatchEntry
      v-model="batchEntryOpen"
      :school-uid="schoolUid"
      :subjects="subjects"
      :initial="batchInitial"
      @saved="() => { void run(load); void fetchPayees('') }"
      @expired="emit('expired')"
    />

    <InvoicePayeeManager
      v-model="payeeManagerOpen"
      :school-uid="schoolUid"
      @changed="() => { void fetchPayees(form.payee_name) }"
      @expired="emit('expired')"
    />

    <Teleport to="body">
      <div v-if="editing" class="inv-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="inv-modal-title" @click.self="editing = null">
        <div class="inv-modal">
          <header class="inv-modal-head">
            <div class="inv-modal-title-row">
              <h3 id="inv-modal-title">{{ editing.mode === 'new' ? '新增发票' : '更正发票登记' }}</h3>
              <button v-if="editing.mode === 'new'" type="button" class="batch-switch-link" :disabled="busy" @click="openBatchEntry(true)">批量录入模式</button>
            </div>
            <button type="button" class="inv-modal-close" aria-label="关闭" :disabled="busy" @click="editing = null">×</button>
          </header>
          <form id="invoice-form" class="inv-modal-body" @submit.prevent="saveRegistration">
            <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

            <div class="inv-row">
              <label class="inv-label">收款类型</label>
              <div class="inv-control">
                <div class="seg-group" role="radiogroup" aria-label="收款类型">
                  <button type="button" class="seg-btn" :class="{ active: form.payee_type === 'vendor' }" :disabled="busy" @click="form.payee_type = 'vendor'">直接支付</button>
                  <button type="button" class="seg-btn" :class="{ active: form.payee_type === 'advance' }" :disabled="busy" @click="form.payee_type = 'advance'">个人垫付</button>
                </div>
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-date">开票日期</label>
              <div class="inv-control">
                <ElInput id="inv-date" v-model="form.issue_date" placeholder="8 位数字，如 20260915" :disabled="busy" />
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-payee">收款人</label>
              <div class="inv-control combo-box">
                <ElInput
                  id="inv-payee"
                  v-model="form.payee_name"
                  placeholder="输入收款人名称（支持模糊搜索历史账户）"
                  autocomplete="off"
                  :disabled="busy"
                  @focus="openPayeeDropdown"
                  @input="searchPayees"
                  @blur="closePayeeDropdown"
                />
                <ul v-if="payeeDropdownOpen && payees.length" class="combo-list" role="listbox" aria-label="本校历史收款账户">
                  <li v-for="payee in payees" :key="payee.payee_name + '|' + payee.payee_account">
                    <button type="button" @mousedown.prevent="usePayee(payee)">
                      <strong>{{ payee.payee_name }}</strong>
                      <span class="combo-sub">{{ payee.payee_bank || '未填开户行' }} · {{ payee.payee_account }}</span>
                    </button>
                  </li>
                </ul>
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-bank">收款人开户行</label>
              <div class="inv-control">
                <ElInput id="inv-bank" v-model="form.payee_bank" placeholder="开户行" :disabled="busy" />
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-account">收款人账号</label>
              <div class="inv-control">
                <ElInput id="inv-account" v-model="form.payee_account" placeholder="银行账号" :disabled="busy" />
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-subject">记账科目</label>
              <div class="inv-control combo-box">
                <ElInput
                  id="inv-subject"
                  :model-value="subjectQuery"
                  placeholder="选择科目（支持模糊搜索）"
                  autocomplete="off"
                  clearable
                  :disabled="busy"
                  @focus="subjectDropdownOpen = true"
                  @update:model-value="onSubjectInput"
                  @blur="closeSubjectDropdown"
                />
                <ul v-if="subjectDropdownOpen" class="combo-list" role="listbox" aria-label="记账科目列表">
                  <li v-if="!filteredSubjects.length" class="combo-empty">没有匹配的记账科目</li>
                  <li v-for="subject in filteredSubjects" :key="subject.name">
                    <button type="button" :class="{ selected: form.account_subject === subject.name }" @mousedown.prevent="selectSubject(subject)">
                      <strong>{{ subject.name }}</strong>
                      <span v-if="subject.default_summary" class="combo-sub">{{ subject.default_summary }}</span>
                    </button>
                  </li>
                </ul>
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-amount">支付金额</label>
              <div class="inv-control">
                <ElInput id="inv-amount" v-model="form.pay_amount" type="number" min="0.01" step="0.01" :disabled="busy" />
              </div>
            </div>

            <div class="inv-row">
              <label class="inv-label" for="inv-summary">摘要</label>
              <div class="inv-control">
                <ElInput id="inv-summary" v-model="form.summary" :disabled="busy" />
              </div>
            </div>

            <div class="inv-row inv-row-top">
              <label class="inv-label" for="inv-notes">备注</label>
              <div class="inv-control">
                <textarea id="inv-notes" v-model="form.notes" rows="2" class="inv-textarea" :disabled="busy"></textarea>
              </div>
            </div>

            <div class="inv-row inv-row-top">
              <label class="inv-label" for="inv-remark">发票内容</label>
              <div class="inv-control">
                <textarea id="inv-remark" v-model="form.remark" rows="2" class="inv-textarea" :disabled="busy"></textarea>
              </div>
            </div>
          </form>
          <footer class="inv-modal-foot">
            <ElButton :disabled="busy" @click="editing = null">取消</ElButton>
            <ElButton type="primary" native-type="submit" form="invoice-form" :disabled="busy">保存</ElButton>
          </footer>
        </div>
      </div>
    </Teleport>

    <datalist id="invoice-subjects"><option v-for="subject in subjects" :key="subject.name" :value="subject.name" /></datalist>
    <div class="ui-table-wrap">
      <table>
        <thead>
          <tr>
            <th v-for="column in columns" :key="column.key" scope="col">{{ column.label }}</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!rows.length">
            <td :colspan="columns.length + 1">{{ keyword.trim() ? '没有符合条件的发票，可以换个关键字。' : '还没有发票登记。点“新增登记”开始；小程序和工资报账软件里登记的也会显示在这里。' }}</td>
          </tr>
          <template v-for="(row, index) in rows" :key="String(items[index].registration.id)">
            <tr :class="{ 'row-expanded': detail && String(detail.item.registration.id) === String(items[index].registration.id) }">
              <td v-for="column in columns" :key="column.key">{{ cellText(column, row) }}</td>
              <td class="row-actions">
                <ElButton size="small" :disabled="busy" @click="showDetail(items[index])">
                  {{ detail && String(detail.item.registration.id) === String(items[index].registration.id) ? '收起' : '详情' }}
                </ElButton>
                <ElButton v-if="isRegistrar && items[index].stage === 'submitted' && !isDesktopSynced(items[index])" size="small" :disabled="busy" @click="startRegistrationEdit(items[index])">更正</ElButton>
              </td>
            </tr>
            <tr v-if="detail && String(detail.item.registration.id) === String(items[index].registration.id)" class="detail-row">
              <td :colspan="columns.length + 1">
                <div class="detail-card">
                  <div class="detail-card-head">
                    <h3>发票详情 · {{ stageNames[detail.item.stage] ?? detail.item.stage }}</h3>
                    <ElButton size="small" :disabled="busy" @click="detail = null">收起</ElButton>
                  </div>
                  <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
                  <p v-if="detail.item.stage === 'finalized'" class="detail-banner banner-locked">该发票已终审锁定，网页端不可再修改。</p>
                  <p v-else-if="isDesktopSynced(detail.item)" class="detail-banner banner-locked">
                    该发票已同步入账至电脑端，网页端已自动锁定为只读，仅可查看详情和下载附件。
                  </p>

                  <section class="detail-section">
                    <h4>基本信息</h4>
                    <dl class="values"><div v-for="[label, value] in detailValues" :key="label"><dt>{{ label }}</dt><dd>{{ value }}</dd></div></dl>
                  </section>

                  <form v-if="isFinance && !isLocked(detail.item)" id="invoice-finance-form" class="detail-section finance" @submit.prevent="saveFinance(false)">
                    <h4>财务处理（编辑）</h4>
                    <div class="grid">
                      <div class="ui-field"><label for="fin-subject">记账科目</label>
                        <input id="fin-subject" v-model="finance.account_subject" class="ui-input" list="invoice-subjects" :disabled="busy" @change="pickFinanceSubject" /></div>
                      <div class="ui-field"><label for="fin-summary">摘要</label><ElInput id="fin-summary" v-model="finance.summary" :disabled="busy" /></div>
                      <div class="ui-field"><label for="fin-amount">付款金额（元）</label><ElInput id="fin-amount" v-model="finance.pay_amount" type="number" step="0.01" :disabled="busy" /></div>
                      <div class="ui-field"><label for="fin-notes">备注</label><ElInput id="fin-notes" v-model="finance.notes" :disabled="busy" /></div>
                    </div>
                    <div class="actions detail-foot-actions">
                      <ElButton native-type="submit" :disabled="busy">保存财务处理</ElButton>
                      <ElButton type="primary" :disabled="busy" @click="saveFinance(true)">终审</ElButton>
                    </div>
                  </form>

                  <section class="detail-section">
                    <h4>附件</h4>
                    <ul v-if="detail.attachments.length" class="list">
                      <li v-for="attachment in detail.attachments" :key="String(attachment.id)"><button type="button" class="link" @click="downloadAttachment(attachment)">{{ attachment.file_name }}</button></li>
                    </ul>
                    <p v-else class="hint">还没有附件。</p>
                    <div v-if="canWrite && !isLocked(detail.item)" class="actions">
                      <input ref="fileInput" type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" aria-label="选择附件" :disabled="busy" />
                      <ElButton size="small" :disabled="busy" @click="uploadAttachment">上传附件</ElButton>
                    </div>
                  </section>

                  <section class="detail-section">
                    <h4>修改记录</h4>
                    <ol class="list">
                      <li v-for="entry in detail.history" :key="String(entry.id)">{{ formatTime(String(entry.created_at ?? '')) }} · {{ operationNames[String(entry.operation)] ?? entry.operation }}</li>
                    </ol>
                  </section>
                </div>
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
    <p class="hint">共 {{ total }} 条，最多显示最近 100 条。工资报账软件和小程序里办理的发票也会显示在这里。</p>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.invoice-page { display: grid; gap: 0.75rem; max-width: 72rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button, .actions .el-button { margin-left: 0; }
.invoice-form { padding: 0.25rem 0; display: grid; gap: 0.75rem; }
.row-actions { white-space: nowrap; }
.row-actions :deep(.el-button + .el-button) { margin-left: 0.25rem; }
.row-expanded > td { background: #eff6ff; font-weight: 500; }
.detail-row > td { background: #f8fafc; padding: 0.85rem 1rem; }
.detail-card { max-width: 56rem; margin: 0 auto; background: #fff; border: 1px solid var(--ui-border, #dbeafe); border-radius: 8px; padding: 1rem 1.25rem; box-shadow: 0 2px 10px rgba(15, 23, 42, .06); display: grid; gap: 0.9rem; }
.detail-card-head { display: flex; align-items: center; justify-content: space-between; gap: 1rem; padding-bottom: 0.5rem; border-bottom: 1px solid var(--ui-border, #e5e7eb); }
.detail-card-head h3 { margin: 0; font-size: 0.98rem; }
.detail-foot-actions { justify-content: center; padding-top: 0.25rem; }
.detail-section { display: grid; gap: 0.5rem; padding-top: 0.75rem; border-top: 1px solid var(--ui-border, #e5e7eb); }
.detail-section:first-of-type { padding-top: 0; border-top: 0; }
.detail-section h4 { margin: 0; font-size: 0.92rem; color: var(--ui-text, #111827); }
.detail-banner { margin: 0; padding: 0.55rem 0.75rem; border-radius: 6px; font-size: 0.875rem; line-height: 1.45; }
.banner-locked { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
.banner-synced { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: 0.5rem 1rem; }
.grid .wide { grid-column: 1 / -1; }
.actions { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.payee { position: relative; }
.suggestions { list-style: none; margin: 0.25rem 0 0; padding: 0; border: 1px solid var(--ui-border, #d0d7de); border-radius: 4px; max-height: 12rem; overflow: auto; }
.suggestions button, .link { background: none; border: 0; padding: 0.3rem 0.5rem; text-align: left; cursor: pointer; width: 100%; color: inherit; }
.link { width: auto; padding: 0; color: var(--ui-primary, #2563eb); text-decoration: underline; }
.values { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 0.25rem 1rem; margin: 0; }
.values div { display: flex; gap: 0.5rem; }
.values dt { color: var(--ui-text-muted, #5b6573); min-width: 6.5rem; }
.values dd { margin: 0; }
.list { margin: 0; padding-left: 1.25rem; }
.ui-input { width: 100%; box-sizing: border-box; padding: 0.35rem 0.5rem; border: 1px solid var(--ui-border, #d0d7de); border-radius: 4px; font: inherit; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }

/* Centered invoice registration modal */
.inv-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1850;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.inv-modal {
  width: min(560px, 96vw);
  max-height: 90vh;
  background: var(--ui-surface, #fff);
  border-radius: 10px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.inv-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.9rem 1.25rem;
  border-bottom: 1px solid var(--ui-border, #e5e7eb);
}
.inv-modal-head h3 { margin: 0; font-size: 1.05rem; font-weight: 600; }
.inv-modal-title-row { display: flex; align-items: baseline; gap: 0.85rem; }
.batch-switch-link {
  border: 0;
  background: transparent;
  color: #2563eb;
  cursor: pointer;
  padding: 0;
  font: inherit;
  font-size: 0.9rem;
}
.batch-switch-link:hover { text-decoration: underline; }
.inv-modal-close {
  border: 0;
  background: transparent;
  font-size: 1.4rem;
  line-height: 1;
  cursor: pointer;
  color: var(--ui-text-muted, #64748b);
  padding: 0.1rem 0.35rem;
}
.inv-modal-body {
  padding: 1rem 1.25rem;
  overflow: auto;
  display: grid;
  gap: 0.75rem;
}
.inv-modal-foot {
  display: flex;
  justify-content: flex-end;
  gap: 0.5rem;
  padding: 0.75rem 1.25rem;
  border-top: 1px solid var(--ui-border, #e5e7eb);
  background: var(--ui-bg-subtle, #f8fafc);
}
.inv-modal-foot :deep(.el-button) { margin-left: 0; }
.inv-row {
  display: grid;
  grid-template-columns: 6.5rem minmax(0, 1fr);
  align-items: center;
  gap: 0.75rem;
}
.inv-row-top { align-items: start; }
.inv-row-top .inv-label { padding-top: 0.4rem; }
.inv-label { text-align: right; font-size: 0.9rem; color: var(--ui-text, #334155); }
.inv-control { min-width: 0; }
.seg-group {
  display: inline-flex;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 6px;
  overflow: hidden;
}
.seg-btn {
  border: 0;
  background: #fff;
  padding: 0.4rem 1.1rem;
  font: inherit;
  font-size: 0.9rem;
  cursor: pointer;
  color: var(--ui-text, #334155);
}
.seg-btn + .seg-btn { border-left: 1px solid var(--ui-border-strong, #cbd5e1); }
.seg-btn.active { background: #3b82f6; color: #fff; font-weight: 500; }
.inv-textarea {
  width: 100%;
  box-sizing: border-box;
  padding: 0.45rem 0.65rem;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 4px;
  font: inherit;
  resize: vertical;
  min-height: 3.4rem;
}
.combo-box { position: relative; }
.combo-list {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 2px);
  z-index: 30;
  list-style: none;
  margin: 0;
  padding: 0.25rem 0;
  background: #fff;
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: 6px;
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
  max-height: 14rem;
  overflow: auto;
}
.combo-list button {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.1rem;
  width: 100%;
  border: 0;
  background: transparent;
  padding: 0.42rem 0.7rem;
  text-align: left;
  font: inherit;
  font-size: 0.88rem;
  cursor: pointer;
  color: var(--ui-text, #1e293b);
}
.combo-list button:hover, .combo-list button.selected { background: #eff6ff; color: #1d4ed8; }
.combo-sub { font-size: 0.78rem; color: var(--ui-text-muted, #64748b); }
.combo-empty { padding: 0.5rem 0.75rem; font-size: 0.85rem; color: var(--ui-text-muted, #64748b); }
</style>
