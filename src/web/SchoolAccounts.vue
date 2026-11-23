<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'
import { roleLabels } from './roles'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'

// 本校账号 (2026-11-18): the school administrator adds this school's people, changes their posts at this school, resets
// passwords (shown once) and disables accounts. Accounts that also work elsewhere are marked and left to the bureau.
const props = defineProps<{ schoolUid: string }>()
const emit = defineEmits<{ expired: [] }>()
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: { role: string }[]; managedElsewhere: boolean }
const roles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_travel', 'school_invoice'] as const
const accounts = ref<Account[]>([])
const search = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const issued = ref<{ loginName: string; initialPassword: string } | null>(null)
const editing = reactive({ open: false, account: null as Account | null, loginName: '', displayName: '', roles: [] as string[] })
const shown = computed(() => accounts.value.filter(item => !search.value.trim() || item.loginName.includes(search.value.trim()) || item.displayName.includes(search.value.trim())))

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) {
    if (failure instanceof SchoolApiError && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { busy.value = false }
}
async function load() {
  const data = await schoolRequest(props.schoolUid, 'accounts')
  if (!isRecord(data) || !Array.isArray(data.accounts)) throw new Error('Unexpected accounts response')
  accounts.value = data.accounts as Account[]
}
function open(account?: Account) {
  Object.assign(editing, { open: true, account: account ?? null, loginName: account?.loginName ?? '', displayName: account?.displayName ?? '', roles: account ? account.grants.map(grant => grant.role) : ['school_hr'] })
  error.value = ''
}
function save() {
  void run(async () => {
    if (editing.account) {
      await schoolRequest(props.schoolUid, 'accounts/' + encodeURIComponent(editing.account.accountUid), { method: 'PUT', body: { displayName: editing.displayName, roles: editing.roles } })
      notice.value = '账号已保存。岗位有变化时，这个人需要重新登录。'
    } else {
      const data = await schoolRequest(props.schoolUid, 'accounts', { method: 'POST', body: { loginName: editing.loginName, displayName: editing.displayName, roles: editing.roles } })
      if (!isRecord(data) || typeof data.initialPassword !== 'string') throw new Error('账号已建，但没有拿到初始密码，请重置密码')
      issued.value = { loginName: String(data.loginName), initialPassword: data.initialPassword }
    }
    editing.open = false
    await load()
  })
}
async function reset(account: Account) {
  if (!await confirmAction({ title: '重置 ' + account.loginName + ' 的密码？', message: '系统生成新的初始密码，只显示一次；正在用的登录立即失效，下次登录必须改密码。', confirm: '重置密码', danger: true })) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'accounts/' + encodeURIComponent(account.accountUid) + '/reset-password', { method: 'POST', body: {} })
    if (!isRecord(data) || typeof data.initialPassword !== 'string') throw new Error('重置失败，请重试')
    issued.value = { loginName: account.loginName, initialPassword: data.initialPassword }
    editing.open = false
  })
}
async function toggle(account: Account) {
  if (!account.disabled && !await confirmAction({ title: '禁用 ' + account.loginName + '？', message: '禁用后不能登录，资料保留，随时可以重新启用。', confirm: '禁用账号', danger: true })) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'accounts/' + encodeURIComponent(account.accountUid) + '/disabled', { method: 'PUT', body: { disabled: !account.disabled } })
    notice.value = account.disabled ? '账号已启用。' : '账号已禁用。'
    editing.open = false
    await load()
  })
}
onMounted(() => { void run(load) })
</script>

<template>
  <section class="school-accounts" aria-label="本校账号">
    <p v-if="error && !editing.open" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <div v-if="issued" class="issued" role="status">
      <p>登录名 <strong>{{ issued.loginName }}</strong> 的初始密码 <code>{{ issued.initialPassword }}</code></p>
      <p>请当面或电话告知本人；关闭后无法再次查看，首次登录必须修改。</p>
      <ElButton size="small" @click="issued = null">我已告知，关闭</ElButton>
    </div>
    <div class="filter-bar">
      <div class="ui-field"><label for="sa-search">按登录名或姓名查找</label><ElInput id="sa-search" v-model="search" clearable /></div>
      <ElButton type="primary" :disabled="busy" @click="open()">新增账号</ElButton>
    </div>
    <div class="ui-table-wrap"><table>
      <thead><tr><th scope="col">登录名</th><th scope="col">姓名</th><th scope="col">本校岗位</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
      <tbody>
        <tr v-for="account in shown" :key="account.accountUid">
          <th scope="row">{{ account.loginName }}</th><td>{{ account.displayName }}</td>
          <td>{{ account.grants.map(grant => roleLabels[grant.role] ?? grant.role).join('、') }}<span v-if="account.managedElsewhere" class="hint">（另在别处任职，由教育局管理）</span></td>
          <td>{{ account.disabled ? '已禁用' : account.mustChangePassword ? '待首次改密' : '启用' }}</td>
          <td class="row-actions"><ElButton size="small" text type="primary" :disabled="busy || account.managedElsewhere" @click="open(account)">管理</ElButton></td>
        </tr>
        <tr v-if="!shown.length"><td colspan="5">{{ accounts.length ? '没有符合条件的账号。' : '本校还没有账号，点“新增账号”添加。' }}</td></tr>
      </tbody>
    </table></div>

    <SidePanel v-if="editing.open" :title="editing.account ? '管理账号 · ' + editing.account.loginName : '新增本校账号'" @close="editing.open = false">
      <form id="sa-form" class="side-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div v-if="!editing.account" class="ui-field"><label for="sa-login">登录名<small class="required">必填</small></label><ElInput id="sa-login" v-model="editing.loginName" placeholder="3 到 64 位字母、数字或 ._-" /></div>
        <div class="ui-field"><label for="sa-name">姓名</label><ElInput id="sa-name" v-model="editing.displayName" maxlength="64" /></div>
        <fieldset class="roles"><legend>本校岗位</legend>
          <label v-for="role in roles" :key="role"><input v-model="editing.roles" type="checkbox" :value="role" /> {{ roleLabels[role] }}</label></fieldset>
        <p v-if="!editing.account" class="hint">保存后系统生成初始密码，只显示一次，首次登录必须修改。</p>
        <div v-if="editing.account" class="account-actions">
          <ElButton :disabled="busy" @click="reset(editing.account)">重置密码</ElButton>
          <ElButton :disabled="busy" @click="toggle(editing.account)">{{ editing.account.disabled ? '启用账号' : '禁用账号' }}</ElButton>
        </div>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="sa-form" :disabled="busy || !editing.roles.length">保存</ElButton><ElButton @click="editing.open = false">取消</ElButton></template>
    </SidePanel>
  </section>
</template>

<style scoped>
.school-accounts { display: grid; gap: 0.75rem; max-width: 64rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button, .account-actions .el-button { margin-left: 0; }
.row-actions { white-space: nowrap; }
.side-form { display: grid; gap: 0.75rem; }
.roles { display: grid; gap: 0.35rem; border: 1px solid var(--ui-border); border-radius: 6px; padding: 0.5rem 0.75rem; }
.account-actions { display: flex; gap: 0.5rem; }
.required { margin-left: 0.35rem; color: var(--ui-danger, #b91c1c); font-weight: normal; }
.issued { border: 1px solid var(--ui-border, #d0d7de); border-radius: 6px; padding: 0.75rem 1rem; }
.issued p { margin: 0 0 0.5rem; }
.issued code { font-size: 1.05rem; user-select: all; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0; }
</style>
