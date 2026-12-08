<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import QrCodeBox from './QrCodeBox.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import AttachmentPanel from './AttachmentPanel.vue'
import TravelForm, { type TravelPayload } from './TravelForm.vue'
import TravelPrintToolbar from './TravelPrintToolbar.vue'
import type { TravelPrintApplication, TravelPrintTripLine } from './travel-school-forms'
import { TRAVEL_REIMBURSEMENT_SUBJECTS, splitTravelPayee } from '../shared/reimbursement'
import ReimburseReportModal from './reimbursement/ReimburseReportModal.vue'
import {
  formatCurrency,
  localTodayText,
  reimburseRequest,
  type ReimbursePackage,
} from './reimbursement/reimburse-api'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

const isCashier = computed(() => props.roles.includes('school_cashier') || props.roles.includes('school_travel'))
const isLedger = computed(() => props.roles.includes('school_ledger') || props.roles.includes('school_travel'))
const isPureLedger = computed(() => isLedger.value && !isCashier.value)
const canWrite = computed(() => !props.readOnly && (isCashier.value || isLedger.value))
const canCashierManage = computed(() => !props.readOnly && isCashier.value)
const canExecuteReimburse = computed(() => !props.readOnly && isLedger.value)
const canManageSettings = computed(() => canCashierManage.value)
const attachmentsOf = ref<Record<string, unknown> | null>(null)
const applications = ref<Record<string, unknown>[]>([])
const selectedUids = ref<string[]>([])
const printToolbarRef = ref<InstanceType<typeof TravelPrintToolbar> | null>(null)
const filter = reactive({
  status: (isPureLedger.value ? 'checked' : 'unreimbursed') as 'unreimbursed' | 'registered' | 'checked' | 'reimbursed' | 'all',
  month: '',
  keyword: '',
})
const editing = ref<{ uid?: string; initial?: Partial<TravelPayload> } | null>(null)
const settings = ref<Record<string, string>>({})
const qrSlug = ref('')
const settingsForm = reactive({ defaultTransport: '', defaultAllowanceStandard: '', approverName: '', handlerName: '', reimbursementSubject: '' })
const showSettings = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

// ---- Travel Batch Reimbursement & Missing Bank Card Inline Completion ----
const travelBatchPrep = reactive({
  open: false,
  date: localTodayText(),
  subjectSelections: {} as Record<string, string>,
})
const missingBankDialog = reactive({
  open: false,
  rows: [] as Array<{ payeeName: string; payeeBank: string; payeeAccount: string; bankAccountUid?: string }>,
})
const reportModalOpen = ref(false)
const activeTravelPackage = ref<ReimbursePackage | null>(null)

function isRowReimbursed(item: Record<string, unknown>): boolean {
  return item.status === 'reimbursed' || Boolean(item.batchNo && String(item.batchNo).trim())
}
function isRowChecked(item: Record<string, unknown>): boolean {
  return !isRowReimbursed(item) && (item.status === 'checked' || item.status === 'approved')
}

const filteredApplications = computed(() => {
  if (filter.status === 'unreimbursed') return applications.value.filter(a => !isRowReimbursed(a))
  if (filter.status === 'registered') return applications.value.filter(a => !isRowReimbursed(a) && !isRowChecked(a))
  if (filter.status === 'checked') return applications.value.filter(a => isRowChecked(a))
  if (filter.status === 'reimbursed') return applications.value.filter(a => isRowReimbursed(a))
  return applications.value
})

const rows = computed<Record<string, unknown>[]>(() =>
  filteredApplications.value.map(item => ({
    ...item,
    dates: item.startDate ? (item.startDate === item.endDate ? item.startDate : item.startDate + ' 至 ' + item.endDate) : '—',
  })),
)
const allSelected = computed(
  () => filteredApplications.value.length > 0 && filteredApplications.value.every(item => selectedUids.value.includes(String(item.uid))),
)
const unreimbursedSelectedRows = computed(() =>
  filteredApplications.value.filter(item => selectedUids.value.includes(String(item.uid)) && !isRowReimbursed(item)),
)
const uncheckedSelectedRows = computed(() =>
  unreimbursedSelectedRows.value.filter(item => !isRowChecked(item)),
)
const registerLink = computed(() => qrSlug.value ? window.location.origin + '/travel/register?s=' + qrSlug.value : '')

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally {
    busy.value = false
  }
}

async function load() {
  const query = new URLSearchParams()
  if (filter.month) query.set('month', filter.month)
  if (filter.keyword.trim()) query.set('keyword', filter.keyword.trim())
  const data = await schoolRequest(props.schoolUid, 'travel/applications' + (query.toString() ? '?' + query.toString() : ''))
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected applications response')
  applications.value = data
  const visible = new Set(data.map(item => String(item.uid)))
  selectedUids.value = selectedUids.value.filter(uid => visible.has(uid))
}

function toggleAll(checked: boolean) {
  selectedUids.value = checked ? filteredApplications.value.map(item => String(item.uid)) : []
}

function toggleOne(uid: string, checked: boolean) {
  if (checked) {
    if (!selectedUids.value.includes(uid)) selectedUids.value = [...selectedUids.value, uid]
  } else {
    selectedUids.value = selectedUids.value.filter(item => item !== uid)
  }
}

function toPrintApplication(detail: Record<string, unknown>): TravelPrintApplication {
  const lines = Array.isArray(detail.lines) ? (detail.lines as TravelPrintTripLine[]) : []
  return {
    uid: String(detail.uid ?? ''),
    application_no: String(detail.applicationNo ?? ''),
    school_id: props.schoolUid,
    school_name: settings.value.unitName || String(detail.unitName ?? ''),
    unit_name: String(detail.unitName ?? settings.value.unitName ?? ''),
    applicant_name: String(detail.applicantName ?? ''),
    department: String(detail.department ?? ''),
    transport: String(detail.transport ?? ''),
    traveler_count: Number(detail.travelerCount ?? 1),
    status: String(detail.status ?? 'registered'),
    total_days: Number(detail.totalDays ?? 0),
    total_amount: Number(detail.totalAmount ?? 0),
    remark: String(detail.remark ?? ''),
    created_at: String(detail.createdAt ?? ''),
    lines,
  }
}

async function fetchPrintApplication(uid: string): Promise<TravelPrintApplication> {
  const detail = await schoolRequest(props.schoolUid, 'travel/applications/' + encodeURIComponent(uid))
  if (!isRecord(detail) || !Array.isArray(detail.lines)) throw new Error('读取差旅登记详情失败')
  return toPrintApplication(detail)
}

async function loadSelectedForPrint(): Promise<TravelPrintApplication[]> {
  return Promise.all(selectedUids.value.map(uid => fetchPrintApplication(uid)))
}

async function printOneRow(item: Record<string, unknown>) {
  void run(async () => {
    const app = await fetchPrintApplication(String(item.uid))
    await printToolbarRef.value?.printSingle(app)
  })
}

async function savePrintServerSettings(patch: Record<string, string>) {
  await schoolRequest(props.schoolUid, 'travel/settings', { method: 'PUT', body: patch })
  await loadSettings()
}

async function loadSettings() {
  const data = await schoolRequest(props.schoolUid, 'travel/settings')
  if (!isRecord(data) || !isRecord(data.settings) || typeof data.qrSlug !== 'string') throw new Error('Unexpected settings response')
  settings.value = data.settings as Record<string, string>
  qrSlug.value = data.qrSlug
  Object.assign(settingsForm, {
    defaultTransport: settings.value.defaultTransport ?? '',
    defaultAllowanceStandard: settings.value.defaultAllowanceStandard ?? '',
    approverName: settings.value.approverName ?? '',
    handlerName: settings.value.handlerName ?? '',
    reimbursementSubject: settings.value.reimbursementSubject ?? '',
  })
}

function edit(item?: Record<string, unknown>) {
  if (!item) { editing.value = { initial: {} }; return }
  void run(async () => {
    const detail = await schoolRequest(props.schoolUid, 'travel/applications/' + encodeURIComponent(String(item.uid)))
    if (!isRecord(detail) || !Array.isArray(detail.lines)) throw new Error('Unexpected detail response')
    editing.value = { uid: String(item.uid), initial: { applicant_name: String(detail.applicantName), department: String(detail.department ?? ''), transport: String(detail.transport ?? ''),
      traveler_count: Number(detail.travelerCount), remark: String(detail.remark ?? ''), lines: detail.lines as Record<string, string | number>[] } }
  })
}

function save(payload: TravelPayload) {
  const target = editing.value
  if (!target) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'travel/applications' + (target.uid ? '/' + encodeURIComponent(target.uid) : ''), { method: target.uid ? 'PUT' : 'POST', body: payload })
    notice.value = target.uid ? '差旅登记已更新。' : '差旅登记已保存。'
    editing.value = null
    await load()
  })
}

async function remove(item: Record<string, unknown>) {
  if (!await confirmAction({ title: '删除差旅登记 ' + item.applicationNo + '？', message: '删除后不再显示，也不会再出现在工资报账软件里。', confirm: '删除登记', danger: true })) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'travel/applications/' + encodeURIComponent(String(item.uid)), { method: 'DELETE' })
    notice.value = '已删除 ' + item.applicationNo + '。'
    await load()
  })
}

function saveSettings() {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'travel/settings', { method: 'PUT', body: { ...settingsForm } })
    notice.value = '差旅设置已保存。'
    await loadSettings()
  })
}

async function copyRegisterLink() {
  if (!registerLink.value) return
  try {
    await navigator.clipboard.writeText(registerLink.value)
    notice.value = '已复制差旅扫码登记链接。'
  } catch {
    notice.value = '请选中链接框中的地址复制。'
  }
}

async function resetQr() {
  if (!await confirmAction({ title: '重置扫码登记二维码？', message: '重置后，已经印出去或发出去的旧二维码立即失效，需要换用新二维码。', confirm: '重置二维码', danger: true })) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'travel/qr/reset', { method: 'POST', body: {} })
    if (!isRecord(data) || typeof data.qrSlug !== 'string') throw new Error('Unexpected reset response')
    qrSlug.value = data.qrSlug
    notice.value = '二维码链接已重置。'
  })
}

function setTravelPreliminaryCheck(uids: string[], checked: boolean) {
  if (!uids.length) return
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'travel/applications/preliminary-check', {
      method: 'POST',
      body: { uids, checked },
    })
    const count = isRecord(res) && typeof res.updatedCount === 'number' ? res.updatedCount : uids.length
    notice.value = checked ? `已完成 ${count} 条差旅登记的现金初审。` : `已撤回 ${count} 条差旅登记的初审状态。`
    await load()
  })
}

function openTravelReimbursePrep() {
  if (!unreimbursedSelectedRows.value.length) {
    error.value = '请先勾选至少一条未报账的差旅登记。'
    return
  }
  if (isPureLedger.value && unreimbursedSelectedRows.value.some(r => !isRowChecked(r))) {
    error.value = '所选差旅登记中包含尚未经现金岗「初审通过」的记录，请先由现金岗完成初审后再执行报账。'
    return
  }
  const defaultSubj = (settings.value.reimbursementSubject || '').trim() === '培训费' ? '培训费' : '差旅费'
  const selections: Record<string, string> = {}
  for (const row of unreimbursedSelectedRows.value) {
    selections[String(row.uid)] = travelBatchPrep.subjectSelections[String(row.uid)] || defaultSubj
  }
  travelBatchPrep.date = localTodayText()
  travelBatchPrep.subjectSelections = selections
  travelBatchPrep.open = true
  error.value = ''
}

function generateTravelReimbursePreview() {
  const uids = unreimbursedSelectedRows.value.map(r => String(r.uid))
  if (!uids.length) return
  void run(async () => {
    const pkg = (await reimburseRequest(props.schoolUid, 'batches/travel/preview', {
      method: 'POST',
      body: {
        applicationUids: uids,
        date: travelBatchPrep.date,
        subjectSelections: travelBatchPrep.subjectSelections,
      },
    })) as ReimbursePackage

    if (pkg.missingBanks && pkg.missingBanks.length > 0) {
      missingBankDialog.rows = pkg.missingBanks.map(b => ({
        payeeName: b.payeeName,
        payeeBank: b.payeeBank || '',
        payeeAccount: b.payeeAccount || '',
        bankAccountUid: b.bankAccountUid,
      }))
      missingBankDialog.open = true
      return
    }

    activeTravelPackage.value = pkg
    travelBatchPrep.open = false
    reportModalOpen.value = true
  })
}

function saveMissingBanksAndRetry() {
  for (const r of missingBankDialog.rows) {
    if (!r.payeeBank.trim() || !r.payeeAccount.trim()) {
      error.value = `请完整填写「${r.payeeName}」的开户行和银行账号。`
      return
    }
  }
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'bank-accounts/quick-fill', {
      method: 'POST',
      body: { rows: missingBankDialog.rows },
    })
    missingBankDialog.open = false
    const uids = unreimbursedSelectedRows.value.map(r => String(r.uid))
    const pkg = (await reimburseRequest(props.schoolUid, 'batches/travel/preview', {
      method: 'POST',
      body: {
        applicationUids: uids,
        date: travelBatchPrep.date,
        subjectSelections: travelBatchPrep.subjectSelections,
      },
    })) as ReimbursePackage
    activeTravelPackage.value = pkg
    travelBatchPrep.open = false
    reportModalOpen.value = true
  })
}

function confirmTravelBatchInDb() {
  const pkg = activeTravelPackage.value
  if (!pkg) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, 'batches/travel/confirm', {
      method: 'POST',
      body: {
        applicationUids: pkg.detailRows.map(r => r.sourceUid),
        date: pkg.date,
        batchNo: pkg.batchNo,
        expectedFingerprint: pkg.reportFingerprint,
        subjectSelections: travelBatchPrep.subjectSelections,
      },
    })
    reportModalOpen.value = false
    activeTravelPackage.value = null
    selectedUids.value = []
    notice.value = `差旅报账批次 ${pkg.batchNo} 已生成并入库！可在「已报发票」重打报表、下载导入表或撤销批次。`
    await load()
  })
}

onMounted(() => { void run(async () => { await load(); await loadSettings() }) })
</script>

<template>
  <section class="travel-page" aria-labelledby="travel-title">
    <h2 id="travel-title" class="page-subtitle">差旅登记</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error && !editing" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="travel-list">
      <form class="filter-bar" @submit.prevent="run(load)">
        <div class="ui-field">
          <label for="travel-status">报账状态</label>
          <select id="travel-status" v-model="filter.status" class="status-select">
            <option value="unreimbursed">未报账（全部）</option>
            <option value="registered">待初审</option>
            <option value="checked">已初审（待报账）</option>
            <option value="reimbursed">已报账</option>
            <option value="all">全部</option>
          </select>
        </div>
        <div class="ui-field"><label for="travel-month">出差月份</label><input id="travel-month" v-model="filter.month" type="month" :disabled="busy"></div>
        <div class="ui-field"><label for="travel-keyword">关键字</label><ElInput id="travel-keyword" v-model="filter.keyword" clearable :disabled="busy" placeholder="编号、姓名、地点、事由" /></div>
        <ElButton native-type="submit" :disabled="busy">查询</ElButton>
        <ElButton
          v-if="canCashierManage && uncheckedSelectedRows.length > 0"
          type="success"
          plain
          :disabled="busy"
          @click="setTravelPreliminaryCheck(uncheckedSelectedRows.map(r => String(r.uid)), true)"
        >初审通过（{{ uncheckedSelectedRows.length }}）</ElButton>
        <ElButton
          v-if="canExecuteReimburse"
          type="primary"
          :disabled="!unreimbursedSelectedRows.length || busy"
          @click="openTravelReimbursePrep"
        >生成报账表{{ unreimbursedSelectedRows.length ? `（${unreimbursedSelectedRows.length}）` : '' }}</ElButton>
      </form>
      <TravelPrintToolbar
        ref="printToolbarRef"
        :school-uid="schoolUid"
        :school-settings="settings"
        :selected-count="selectedUids.length"
        :can-write="canWrite"
        :load-selected="loadSelectedForPrint"
        :save-server-settings="savePrintServerSettings"
        @notice="msg => { notice = msg }"
        @error="msg => { error = msg }"
      />

      <div class="ui-table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col" class="select-col">
                <input
                  type="checkbox"
                  aria-label="全选"
                  :checked="allSelected"
                  :disabled="!applications.length"
                  @change="toggleAll(($event.target as HTMLInputElement).checked)"
                >
              </th>
              <th scope="col">登记编号</th>
              <th scope="col">出差人</th>
              <th scope="col">部门</th>
              <th scope="col">出差日期</th>
              <th scope="col">天数</th>
              <th scope="col">金额（元）</th>
              <th scope="col">报账状态</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!rows.length">
              <td colspan="9">{{ filter.month || filter.keyword.trim() ? '没有符合条件的差旅登记，可以换个月份或清空关键字。' : filter.status === 'unreimbursed' ? '当前没有待报账的差旅登记（可切到“已报账”查看历史，或让教师扫学校二维码提交新登记）。' : '还没有差旅登记。请让教师扫学校的二维码自行登记。' }}</td>
            </tr>
            <tr v-for="(row, index) in rows" :key="String(filteredApplications[index].uid)">
              <td class="select-col">
                <input
                  type="checkbox"
                  :aria-label="'勾选 ' + String(filteredApplications[index].applicationNo)"
                  :checked="selectedUids.includes(String(filteredApplications[index].uid))"
                  @change="toggleOne(String(filteredApplications[index].uid), ($event.target as HTMLInputElement).checked)"
                >
              </td>
              <td>{{ row.applicationNo || '—' }}</td>
              <td>{{ row.applicantName || '—' }}</td>
              <td>{{ row.department || '—' }}</td>
              <td>{{ row.dates || '—' }}</td>
              <td>{{ row.totalDays ?? '—' }}</td>
              <td>{{ row.totalAmount ?? '—' }}</td>
              <td>
                <span v-if="isRowReimbursed(row)" class="status-pill done">已报账 {{ row.batchNo ? `(${row.batchNo})` : '' }}</span>
                <span v-else-if="isRowChecked(row)" class="status-pill checked">已初审</span>
                <span v-else class="status-pill pending">待初审</span>
              </td>
              <td class="row-actions">
                <ElButton size="small" :disabled="busy" :aria-label="'打印 ' + filteredApplications[index].applicationNo" @click="printOneRow(filteredApplications[index])">打印</ElButton>
                <template v-if="!isRowReimbursed(row)">
                  <ElButton
                    v-if="canCashierManage && !isRowChecked(row)"
                    size="small"
                    type="success"
                    plain
                    :disabled="busy"
                    @click="setTravelPreliminaryCheck([String(filteredApplications[index].uid)], true)"
                  >初审通过</ElButton>
                  <ElButton
                    v-else-if="canCashierManage && isRowChecked(row)"
                    size="small"
                    :disabled="busy"
                    @click="setTravelPreliminaryCheck([String(filteredApplications[index].uid)], false)"
                  >撤回初审</ElButton>
                  <ElButton v-if="canWrite" size="small" :disabled="busy" :aria-label="'编辑 ' + filteredApplications[index].applicationNo" @click="edit(filteredApplications[index])">编辑</ElButton>
                  <ElButton v-if="canCashierManage" size="small" :disabled="busy" :aria-label="'删除 ' + filteredApplications[index].applicationNo" @click="remove(filteredApplications[index])">删除</ElButton>
                </template>
                <ElButton size="small" :disabled="busy" :aria-label="'附件 ' + filteredApplications[index].applicationNo" @click="attachmentsOf = filteredApplications[index]">附件</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <SidePanel v-if="attachmentsOf" :title="String(attachmentsOf.applicationNo) + ' 的附件'" @close="attachmentsOf = null">
        <AttachmentPanel :key="String(attachmentsOf.uid)" :school-uid="schoolUid"
          :base-path="'travel/applications/' + encodeURIComponent(String(attachmentsOf.uid)) + '/attachments'"
          :title="'车票、会议通知等'" :can-write="canWrite" @close="attachmentsOf = null" @expired="emit('expired')" />
      </SidePanel>
      <p class="hint">差旅登记由教师扫码提交，财务可勾选单条或多条进行套打（同一人自动合并分单），并可通过“编辑四种模板”与“打印设置”微调纸面位置。</p>

      <section v-if="canManageSettings" class="ui-panel settings" aria-labelledby="travel-settings-title">
        <div class="ui-panel-head"><h3 id="travel-settings-title">本校差旅设置</h3></div>
        <ElButton @click="showSettings = !showSettings">{{ showSettings ? '收起' : '展开' }}</ElButton>
        <template v-if="showSettings">
          <div class="ui-field"><label for="ts-transport">默认交通工具</label><ElInput id="ts-transport" v-model="settingsForm.defaultTransport" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-standard">默认补助标准（元/天）</label><ElInput id="ts-standard" v-model="settingsForm.defaultAllowanceStandard" type="number" min="0" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-approver">审批人</label><ElInput id="ts-approver" v-model="settingsForm.approverName" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-handler">经办人</label><ElInput id="ts-handler" v-model="settingsForm.handlerName" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-subject">报销内容（会计科目）</label><ElInput id="ts-subject" v-model="settingsForm.reimbursementSubject" placeholder="如：差旅费" :disabled="busy" /></div>
          <ElButton type="primary" :disabled="busy" @click="saveSettings">保存设置</ElButton>
          <QrCodeBox
            :url="registerLink"
            caption="教师扫码即可填写差旅登记表"
            download-name="差旅扫码登记二维码"
          />
          <div class="ui-field"><label for="ts-link">教师扫码登记链接</label><ElInput id="ts-link" :model-value="registerLink" readonly /></div>
          <div class="qr-actions">
            <ElButton type="primary" :disabled="!registerLink" @click="copyRegisterLink">复制链接</ElButton>
            <ElButton :disabled="busy" @click="resetQr">重置二维码链接</ElButton>
          </div>
        </template>
      </section>
    </div>

    <!-- The form opens beside the list; a save error is shown inside it, next to the work, not at the top of the page. -->
    <SidePanel v-if="editing" :title="editing.uid ? '编辑差旅登记' : '新增差旅登记'" wide @close="editing = null">
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <TravelForm :busy="busy" :initial="editing.initial" :default-transport="settings.defaultTransport" :submit-label="editing.uid ? '保存修改' : '保存登记'" @submit="save" @cancel="editing = null" />
    </SidePanel>

    <!-- Travel Batch Reimbursement Prep Dialog -->
    <div v-if="travelBatchPrep.open" class="tv-modal-backdrop" @click.self="travelBatchPrep.open = false">
      <section class="tv-modal" role="dialog" aria-modal="true" aria-label="生成差旅报账表">
        <header class="tv-modal-head">
          <h3>准备生成差旅报账批次（共 {{ unreimbursedSelectedRows.length }} 笔）</h3>
          <button type="button" class="tv-x" @click="travelBatchPrep.open = false">×</button>
        </header>
        <div class="tv-modal-body">
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <div class="tv-date-row">
            <label>
              <span>报账日期：</span>
              <input v-model="travelBatchPrep.date" type="date" class="status-select">
            </label>
            <span class="hint">多人同行出差时，系统自动以第一位姓名为收款人匹配银行卡号，其余同行人自动记入备注。</span>
          </div>
          <div class="ui-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>登记编号</th>
                  <th>出差人</th>
                  <th>实际收款人</th>
                  <th>记账科目 *</th>
                  <th style="text-align: right">报账金额</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="item in unreimbursedSelectedRows" :key="String(item.uid)">
                  <td>{{ item.applicationNo }}</td>
                  <td>{{ item.applicantName }}</td>
                  <td><b>{{ splitTravelPayee(item.applicantName).payeeName }}</b></td>
                  <td>
                    <select v-model="travelBatchPrep.subjectSelections[String(item.uid)]" class="status-select">
                      <option v-for="subj in TRAVEL_REIMBURSEMENT_SUBJECTS" :key="subj" :value="subj">{{ subj }}</option>
                    </select>
                  </td>
                  <td style="text-align: right">{{ formatCurrency(item.totalAmount) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <footer class="tv-modal-foot">
          <ElButton @click="travelBatchPrep.open = false">取消</ElButton>
          <ElButton type="primary" :loading="busy" @click="generateTravelReimbursePreview">生成报账表预览</ElButton>
        </footer>
      </section>
    </div>

    <!-- Inline Missing Bank Account Completion Dialog -->
    <div v-if="missingBankDialog.open" class="tv-modal-backdrop" @click.self="missingBankDialog.open = false">
      <section class="tv-modal" role="dialog" aria-modal="true" aria-label="补录收款人银行账号">
        <header class="tv-modal-head">
          <h3>补录收款人银行账号（保存后自动存入「银行账号」库并生成报账表）</h3>
          <button type="button" class="tv-x" @click="missingBankDialog.open = false">×</button>
        </header>
        <div class="tv-modal-body">
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <div class="ui-table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width: 140px">收款人姓名</th>
                  <th>开户行 *</th>
                  <th>银行账号 *</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="b in missingBankDialog.rows" :key="b.payeeName">
                  <td><b>{{ b.payeeName }}</b></td>
                  <td><ElInput v-model="b.payeeBank" placeholder="请输入开户银行名称" /></td>
                  <td><ElInput v-model="b.payeeAccount" placeholder="请输入完整银行卡号" /></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
        <footer class="tv-modal-foot">
          <ElButton @click="missingBankDialog.open = false">取消</ElButton>
          <ElButton type="primary" :loading="busy" @click="saveMissingBanksAndRetry">保存账号并生成报账表</ElButton>
        </footer>
      </section>
    </div>

    <ReimburseReportModal
      v-model="reportModalOpen"
      :school-uid="schoolUid"
      :pkg="activeTravelPackage"
      :confirmable="true"
      :confirm-busy="busy"
      :can-write-settings="canExecuteReimburse"
      @confirm="confirmTravelBatchInDb"
      @expired="emit('expired')"
    />
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.travel-page { display: grid; gap: 0.75rem; max-width: 64rem; }
.travel-list { display: grid; gap: 0.75rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.filter-bar input[type='month'], .status-select { height: 36px; min-height: 36px; padding: 0.3rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); background: #fff; }
.status-pill { display: inline-block; font-size: 0.8rem; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }
.status-pill.pending { background: #f1f5f9; color: #475569; }
.status-pill.checked { background: #e0f2fe; color: #0369a1; font-weight: 500; }
.status-pill.done { background: #dcfce7; color: #166534; font-weight: 500; }
.tv-modal-backdrop { position: fixed; inset: 0; z-index: 75; background: rgba(15, 23, 42, 0.45); display: flex; align-items: center; justify-content: center; padding: 1rem; }
.tv-modal { width: min(94vw, 860px); max-height: 88vh; background: #fff; border-radius: 12px; box-shadow: 0 20px 50px rgba(15, 23, 42, 0.25); display: grid; grid-template-rows: auto 1fr auto; overflow: hidden; }
.tv-modal-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 18px; border-bottom: 1px solid #e2e8f0; }
.tv-modal-head h3 { margin: 0; font-size: 1rem; }
.tv-x { border: 0; background: none; font-size: 22px; cursor: pointer; color: #64748b; }
.tv-modal-body { padding: 16px 18px; overflow-y: auto; display: grid; gap: 0.75rem; }
.tv-date-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.75rem; }
.tv-modal-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 18px; border-top: 1px solid #e2e8f0; background: #f8fafc; }
.settings > .el-button { justify-self: start; }
.settings .el-button { margin-left: 0; }
.qr-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.settings, .edit-panel { padding: 1rem; display: grid; gap: 0.75rem; max-width: 50rem; }
.settings h3, .edit-panel h3 { margin: 0; font-size: 0.95rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
.select-col { width: 2.2rem; text-align: center; }
.row-actions { white-space: nowrap; }
.row-actions :deep(.el-button + .el-button) { margin-left: 0.25rem; }
</style>
