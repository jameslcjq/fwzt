<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import GrantEditor from './GrantEditor.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { askReason, confirmAction } from './dialog'
import { formatTime } from './format-time'
import { roleLabels, type GrantRow } from './roles'

// 学校与账号 (2026-11-18): the platform and bureau administrators' main page. Three tabs:
// - 学校: add schools, edit name, codes, status and 片区, confirm schools a licence claim opened (platform administrator);
// - 片区: create, rename and remove districts (a group of schools; 片区浏览员 accounts see only their district);
// - 账号: every account; open one to change its name and posts, reset its password (shown once) or disable it.
// Bureau, district and platform posts can be given only by the platform administrator; the server checks the same.
const emit = defineEmits<{ close: []; expired: [] }>()
interface Grant { scope: GrantRow['scope']; schoolUid: string | null; districtUid?: string; role: string }
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: Grant[] }
interface School { schoolUid: string; name: string; status: string; codes: { scheme: string; value: string }[]; verification: 'verified' | 'unverified' | null; districtUid?: string | null; districtName?: string | null; ownership?: string | null }
interface District { districtUid: string; name: string; schools: number; viewers: number }
interface Event { action: string; detail: unknown; actorName: string; occurredAt: number }
type Tab = 'schools' | 'districts' | 'accounts'
const tab = ref<Tab>('schools')
const accounts = ref<Account[]>([])
const schools = ref<School[]>([])
const districts = ref<District[]>([])
const canVerify = ref(false)
const platformAdmin = ref(false)
const canEdit = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const issued = ref<{ loginName: string; initialPassword: string; reason: string } | null>(null)
const schemeNames: Record<string, string> = {
  finance_code: '财政编码', school_id_code: '学校代码', bureau_code: '报表编码', license_customer: '授权客户号', license_school_uid: '授权学校号',
}
const editableSchemes = ['finance_code', 'school_id_code', 'bureau_code'] as const
const statusNames: Record<string, string> = { active: '启用', inactive: '停用', unverified: '待核实' }
const actionNames: Record<string, string> = { create: '新建', update: '修改', reset_password: '重置密码', disable: '禁用', enable: '启用', rename: '改名', delete: '删除' }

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
  try { await action() } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法办理。' } finally { busy.value = false }
}
async function load() {
  const [accountData, schoolData, districtData] = await Promise.all([call(''), call('schools'), call('districts').catch(() => ({ districts: [] }))])
  if (!isRecord(accountData) || !Array.isArray(accountData.accounts) || !isRecord(schoolData) || !Array.isArray(schoolData.schools)) throw new Error('读取失败，请刷新')
  accounts.value = accountData.accounts as Account[]
  schools.value = schoolData.schools as School[]
  districts.value = isRecord(districtData) && Array.isArray(districtData.districts) ? districtData.districts as District[] : []
  canVerify.value = schoolData.canVerify === true
  platformAdmin.value = schoolData.platformAdmin === true
  canEdit.value = schoolData.canEdit === true
}

const schoolName = (uid: string | null | undefined) => schools.value.find(school => school.schoolUid === uid)?.name ?? '—'
const districtName = (uid: string | null | undefined) => districts.value.find(item => item.districtUid === uid)?.name ?? '—'
const code = (school: School, scheme: string) => school.codes.find(item => item.scheme === scheme)?.value ?? ''
const grantText = (grant: Grant) => grant.scope === 'school' ? schoolName(grant.schoolUid) + ' · ' + (roleLabels[grant.role] ?? grant.role)
  : grant.scope === 'district' ? districtName(grant.districtUid) + ' · ' + roleLabels[grant.role] : roleLabels[grant.role] ?? grant.role
function formatGrants(grants: Grant[]) {
  if (!grants.length) return '—'
  const bySchool = new Map<string, string[]>()
  const others: string[] = []
  for (const grant of grants) {
    const label = roleLabels[grant.role] ?? grant.role
    if (grant.scope === 'school') {
      const name = schoolName(grant.schoolUid)
      const list = bySchool.get(name) ?? []
      if (!list.includes(label)) list.push(label)
      bySchool.set(name, list)
    } else if (grant.scope === 'district') {
      others.push(districtName(grant.districtUid) + ' · ' + label)
    } else {
      others.push(label)
    }
  }
  const schoolParts = [...bySchool.entries()].map(([name, roles]) => name + '（' + roles.join('、') + '）')
  return [...others, ...schoolParts].join('；')
}

// ---------------- 学校 ----------------
const schoolSearch = ref('')
const schoolDistrict = ref('')
const shownSchools = computed(() => schools.value.filter(school => (!schoolSearch.value.trim() || school.name.includes(schoolSearch.value.trim()) || school.codes.some(item => item.value.includes(schoolSearch.value.trim())))
  && (!schoolDistrict.value || (schoolDistrict.value === '-' ? !school.districtUid : school.districtUid === schoolDistrict.value))))
const unverifiedCount = computed(() => schools.value.filter(school => school.verification === 'unverified').length)
const schoolForm = reactive({ open: false, schoolUid: '', name: '', status: 'active', districtUid: '', ownership: '', codes: { finance_code: '', school_id_code: '', bureau_code: '' } as Record<string, string> })
const schoolHistory = ref<Event[]>([])
let schoolHistorySeq = 0
function openSchool(school?: School) {
  const seq = ++schoolHistorySeq
  Object.assign(schoolForm, { open: true, schoolUid: school?.schoolUid ?? '', name: school?.name ?? '', status: school?.status ?? 'active', districtUid: school?.districtUid ?? '', ownership: school?.ownership ?? '',
    codes: Object.fromEntries(editableSchemes.map(scheme => [scheme, school ? code(school, scheme) : ''])) })
  schoolHistory.value = []
  if (school) void call('schools/' + encodeURIComponent(school.schoolUid) + '/history').then(data => {
    if (seq !== schoolHistorySeq || !schoolForm.open || schoolForm.schoolUid !== school.schoolUid) return
    if (isRecord(data) && Array.isArray(data.events)) schoolHistory.value = data.events as Event[]
  }).catch(() => undefined)
}
async function saveSchool() {
  const current = schools.value.find(item => item.schoolUid === schoolForm.schoolUid)
  const codes = Object.fromEntries(editableSchemes.map(scheme => [scheme, schoolForm.codes[scheme].trim() || null]))
  const changedCodes = current ? editableSchemes.filter(scheme => (code(current, scheme) || null) !== codes[scheme]) : []
  if (changedCodes.length && !await confirmAction({ title: '修改' + changedCodes.map(scheme => schemeNames[scheme]).join('、') + '？',
    message: '桌面软件、发票和授权按这些编码找到学校。改错会让学校的上报、发票同步对不上，请确认与学校核对过。', confirm: '确认修改' })) return
  void run(async () => {
    const payload = { name: schoolForm.name, codes, districtUid: schoolForm.districtUid || null, ...(current && current.status !== 'unverified' ? { status: schoolForm.status } : {}) }
    if (current) await call('schools/' + encodeURIComponent(current.schoolUid), 'PUT', { ...payload, ownership: schoolForm.ownership })
    else {
      const created = await call('schools', 'POST', payload)
      // 公办/民办 is kept with the school (2026-11-18); record created schoolUid right away so a step-2 failure retry edits instead of duplicating.
      if (isRecord(created) && typeof created.schoolUid === 'string') {
        schoolForm.schoolUid = created.schoolUid
        if (schoolForm.ownership) {
          try {
            await call('schools/' + encodeURIComponent(created.schoolUid), 'PUT', { ownership: schoolForm.ownership })
          } catch (err) {
            await load().catch(() => undefined)
            throw err
          }
        }
      }
    }
    notice.value = current ? '学校信息已保存。' : '学校已新增。'
    schoolForm.open = false
    await load()
  })
}
const verifyText = (school: School) => school.verification === null ? '' : school.verification === 'verified' ? '已核实' : '待核实（不计入统计）'
async function toggleVerify(school: School) {
  const next = school.verification === 'verified' ? 'unverified' : 'verified'
  const reason = await askReason({ title: next === 'verified' ? '确认 ' + school.name + ' 已核实？' : '把 ' + school.name + ' 改回待核实？',
    message: next === 'verified' ? '核实后这所学校计入教育局统计。' : '改回后不再计入教育局统计。', confirm: next === 'verified' ? '确认核实' : '改回待核实', label: next === 'verified' ? '核实依据' : '改回原因' })
  if (reason === null) return
  void run(async () => {
    await call('schools/' + encodeURIComponent(school.schoolUid) + '/verification', 'PUT', { verification: next, reason })
    notice.value = next === 'verified' ? school.name + ' 已核实。' : school.name + ' 已改回待核实。'
    await load()
  })
}

// ---------------- 片区 ----------------
const districtName2 = ref('')
function addDistrict() {
  void run(async () => { await call('districts', 'POST', { name: districtName2.value }); notice.value = '片区已新建。'; districtName2.value = ''; await load() })
}
async function renameDistrict(district: District) {
  const name = await askReason({ title: '片区改名', confirm: '保存', label: '新名称', placeholder: district.name })
  if (name === null) return
  void run(async () => { await call('districts/' + encodeURIComponent(district.districtUid), 'PUT', { name }); notice.value = '片区已改名。'; await load() })
}
async function removeDistrict(district: District) {
  if (!await confirmAction({ title: '删除片区“' + district.name + '”？', message: '只有不含学校、也没有片区浏览账号的片区才能删除。', confirm: '删除片区', danger: true })) return
  void run(async () => { await call('districts/' + encodeURIComponent(district.districtUid), 'DELETE'); notice.value = '片区已删除。'; await load() })
}
function showDistrictSchools(district: District) { schoolDistrict.value = district.districtUid; tab.value = 'schools' }

// ---------------- 账号 ----------------
type AccountCategory = 'all' | 'platform' | 'bureau' | 'school'
const accountSearch = ref('')
const accountCategory = ref<AccountCategory>('all')
const accountSchool = ref('')
const accountRole = ref('')
const accountStatus = ref<'' | 'active' | 'pending' | 'disabled'>('')

const matchesCategory = (account: Account, category: AccountCategory) => {
  if (category === 'all') return true
  if (category === 'platform') return account.grants.some(grant => grant.scope === 'platform')
  if (category === 'bureau') return account.grants.some(grant => grant.scope === 'region' || grant.scope === 'district')
  return account.grants.some(grant => grant.scope === 'school')
}
const accountCategories = computed(() => [
  { key: 'all' as const, label: '全部', count: accounts.value.length },
  { key: 'platform' as const, label: '平台管理员', count: accounts.value.filter(a => matchesCategory(a, 'platform')).length },
  { key: 'bureau' as const, label: '教育局与片区', count: accounts.value.filter(a => matchesCategory(a, 'bureau')).length },
  { key: 'school' as const, label: '学校账号', count: accounts.value.filter(a => matchesCategory(a, 'school')).length },
])
const schoolRoleOptions = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_travel', 'school_invoice'] as const
const bureauRoleOptions = ['bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer', 'district_viewer'] as const
const roleFilterOptions = computed<string[]>(() => {
  if (accountCategory.value === 'platform') return ['platform_admin']
  if (accountCategory.value === 'bureau') return [...bureauRoleOptions]
  if (accountCategory.value === 'school') return [...schoolRoleOptions]
  return ['platform_admin', ...bureauRoleOptions, ...schoolRoleOptions]
})
function selectCategory(category: AccountCategory) {
  accountCategory.value = category
  if (category !== 'all' && category !== 'school') accountSchool.value = ''
  if (accountRole.value && !roleFilterOptions.value.includes(accountRole.value)) accountRole.value = ''
}
const hasAccountFilters = computed(() => Boolean(accountSearch.value.trim() || accountCategory.value !== 'all' || accountSchool.value || accountRole.value || accountStatus.value))
function resetAccountFilters() {
  accountSearch.value = ''
  accountCategory.value = 'all'
  accountSchool.value = ''
  accountRole.value = ''
  accountStatus.value = ''
}
const shownAccounts = computed(() => {
  const text = accountSearch.value.trim().toLowerCase()
  return accounts.value.filter(account => {
    if (!matchesCategory(account, accountCategory.value)) return false
    if (accountSchool.value && !account.grants.some(grant => grant.scope === 'school' && grant.schoolUid === accountSchool.value)) return false
    if (accountRole.value && !account.grants.some(grant => grant.role === accountRole.value)) return false
    if (accountStatus.value === 'disabled' && !account.disabled) return false
    if (accountStatus.value === 'pending' && (account.disabled || !account.mustChangePassword)) return false
    if (accountStatus.value === 'active' && (account.disabled || account.mustChangePassword)) return false
    if (!text) return true
    return account.loginName.toLowerCase().includes(text)
      || account.displayName.toLowerCase().includes(text)
      || account.grants.some(grant => grantText(grant).toLowerCase().includes(text))
  })
})
const editing = ref<{ account: Account | null; loginName: string; displayName: string; grants: GrantRow[]; history: Event[] } | null>(null)
const pickSchools = computed(() => schools.value.filter(school => school.status !== 'inactive').map(({ schoolUid, name }) => ({ schoolUid, name })))
let accountHistorySeq = 0
function newAccount() {
  accountHistorySeq += 1
  editing.value = { account: null, loginName: '', displayName: '', grants: [{ scope: 'school', role: 'school_admin', schoolUid: pickSchools.value[0]?.schoolUid ?? null }], history: [] }
}
function openAccount(account: Account) {
  const seq = ++accountHistorySeq
  editing.value = { account, loginName: account.loginName, displayName: account.displayName, grants: account.grants.map(grant => ({ scope: grant.scope, role: grant.role, schoolUid: grant.schoolUid, districtUid: grant.districtUid ?? null })), history: [] }
  void call(encodeURIComponent(account.accountUid)).then(data => {
    if (seq !== accountHistorySeq || editing.value?.account?.accountUid !== account.accountUid) return
    if (isRecord(data) && Array.isArray(data.history)) editing.value.history = data.history as Event[]
  }).catch(() => undefined)
}
const managedByPlatform = (account: Account | null) => Boolean(account && !platformAdmin.value && account.grants.some(grant => grant.scope !== 'school'))
function saveAccount() {
  const target = editing.value
  if (!target) return
  void run(async () => {
    if (!target.account) {
      const data = await call('new', 'POST', { loginName: target.loginName, displayName: target.displayName, grants: target.grants })
      if (!isRecord(data) || typeof data.initialPassword !== 'string') throw new Error('账号已建，但没有拿到初始密码，请重置密码')
      issued.value = { loginName: String(data.loginName), initialPassword: data.initialPassword, reason: '新账号' }
    } else {
      await call(encodeURIComponent(target.account.accountUid), 'PUT', { displayName: target.displayName, grants: target.grants })
      notice.value = '账号已保存。岗位有变化时，这个人需要重新登录。'
    }
    editing.value = null
    await load()
  })
}
async function resetPassword(account: Account) {
  if (!await confirmAction({ title: '重置 ' + account.loginName + ' 的密码？', message: '系统生成新的初始密码，只显示一次；这个人正在用的登录会立即失效，下次登录必须改密码。', confirm: '重置密码', danger: true })) return
  void run(async () => {
    const data = await call(encodeURIComponent(account.accountUid) + '/reset-password', 'POST')
    if (!isRecord(data) || typeof data.initialPassword !== 'string') throw new Error('重置失败，请重试')
    issued.value = { loginName: account.loginName, initialPassword: data.initialPassword, reason: '重置密码' }
    editing.value = null
  })
}
async function setDisabled(account: Account) {
  if (!account.disabled && !await confirmAction({ title: '禁用 ' + account.loginName + '？', message: '禁用后不能登录，资料都保留，随时可以重新启用。', confirm: '禁用账号', danger: true })) return
  void run(async () => { await call(encodeURIComponent(account.accountUid) + '/disabled', 'PUT', { disabled: !account.disabled }); notice.value = account.disabled ? '账号已启用。' : '账号已禁用。'; editing.value = null; await load() })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="account-admin-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="account-admin-title">学校与账号</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="account-body">
      <p v-if="error && !editing && !schoolForm.open" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div v-if="issued" class="issued" role="status">
        <p>{{ issued.reason }}：登录名 <strong>{{ issued.loginName }}</strong> 的初始密码 <code>{{ issued.initialPassword }}</code></p>
        <p>请当面或电话告知本人；关闭后无法再次查看，首次登录必须修改。</p>
        <ElButton size="small" @click="issued = null">我已告知，关闭</ElButton>
      </div>

      <div class="tabs" role="tablist" aria-label="管理内容">
        <button v-for="[key, label] in ([['schools', '学校（' + schools.length + '）'], ['districts', '片区（' + districts.length + '）'], ['accounts', '账号（' + accounts.length + '）']] as [Tab, string][])" :key="key"
          type="button" role="tab" :aria-selected="tab === key" :class="{ active: tab === key }" @click="tab = key">{{ label }}</button>
      </div>

      <!-- 学校 -->
      <section v-if="tab === 'schools'" class="tab-body">
        <div class="filter-bar">
          <div class="ui-field"><label for="school-search">按名称或编码查找</label><ElInput id="school-search" v-model="schoolSearch" clearable /></div>
          <div class="ui-field"><label for="school-district">片区</label>
            <select id="school-district" v-model="schoolDistrict"><option value="">全部</option><option value="-">未分片区</option><option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option></select></div>
          <ElButton v-if="canEdit" type="primary" :disabled="busy" @click="openSchool()">新增学校</ElButton>
          <span v-if="unverifiedCount" class="hint">{{ unverifiedCount }} 所待核实</span>
        </div>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">学校</th><th scope="col">财政编码</th><th scope="col">学校代码</th><th scope="col">报表编码</th><th scope="col">片区</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="school in shownSchools" :key="school.schoolUid">
              <th scope="row">{{ school.name }}</th><td>{{ code(school, 'finance_code') || '—' }}</td><td>{{ code(school, 'school_id_code') || '—' }}</td><td>{{ code(school, 'bureau_code') || '—' }}</td>
              <td>{{ school.districtName ?? '—' }}</td>
              <td>{{ statusNames[school.status] ?? school.status }}<template v-if="verifyText(school)"> · {{ verifyText(school) }}</template></td>
              <td class="row-actions">
                <ElButton v-if="canEdit" size="small" text type="primary" :disabled="busy" @click="openSchool(school)">编辑</ElButton>
                <ElButton v-if="canVerify && school.verification !== null" size="small" text :disabled="busy" @click="toggleVerify(school)">{{ school.verification === 'verified' ? '改回待核实' : '确认核实' }}</ElButton>
              </td>
            </tr>
            <tr v-if="!shownSchools.length"><td colspan="7">{{ schools.length ? '没有符合条件的学校。' : '还没有学校，点“新增学校”添加。' }}</td></tr>
          </tbody>
        </table></div>
      </section>

      <!-- 片区 -->
      <section v-else-if="tab === 'districts'" class="tab-body">
        <p class="hint">片区是县内的一组学校。学校在“学校”里编辑时选择所属片区；“片区浏览员”账号只能看本片区学校的概况和统计。</p>
        <form v-if="canEdit" class="filter-bar" @submit.prevent="addDistrict">
          <div class="ui-field"><label for="district-name">新片区名称</label><ElInput id="district-name" v-model="districtName2" maxlength="50" placeholder="例如：东片" /></div>
          <ElButton type="primary" native-type="submit" :disabled="busy || !districtName2.trim()">新建片区</ElButton>
        </form>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">片区</th><th scope="col">学校数</th><th scope="col">浏览账号</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="district in districts" :key="district.districtUid">
              <th scope="row">{{ district.name }}</th><td>{{ district.schools }}</td><td>{{ district.viewers }}</td>
              <td class="row-actions">
                <ElButton size="small" text type="primary" @click="showDistrictSchools(district)">看学校</ElButton>
                <ElButton v-if="canEdit" size="small" text :disabled="busy" @click="renameDistrict(district)">改名</ElButton>
                <ElButton v-if="canEdit" size="small" text :disabled="busy || district.schools > 0 || district.viewers > 0" @click="removeDistrict(district)">删除</ElButton>
              </td>
            </tr>
            <tr v-if="!districts.length"><td colspan="4">还没有片区。在上面输入名称新建。</td></tr>
          </tbody>
        </table></div>
      </section>

      <!-- 账号 -->
      <section v-else class="tab-body">
        <div class="category-pills" role="group" aria-label="账号分类">
          <button v-for="cat in accountCategories" :key="cat.key" type="button" class="pill" :class="{ active: accountCategory === cat.key }"
            @click="selectCategory(cat.key)">{{ cat.label }}（{{ cat.count }}）</button>
        </div>
        <div class="filter-bar">
          <div class="ui-field"><label for="account-search">按登录名、姓名、学校或岗位查找</label><ElInput id="account-search" v-model="accountSearch" clearable /></div>
          <div v-if="accountCategory === 'all' || accountCategory === 'school'" class="ui-field">
            <label for="account-school">所属学校</label>
            <select id="account-school" v-model="accountSchool">
              <option value="">全部学校</option>
              <option v-for="school in schools" :key="school.schoolUid" :value="school.schoolUid">{{ school.name }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="account-role">岗位</label>
            <select id="account-role" v-model="accountRole">
              <option value="">全部岗位</option>
              <option v-for="role in roleFilterOptions" :key="role" :value="role">{{ roleLabels[role] ?? role }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="account-status">状态</label>
            <select id="account-status" v-model="accountStatus">
              <option value="">全部状态</option>
              <option value="active">启用</option>
              <option value="pending">待首次改密</option>
              <option value="disabled">已禁用</option>
            </select>
          </div>
          <ElButton v-if="hasAccountFilters" :disabled="busy" @click="resetAccountFilters">清空筛选</ElButton>
          <ElButton v-if="canEdit" type="primary" :disabled="busy" @click="newAccount">新增账号</ElButton>
        </div>
        <p v-if="hasAccountFilters" class="hint">当前筛选显示 {{ shownAccounts.length }} / {{ accounts.length }} 个账号。</p>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">登录名</th><th scope="col">姓名</th><th scope="col">学校与岗位</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="account in shownAccounts" :key="account.accountUid">
              <th scope="row">{{ account.loginName }}</th><td>{{ account.displayName }}</td><td>{{ formatGrants(account.grants) }}</td>
              <td>{{ account.disabled ? '已禁用' : account.mustChangePassword ? '待首次改密' : '启用' }}</td>
              <td class="row-actions"><ElButton v-if="canEdit" size="small" text type="primary" :disabled="busy" @click="openAccount(account)">管理</ElButton></td>
            </tr>
            <tr v-if="!shownAccounts.length"><td colspan="5">{{ hasAccountFilters ? '没有符合条件的账号，可以调整或清空筛选条件。' : '还没有账号，点“新增账号”添加。' }}</td></tr>
          </tbody>
        </table></div>
      </section>
    </div>

    <SidePanel v-if="schoolForm.open" :title="schoolForm.schoolUid ? '编辑学校' : '新增学校'" @close="schoolForm.open = false">
      <form id="school-form" class="side-form" @submit.prevent="saveSchool">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field"><label for="sf-name">学校名称<small class="required">必填</small></label><ElInput id="sf-name" v-model="schoolForm.name" maxlength="100" /></div>
        <div v-for="scheme in editableSchemes" :key="scheme" class="ui-field"><label :for="'sf-' + scheme">{{ schemeNames[scheme] }}</label><ElInput :id="'sf-' + scheme" v-model="schoolForm.codes[scheme]" maxlength="32" /></div>
        <div class="ui-field"><label for="sf-ownership">公办、民办</label>
          <select id="sf-ownership" v-model="schoolForm.ownership"><option value="">未填</option><option value="公办">公办</option><option value="民办">民办</option></select></div>
        <div class="ui-field"><label for="sf-district">片区</label>
          <select id="sf-district" v-model="schoolForm.districtUid"><option value="">不属于任何片区</option><option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option></select></div>
        <div v-if="schoolForm.schoolUid && schoolForm.status !== 'unverified'" class="ui-field"><label for="sf-status">状态</label>
          <select id="sf-status" v-model="schoolForm.status"><option value="active">启用</option><option value="inactive">停用（账号不能进入，资料保留）</option></select></div>
        <section v-if="schoolHistory.length" class="history"><h3>修改记录</h3>
          <ol><li v-for="(event, index) in schoolHistory" :key="index">{{ formatTime(new Date(event.occurredAt).toISOString()) }} · {{ event.actorName }} · {{ actionNames[event.action] ?? event.action }}</li></ol></section>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="school-form" :disabled="busy || !schoolForm.name.trim()">保存</ElButton><ElButton @click="schoolForm.open = false">取消</ElButton></template>
    </SidePanel>

    <SidePanel v-if="editing" :title="editing.account ? '管理账号 · ' + editing.account.loginName : '新增账号'" wide @close="editing = null">
      <form id="account-form" class="side-form" @submit.prevent="saveAccount">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p v-if="managedByPlatform(editing.account)" class="hint">这个账号有教育局、片区或平台岗位，只有平台管理员能修改。</p>
        <div v-if="!editing.account" class="ui-field"><label for="af-login">登录名<small class="required">必填</small></label><ElInput id="af-login" v-model="editing.loginName" placeholder="3 到 64 位字母、数字或 ._-" /></div>
        <div class="ui-field"><label for="af-name">姓名</label><ElInput id="af-name" v-model="editing.displayName" maxlength="64" :disabled="managedByPlatform(editing.account)" :placeholder="editing.account ? '' : '可不填，默认同登录名'" /></div>
        <div class="ui-field"><span class="label">岗位</span>
          <GrantEditor v-model="editing.grants" :schools="pickSchools" :districts="districts" :allow-wide="platformAdmin" :disabled="busy || managedByPlatform(editing.account)" /></div>
        <p v-if="!editing.account" class="hint">保存后系统生成初始密码，只显示一次，首次登录必须修改。</p>
        <section v-if="editing.account" class="account-actions">
          <ElButton :disabled="busy || managedByPlatform(editing.account)" @click="resetPassword(editing.account)">重置密码</ElButton>
          <ElButton :disabled="busy || managedByPlatform(editing.account)" @click="setDisabled(editing.account)">{{ editing.account.disabled ? '启用账号' : '禁用账号' }}</ElButton>
        </section>
        <section v-if="editing.history.length" class="history"><h3>修改记录</h3>
          <ol><li v-for="(event, index) in editing.history" :key="index">{{ formatTime(new Date(event.occurredAt).toISOString()) }} · {{ event.actorName }} · {{ actionNames[event.action] ?? event.action }}</li></ol></section>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="account-form" :disabled="busy || managedByPlatform(editing.account)">保存</ElButton><ElButton @click="editing = null">取消</ElButton></template>
    </SidePanel>
  </section>
</template>

<style scoped>
.account-body { padding: 1rem; display: grid; gap: 1rem; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--ui-border); }
.tabs button { border: 0; background: none; padding: 8px 12px; font: inherit; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--ui-text-2, #374151); }
.tabs button.active { color: var(--ui-brand); border-bottom-color: var(--ui-brand); font-weight: 600; }
.tab-body { display: grid; gap: 0.75rem; }
.category-pills { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.pill { border: 1px solid var(--ui-border-strong, #d1d5db); background: var(--ui-surface, #fff); color: var(--ui-text-2, #374151); padding: 0.35rem 0.75rem; border-radius: 999px; font: inherit; font-size: 0.875rem; cursor: pointer; }
.pill:hover { border-color: var(--ui-brand); color: var(--ui-brand); }
.pill.active { background: var(--ui-brand-soft, #eff6ff); border-color: var(--ui-brand); color: var(--ui-brand); font-weight: 600; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.filter-bar select, .side-form select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); }
.row-actions { white-space: nowrap; }
.side-form { display: grid; gap: 0.75rem; }
.label { font-weight: 600; font-size: 0.875rem; }
.required { margin-left: 0.35rem; color: var(--ui-danger, #b91c1c); font-weight: normal; }
.account-actions { display: flex; gap: 0.5rem; }
.account-actions .el-button { margin-left: 0; }
.history h3 { margin: 0.5rem 0 0.25rem; font-size: 0.9rem; }
.history ol { margin: 0; padding-left: 1.25rem; color: var(--ui-text-2, #374151); }
.issued { border: 1px solid var(--ui-border, #d0d7de); border-radius: 6px; padding: 0.75rem 1rem; }
.issued p { margin: 0 0 0.5rem; }
.issued code { font-size: 1.05rem; user-select: all; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0; }
</style>
