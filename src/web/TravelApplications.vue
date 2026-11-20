<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import QrCodeBox from './QrCodeBox.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import AttachmentPanel from './AttachmentPanel.vue'
import GenericTable, { type Column } from './GenericTable.vue'
import TravelForm, { type TravelPayload } from './TravelForm.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_admin') || props.roles.includes('school_finance')))
const isAdmin = computed(() => !props.readOnly && props.roles.includes('school_admin'))
const attachmentsOf = ref<Record<string, unknown> | null>(null)
const columns: Column[] = [
  { key: 'applicationNo', label: '登记编号' }, { key: 'applicantName', label: '出差人' }, { key: 'department', label: '部门' },
  { key: 'dates', label: '出差日期' }, { key: 'totalDays', label: '天数' }, { key: 'totalAmount', label: '金额（元）' }, { key: 'sourceChannel', label: '来源', format: v => v === 'qr' ? '扫码登记' : '网页登记' },
]
const applications = ref<Record<string, unknown>[]>([])
const filter = reactive({ month: '', keyword: '' })
const editing = ref<{ uid?: string; initial?: Partial<TravelPayload> } | null>(null)
const settings = ref<Record<string, string>>({})
const qrSlug = ref('')
const settingsForm = reactive({ defaultTransport: '', defaultAllowanceStandard: '', approverName: '', handlerName: '' })
const showSettings = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const rows = computed(() => applications.value.map(item => ({ ...item, dates: item.startDate ? (item.startDate === item.endDate ? item.startDate : item.startDate + ' 至 ' + item.endDate) : '—' })))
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
}

async function loadSettings() {
  const data = await schoolRequest(props.schoolUid, 'travel/settings')
  if (!isRecord(data) || !isRecord(data.settings) || typeof data.qrSlug !== 'string') throw new Error('Unexpected settings response')
  settings.value = data.settings as Record<string, string>
  qrSlug.value = data.qrSlug
  Object.assign(settingsForm, { defaultTransport: settings.value.defaultTransport ?? '', defaultAllowanceStandard: settings.value.defaultAllowanceStandard ?? '',
    approverName: settings.value.approverName ?? '', handlerName: settings.value.handlerName ?? '' })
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
        <div class="ui-field"><label for="travel-month">出差月份</label><input id="travel-month" v-model="filter.month" type="month" :disabled="busy"></div>
        <div class="ui-field"><label for="travel-keyword">关键字</label><ElInput id="travel-keyword" v-model="filter.keyword" clearable :disabled="busy" placeholder="编号、姓名、地点、事由" /></div>
        <ElButton native-type="submit" :disabled="busy">查询</ElButton>
        <ElButton v-if="canWrite" type="primary" :disabled="busy" @click="edit()">新增登记</ElButton>
      </form>
      <GenericTable :columns="columns" :rows="rows" :empty="filter.month || filter.keyword.trim() ? '没有符合条件的差旅登记，可以换个月份或清空关键字。' : '还没有差旅登记。点“新增登记”开始；教师也可以扫学校的二维码自己登记。'">
        <template #actions="{ index }">
          <template v-if="canWrite">
            <ElButton size="small" :disabled="busy" :aria-label="'编辑 ' + applications[index].applicationNo" @click="edit(applications[index])">编辑</ElButton>
            <ElButton size="small" :disabled="busy" :aria-label="'删除 ' + applications[index].applicationNo" @click="remove(applications[index])">删除</ElButton>
          </template>
          <ElButton size="small" :disabled="busy" :aria-label="'附件 ' + applications[index].applicationNo" @click="attachmentsOf = applications[index]">附件</ElButton>
        </template>
      </GenericTable>
      <SidePanel v-if="attachmentsOf" :title="String(attachmentsOf.applicationNo) + ' 的附件'" @close="attachmentsOf = null">
        <AttachmentPanel :key="String(attachmentsOf.uid)" :school-uid="schoolUid"
          :base-path="'travel/applications/' + encodeURIComponent(String(attachmentsOf.uid)) + '/attachments'"
          :title="'车票、会议通知等'" :can-write="canWrite" @close="attachmentsOf = null" @expired="emit('expired')" />
      </SidePanel>
      <p class="hint">打印由工资报账软件完成；网页只做登记和查看。</p>

      <section v-if="isAdmin" class="ui-panel settings" aria-labelledby="travel-settings-title">
        <div class="ui-panel-head"><h3 id="travel-settings-title">本校差旅设置</h3></div>
        <ElButton @click="showSettings = !showSettings">{{ showSettings ? '收起' : '展开' }}</ElButton>
        <template v-if="showSettings">
          <div class="ui-field"><label for="ts-transport">默认交通工具</label><ElInput id="ts-transport" v-model="settingsForm.defaultTransport" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-standard">默认补助标准（元/天）</label><ElInput id="ts-standard" v-model="settingsForm.defaultAllowanceStandard" type="number" min="0" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-approver">审批人</label><ElInput id="ts-approver" v-model="settingsForm.approverName" :disabled="busy" /></div>
          <div class="ui-field"><label for="ts-handler">经办人</label><ElInput id="ts-handler" v-model="settingsForm.handlerName" :disabled="busy" /></div>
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
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.travel-page { display: grid; gap: 0.75rem; max-width: 64rem; }
.travel-list { display: grid; gap: 0.75rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.filter-bar input[type='month'] { min-height: 40px; padding: 0.4rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.settings .el-button { margin-left: 0; }
.qr-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.settings, .edit-panel { padding: 1rem; display: grid; gap: 0.75rem; max-width: 50rem; }
.settings h3, .edit-panel h3 { margin: 0; font-size: 0.95rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
</style>
