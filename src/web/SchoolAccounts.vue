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
interface Account { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: { role: string }[]; managedElsewhere: boolean; invoiceMobilePhone: string }
interface RoleSplitItem {
  key: string
  title: string
  primaryLabel: string
  splitDisplaySuffix: string
  combinedSummary: string
  splitPrimarySummary: string
  splitSecondarySummary: string
  available: boolean
  separated: boolean
  primaryLoginName: string | null
  splitLoginName: string | null
  splitDisabled: boolean | null
  suggestedSplitLoginName: string | null
}
interface ClientInstance {
  instanceUid: string
  schoolUid: string
  appCode: 'payroll' | 'canteen' | 'fund'
  label: string
  status: 'active' | 'revoked'
  lastSeenAt: number | null
  lastClientVersion: string | null
  createdByName: string
  createdAt: number
  revokedAt: number | null
  revokedByName: string | null
  activeTokenCount: number
}
interface ArchiveImageSettings {
  platformEnabled: boolean
  enabled: boolean
  teacherSelfViewEnabled: boolean
  updatedAt: number | null
  updatedByName: string
}
interface ArchivePageItem {
  pageUid: string
  pageKind: 'collective' | 'personal'
  title: string
  docNumber: string
  effectiveDate: string | null
  pageNo: number
  byteSize: number
  reviewed: boolean
  status: 'active' | 'revoked'
  uploadedByName: string
  createdAt: number
  rows: { personUid: string; personName: string; status: string }[]
}
const clientAppLabels: Record<ClientInstance['appCode'], string> = {
  payroll: '工资及档案 (payroll)',
  canteen: '食堂财务 (canteen)',
  fund: '经费年报 (fund)',
}
const roles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_cashier', 'school_ledger'] as const
const accounts = ref<Account[]>([])
const phoneBindingsEnabled = ref(false)
const clientInstancesEnabled = ref(false)
const clientInstances = ref<ClientInstance[]>([])
const archiveImageSettings = reactive<ArchiveImageSettings>({
  platformEnabled: false,
  enabled: false,
  teacherSelfViewEnabled: false,
  updatedAt: null,
  updatedByName: '',
})
const archivePages = ref<ArchivePageItem[]>([])
const newClient = reactive<{ appCode: ClientInstance['appCode']; label: string }>({ appCode: 'payroll', label: '' })
const issuedClientToken = ref<{ instanceUid: string; appCode: ClientInstance['appCode']; label: string; token: string } | null>(null)
const invoiceMobilePhone = ref('')
const roleSplits = ref<RoleSplitItem[]>([])
const availableSplits = computed(() => roleSplits.value.filter(item => item.available && item.primaryLoginName))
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
  phoneBindingsEnabled.value = data.phoneBindingsEnabled === true
  clientInstancesEnabled.value = data.clientInstancesEnabled === true
  if (Array.isArray(data.roleSplits)) {
    roleSplits.value = data.roleSplits as RoleSplitItem[]
  }
  if (clientInstancesEnabled.value) {
    const instData = await schoolRequest(props.schoolUid, 'accounts/client-instances')
    if (isRecord(instData) && Array.isArray(instData.instances)) {
      clientInstances.value = instData.instances as ClientInstance[]
    }
  }
  if (isRecord(data.archiveImages)) {
    archiveImageSettings.platformEnabled = data.archiveImages.platformEnabled === true
    archiveImageSettings.enabled = data.archiveImages.enabled === true
    archiveImageSettings.teacherSelfViewEnabled = data.archiveImages.teacherSelfViewEnabled === true
    archiveImageSettings.updatedAt = typeof data.archiveImages.updatedAt === 'number' ? data.archiveImages.updatedAt : null
    archiveImageSettings.updatedByName = typeof data.archiveImages.updatedByName === 'string' ? data.archiveImages.updatedByName : ''
  }
  if (archiveImageSettings.platformEnabled && archiveImageSettings.enabled) {
    try {
      const pageData = await schoolRequest(props.schoolUid, 'archive-images/pages?limit=50')
      if (isRecord(pageData) && Array.isArray(pageData.items)) {
        archivePages.value = pageData.items as ArchivePageItem[]
      }
    } catch {
      archivePages.value = []
    }
  } else {
    archivePages.value = []
  }
}

async function saveArchiveImageSettings(nextEnabled: boolean, nextTeacherSelfView: boolean) {
  if (busy.value) return
  const ok = await confirmAction({
    title: nextEnabled ? '更新本校档案查验图开关？' : '关闭本校档案查验图功能？',
    message: nextEnabled
      ? (nextTeacherSelfView
        ? '开启后：本校授权终端可上传整页压缩查验图，教师在自助查档页可查看经服务端白名单像素遮罩后的本人行。'
        : '开启后：本校授权终端可上传整页压缩查验图供管理员/财务查验；教师自助查档看图暂保持关闭。')
      : '关闭后：暂停本校查验图上传、管理员查图及教师自助看图（已上传记录暂不删除，重新开启后恢复）。',
    confirm: '确认保存',
    danger: !nextEnabled,
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'accounts/archive-image-settings', {
      method: 'PUT',
      body: { enabled: nextEnabled, teacherSelfViewEnabled: nextEnabled ? nextTeacherSelfView : false },
    })
    notice.value = '档案查验图开关已更新。'
    await load()
  })
}

function openArchivePage(page: ArchivePageItem) {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, `archive-images/pages/${encodeURIComponent(page.pageUid)}/view-url`)
    if (!isRecord(data) || typeof data.url !== 'string') throw new Error('未能获取查验图访问链接')
    window.open(data.url, '_blank', 'noopener,noreferrer')
  })
}

async function revokeArchivePage(page: ArchivePageItem) {
  const ok = await confirmAction({
    title: `撤销档案查验页「${page.title}」？`,
    message: '撤销后将立即禁止任何查看（含教师自助查档），并在没有其他引用时清理云端压缩图。',
    confirm: '确认撤销',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `archive-images/pages/${encodeURIComponent(page.pageUid)}/revoke`, {
      method: 'POST',
      body: { reason: '学校管理员撤销' },
    })
    notice.value = `已撤销「${page.title}」。`
    await load()
  })
}

function formatDateTime(ts: number | null): string {
  if (!ts) return '尚未连接'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function copyText(text: string, label: string) {
  try {
    await navigator.clipboard.writeText(text)
    notice.value = `已复制${label}。`
  } catch {
    error.value = `浏览器未允许自动复制，请手动选中复制${label}。`
  }
}

function issueClientInstance() {
  const label = newClient.label.trim()
  if (!label) {
    error.value = '请填写终端备注名称（如“财务室1号电脑”）。'
    return
  }
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'accounts/client-instances', {
      method: 'POST',
      body: { appCode: newClient.appCode, label },
    })
    if (!isRecord(data) || !isRecord(data.instance) || typeof data.token !== 'string') {
      throw new Error('签发客户端接入令牌失败，请重试')
    }
    const inst = data.instance as unknown as ClientInstance
    issuedClientToken.value = {
      instanceUid: inst.instanceUid,
      appCode: inst.appCode,
      label: inst.label,
      token: data.token,
    }
    newClient.label = ''
    notice.value = `已签发「${inst.label}」的接入令牌，请立即保存。`
    await load()
  })
}

async function rotateClientToken(inst: ClientInstance) {
  const ok = await confirmAction({
    title: `换发「${inst.label}」的接入令牌？`,
    message: '换发后，该终端原有的实例令牌将立即失效，须在桌面软件中填入新令牌后重新连接。',
    confirm: '确认换发',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, `accounts/client-instances/${encodeURIComponent(inst.instanceUid)}/rotate-token`, {
      method: 'POST',
      body: {},
    })
    if (!isRecord(data) || typeof data.token !== 'string') throw new Error('换发令牌失败，请重试')
    issuedClientToken.value = {
      instanceUid: inst.instanceUid,
      appCode: inst.appCode,
      label: inst.label,
      token: data.token,
    }
    notice.value = `已换发「${inst.label}」的接入令牌，请立即保存。`
    await load()
  })
}

async function revokeClientInstance(inst: ClientInstance) {
  const ok = await confirmAction({
    title: `吊销「${inst.label}」的桌面接入？`,
    message: '吊销后该终端的实例令牌及所有已登录用户令牌立即失效；如需恢复可点击“恢复启用”。',
    confirm: '确认吊销',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `accounts/client-instances/${encodeURIComponent(inst.instanceUid)}/revoke`, {
      method: 'POST',
      body: {},
    })
    if (issuedClientToken.value?.instanceUid === inst.instanceUid) issuedClientToken.value = null
    notice.value = `已吊销「${inst.label}」。`
    await load()
  })
}

async function restoreClientInstance(inst: ClientInstance) {
  const ok = await confirmAction({
    title: `恢复「${inst.label}」的桌面接入？`,
    message: '恢复后允许该终端重新连接服务中台（旧令牌仍保持失效，客户端需重新认证或换发令牌）。',
    confirm: '确认恢复',
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `accounts/client-instances/${encodeURIComponent(inst.instanceUid)}/restore`, {
      method: 'POST',
      body: {},
    })
    notice.value = `已恢复「${inst.label}」的接入资格。`
    await load()
  })
}

async function toggleRoleSplit(item: RoleSplitItem, nextSeparated: boolean) {
  if (item.separated === nextSeparated || busy.value) return
  const primaryName = item.primaryLoginName || `${item.primaryLabel}主账号`
  const secondaryName = item.splitLoginName || item.suggestedSplitLoginName || `独立${item.splitDisplaySuffix}账号`
  const ok = await confirmAction({
    title: nextSeparated
      ? `将「${item.title}」设为独立分岗？`
      : `将「${item.title}」合回一人兼任？`,
    message: nextSeparated
      ? `开启后：自动启用（或新建）独立${item.splitDisplaySuffix}账号「${secondaryName}」（${item.splitSecondarySummary}）；主账号「${primaryName}」将不再拥有${item.splitDisplaySuffix}权限（${item.splitPrimarySummary}）。`
      : `切回后：主账号「${primaryName}」将兼任「${item.title}」（${item.combinedSummary}）；独立账号「${secondaryName}」若无其他岗位将自动停用（保留历史记录）。`,
    confirm: nextSeparated ? '确认分岗' : '确认合岗',
  })
  if (!ok) return
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `accounts/role-splits/${encodeURIComponent(item.key)}`, {
      method: 'PUT',
      body: { separated: nextSeparated },
    })
    if (isRecord(res) && isRecord(res.issued) && typeof res.issued.initialPassword === 'string') {
      issued.value = {
        loginName: String(res.issued.loginName),
        initialPassword: res.issued.initialPassword,
      }
    }
    notice.value = nextSeparated
      ? `「${item.title}」已设为独立分岗（主号：${primaryName}，独立号：${secondaryName}）。`
      : `「${item.title}」已合回「${primaryName}」兼任。`
    await load()
  })
}
function open(account?: Account) {
  Object.assign(editing, { open: true, account: account ?? null, loginName: account?.loginName ?? '', displayName: account?.displayName ?? '', roles: account ? account.grants.map(grant => grant.role) : ['school_hr'] })
  error.value = ''
  invoiceMobilePhone.value = account?.invoiceMobilePhone ?? ''
}
function saveInvoiceMobilePhone(account: Account, phone: string) {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'accounts/' + encodeURIComponent(account.accountUid) + '/invoice-mobile-phone', {
      method: 'PUT', body: { phone },
    })
    await load()
    editing.account = accounts.value.find(item => item.accountUid === account.accountUid) ?? null
    invoiceMobilePhone.value = editing.account?.invoiceMobilePhone ?? ''
    notice.value = phone ? '扫码手机号已绑定。' : '扫码手机号已解绑。'
  })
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
  if (!await confirmAction({ title: '重置 ' + account.loginName + ' 的密码？', message: '重置后默认密码为 admin123；正在用的登录立即失效，下次登录必须改密码。', confirm: '重置密码', danger: true })) return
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
      <p>登录名 <strong>{{ issued.loginName }}</strong> 的默认密码 <code>{{ issued.initialPassword }}</code></p>
      <p>请告知本人；首次登录必须修改密码。</p>
      <ElButton size="small" @click="issued = null">我已告知，关闭</ElButton>
    </div>

    <section v-if="availableSplits.length" class="role-split-board" aria-label="本校岗位分工">
      <div class="board-head">
        <strong>本校岗位分工</strong>
        <span class="hint">点选即可一键合岗或拆岗；拆岗自动创建独立账号并生成密码，合岗自动停用独立账号（不删历史数据）。</span>
      </div>
      <div class="split-rows">
        <div v-for="item in availableSplits" :key="item.key" class="split-row">
          <div class="split-meta">
            <div class="split-title-line">
              <span class="split-title">{{ item.title }}</span>
              <span class="mode-badge" :class="{ separated: item.separated }">
                {{ item.separated ? '已分岗' : '合岗' }}
              </span>
            </div>
            <p v-if="!item.separated" class="hint">{{ item.combinedSummary }}</p>
            <p v-else class="hint">
              <b>{{ item.primaryLoginName }}</b>：{{ item.splitPrimarySummary }}；
              <b>{{ item.splitLoginName }}</b>：{{ item.splitSecondarySummary }}
            </p>
          </div>
          <div class="split-segment" role="group" :aria-label="item.title + '分工切换'">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: !item.separated }"
              :aria-pressed="!item.separated"
              :disabled="busy"
              @click="toggleRoleSplit(item, false)"
            >随{{ item.primaryLabel }} ({{ item.primaryLoginName }})</button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: item.separated }"
              :aria-pressed="item.separated"
              :disabled="busy"
              @click="toggleRoleSplit(item, true)"
            >独立{{ item.splitDisplaySuffix }}岗 ({{ item.splitLoginName || item.suggestedSplitLoginName }})</button>
          </div>
        </div>
      </div>
    </section>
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

    <section v-if="clientInstancesEnabled" class="client-board" aria-label="桌面客户端接入">
      <div class="board-head">
        <strong>桌面客户端接入</strong>
        <span class="hint">为本校桌面软件（工资及档案、食堂财务、经费年报）签发独立实例编号与接入令牌（Bearer Token），支持随时换发或吊销。</span>
      </div>
      <div v-if="issuedClientToken" class="issued" role="status">
        <p><strong>{{ clientAppLabels[issuedClientToken.appCode] }} · {{ issuedClientToken.label }}</strong> 接入凭证已生成（令牌仅显示这一次，请立即保存）：</p>
        <p class="cred-line">
          <span>实例编号（X-Client-Instance）：<code>{{ issuedClientToken.instanceUid }}</code></span>
          <ElButton size="small" @click="copyText(issuedClientToken.instanceUid, '实例编号')">复制编号</ElButton>
        </p>
        <p class="cred-line">
          <span>接入令牌（Bearer Token）：<code>{{ issuedClientToken.token }}</code></span>
          <ElButton size="small" type="primary" @click="copyText(issuedClientToken.token, '接入令牌')">复制令牌</ElButton>
        </p>
        <ElButton size="small" @click="issuedClientToken = null">我已保存，关闭</ElButton>
      </div>
      <form class="filter-bar" @submit.prevent="issueClientInstance">
        <div class="ui-field">
          <label for="sa-client-app">客户端类型</label>
          <select id="sa-client-app" v-model="newClient.appCode" class="ui-select" :disabled="busy">
            <option value="payroll">工资及档案 (payroll)</option>
            <option value="canteen">食堂财务 (canteen)</option>
            <option value="fund">经费年报 (fund)</option>
          </select>
        </div>
        <div class="ui-field">
          <label for="sa-client-label">终端备注名称</label>
          <ElInput id="sa-client-label" v-model="newClient.label" maxlength="80" placeholder="例如：财务室1号电脑" :disabled="busy" />
        </div>
        <ElButton type="primary" native-type="submit" :disabled="busy || !newClient.label.trim()">签发接入令牌</ElButton>
      </form>
      <div class="ui-table-wrap"><table>
        <thead>
          <tr>
            <th scope="col">客户端</th>
            <th scope="col">终端备注</th>
            <th scope="col">实例编号</th>
            <th scope="col">状态</th>
            <th scope="col">最近连接</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="inst in clientInstances" :key="inst.instanceUid">
            <td>{{ clientAppLabels[inst.appCode] }}</td>
            <th scope="row">{{ inst.label }}</th>
            <td><code class="mono-id">{{ inst.instanceUid }}</code></td>
            <td>
              <span class="mode-badge" :class="{ separated: inst.status === 'active' }">
                {{ inst.status === 'active' ? '启用' : '已吊销' }}
              </span>
            </td>
            <td>
              {{ formatDateTime(inst.lastSeenAt) }}
              <span v-if="inst.lastClientVersion" class="hint">（v{{ inst.lastClientVersion }}）</span>
            </td>
            <td class="row-actions">
              <template v-if="inst.status === 'active'">
                <ElButton size="small" text type="primary" :disabled="busy" @click="rotateClientToken(inst)">换发令牌</ElButton>
                <ElButton size="small" text type="danger" :disabled="busy" @click="revokeClientInstance(inst)">吊销</ElButton>
              </template>
              <template v-else>
                <span class="hint">已于 {{ formatDateTime(inst.revokedAt) }} 吊销</span>
                <ElButton size="small" text type="primary" :disabled="busy" @click="restoreClientInstance(inst)">恢复启用</ElButton>
              </template>
            </td>
          </tr>
          <tr v-if="!clientInstances.length">
            <td colspan="6">暂未签发桌面客户端接入实例；在上方选择客户端并填好终端备注后点“签发接入令牌”。</td>
          </tr>
        </tbody>
      </table></div>
    </section>

    <section v-if="archiveImageSettings.platformEnabled" class="client-board" aria-label="档案查验图设置">
      <div class="board-head">
        <strong>档案查验图（云端查档）</strong>
        <span class="hint">按学校粒度开启私有云端查验图；管理员/财务走短时签名链接直看完整压缩页，教师自助仅返回服务端白名单像素遮罩后的本人行。</span>
      </div>
      <div class="split-rows">
        <div class="split-row">
          <div class="split-meta">
            <div class="split-title-line">
              <span class="split-title">本校档案查验图总开关</span>
              <span class="mode-badge" :class="{ separated: archiveImageSettings.enabled }">
                {{ archiveImageSettings.enabled ? '已开启' : '未开启' }}
              </span>
            </div>
            <p class="hint">开启后允许授权客户端上传 ≤1MB 整页压缩查验图并供本校财务/人事/管理员远程查验。</p>
          </div>
          <div class="split-segment" role="group" aria-label="本校档案查验图总开关">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: !archiveImageSettings.enabled }"
              :disabled="busy"
              @click="saveArchiveImageSettings(false, false)"
            >关闭</button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: archiveImageSettings.enabled }"
              :disabled="busy"
              @click="saveArchiveImageSettings(true, archiveImageSettings.teacherSelfViewEnabled)"
            >开启</button>
          </div>
        </div>
        <div v-if="archiveImageSettings.enabled" class="split-row">
          <div class="split-meta">
            <div class="split-title-line">
              <span class="split-title">教师自助查档看图（白名单像素遮罩）</span>
              <span class="mode-badge" :class="{ separated: archiveImageSettings.teacherSelfViewEnabled }">
                {{ archiveImageSettings.teacherSelfViewEnabled ? '已开放' : '仅管理端' }}
              </span>
            </div>
            <p class="hint">仅对已人工复核且具备行坐标的页生效；中台内存涂白其他人员行后叠加水印直出。</p>
          </div>
          <div class="split-segment" role="group" aria-label="教师自助查档看图开关">
            <button
              type="button"
              class="seg-btn"
              :class="{ active: !archiveImageSettings.teacherSelfViewEnabled }"
              :disabled="busy"
              @click="saveArchiveImageSettings(true, false)"
            >暂不开放</button>
            <button
              type="button"
              class="seg-btn"
              :class="{ active: archiveImageSettings.teacherSelfViewEnabled }"
              :disabled="busy"
              @click="saveArchiveImageSettings(true, true)"
            >开放教师查档</button>
          </div>
        </div>
      </div>
      <div v-if="archiveImageSettings.enabled" class="ui-table-wrap"><table>
        <thead>
          <tr>
            <th scope="col">档案标题</th>
            <th scope="col">类型</th>
            <th scope="col">文号 / 日期</th>
            <th scope="col">复核与绑定</th>
            <th scope="col">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="page in archivePages" :key="page.pageUid">
            <th scope="row">{{ page.title }} <span class="hint">第{{ page.pageNo }}页</span></th>
            <td>{{ page.pageKind === 'collective' ? '集体审批表' : '个人单页' }}</td>
            <td>{{ page.docNumber || '—' }} <span v-if="page.effectiveDate" class="hint">({{ page.effectiveDate }})</span></td>
            <td>
              <span class="mode-badge" :class="{ separated: page.reviewed }">
                {{ page.reviewed ? '已复核' : '待复核' }}
              </span>
              <span class="hint"> 绑定 {{ page.rows.filter(r => r.status === 'active').length }} 人</span>
            </td>
            <td class="row-actions">
              <ElButton size="small" text type="primary" :disabled="busy" @click="openArchivePage(page)">查看完整页</ElButton>
              <ElButton size="small" text type="danger" :disabled="busy" @click="revokeArchivePage(page)">撤销</ElButton>
            </td>
          </tr>
          <tr v-if="!archivePages.length">
            <td colspan="5">本校尚未上传档案查验图；可通过已授权的「工资及档案」桌面端上传。</td>
          </tr>
        </tbody>
      </table></div>
    </section>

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
        <div v-if="phoneBindingsEnabled && editing.account && (editing.account.invoiceMobilePhone || (!editing.account.disabled && editing.account.grants.some(grant => grant.role === 'school_cashier')))" class="ui-field">
          <label for="sa-invoice-phone">小程序扫码手机号</label>
          <ElInput id="sa-invoice-phone" v-model="invoiceMobilePhone" inputmode="numeric" maxlength="11" />
          <div class="account-actions">
            <ElButton v-if="!editing.account.disabled && editing.account.grants.some(grant => grant.role === 'school_cashier')" :disabled="busy || !invoiceMobilePhone.trim()" @click="saveInvoiceMobilePhone(editing.account, invoiceMobilePhone.trim())">绑定手机号</ElButton>
            <ElButton v-if="editing.account.invoiceMobilePhone" :disabled="busy" @click="saveInvoiceMobilePhone(editing.account, '')">解绑</ElButton>
          </div>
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
.issued { border: 1px solid var(--ui-border, #d0d7de); border-radius: 6px; padding: 0.75rem 1rem; background: #f0fdf4; }
.issued p { margin: 0 0 0.5rem; }
.issued code { font-size: 1.05rem; user-select: all; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0; }
.role-split-board {
  display: grid;
  gap: 0.65rem;
  padding: 0.9rem 1rem;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  background: #f8fafc;
}
.board-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.6rem; }
.board-head strong { font-size: 0.98rem; }
.split-rows { display: grid; gap: 0.55rem; }
.split-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem 1rem;
  padding: 0.7rem 0.85rem;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
}
.split-meta { display: grid; gap: 0.25rem; flex: 1 1 280px; }
.split-title-line { display: flex; align-items: center; gap: 0.5rem; }
.split-title { font-weight: 600; font-size: 0.94rem; color: #0f172a; }
.mode-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 0.76rem;
  font-weight: 600;
  background: #e2e8f0;
  color: #475569;
}
.mode-badge.separated { background: #dcfce7; color: #166534; }
.split-segment {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  overflow: hidden;
  background: #f1f5f9;
}
.seg-btn {
  border: 0;
  background: transparent;
  padding: 7px 12px;
  font: inherit;
  font-size: 0.84rem;
  color: #475569;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s;
}
.seg-btn + .seg-btn { border-left: 1px solid #cbd5e1; }
.seg-btn:hover:not(:disabled):not(.active) { background: #e2e8f0; color: #0f172a; }
.seg-btn.active {
  background: var(--ui-brand, #1f5f99);
  color: #fff;
  font-weight: 600;
}
.seg-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.client-board {
  display: grid;
  gap: 0.75rem;
  margin-top: 0.5rem;
  padding: 0.9rem 1rem;
  border: 1px solid #cbd5e1;
  border-radius: 10px;
  background: #f8fafc;
}
.ui-select {
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--ui-border, #dcdfe6);
  border-radius: 4px;
  background: #fff;
  color: inherit;
  font: inherit;
}
.cred-line { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.mono-id { font-size: 0.82rem; color: #334155; }
</style>
