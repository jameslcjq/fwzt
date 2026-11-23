<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'
import { roleLabels } from './roles'

// 教育局账号 (2026-11-23): bureau_admin manages bureau-level (region) and district viewer accounts.
const emit = defineEmits<{ close: []; expired: [] }>()
interface Grant { scope: 'region' | 'district'; role: string; districtUid?: string }
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: Grant[]; managedElsewhere: boolean }
interface District { districtUid: string; name: string }

const regionRoles = ['bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer'] as const
const accounts = ref<Account[]>([])
const districts = ref<District[]>([])
const search = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const issued = ref<{ loginName: string; initialPassword: string } | null>(null)
const editing = reactive({
  open: false,
  account: null as Account | null,
  loginName: '',
  displayName: '',
  regionRoles: [] as string[],
  districtUids: [] as string[],
})

const districtName = (uid?: string) => districts.value.find(item => item.districtUid === uid)?.name ?? '片区'
const grantLabel = (grant: Grant) => grant.scope === 'district'
  ? `${roleLabels[grant.role] ?? grant.role}（${districtName(grant.districtUid)}）`
  : (roleLabels[grant.role] ?? grant.role)
const shown = computed(() => accounts.value.filter(item => !search.value.trim() || item.loginName.includes(search.value.trim()) || item.displayName.includes(search.value.trim())))
const selectedGrants = computed(() => [
  ...editing.regionRoles.map(role => ({ scope: 'region' as const, role })),
  ...editing.districtUids.map(districtUid => ({ scope: 'district' as const, role: 'district_viewer', districtUid })),
])

class BureauAccountError extends Error { constructor(readonly status: number, message: string) { super(message) } }
async function api(path = '', options: { method?: string; body?: unknown } = {}) {
  const response = await fetch('/api/platform/bureau/accounts' + (path ? '/' + path : ''), {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  if (response.status === 401) { emit('expired'); throw new BureauAccountError(401, '登录已失效') }
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) {
    const message = isRecord(data) && typeof data.message === 'string' ? data.message
      : response.status === 403 ? '没有权限执行此操作。' : '暂时无法办理，请稍后再试。'
    throw new BureauAccountError(response.status, message)
  }
  return data
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) {
    if (!(failure instanceof BureauAccountError && failure.status === 401)) error.value = failure instanceof Error ? failure.message : '暂时无法办理。'
  } finally { busy.value = false }
}
async function load() {
  const data = await api()
  if (!isRecord(data) || !Array.isArray(data.accounts)) throw new Error('账号列表读取失败')
  accounts.value = data.accounts as Account[]
  districts.value = Array.isArray(data.districts) ? data.districts as District[] : []
}
function open(account?: Account) {
  Object.assign(editing, {
    open: true,
    account: account ?? null,
    loginName: account?.loginName ?? '',
    displayName: account?.displayName ?? '',
    regionRoles: account ? account.grants.filter(g => g.scope === 'region').map(g => g.role) : ['bureau_viewer'],
    districtUids: account ? account.grants.filter(g => g.scope === 'district' && g.districtUid).map(g => String(g.districtUid)) : [],
  })
  error.value = ''
}
function save() {
  void run(async () => {
    if (editing.account) {
      await api(encodeURIComponent(editing.account.accountUid), { method: 'PUT', body: { displayName: editing.displayName, grants: selectedGrants.value } })
      notice.value = '账号已保存。岗位有变化时，这个人需要重新登录。'
    } else {
      const data = await api('', { method: 'POST', body: { loginName: editing.loginName, displayName: editing.displayName, grants: selectedGrants.value } })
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
    const data = await api(encodeURIComponent(account.accountUid) + '/reset-password', { method: 'POST', body: {} })
    if (!isRecord(data) || typeof data.initialPassword !== 'string') throw new Error('重置失败，请重试')
    issued.value = { loginName: account.loginName, initialPassword: data.initialPassword }
    editing.open = false
  })
}
async function toggle(account: Account) {
  if (!account.disabled && !await confirmAction({ title: '禁用 ' + account.loginName + '？', message: '禁用后不能登录，资料保留，随时可以重新启用。', confirm: '禁用账号', danger: true })) return
  void run(async () => {
    await api(encodeURIComponent(account.accountUid) + '/disabled', { method: 'PUT', body: { disabled: !account.disabled } })
    notice.value = account.disabled ? '账号已启用。' : '账号已禁用。'
    editing.open = false
    await load()
  })
}
onMounted(() => { void run(load) })
</script>

<template>
  <section class="ui-panel bureau-accounts" aria-labelledby="ba-title">
    <div class="head">
      <div>
        <h2 id="ba-title">教育局账号</h2>
        <p class="hint">管理教育局本级及片区浏览账号；学校账号由各校管理员或系统管理员管理。</p>
      </div>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </div>

    <p v-if="error && !editing.open" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <div v-if="issued" class="issued" role="status">
      <p>登录名 <strong>{{ issued.loginName }}</strong> 的初始密码 <code>{{ issued.initialPassword }}</code></p>
      <p>请当面或电话告知本人；关闭后无法再次查看，首次登录必须修改。</p>
      <ElButton size="small" @click="issued = null">我已告知，关闭</ElButton>
    </div>

    <div class="filter-bar">
      <div class="ui-field"><label for="ba-search">按登录名或姓名查找</label><ElInput id="ba-search" v-model="search" clearable /></div>
      <ElButton type="primary" :disabled="busy" @click="open()">新增教育局账号</ElButton>
    </div>

    <div class="ui-table-wrap">
      <table>
        <thead><tr><th scope="col">登录名</th><th scope="col">姓名</th><th scope="col">教育局 / 片区岗位</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="account in shown" :key="account.accountUid">
            <th scope="row">{{ account.loginName }}</th>
            <td>{{ account.displayName }}</td>
            <td>
              {{ account.grants.map(grantLabel).join('、') }}
              <span v-if="account.managedElsewhere" class="hint">（另含系统或学校岗位，由系统管理员管理）</span>
            </td>
            <td>{{ account.disabled ? '已禁用' : account.mustChangePassword ? '待首次改密' : '启用' }}</td>
            <td class="row-actions">
              <ElButton size="small" text type="primary" :disabled="busy || account.managedElsewhere" @click="open(account)">管理</ElButton>
            </td>
          </tr>
          <tr v-if="!shown.length"><td colspan="5">{{ accounts.length ? '没有符合条件的账号。' : '还没有教育局账号，点“新增教育局账号”添加。' }}</td></tr>
        </tbody>
      </table>
    </div>

    <SidePanel v-if="editing.open" :title="editing.account ? '管理账号 · ' + editing.account.loginName : '新增教育局账号'" @close="editing.open = false">
      <form id="ba-form" class="side-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div v-if="!editing.account" class="ui-field"><label for="ba-login">登录名<small class="required">必填</small></label><ElInput id="ba-login" v-model="editing.loginName" placeholder="3 到 64 位字母、数字或 ._-" /></div>
        <div class="ui-field"><label for="ba-name">姓名</label><ElInput id="ba-name" v-model="editing.displayName" maxlength="64" /></div>
        <fieldset class="roles">
          <legend>教育局本级岗位</legend>
          <label v-for="role in regionRoles" :key="role"><input v-model="editing.regionRoles" type="checkbox" :value="role" /> {{ roleLabels[role] ?? role }}</label>
        </fieldset>
        <fieldset v-if="districts.length" class="roles">
          <legend>片区浏览员（只读，按片区勾选）</legend>
          <label v-for="district in districts" :key="district.districtUid"><input v-model="editing.districtUids" type="checkbox" :value="district.districtUid" /> {{ district.name }}</label>
        </fieldset>
        <p v-if="!editing.account" class="hint">保存后系统生成初始密码，只显示一次，首次登录必须修改。</p>
        <div v-if="editing.account" class="account-actions">
          <ElButton :disabled="busy" @click="reset(editing.account)">重置密码</ElButton>
          <ElButton :disabled="busy" @click="toggle(editing.account)">{{ editing.account.disabled ? '启用账号' : '禁用账号' }}</ElButton>
        </div>
      </form>
      <template #footer>
        <ElButton type="primary" native-type="submit" form="ba-form" :disabled="busy || !selectedGrants.length">保存</ElButton>
        <ElButton @click="editing.open = false">取消</ElButton>
      </template>
    </SidePanel>
  </section>
</template>

<style scoped>
.bureau-accounts { display: grid; gap: 0.9rem; padding: 1.1rem; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 1rem; }
.head h2 { margin: 0 0 0.25rem; font-size: 1.05rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.issued { padding: 0.85rem 1rem; border: 1px solid #93c5fd; background: #eff6ff; border-radius: 8px; display: grid; gap: 0.4rem; }
.issued p { margin: 0; }
.issued code { font-size: 1rem; font-weight: 600; background: #fff; padding: 0.15rem 0.4rem; border-radius: 4px; border: 1px solid #bfdbfe; }
.side-form { display: grid; gap: 0.85rem; }
.roles { border: 1px solid var(--ui-border, #d0d7de); border-radius: 6px; padding: 0.65rem 0.85rem; display: grid; gap: 0.45rem; margin: 0; }
.roles legend { font-size: 0.85rem; color: var(--ui-text-2, #374151); padding: 0 0.3rem; }
.roles label { display: flex; align-items: center; gap: 0.45rem; cursor: pointer; }
.account-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; padding-top: 0.5rem; border-top: 1px solid var(--ui-border, #e5e7eb); }
.required { color: #b91c1c; margin-left: 0.25rem; font-weight: normal; }
.hint { margin: 0; color: var(--ui-text-3, #6b7280); font-size: 0.875rem; }
</style>
