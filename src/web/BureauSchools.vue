<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { ApiError, isRecord } from './api'

const props = defineProps<{ backup: boolean }>()
const emit = defineEmits<{ close: []; expired: [] }>()
const heading = ref<HTMLElement>()

interface School {
  school_code: string
  school_name: string
  contact_name: string | null
  contact_phone: string | null
  report_mode: 'api' | 'form'
  status: 'active' | 'disabled' | 'deleted'
  previous_status: 'active' | 'disabled' | null
  deleted_at: string | null
  registered_at: string
  latest_report: { month: string; received_at: string } | null
}
interface BackupStatus {
  running: boolean
  retention_count: number
  interval_hours: number
  file_count: number
  last_backup_at: string | null
  next_backup_due_at: string | null
  files: { name: string; size: number; created_at: string }[]
  attachment_mirrors?: { name: string; file_count: number; total_bytes: number; last_synced_at: string | null }[]
}

const schools = ref<School[]>([])
const view = ref<'live' | 'trash'>('live')
const backup = ref<BackupStatus | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const shownKey = ref<{ code: string; key: string } | null>(null)
const editing = ref<string | null>(null)
const purging = ref<string | null>(null)
const purgeConfirm = ref('')
const create = reactive({ school_code: '', school_name: '', finance_code: '', contact_name: '', contact_phone: '', report_mode: 'api' })
const edit = reactive({ school_name: '', contact_name: '', contact_phone: '', report_mode: 'api' as 'api' | 'form' })

const modeNames = { api: '软件上报', form: '单独填报' }
const statusNames = { active: '启用', disabled: '停用', deleted: '回收站' }
const errors: Record<string, string> = {
  school_admin_denied: '当前岗位无权管理学校。', password_change_required: '请先修改密码。',
  invalid_body: '请核对填写的内容。', not_found: '学校不存在或状态已变化。', code_exists: '学校编码已存在。',
  in_trash: '该学校已在回收站，请先恢复。', name_mismatch: '该编码已对应另一所名称不同的学校。', finance_code_taken: '这个财政编码的学校已经登记过报表编码。',
  report_mode_locked: '该学校已有历史报表，不能切换上报方式。', confirmation_required: '请输入完整的学校编码确认。',
  backup_running: '备份正在执行，请稍后再试。', backup_failed: '备份失败。', origin_not_allowed: '请求来源无效，请刷新页面。',
}
const keyNotice = computed(() => shownKey.value ? '学校 ' + shownKey.value.code + ' 的新上报密钥只显示这一次，请立即转交学校并妥善保存。' : '')

async function request(path: string, method = 'GET', body?: object): Promise<unknown> {
  const response = await fetch('/api/platform/bureau/' + path, {
    method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined,
  })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) throw new ApiError(response.status, isRecord(data) && typeof data.error === 'string' ? data.error : 'request_failed')
  return data
}

function isSchool(value: unknown): value is School {
  return isRecord(value) && typeof value.school_code === 'string' && typeof value.school_name === 'string' &&
    (value.report_mode === 'api' || value.report_mode === 'form') &&
    (value.status === 'active' || value.status === 'disabled' || value.status === 'deleted')
}

function isBackup(value: unknown): value is BackupStatus {
  return isRecord(value) && typeof value.file_count === 'number' && typeof value.running === 'boolean' &&
    typeof value.retention_count === 'number' && typeof value.interval_hours === 'number' && Array.isArray(value.files)
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) emit('expired')
    else error.value = (failure instanceof ApiError ? errors[failure.code] : undefined) ?? '暂时无法处理学校管理。'
  } finally {
    busy.value = false
  }
}

async function load() {
  const data = await request(view.value === 'trash' ? 'schools/trash' : 'schools')
  if (!Array.isArray(data) || !data.every(isSchool)) throw new Error('Invalid school list')
  schools.value = data
  if (props.backup) {
    const status = await request('backups/status')
    if (!isBackup(status)) throw new Error('Invalid backup status')
    backup.value = status
  }
}

onMounted(() => { heading.value?.focus(); void run(load) })

function switchView(next: 'live' | 'trash') {
  view.value = next
  editing.value = null
  purging.value = null
  void run(load)
}

const path = (code: string, action = '') => 'schools/' + encodeURIComponent(code) + action

function act(label: string, work: () => Promise<unknown>, reload = true) {
  void run(async () => {
    await work()
    if (reload) await load()
    notice.value = label
  })
}

function createSchool() {
  void run(async () => {
    const result = await request('schools', 'POST', {
      school_code: create.school_code, school_name: create.school_name, report_mode: create.report_mode,
      ...(create.finance_code.trim() ? { finance_code: create.finance_code } : {}),
      ...(create.contact_name.trim() ? { contact_name: create.contact_name } : {}),
      ...(create.contact_phone.trim() ? { contact_phone: create.contact_phone } : {}),
    })
    if (!isRecord(result) || typeof result.api_key !== 'string' || typeof result.school_code !== 'string') throw new Error('Invalid create response')
    shownKey.value = { code: result.school_code, key: result.api_key }
    Object.assign(create, { school_code: '', school_name: '', finance_code: '', contact_name: '', contact_phone: '', report_mode: 'api' })
    await load()
    notice.value = '学校已新增。'
  })
}

function startEdit(school: School) {
  editing.value = school.school_code
  Object.assign(edit, { school_name: school.school_name, contact_name: school.contact_name ?? '',
    contact_phone: school.contact_phone ?? '', report_mode: school.report_mode })
}

function saveEdit(code: string) {
  act('学校信息已保存。', async () => {
    await request(path(code), 'PUT', { school_name: edit.school_name, contact_name: edit.contact_name.trim() || null,
      contact_phone: edit.contact_phone.trim() || null, report_mode: edit.report_mode })
    editing.value = null
  })
}

function setStatus(school: School, status: 'active' | 'disabled') {
  act(status === 'active' ? '学校已启用。' : '学校已停用。', () => request(path(school.school_code), 'PUT', { status }))
}

async function resetKey(school: School) {
  if (!await confirmAction({ title: '重置 ' + school.school_code + ' 的上报密钥？', message: '重置后旧密钥立即失效，学校的食常财务软件要换用新密钥才能继续上报。', confirm: '重置密钥', danger: true })) return
  void run(async () => {
    const result = await request(path(school.school_code, '/reset-key'), 'POST')
    if (!isRecord(result) || typeof result.api_key !== 'string') throw new Error('Invalid reset response')
    shownKey.value = { code: school.school_code, key: result.api_key }
    notice.value = '上报密钥已重置。'
  })
}

function purge(school: School) {
  act('学校登记已彻底删除，已归档的报表保留。', async () => {
    await request(path(school.school_code, '/purge'), 'DELETE', { confirm_school_code: purgeConfirm.value })
    purging.value = null
    purgeConfirm.value = ''
  })
}

function runBackup() {
  void run(async () => {
    const result = await request('backups/run', 'POST')
    if (!isRecord(result) || result.success !== true || !isBackup(result.status)) throw new Error('Invalid backup response')
    backup.value = result.status
    notice.value = '备份已完成。'
  })
}

const size = (bytes: number) => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
const time = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '—'
</script>

<template>
  <section class="ui-panel" aria-labelledby="schools-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="schools-title" ref="heading" tabindex="-1">上报学校管理</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>
    <div class="schools-body">
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div v-if="shownKey" class="schools-key" role="alert">
        <p>{{ keyNotice }}</p>
        <code>{{ shownKey.key }}</code>
        <ElButton @click="shownKey = null">我已保存，关闭</ElButton>
      </div>

      <div class="schools-tabs" role="group" aria-label="学校列表范围">
        <ElButton :type="view === 'live' ? 'primary' : 'default'" :disabled="busy" @click="switchView('live')">学校列表</ElButton>
        <ElButton :type="view === 'trash' ? 'primary' : 'default'" :disabled="busy" @click="switchView('trash')">回收站</ElButton>
      </div>

      <form v-if="view === 'live'" class="schools-create" @submit.prevent="createSchool">
        <h2>新增学校</h2>
        <div class="ui-field"><label for="new-code">学校编码</label><ElInput id="new-code" v-model="create.school_code" maxlength="32" required :disabled="busy" /></div>
        <div class="ui-field"><label for="new-name">学校名称</label><ElInput id="new-name" v-model="create.school_name" maxlength="100" required :disabled="busy" /></div>
        <div class="ui-field"><label for="new-finance">财政编码（可选；已由授权开通的学校按它认领，不会新建第二所）</label><ElInput id="new-finance" v-model="create.finance_code" maxlength="32" :disabled="busy" /></div>
        <div class="ui-field"><label for="new-contact">联系人（可选）</label><ElInput id="new-contact" v-model="create.contact_name" maxlength="50" :disabled="busy" /></div>
        <div class="ui-field"><label for="new-phone">联系电话（可选）</label><ElInput id="new-phone" v-model="create.contact_phone" maxlength="30" :disabled="busy" /></div>
        <div class="ui-field"><label for="new-mode">上报方式</label>
          <select id="new-mode" v-model="create.report_mode" :disabled="busy">
            <option value="api">软件上报</option><option value="form">单独填报</option>
          </select></div>
        <ElButton type="primary" native-type="submit" :disabled="busy || !create.school_code.trim() || !create.school_name.trim()">新增学校</ElButton>
      </form>

      <div class="ui-table-wrap">
        <table>
          <thead><tr><th scope="col">学校编码</th><th scope="col">学校名称</th><th scope="col">上报方式</th><th scope="col">状态</th>
            <th scope="col">联系人</th><th scope="col">最近上报</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-if="!schools.length"><td colspan="7">{{ view === 'trash' ? '回收站是空的。' : '还没有登记学校。在下面“新增学校”里添加。' }}</td></tr>
            <template v-for="school in schools" :key="school.school_code">
              <tr>
                <td>{{ school.school_code }}</td><td>{{ school.school_name }}</td>
                <td>{{ modeNames[school.report_mode] }}</td><td>{{ statusNames[school.status] }}</td>
                <td>{{ school.contact_name ?? '—' }}{{ school.contact_phone ? ' · ' + school.contact_phone : '' }}</td>
                <td>{{ school.latest_report ? school.latest_report.month : '—' }}</td>
                <td class="schools-actions">
                  <template v-if="view === 'live'">
                    <ElButton size="small" :disabled="busy" @click="startEdit(school)">编辑</ElButton>
                    <ElButton v-if="school.status === 'active'" size="small" :disabled="busy" @click="setStatus(school, 'disabled')">停用</ElButton>
                    <ElButton v-else size="small" :disabled="busy" @click="setStatus(school, 'active')">启用</ElButton>
                    <ElButton size="small" :disabled="busy" @click="resetKey(school)">重置密钥</ElButton>
                    <ElButton size="small" :disabled="busy" @click="act('学校已移入回收站。', () => request(path(school.school_code, '/trash'), 'POST'))">移入回收站</ElButton>
                  </template>
                  <template v-else>
                    <ElButton size="small" :disabled="busy" @click="act('学校已恢复。', () => request(path(school.school_code, '/restore'), 'POST'))">恢复</ElButton>
                    <ElButton size="small" type="danger" :disabled="busy" @click="purging = school.school_code; purgeConfirm = ''">彻底删除</ElButton>
                  </template>
                </td>
              </tr>
              <tr v-if="editing === school.school_code && view === 'live'">
                <td colspan="7">
                  <form class="schools-create" @submit.prevent="saveEdit(school.school_code)">
                    <div class="ui-field"><label :for="'edit-name-' + school.school_code">学校名称</label><ElInput :id="'edit-name-' + school.school_code" v-model="edit.school_name" maxlength="100" required :disabled="busy" /></div>
                    <div class="ui-field"><label :for="'edit-contact-' + school.school_code">联系人</label><ElInput :id="'edit-contact-' + school.school_code" v-model="edit.contact_name" maxlength="50" :disabled="busy" /></div>
                    <div class="ui-field"><label :for="'edit-phone-' + school.school_code">联系电话</label><ElInput :id="'edit-phone-' + school.school_code" v-model="edit.contact_phone" maxlength="30" :disabled="busy" /></div>
                    <div class="ui-field"><label :for="'edit-mode-' + school.school_code">上报方式</label>
                      <select :id="'edit-mode-' + school.school_code" v-model="edit.report_mode" :disabled="busy">
                        <option value="api">软件上报</option><option value="form">单独填报</option>
                      </select></div>
                    <ElButton type="primary" native-type="submit" :disabled="busy || !edit.school_name.trim()">保存</ElButton>
                    <ElButton :disabled="busy" @click="editing = null">取消</ElButton>
                  </form>
                </td>
              </tr>
              <tr v-if="purging === school.school_code && view === 'trash'">
                <td colspan="7">
                  <form class="schools-create" @submit.prevent="purge(school)">
                    <p>彻底删除会移除学校登记和上报密钥，<strong>不可恢复</strong>。已归档的报表会保留。请输入学校编码 {{ school.school_code }} 确认。</p>
                    <ElInput v-model="purgeConfirm" aria-label="输入学校编码确认" :disabled="busy" />
                    <ElButton type="danger" native-type="submit" :disabled="busy || purgeConfirm !== school.school_code">确认彻底删除</ElButton>
                    <ElButton :disabled="busy" @click="purging = null">取消</ElButton>
                  </form>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <section v-if="props.backup && backup" class="schools-backup" aria-labelledby="backup-title">
        <h2 id="backup-title">数据与附件备份</h2>
        <dl class="ui-overview">
          <div><dt>最近备份</dt><dd>{{ time(backup.last_backup_at) }}</dd></div>
          <div><dt>下次到期</dt><dd>{{ time(backup.next_backup_due_at) }}</dd></div>
          <div><dt>已保留</dt><dd>{{ backup.file_count }} 份（最多 {{ backup.retention_count }} 份，每 {{ backup.interval_hours }} 小时）</dd></div>
          <div v-if="backup.attachment_mirrors?.length">
            <dt>附件镜像</dt>
            <dd>{{ backup.attachment_mirrors.map(m => `${m.name} ${m.file_count} 个（${size(m.total_bytes)}）`).join('；') }}</dd>
          </div>
        </dl>
        <ElButton type="primary" :disabled="busy || backup.running" @click="runBackup">立即备份</ElButton>
        <ul v-if="backup.files.length"><li v-for="file in backup.files" :key="file.name">{{ file.name }} · {{ size(file.size) }} · {{ time(file.created_at) }}</li></ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
.schools-body { display: grid; gap: 1rem; padding: 1rem; }
.schools-tabs, .schools-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.schools-create { display: grid; gap: 0.75rem; max-width: 32rem; }
.schools-key { display: grid; gap: 0.5rem; padding: 0.75rem 1rem; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.schools-key code { font-family: ui-monospace, Consolas, monospace; word-break: break-all; user-select: all; }
.schools-backup { display: grid; gap: 0.75rem; }
.schools-body select { height: 36px; min-height: 36px; padding: 0.3rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
</style>
