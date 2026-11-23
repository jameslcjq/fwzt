<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { PortalGrant, PortalWorkspace } from './api'
import AccountAdmin from './AccountAdmin.vue'
import BureauAccounts from './BureauAccounts.vue'
import HrSettings from './HrSettings.vue'
import SchoolOverview from './SchoolOverview.vue'
import StatsPage from './StatsPage.vue'
import DialogHost from './DialogHost.vue'
import ToastHost from './ToastHost.vue'
import BureauArchive from './BureauArchive.vue'
import BureauCollect from './BureauCollect.vue'
import BureauSchools from './BureauSchools.vue'
import FundAdmin from './FundAdmin.vue'
import FormFields from './FormFields.vue'
import SystemBackup from './SystemBackup.vue'
import SchoolPageHost from './SchoolPageHost.vue'
import { navigate, route } from './router'
import { actingRoleFor, pageGroups, schoolPages, visibleSchoolPages, type SchoolPage, type SchoolPageKey } from './school-pages'

// The portal shell (UX round 1, 2026-11-18):
// - A side navigation lists everything the account can do at the chosen school, plus the region and platform tools, so
//   no task needs a trip back to the home page first.
// - Every page has its own address (src/web/router.ts): refresh, back, bookmarks and shared links work.
// - The post is chosen automatically per page: the page's most relevant post among those the account holds at this school
//   (D-59 corrected: the account no longer has to switch posts by hand to find a page). The server still authorises by
//   all of the account's posts.
// - The chosen school is remembered for the next visit.
const props = defineProps<{ data: PortalWorkspace; busy: boolean; error: string }>()
const emit = defineEmits<{ change: []; logout: []; expired: [] }>()
const workspaceMain = ref<HTMLElement>()
const menuOpen = ref(false)

const roleNames: Record<string, string> = {
  school_admin: '学校管理员', approver: '审批', school_hr: '人事',
  school_academic: '教务', school_finance: '工资', school_travel: '差旅', school_invoice: '发票', teacher: '教师',
  bureau_admin: '教育局管理员', bureau_operator: '教育局报表操作员',
  fund_admin: '经费年报管理员', fund_operator: '经费年报操作员', platform_admin: '平台管理员',
  bureau_viewer: '教育局浏览员', district_viewer: '片区浏览员',
}
const roleName = (role: string) => roleNames[role] ?? role
const contextKey = (grant: PortalGrant) => grant.scope === 'school' ? 'school:' + grant.schoolUid : grant.scope

// ---- Region and platform tools ----
interface Tool { key: string; label: string; description: string; enabled: boolean }
const tools = computed<Tool[]>(() => [
  // System administrator (platform_admin): strictly accounts/units, system backups, and license center link.
  { key: 'accounts', label: '学校与账号', description: '学校信息、片区、全县账号与岗位权限、密码重置。', enabled: props.data.accountAdmin === true },
  { key: 'backups', label: '数据备份', description: '查看系统数据与附件自动备份状态，或立即手动触发备份。', enabled: props.data.bureauBackup === true },
  // Education bureau (bureau_admin / viewers): business supervision, reports, statistics, HR settings, fund collection and bureau accounts.
  { key: 'bureau-accounts', label: '教育局账号', description: '管理教育局本级及片区浏览账号、分配岗位、重置密码和停用账号。', enabled: props.data.bureauAccounts === true },
  { key: 'hr-settings', label: '人事设置', description: '人事档案的自定义字段、各表格写法的对照表、表格列定义。', enabled: props.data.hrSettings === true },
  { key: 'overview', label: '各校概况', description: '各校人数、编制、档案完整率与全县缺漏汇总明细，可按片区查看和导出。只读。', enabled: props.data.viewer === true },
  { key: 'stats', label: '统计分析', description: '全县或片区的人事统计报表与自定义透视，可按学校分列、导出。只读。', enabled: props.data.viewer === true },
  { key: 'archive', label: '教育局报表', description: '查阅各校上报的报表、月度统计、财务汇总和监管概览。', enabled: props.data.bureauArchive === true },
  { key: 'collect', label: '监管代填', description: '为单独填报的学校代填报表。', enabled: props.data.bureauCollect === true },
  { key: 'schools', label: '上报学校管理', description: '维护教育局月度报表上报学校、上报方式与上报密钥。', enabled: props.data.bureauSchools === true },
  { key: 'fund', label: '经费年报采集', description: '管理采集名单、停用、合并关系和填报进度。', enabled: props.data.fundAdmin === true },
].filter(tool => tool.enabled))

// ---- School context: from the address when on a school page, otherwise the remembered or first school ----
const schools = computed(() => {
  const held = new Set(props.data.session.grants.map(contextKey))
  return props.data.schools.filter(school => held.has('school:' + school.uid))
})
const storageKey = computed(() => 'portal.school.' + props.data.session.user.accountUid)
const remembered = ref<string | null>(window.localStorage.getItem(storageKey.value))
const school = computed(() => {
  const wanted = route.value.name === 'school' ? route.value.schoolUid : remembered.value
  return schools.value.find(item => item.uid === wanted) ?? schools.value[0]
})
watch(school, value => { if (value) { remembered.value = value.uid; window.localStorage.setItem(storageKey.value, value.uid) } }, { immediate: true })
const heldRoles = computed(() => props.data.session.grants.filter(grant => grant.scope === 'school' && grant.schoolUid === school.value?.uid).map(grant => grant.role))
const shownModules = computed(() => school.value?.modules === undefined ? undefined : [...school.value.modules, ...(school.value.expiredModules ?? [])])
const schoolInitialized = ref(false)
let initStatusSeq = 0
async function refreshInitStatus() {
  const seq = ++initStatusSeq
  const uid = school.value?.uid
  if (!uid || (!heldRoles.value.includes('school_hr') && !heldRoles.value.includes('school_admin'))) {
    schoolInitialized.value = false
    return
  }
  try {
    const res = await fetch('/api/schools/' + encodeURIComponent(uid) + '/registers/status', { credentials: 'same-origin', cache: 'no-store' })
    if (seq !== initStatusSeq) return
    if (res.ok) {
      const data = await res.json() as { initialized?: boolean }
      if (seq !== initStatusSeq) return
      schoolInitialized.value = Boolean(data?.initialized)
    }
  } catch { /* ignore */ }
}
watch(school, () => { void refreshInitStatus() }, { immediate: true })
const onInitUpdated = () => { void refreshInitStatus() }
onMounted(() => window.addEventListener('hr-init-updated', onInitUpdated))
onUnmounted(() => window.removeEventListener('hr-init-updated', onInitUpdated))

const allAllowedPages = computed(() => school.value ? visibleSchoolPages(heldRoles.value, shownModules.value) : [])
// Once the school has completed the 3-table onboarding (initialized = true), hide the 初始化 menu item automatically.
const pages = computed(() => allAllowedPages.value.filter(page => !(page.key === 'import' && schoolInitialized.value)))
const grouped = computed(() => pageGroups.map(group => ({ group, pages: pages.value.filter(page => page.group === group) })).filter(entry => entry.pages.length))

// ---- What is open ----
const openPage = computed<SchoolPage | undefined>(() => {
  const r = route.value
  if (r.name !== 'school') return undefined
  return pages.value.find(page => page.key === r.page as SchoolPageKey)
})
const openTool = computed(() => { const r = route.value; return r.name === 'tool' ? tools.value.find(tool => tool.key === r.tool) : undefined })
const actingRole = computed(() => openPage.value ? actingRoleFor(openPage.value, heldRoles.value) : undefined)
const readOnlyPage = computed(() => Boolean(openPage.value && school.value?.expiredModules?.includes(openPage.value.module)))
// An address this account cannot use (another school, a page its posts do not reach) falls back to the home page.
watch([route, pages, tools], () => {
  if ((route.value.name === 'school' && !openPage.value) || (route.value.name === 'tool' && !openTool.value)) navigate({ name: 'home' }, { replace: true })
}, { immediate: true })

// ---- Context bar ----
const regionGrant = computed(() => props.data.session.grants.find(grant => grant.scope === 'region') ?? props.data.session.grants.find(grant => grant.scope === 'platform'))
const scopeText = computed(() => openTool.value ? (regionGrant.value?.scope === 'platform' ? '本地区平台' : props.data.region.name) : school.value?.name ?? props.data.region.name)
const roleText = computed(() => {
  if (openTool.value) return [...new Set(props.data.session.grants.filter(grant => grant.scope !== 'school').map(grant => roleName(grant.role)))].join('、')
  if (actingRole.value) return roleName(actingRole.value)
  return [...new Set(heldRoles.value.map(roleName))].join('、')
})

// ---- 最近办理: the last few pages this account opened at this school, newest first ----
const recentKey = computed(() => 'portal.recent.' + props.data.session.user.accountUid)
const recentKeys = ref<string[]>((() => { try { const value: unknown = JSON.parse(window.localStorage.getItem(recentKey.value) ?? '[]'); return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [] } catch { return [] } })())
watch(openPage, page => {
  if (!page || !school.value) return
  const key = school.value.uid + ':' + page.key
  recentKeys.value = [key, ...recentKeys.value.filter(item => item !== key)].slice(0, 6)
  window.localStorage.setItem(recentKey.value, JSON.stringify(recentKeys.value))
})
const recentPages = computed(() => recentKeys.value.filter(key => key.startsWith((school.value?.uid ?? '') + ':'))
  .map(key => pages.value.find(page => page.key === key.slice(key.indexOf(':') + 1))).filter((page): page is SchoolPage => Boolean(page)).slice(0, 4))

// An account with exactly one thing to do (a teacher with only 我的工资, say) lands on it instead of a home page with one card.
if (route.value.name === 'home' && pages.value.length === 1 && !tools.value.length && school.value) {
  navigate({ name: 'school', schoolUid: school.value.uid, page: pages.value[0].key, sub: null }, { replace: true })
}

// Logging out leaves the page address behind; the next person to sign in on this browser starts at the home page.
function logout() {
  navigate({ name: 'home' }, { replace: true })
  emit('logout')
}

function go(target: Parameters<typeof navigate>[0]) {
  menuOpen.value = false
  navigate(target)
  void nextTick(() => workspaceMain.value?.focus())
}
const openSchoolPage = (page: SchoolPage) => school.value && go({ name: 'school', schoolUid: school.value.uid, page: page.key, sub: null })
function chooseSchool(event: Event) {
  if (!(event.currentTarget instanceof HTMLSelectElement)) return
  const uid = event.currentTarget.value
  remembered.value = uid
  // Stay on the same kind of page at the other school when it offers it.
  if (openPage.value) go({ name: 'school', schoolUid: uid, page: openPage.value.key, sub: null })
  else if (route.value.name !== 'home') go({ name: 'home' })
}
const isCurrent = (page: SchoolPage) => openPage.value?.key === page.key
</script>

<template>
  <div class="ui-portal">
    <a class="ui-skip" href="#workspace-main">跳到页面内容</a>
    <header class="ui-topbar">
      <div class="ui-topbar-inner">
        <button type="button" class="menu-toggle" :aria-expanded="menuOpen" aria-controls="portal-nav" @click="menuOpen = !menuOpen">菜单</button>
        <a class="ui-brand" href="/" @click.prevent="go({ name: 'home' })">
          <span class="ui-brand-emblem" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
              <path d="m3 9 9-5 9 5-9 5-9-5Zm4 2.5V16l5 2.5 5-2.5v-4.5M21 9v5" />
            </svg>
          </span>
          老九办公云平台
        </a>
        <details class="ui-account">
          <summary>{{ data.session.user.displayName }}</summary>
          <div class="ui-account-menu">
            <button type="button" :disabled="busy" @click="emit('change')">修改密码</button>
            <button type="button" :disabled="busy" @click="logout">退出登录</button>
          </div>
        </details>
      </div>
    </header>
    <div class="ui-context">
      <div class="ui-context-inner">
        <span class="ui-context-cell region-cell"><span class="ui-context-label">地区</span>{{ data.region.name }}</span>
        <label v-if="!openTool && schools.length > 1" class="ui-context-cell">
          <span class="ui-context-label">学校</span>
          <select aria-label="当前学校" :value="school?.uid" :disabled="busy" @change="chooseSchool">
            <option v-for="item in schools" :key="item.uid" :value="item.uid">{{ item.name }}</option>
          </select>
        </label>
        <span v-else class="ui-context-cell"><span class="ui-context-label">{{ openTool ? '范围' : '学校' }}</span>{{ scopeText }}</span>
        <span v-if="roleText" class="ui-context-cell"><span class="ui-context-label">岗位</span>{{ roleText }}</span>
      </div>
    </div>

    <div class="portal-body">
      <nav id="portal-nav" class="portal-nav" :class="{ open: menuOpen }" aria-label="功能导航">
        <a class="nav-item" :class="{ current: route.name === 'home' }" :aria-current="route.name === 'home' ? 'page' : undefined" href="/" @click.prevent="go({ name: 'home' })">首页</a>
        <template v-for="entry in grouped" :key="entry.group">
          <p class="nav-group">{{ entry.group }}</p>
          <a v-for="page in entry.pages" :key="page.key" class="nav-item" :class="{ current: isCurrent(page) }" :aria-current="isCurrent(page) ? 'page' : undefined"
            :href="'/w/school/' + encodeURIComponent(school?.uid ?? '') + '/' + page.key" @click.prevent="openSchoolPage(page)">{{ page.label }}</a>
        </template>
        <template v-if="tools.length || (data.platformAdmin && data.licenseAdminUrl)">
          <p class="nav-group">教育局与平台</p>
          <a v-for="tool in tools" :key="tool.key" class="nav-item" :class="{ current: openTool?.key === tool.key }" :aria-current="openTool?.key === tool.key ? 'page' : undefined"
            :href="'/w/tools/' + tool.key" @click.prevent="go({ name: 'tool', tool: tool.key })">{{ tool.label }}</a>
          <a v-if="data.platformAdmin && data.licenseAdminUrl" class="nav-item" :href="data.licenseAdminUrl" target="_blank" rel="noopener noreferrer">授权系统 ↗</a>
        </template>
      </nav>

      <main id="workspace-main" ref="workspaceMain" class="ui-workspace portal-main" tabindex="-1">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <BureauArchive v-if="openTool?.key === 'archive'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <BureauCollect v-else-if="openTool?.key === 'collect'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <BureauSchools v-else-if="openTool?.key === 'schools'" :backup="false" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <SystemBackup v-else-if="openTool?.key === 'backups'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <FundAdmin v-else-if="openTool?.key === 'fund'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <FormFields v-else-if="openTool?.key === 'forms'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <AccountAdmin v-else-if="openTool?.key === 'accounts'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <BureauAccounts v-else-if="openTool?.key === 'bureau-accounts'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <HrSettings v-else-if="openTool?.key === 'hr-settings'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <SchoolOverview v-else-if="openTool?.key === 'overview'" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <section v-else-if="openTool?.key === 'stats'" class="ui-panel stats-tool"><StatsPage base="/api/platform/view" :multi-school="true" title="统计分析" @close="go({ name: 'home' })" @expired="emit('expired')" /></section>
        <SchoolPageHost v-else-if="openPage && school && actingRole" :key="school.uid + ':' + openPage.key" :school-uid="school.uid" :school-name="school.name"
          :page-key="openPage.key" :read-only="readOnlyPage" :roles="heldRoles" @close="go({ name: 'home' })" @expired="emit('expired')" />
        <template v-else>
          <div class="ui-page-head">
            <h1>{{ school ? school.name : '首页' }}</h1>
            <p>点击下面的事项开始办理，随时可以从菜单切换到别的事项。</p>
          </div>
          <section v-if="recentPages.length" class="home-group" aria-labelledby="group-recent">
            <h2 id="group-recent">最近办理</h2>
            <div class="recent-list">
              <button v-for="page in recentPages" :key="page.key" type="button" class="recent-chip" :disabled="busy" @click="openSchoolPage(page)">{{ page.label }}</button>
            </div>
          </section>
          <section v-for="entry in grouped" :key="entry.group" class="home-group" :aria-labelledby="'group-' + entry.group">
            <h2 :id="'group-' + entry.group">{{ entry.group }}</h2>
            <ul class="school-page-list">
              <li v-for="page in entry.pages" :key="page.key">
                <button type="button" class="service-card" :disabled="busy" @click="openSchoolPage(page)">
                  <span class="service-card-title">{{ page.label }}</span>
                  <span class="service-card-description">{{ page.description }}</span>
                </button>
              </li>
            </ul>
          </section>
          <section v-if="tools.length || (data.platformAdmin && data.licenseAdminUrl)" class="home-group" aria-labelledby="group-tools">
            <h2 id="group-tools">教育局与平台</h2>
            <ul class="school-page-list">
              <li v-for="tool in tools" :key="tool.key">
                <button type="button" class="service-card" :disabled="busy" @click="go({ name: 'tool', tool: tool.key })">
                  <span class="service-card-title">{{ tool.label }}</span>
                  <span class="service-card-description">{{ tool.description }}</span>
                </button>
              </li>
              <li v-if="data.platformAdmin && data.licenseAdminUrl">
                <a class="service-card service-card-link" :href="data.licenseAdminUrl" target="_blank" rel="noopener noreferrer">
                  <span class="service-card-title">授权系统 ↗</span>
                  <span class="service-card-description">打开独立授权系统，管理软件试用、正式授权与激活记录。</span>
                </a>
              </li>
            </ul>
          </section>
          <section v-if="!grouped.length && !tools.length && !(data.platformAdmin && data.licenseAdminUrl)" class="ui-panel ui-empty" aria-labelledby="empty-heading">
            <h2 id="empty-heading">暂无可办理的事项</h2>
            <p>你的账号还没有分配学校或岗位，请联系学校管理员。</p>
          </section>
        </template>
      </main>
    </div>
    <ToastHost />
    <DialogHost />
  </div>
</template>

<style scoped>
.ui-brand { color: inherit; text-decoration: none; }
.ui-account { margin-left: auto; }
.menu-toggle { display: none; background: transparent; color: inherit; border: 1px solid rgba(255, 255, 255, .55); border-radius: 6px; padding: 0.3rem 0.7rem; font: inherit; cursor: pointer; }
.portal-body { width: min(100%, 1392px); margin-inline: auto; display: grid; grid-template-columns: 200px minmax(0, 1fr); align-items: start; }
.portal-nav { position: sticky; top: 0; padding: 20px 12px 20px 24px; display: grid; gap: 2px; max-height: 100vh; overflow-y: auto; }
.nav-group { margin: 14px 0 4px; padding-left: 10px; font-size: 12px; color: var(--ui-text-3); }
.nav-item { display: block; padding: 7px 10px; border-radius: 6px; color: var(--ui-text); text-decoration: none; border-left: 3px solid transparent; }
.nav-item:hover { background: var(--ui-brand-soft); }
.nav-item.current { background: var(--ui-brand-soft); color: var(--ui-brand); font-weight: 600; border-left-color: var(--ui-brand); }
.portal-main { width: auto; margin: 0; min-width: 0; }
.home-group { margin-top: 18px; }
.stats-tool { padding: 1rem; }
.recent-list { display: flex; flex-wrap: wrap; gap: 8px; }
.recent-chip { border: 1px solid var(--ui-border); background: var(--ui-surface); border-radius: 999px; padding: 6px 14px; font: inherit; cursor: pointer; color: var(--ui-text); }
.recent-chip:hover { border-color: var(--ui-brand); color: var(--ui-brand); }
.home-group h2 { margin: 0 0 8px; font-size: 14px; color: var(--ui-text-2, #374151); }
.school-page-list { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: 0.75rem; }
.school-page-list li { display: grid; }
.service-card { width: 100%; min-height: 5.25rem; padding: 0.875rem 1rem; border: 1px solid var(--ui-border); border-radius: var(--ui-panel-radius); background: var(--ui-surface); color: var(--ui-text); text-align: left; cursor: pointer; display: grid; gap: 0.35rem; align-content: start; transition: border-color .16s ease, background .16s ease; }
.service-card-link { text-decoration: none; box-sizing: border-box; }
.service-card:hover { border-color: var(--ui-brand); background: var(--ui-brand-soft); }
.service-card:disabled { cursor: not-allowed; opacity: .55; }
.service-card-title { font-weight: 600; }
.service-card-description { color: var(--ui-text-3); line-height: 1.45; }
@media (max-width: 900px) {
  .menu-toggle { display: inline-block; min-height: 44px; }
  .portal-body { grid-template-columns: minmax(0, 1fr); }
  .portal-nav { display: none; position: static; max-height: none; padding: 8px 16px 12px; border-bottom: 1px solid var(--ui-border); background: var(--ui-surface); }
  .portal-nav.open { display: grid; }
  .nav-item { min-height: 44px; display: flex; align-items: center; }
}
/* Phones (UX round 3): the context bar keeps to one line by dropping the region name, and text is 15px as the design spec
   asks for staff and teachers reading on a phone. */
@media (max-width: 680px) {
  .region-cell { display: none; }
  .portal-main { font-size: 15px; }
  .service-card { min-height: 0; }
  .service-card-description { display: none; }
  .school-page-list { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.5rem; }
}
</style>
