<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import SidePanel from './SidePanel.vue'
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
const isFinance = computed(() => !props.readOnly && (props.roles.includes('school_finance') || props.roles.includes('school_admin')))
// When an account also holds finance/admin, the backend bridge maps it to finance/admin (not registrar), so registration-save is only offered to pure registrar accounts.
const isRegistrar = computed(() => !props.readOnly && props.roles.includes('school_hr') && !(props.roles.includes('school_finance') || props.roles.includes('school_admin')))

const columns: { key: string; label: string; format?: (value: unknown) => string }[] = [
  { key: 'invoice_no', label: '发票号码' }, { key: 'payee_name', label: '收款人' }, { key: 'summary', label: '摘要' },
  { key: 'pay_amount', label: '付款金额（元）' }, { key: 'state', label: '状态' }, { key: 'created_at', label: '登记时间', format: value => formatTime(typeof value === 'string' ? value : null) },
]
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
  const status = typeof item.registration.status === 'string' ? item.registration.status : ''
  const suffix = item.stage === 'submitted' && status && status !== 'pending'
    ? '（' + (statusNames[status] ?? status) + '）'
    : isDesktopSynced(item) ? '（已入账）' : ''
  return { ...current(item), state: (stageNames[item.stage] ?? item.stage) + suffix }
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

// ---- Registration form (new, or a registrar correcting its own registration before finance starts) ----
interface Subject { name: string; default_summary: string | null }
const subjects = ref<Subject[]>([])
const payees = ref<{ payee_name: string; payee_bank: string; payee_account: string }[]>([])
const editing = ref<{ mode: 'new' | 'registration'; item: Item | null } | null>(null)
const blank = () => ({ payee_type: 'vendor', payee_name: '', payee_bank: '', payee_account: '', reimburser_name: '', pay_amount: '' as string | number,
  issue_date: '', account_subject: '', summary: '', notes: '', invoice_no: '', seller_name: '', total_amount: '' as string | number })
const form = reactive(blank())
async function loadSubjects() {
  if (subjects.value.length) return
  const value = await call('subjects')
  if (isRecord(value) && Array.isArray(value.items)) subjects.value = value.items as Subject[]
}
function startNew() {
  void run(async () => { await loadSubjects(); Object.assign(form, blank()); editing.value = { mode: 'new', item: null } })
}
function startRegistrationEdit(item: Item) {
  void run(async () => {
    await loadSubjects()
    const value = item.registration
    const rawDate = String(value.issue_date ?? '').trim()
    const formattedDate = /^\d{8}$/.test(rawDate) ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : rawDate
    Object.assign(form, blank(), Object.fromEntries(Object.keys(blank()).map(key => [key, key === 'issue_date' ? formattedDate : (value[key] ?? '')])))
    editing.value = { mode: 'registration', item }
  })
}
function pickSubject() {
  const subject = subjects.value.find(item => item.name === form.account_subject)
  if (subject?.default_summary && !form.summary.trim()) form.summary = subject.default_summary
}
let payeeTimer: ReturnType<typeof setTimeout> | undefined
function searchPayees() {
  clearTimeout(payeeTimer)
  const q = form.payee_name.trim()
  if (q.length < 2) { payees.value = []; return }
  payeeTimer = setTimeout(() => { void call('payees?q=' + encodeURIComponent(q)).then(value => { payees.value = isRecord(value) && Array.isArray(value.items) ? value.items as typeof payees.value : [] }).catch(() => { payees.value = [] }) }, 300)
}
function usePayee(payee: { payee_name: string; payee_bank: string; payee_account: string }) {
  Object.assign(form, { payee_name: payee.payee_name, payee_bank: payee.payee_bank, payee_account: payee.payee_account })
  payees.value = []
}
function registrationValues() {
  const amount = (value: string | number) => value === '' ? null : Number(value)
  const text = (value: string) => value.trim() || null
  return {
    payee_type: form.payee_type, payee_name: form.payee_name.trim(), payee_bank: text(form.payee_bank), payee_account: text(form.payee_account),
    reimburser_name: form.payee_type === 'advance' ? form.reimburser_name.trim() || null : null, pay_amount: amount(form.pay_amount),
    issue_date: form.issue_date.replaceAll('-', ''), account_subject: form.account_subject, summary: form.summary.trim(), notes: text(form.notes),
    invoice_no: text(form.invoice_no), seller_name: text(form.seller_name), total_amount: amount(form.total_amount),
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
  Object.assign(finance, { account_subject: String(values.account_subject ?? ''), summary: String(values.summary ?? ''), pay_amount: values.pay_amount === null || values.pay_amount === undefined ? '' : Number(values.pay_amount), notes: String(values.notes ?? '') })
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
    ['pay_amount', '付款金额（元）'], ['issue_date', '开票日期'], ['account_subject', '记账科目'], ['summary', '摘要'], ['notes', '备注'], ['invoice_no', '发票号码'],
    ['seller_name', '销售方'], ['total_amount', '价税合计（元）']]
  return labels.map(([key, label]) => [label, key === 'payee_type' ? (values[key] === 'advance' ? '个人垫付' : '直接支付') : values[key] === null || values[key] === undefined || values[key] === '' ? '—' : String(values[key])])
})

onMounted(() => { void run(load) })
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
    </form>

    <SidePanel v-if="editing" :title="editing.mode === 'new' ? '新增发票登记' : '更正登记'" wide @close="editing = null">
    <form id="invoice-form" class="invoice-form" @submit.prevent="saveRegistration">
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <div class="grid">
        <div class="ui-field"><label for="inv-type">付款方式</label>
          <select id="inv-type" v-model="form.payee_type" :disabled="busy"><option value="vendor">直接支付给收款单位</option><option value="advance">个人垫付</option></select></div>
        <div class="ui-field payee"><label for="inv-payee">收款人（必填）</label><ElInput id="inv-payee" v-model="form.payee_name" :disabled="busy" @input="searchPayees" />
          <ul v-if="payees.length" class="suggestions" role="listbox" aria-label="本校已有收款账户">
            <li v-for="payee in payees" :key="payee.payee_account"><button type="button" @click="usePayee(payee)">{{ payee.payee_name }} · {{ payee.payee_bank }} · {{ payee.payee_account }}</button></li>
          </ul></div>
        <div class="ui-field"><label for="inv-bank">开户行</label><ElInput id="inv-bank" v-model="form.payee_bank" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-account">收款账号</label><ElInput id="inv-account" v-model="form.payee_account" :disabled="busy" /></div>
        <div v-if="form.payee_type === 'advance'" class="ui-field"><label for="inv-reimburser">垫付人（须与收款人一致）</label><ElInput id="inv-reimburser" v-model="form.reimburser_name" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-amount">付款金额（元，必填）</label><ElInput id="inv-amount" v-model="form.pay_amount" type="number" min="0.01" step="0.01" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-date">开票日期（必填）</label><ElInput id="inv-date" v-model="form.issue_date" type="date" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-subject">记账科目（必填；可从工资报账软件同步的科目里选，也可直接填写）</label>
          <input id="inv-subject" v-model="form.account_subject" class="ui-input" list="invoice-subjects" :disabled="busy" @change="pickSubject" /></div>
        <div class="ui-field"><label for="inv-summary">摘要（必填）</label><ElInput id="inv-summary" v-model="form.summary" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-no">发票号码</label><ElInput id="inv-no" v-model="form.invoice_no" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-seller">销售方</label><ElInput id="inv-seller" v-model="form.seller_name" :disabled="busy" /></div>
        <div class="ui-field"><label for="inv-total">价税合计（元）</label><ElInput id="inv-total" v-model="form.total_amount" type="number" min="0" step="0.01" :disabled="busy" /></div>
        <div class="ui-field wide"><label for="inv-notes">备注</label><ElInput id="inv-notes" v-model="form.notes" :disabled="busy" /></div>
      </div>
    </form>
    <template #footer><ElButton type="primary" native-type="submit" form="invoice-form" :disabled="busy">保存</ElButton><ElButton :disabled="busy" @click="editing = null">取消</ElButton></template>
    </SidePanel>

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
                        <input id="fin-subject" v-model="finance.account_subject" class="ui-input" list="invoice-subjects" :disabled="busy" /></div>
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
</style>
