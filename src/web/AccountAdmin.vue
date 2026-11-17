<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { formatTime } from './format-time'

// Platform and bureau administrators: list schools and accounts, add a school account with a server-generated initial
// password (shown once), disable or enable accounts. Only the platform administrator (the vendor) confirms schools that a
// licence claim opened without matching the region's list; until then they stay out of bureau statistics (plan 3.3).
const emit = defineEmits<{ close: []; expired: [] }>()
interface Grant { scope: string; schoolUid: string | null; role: string }
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: Grant[] }
interface School { schoolUid: string; name: string; status: string; codes: { scheme: string; value: string }[]; verification: 'verified' | 'unverified' | null }
interface VerificationEvent { fromState: string; toState: string; actorName: string; reason: string; occurredAt: number }
const accounts = ref<Account[]>([])
const schools = ref<School[]>([])
const canVerify = ref(false)
const filter = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const issued = ref<{ loginName: string; initialPassword: string } | null>(null)
const grantRoles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'teacher']
const roleNames: Record<string, string> = {
  school_admin: '学校管理员', approver: '审批', school_hr: '人事', school_academic: '教务', school_finance: '财务', teacher: '教师',
  bureau_admin: '教育局报表管理员', bureau_operator: '教育局报表操作员', fund_admin: '经费年报管理员', fund_operator: '经费年报操作员',
  platform_admin: '平台管理员',
}
const schemeNames: Record<string, string> = {
  finance_code: '财政编码', school_id_code: '学校代码', bureau_code: '报表编码', license_customer: '授权客户号', license_school_uid: '授权学校号',
}
const statusNames: Record<string, string> = { active: '启用', inactive: '停用', unverified: '待核实' }
const form = reactive({ loginName: '', displayName: '', roles: ['school_admin'] as string[], schoolUid: '' })
const verifying = reactive({ schoolUid: '', reason: '' })
const history = ref<{ schoolUid: string; events: VerificationEvent[] } | null>(null)

const schoolName = (uid: string | null) => schools.value.find(school => school.schoolUid === uid)?.name ?? uid ?? ''
const filtered = computed(() => {
  const text = filter.value.trim()
  return accounts.value.filter(account => !text || account.loginName.includes(text) || account.displayName.includes(text) ||
    account.grants.some(grant => schoolName(grant.schoolUid).includes(text)))
})
const selectableSchools = computed(() => schools.value.filter(school => school.status !== 'inactive'))
const unverifiedCount = computed(() => schools.value.filter(school => school.verification === 'unverified').length)

function grantText(account: Account) {
  return account.grants.map(grant => (grant.schoolUid ? schoolName(grant.schoolUid) + ' · ' : '') + (roleNames[grant.role] ?? grant.role)).join('、') || '—'
}
function codesText(school: School) {
  return school.codes.filter(code => code.scheme !== 'legacy_name').map(code => (schemeNames[code.scheme] ?? code.scheme) + ' ' + code.value).join('；') || '—'
}
function verificationText(school: School) {
  return school.verification === null ? '名单内学校' : school.verification === 'verified' ? '已核实' : '未核实（不计入教育局统计）'
}

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('/api/platform/accounts/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '暂时无法办理，请稍后再试。')
  return data
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法办理。' } finally { busy.value = false }
}

async function load() {
  const [accountData, schoolData] = await Promise.all([call(''), call('schools')])
  if (!isRecord(accountData) || !Array.isArray(accountData.accounts)) throw new Error('账号列表读取失败')
  if (!isRecord(schoolData) || !Array.isArray(schoolData.schools)) throw new Error('学校列表读取失败')
  accounts.value = accountData.accounts as Account[]
  schools.value = schoolData.schools as School[]
  canVerify.value = schoolData.canVerify === true
}

function save() {
  void run(async () => {
    if (!form.loginName.trim() || !form.schoolUid || form.roles.length === 0) { error.value = '登录名、学校和岗位不能为空'; return }
    const data = await call('school-accounts', 'POST', { loginName: form.loginName.trim(), displayName: form.displayName.trim(), schoolUid: form.schoolUid, roles: form.roles })
    if (!isRecord(data) || typeof data.initialPassword !== 'string' || typeof data.loginName !== 'string') throw new Error('账号已保存，但初始密码没有返回，请重置密码')
    issued.value = { loginName: data.loginName, initialPassword: data.initialPassword }
    notice.value = '学校账号已建立。初始密码只显示这一次，首次登录必须修改。'
    Object.assign(form, { loginName: '', displayName: '', roles: ['school_admin'], schoolUid: '' })
    await load()
  })
}

function setDisabled(account: Account) {
  void run(async () => { await call(account.accountUid + '/disabled', 'PUT', { disabled: !account.disabled }); notice.value = account.disabled ? '账号已启用。' : '账号已禁用。'; await load() })
}

function startVerify(school: School) { Object.assign(verifying, { schoolUid: school.schoolUid, reason: '' }); history.value = null }
function submitVerify(school: School) {
  void run(async () => {
    const next = school.verification === 'verified' ? 'unverified' : 'verified'
    await call('schools/' + encodeURIComponent(school.schoolUid) + '/verification', 'PUT', { verification: next, reason: verifying.reason })
    notice.value = next === 'verified' ? school.name + ' 已确认核实，计入教育局统计。' : school.name + ' 已改回未核实。'
    Object.assign(verifying, { schoolUid: '', reason: '' })
    await load()
  })
}
function showHistory(school: School) {
  void run(async () => {
    const data = await call('schools/' + encodeURIComponent(school.schoolUid) + '/verification-events')
    if (!isRecord(data) || !Array.isArray(data.events)) throw new Error('核实记录读取失败')
    history.value = { schoolUid: school.schoolUid, events: data.events as VerificationEvent[] }
  })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="account-admin-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="account-admin-title">学校与账号</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="account-body">
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div v-if="issued" class="issued" role="status">
        <p>登录名 <strong>{{ issued.loginName }}</strong> 的初始密码：<code>{{ issued.initialPassword }}</code></p>
        <p>请当面或通过学校已激活的桌面软件告知学校，关闭后无法再次查看。</p>
        <ElButton size="small" @click="issued = null">我已记下，关闭</ElButton>
      </div>

      <section aria-labelledby="school-list-title">
        <div class="ui-panel-head"><h2 id="school-list-title">学校</h2>
          <span v-if="unverifiedCount" class="hint">{{ unverifiedCount }} 所未核实</span></div>
        <div class="ui-table-wrap"><table><thead><tr><th scope="col">学校</th><th scope="col">编码</th><th scope="col">状态</th><th scope="col">核实</th><th scope="col">操作</th></tr></thead><tbody>
          <template v-for="school in schools" :key="school.schoolUid">
            <tr>
              <th scope="row">{{ school.name }}</th><td>{{ codesText(school) }}</td><td>{{ statusNames[school.status] ?? school.status }}</td>
              <td>{{ verificationText(school) }}</td>
              <td class="row-actions">
                <template v-if="school.verification !== null">
                  <ElButton v-if="canVerify" size="small" :disabled="busy" @click="startVerify(school)">{{ school.verification === 'verified' ? '改回未核实' : '确认核实' }}</ElButton>
                  <ElButton size="small" text :disabled="busy" @click="showHistory(school)">核实记录</ElButton>
                </template>
                <span v-else>—</span>
              </td>
            </tr>
            <tr v-if="verifying.schoolUid === school.schoolUid">
              <td colspan="5">
                <form class="inline-form" @submit.prevent="submitVerify(school)">
                  <label :for="'verify-reason-' + school.schoolUid">{{ school.verification === 'verified' ? '改回原因' : '核实依据' }}（必填，200 字以内）</label>
                  <ElInput :id="'verify-reason-' + school.schoolUid" v-model="verifying.reason" maxlength="200" :disabled="busy" />
                  <ElButton type="primary" native-type="submit" :disabled="busy || !verifying.reason.trim()">确定</ElButton>
                  <ElButton :disabled="busy" @click="verifying.schoolUid = ''">取消</ElButton>
                </form>
              </td>
            </tr>
            <tr v-if="history && history.schoolUid === school.schoolUid">
              <td colspan="5">
                <p v-if="!history.events.length">还没有核实记录。</p>
                <ul v-else class="history"><li v-for="(event, index) in history.events" :key="index">
                  {{ formatTime(new Date(event.occurredAt).toISOString()) }} {{ event.actorName }}：{{ event.toState === 'verified' ? '确认核实' : '改回未核实' }}。{{ event.reason }}
                </li></ul>
                <ElButton size="small" text @click="history = null">收起</ElButton>
              </td>
            </tr>
          </template>
          <tr v-if="!schools.length"><td colspan="5">还没有学校。学校经授权开通或在“学校与备份管理”登记后会出现在这里。</td></tr>
        </tbody></table></div>
      </section>

      <section aria-labelledby="account-list-title">
        <div class="ui-panel-head"><h2 id="account-list-title">账号</h2></div>
        <div class="ui-field"><label for="account-filter">按登录名、姓名或学校查找</label><ElInput id="account-filter" v-model="filter" clearable :disabled="busy" /></div>
        <div class="ui-table-wrap"><table><thead><tr><th scope="col">登录名</th><th scope="col">显示名称</th><th scope="col">学校与岗位</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead><tbody>
          <tr v-for="account in filtered" :key="account.accountUid"><th scope="row">{{ account.loginName }}</th><td>{{ account.displayName }}</td><td>{{ grantText(account) }}</td>
            <td>{{ account.disabled ? '已禁用' : account.mustChangePassword ? '启用（待首次改密）' : '启用' }}</td>
            <td class="row-actions"><ElButton size="small" :disabled="busy" @click="setDisabled(account)">{{ account.disabled ? '启用' : '禁用' }}</ElButton></td></tr>
          <tr v-if="!filtered.length"><td colspan="5">{{ filter.trim() ? '没有符合条件的账号。' : '还没有账号。在下面“新增学校账号”里添加。' }}</td></tr>
        </tbody></table></div>
      </section>

      <section class="add-panel" aria-labelledby="add-account-title"><div class="ui-panel-head"><h2 id="add-account-title">新增学校账号</h2></div>
        <div class="ui-field"><label for="account-login">登录名</label><ElInput id="account-login" v-model="form.loginName" :disabled="busy" /></div>
        <div class="ui-field"><label for="account-display">显示名称（可不填，默认同登录名）</label><ElInput id="account-display" v-model="form.displayName" :disabled="busy" /></div>
        <div class="ui-field"><label for="account-school">学校</label>
          <select id="account-school" v-model="form.schoolUid" class="ui-select" :disabled="busy">
            <option value="" disabled>请选择学校</option>
            <option v-for="school in selectableSchools" :key="school.schoolUid" :value="school.schoolUid">{{ school.name }}</option>
          </select></div>
        <fieldset><legend>岗位</legend><label v-for="role in grantRoles" :key="role"><input v-model="form.roles" type="checkbox" :value="role" :disabled="busy" /> {{ roleNames[role] }}</label></fieldset>
        <p class="hint">初始密码由系统生成，保存后只显示一次；首次登录必须修改。</p>
        <ElButton type="primary" :disabled="busy" @click="save">保存账号</ElButton>
      </section>
    </div>
  </section>
</template>

<style scoped>
.account-body { padding: 1rem; display: grid; gap: 1rem; }
.account-body h2 { margin: 0; font-size: 0.95rem; }
.add-panel { display: grid; gap: 0.75rem; max-width: 36rem; }
.add-panel > .el-button { justify-self: start; }
.account-body fieldset { display: grid; gap: 0.4rem; }
.row-actions { white-space: nowrap; }
.row-actions .el-button + .el-button { margin-left: 0.25rem; }
.inline-form { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.inline-form .el-input { flex: 1 1 16rem; }
.issued { border: 1px solid var(--ui-border, #d0d7de); border-radius: 6px; padding: 0.75rem 1rem; }
.issued p { margin: 0 0 0.5rem; }
.issued code { font-size: 1.05rem; user-select: all; }
.history { margin: 0 0 0.5rem; padding-left: 1.25rem; }
.hint { color: var(--ui-muted, #57606a); font-size: 0.875rem; margin: 0; }
.ui-select { width: 100%; max-width: 24rem; padding: 0.35rem; }
</style>
