<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, nextTick, ref, watch } from 'vue'
import type { PortalGrant, PortalWorkspace } from './api'
import AccountAdmin from './AccountAdmin.vue'
import BureauArchive from './BureauArchive.vue'
import BureauCollect from './BureauCollect.vue'
import BureauSchools from './BureauSchools.vue'
import FundAdmin from './FundAdmin.vue'
import FormFields from './FormFields.vue'
import SchoolPageHost from './SchoolPageHost.vue'
import { schoolPages, visibleSchoolPages, type SchoolPageKey } from './school-pages'

const props = defineProps<{ data: PortalWorkspace; busy: boolean; error: string }>()
const emit = defineEmits<{ change: []; logout: []; expired: [] }>()
const archiveOpen = ref(false)
const collectOpen = ref(false)
const schoolsOpen = ref(false)
const fundOpen = ref(false)
const formsOpen = ref(false)
const accountsOpen = ref(false)
const schoolPageKey = ref<SchoolPageKey | ''>('')
const workspaceMain = ref<HTMLElement>()

async function closePanel() {
  archiveOpen.value = false
  collectOpen.value = false
  schoolsOpen.value = false
  fundOpen.value = false
  formsOpen.value = false
  accountsOpen.value = false
  schoolPageKey.value = ''
  await nextTick()
  workspaceMain.value?.focus()
}

const roleNames: Record<string, string> = {
  school_admin: '学校管理员', approver: '审批', school_hr: '人事',
  school_academic: '教务', school_finance: '财务', teacher: '教师',
  bureau_admin: '教育局报表管理员', bureau_operator: '教育局报表操作员',
  fund_admin: '经费年报管理员', fund_operator: '经费年报操作员', platform_admin: '平台管理员',
}

function roleName(role: string) { return roleNames[role] ?? role }
function contextKey(grant: PortalGrant) { return grant.scope === 'school' ? 'school:' + grant.schoolUid : grant.scope }

const contexts = computed(() => {
  const grantKeys = new Set(props.data.session.grants.map(contextKey))
  const schools = props.data.schools.map(school => ({
    key: 'school:' + school.uid, name: school.name, codes: school.codes, scope: '学校',
  }))
  const wide = [
    { key: 'region', name: props.data.region.name, codes: [], scope: '地区' },
    { key: 'platform', name: '本地区平台', codes: [], scope: '平台' },
  ]
  return [...schools, ...wide].filter(context => grantKeys.has(context.key))
})
const selectedContext = ref('')
const selectedRole = ref('')
const context = computed(() => contexts.value.find(item => item.key === selectedContext.value) ?? contexts.value[0])
const grants = computed(() => props.data.session.grants.filter(grant => contextKey(grant) === context.value?.key))
const role = computed(() => grants.value.find(grant => grant.role === selectedRole.value) ?? grants.value[0])

function selectContext(key: string) {
  selectedContext.value = key
  schoolPageKey.value = ''
  selectedRole.value = ''
}

const schoolContext = computed(() => {
  const key = context.value?.key
  return key?.startsWith('school:') ? props.data.schools.find(school => 'school:' + school.uid === key) : undefined
})
// A module whose licence has ended (after the grace period) stays visible so the school can read and export its data.
const shownModules = computed(() => schoolContext.value?.modules === undefined ? undefined
  : [...schoolContext.value.modules, ...(schoolContext.value.expiredModules ?? [])])
// D-59 (2026-11-17): pages and their edit buttons follow the post chosen in the context bar, not every post the account
// holds at the school. The server still accepts any of the account's posts; this only keeps the screen to one job at a time.
const actingRoles = computed(() => role.value ? [role.value.role] : [])
const availablePages = computed(() => schoolContext.value ? visibleSchoolPages(actingRoles.value, shownModules.value) : [])
// Switching to a post that cannot use the open page closes it instead of leaving it on screen.
watch(availablePages, pages => { if (schoolPageKey.value && !pages.some(page => page.key === schoolPageKey.value)) schoolPageKey.value = '' })
const readOnlyPage = computed(() => {
  const module = schoolPages.find(page => page.key === schoolPageKey.value)?.module
  return Boolean(module && schoolContext.value?.expiredModules?.includes(module))
})

function changeContext(event: Event) {
  if (event.currentTarget instanceof HTMLSelectElement) selectContext(event.currentTarget.value)
}

function changeRole(event: Event) {
  if (event.currentTarget instanceof HTMLSelectElement) selectedRole.value = event.currentTarget.value
}
</script>

<template>
  <div class="ui-portal">
    <a class="ui-skip" href="#workspace-main">跳到工作台内容</a>
    <header class="ui-topbar">
      <div class="ui-topbar-inner">
        <div class="ui-brand">
          <span class="ui-brand-emblem" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
              <path d="m3 9 9-5 9 5-9 5-9-5Zm4 2.5V16l5 2.5 5-2.5v-4.5M21 9v5" />
            </svg>
          </span>
          老九办公云平台
        </div>
        <nav class="ui-topbar-nav" aria-label="主导航"><span aria-current="page">工作台</span></nav>
        <details class="ui-account">
          <summary>{{ data.session.user.displayName }}</summary>
          <div class="ui-account-menu">
            <button type="button" :disabled="busy" @click="emit('change')">修改密码</button>
            <button type="button" :disabled="busy" @click="emit('logout')">退出登录</button>
          </div>
        </details>
      </div>
    </header>
    <div class="ui-context">
      <div class="ui-context-inner">
        <span class="ui-context-cell"><span class="ui-context-label">地区</span>{{ data.region.name }}</span>
        <label v-if="context" class="ui-context-cell">
          <span class="ui-context-label">范围</span>
          <select v-if="contexts.length > 1" aria-label="访问范围" :value="context.key"
            @change="changeContext">
            <option v-for="item in contexts" :key="item.key" :value="item.key">{{ item.name }}</option>
          </select>
          <span v-else>{{ context.name }}</span>
        </label>
        <label v-if="role" class="ui-context-cell">
          <span class="ui-context-label">岗位</span>
          <select v-if="grants.length > 1" aria-label="当前岗位" :value="role.role"
            @change="changeRole">
            <option v-for="grant in grants" :key="grant.role" :value="grant.role">{{ roleName(grant.role) }}</option>
          </select>
          <span v-else>{{ roleName(role.role) }}</span>
        </label>
      </div>
    </div>
    <main id="workspace-main" ref="workspaceMain" class="ui-workspace" tabindex="-1">
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <BureauArchive v-if="archiveOpen && data.bureauArchive" @close="closePanel" @expired="emit('expired')" />
      <BureauCollect v-else-if="collectOpen && data.bureauCollect" @close="closePanel" @expired="emit('expired')" />
      <BureauSchools v-else-if="schoolsOpen && data.bureauSchools" :backup="data.bureauBackup === true"
        @close="closePanel" @expired="emit('expired')" />
      <FundAdmin v-else-if="fundOpen && data.fundAdmin" @close="closePanel" @expired="emit('expired')" />
      <FormFields v-else-if="formsOpen && data.bureauSchools" @close="closePanel" @expired="emit('expired')" />
      <AccountAdmin v-else-if="accountsOpen && data.accountAdmin" @close="closePanel" @expired="emit('expired')" />
      <SchoolPageHost v-else-if="schoolPageKey && schoolContext" :school-uid="schoolContext.uid" :school-name="schoolContext.name"
        
        :key="schoolPageKey + ':' + (role?.role ?? '')" :page-key="schoolPageKey" :read-only="readOnlyPage" :roles="actingRoles" @close="closePanel" @expired="emit('expired')" />
      <template v-else>
      <div class="ui-archive-head">
        <div class="ui-page-head">
          <h1>工作台</h1>
          <p>查看当前账号获分配的学校与岗位。</p>
        </div>
        <div v-if="data.bureauArchive || data.bureauCollect || data.bureauSchools || data.fundAdmin || data.accountAdmin" class="workspace-actions">
          <ElButton v-if="data.bureauArchive" type="primary" :disabled="busy" @click="archiveOpen = true">教育局报表归档</ElButton>
          <ElButton v-if="data.bureauCollect" :disabled="busy" @click="collectOpen = true">监管代填</ElButton>
          <ElButton v-if="data.bureauSchools" :disabled="busy" @click="schoolsOpen = true">学校与备份管理</ElButton>
          <ElButton v-if="data.bureauSchools" :disabled="busy" @click="formsOpen = true">表格与字段</ElButton>
          <ElButton v-if="data.fundAdmin" :disabled="busy" @click="fundOpen = true">经费年报采集</ElButton>
          <ElButton v-if="data.accountAdmin" :disabled="busy" @click="accountsOpen = true">学校与账号</ElButton>
        </div>
      </div>
      <div v-if="context" class="ui-workspace-grid">
        <section v-if="availablePages.length" class="ui-panel" aria-labelledby="pages-heading">
          <div class="ui-panel-head"><h2 id="pages-heading">业务办理 · {{ schoolContext?.name }}</h2></div>
          <ul class="school-page-list">
            <li v-for="page in availablePages" :key="page.key">
              <button type="button" class="service-card" :disabled="busy" @click="schoolPageKey = page.key">
                <span class="service-card-title">{{ page.label }}</span>
                <span class="service-card-description">{{ page.description }}</span>
              </button>
            </li>
          </ul>
        </section>
        <section class="ui-panel" aria-labelledby="overview-heading">
          <div class="ui-panel-head"><h2 id="overview-heading">当前岗位</h2></div>
          <dl class="ui-overview" v-if="role">
            <div><dt>访问范围</dt><dd>{{ context.name }}</dd></div>
            <div><dt>岗位</dt><dd>{{ roleName(role.role) }}</dd></div>
            <div v-if="context.codes.length"><dt>学校编码</dt><dd>{{ context.codes.join('、') }}</dd></div>
          </dl>
        </section>
      </div>
      <section v-else class="ui-panel ui-empty" aria-labelledby="empty-heading">
        <h2 id="empty-heading">暂无可访问岗位</h2>
        <p>如需办理业务，请联系管理员分配对应学校和岗位。</p>
      </section>
      </template>
    </main>
  </div>
</template>

<style scoped>
.workspace-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.workspace-actions .el-button { margin-left: 0; }
.school-page-list { list-style: none; margin: 0; padding: 1rem; display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 0.75rem; }
.school-page-list li { display: grid; }
.service-card { width: 100%; min-height: 5.25rem; padding: 0.875rem 1rem; border: 1px solid var(--ui-border); border-radius: var(--ui-panel-radius); background: var(--ui-surface); color: var(--ui-text); text-align: left; cursor: pointer; display: grid; gap: 0.35rem; align-content: start; transition: border-color .16s ease, background .16s ease; }
.service-card:hover { border-color: var(--ui-brand); background: var(--ui-brand-soft); }
.service-card:disabled { cursor: not-allowed; opacity: .55; }
.service-card-title { font-weight: 600; }
.service-card-description { color: var(--ui-text-3); line-height: 1.45; }
</style>
