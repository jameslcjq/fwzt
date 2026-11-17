<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { isRecord } from './api'
import { describeSchoolError } from './school-api'

const emit = defineEmits<{ close: []; expired: [] }>()
interface Grant { scope: string; schoolUid: string | null; role: string }
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: Grant[] }
const accounts = ref<Account[]>([])
const filter = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const grantRoles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'teacher']
const roleNames: Record<string, string> = { school_admin: '学校管理员', school_hr: '人事', school_academic: '教务', school_finance: '财务', teacher: '教师' }
const form = reactive({ loginName: '', displayName: '', password: '', roles: ['school_admin'] as string[], schoolUid: '' })

const filtered = computed(() => accounts.value.filter(account => !filter.value.trim() || account.loginName.includes(filter.value.trim()) || account.displayName.includes(filter.value.trim())))

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('/api/platform/accounts/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: body === undefined ? undefined : { 'Content-Type': 'application/json', Origin: window.location.origin }, body: body === undefined ? undefined : JSON.stringify(body) })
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
  const data = await call('')
  if (!isRecord(data) || !Array.isArray(data.accounts)) throw new Error('Unexpected account response')
  accounts.value = data.accounts as Account[]
}

function save() {
  void run(async () => {
    if (!form.loginName.trim() || !form.password || !form.schoolUid || form.roles.length === 0) { error.value = '登录名、初始密码、学校和岗位不能为空'; return }
    const passwordHash = await hashPassword(form.password)
    await call('import', 'POST', { rows: [{
      source: { system: 'platform', table: 'accounts', id: form.loginName.trim() }, loginName: form.loginName.trim(), displayName: form.displayName.trim() || form.loginName.trim(), passwordHash,
      disabled: false, mustChangePassword: true,
      grants: form.roles.map(role => ({ scope: 'school', schoolSource: { system: 'travel', table: 'schools', id: form.schoolUid }, role })),
    }] })
    notice.value = '学校账号已保存。'
    Object.assign(form, { loginName: '', displayName: '', password: '', roles: ['school_admin'], schoolUid: '' })
    await load()
  })
}

async function hashPassword(password: string) {
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
  const buffer = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 120000, hash: 'SHA-256' }, buffer, 256))
  return salt + ':' + Array.from(bits, byte => byte.toString(16).padStart(2, '0')).join('')
}

function setDisabled(account: Account) {
  void run(async () => { await call(account.accountUid + '/disabled', 'PUT', { disabled: !account.disabled }); notice.value = account.disabled ? '账号已启用。' : '账号已禁用。'; await load() })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="account-admin-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="account-admin-title">学校账号管理</h1><ElButton @click="emit('close')">返回工作台</ElButton></header>
    <div class="account-body">
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>
      <div class="ui-field"><label for="account-filter">按登录名或姓名查找</label><ElInput id="account-filter" v-model="filter" clearable :disabled="busy" /></div>
      <div class="ui-table-wrap"><table><thead><tr><th scope="col">登录名</th><th scope="col">显示名称</th><th scope="col">岗位</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead><tbody>
        <tr v-for="account in filtered" :key="account.accountUid"><td>{{ account.loginName }}</td><td>{{ account.displayName }}</td><td>{{ account.grants.map(grant => roleNames[grant.role] ?? grant.role).join('、') || '—' }}</td><td>{{ account.disabled ? '已禁用' : '启用' }}</td><td><ElButton size="small" :disabled="busy" @click="setDisabled(account)">{{ account.disabled ? '启用' : '禁用' }}</ElButton></td></tr>
        <tr v-if="!filtered.length"><td colspan="5">暂无账号</td></tr>
      </tbody></table></div>
      <section class="add-panel" aria-labelledby="add-account-title"><div class="ui-panel-head"><h2 id="add-account-title">新增学校账号</h2></div>
        <div class="ui-field"><label for="account-login">登录名</label><ElInput id="account-login" v-model="form.loginName" :disabled="busy" /></div>
        <div class="ui-field"><label for="account-display">显示名称</label><ElInput id="account-display" v-model="form.displayName" :disabled="busy" /></div>
        <div class="ui-field"><label for="account-password">初始密码</label><ElInput id="account-password" v-model="form.password" type="password" autocomplete="new-password" :disabled="busy" /></div>
        <div class="ui-field"><label for="account-school">学校编号</label><ElInput id="account-school" v-model="form.schoolUid" :disabled="busy" /></div>
        <fieldset><legend>岗位</legend><label v-for="role in grantRoles" :key="role"><input v-model="form.roles" type="checkbox" :value="role" :disabled="busy" /> {{ roleNames[role] }}</label></fieldset>
        <ElButton type="primary" :disabled="busy" @click="save">保存账号</ElButton>
      </section>
    </div>
  </section>
</template>

<style scoped>.account-body { padding: 1rem; display: grid; gap: 0.75rem; } .add-panel { padding: 1rem; display: grid; gap: 0.75rem; max-width: 36rem; } .add-panel h2 { margin: 0; font-size: 0.95rem; } .account-body fieldset { display: grid; gap: 0.4rem; }</style>
