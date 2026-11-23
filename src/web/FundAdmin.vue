<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { formatTime } from './format-time'
import { isRecord } from './api'

// Region administrator's view of the fund annual report collection: progress, which schools are switched on (and whether
// they fill everything or only people numbers), merge groups, and the school tokens the desktop software uses.
const emit = defineEmits<{ close: []; expired: [] }>()

interface Row { uid: string; unitName: string; stage: string | null; mergeCenter: string | null; isCenter: boolean; active?: boolean; collectEnabled: boolean; collectScope: string; version: number; submittedAt: string | null; token: string }
const rows = ref<Row[]>([])
const year = ref(0)
const total = ref(0)
const filled = ref(0)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const keyword = ref('')
const unfilledOnly = ref(false)
const showInactive = ref(false)
const rosterText = ref('')
const heading = ref<HTMLElement>()

const inactiveCount = computed(() => rows.value.filter(row => row.active === false).length)
const shown = computed(() => rows.value.filter(row =>
  (showInactive.value || row.active !== false)
  && row.unitName.includes(keyword.value.trim())
  && (!unfilledOnly.value || (row.active !== false && row.collectEnabled && !row.version))
).map(row => ({ ...row,
  isActive: row.active !== false,
  group: row.mergeCenter ? (row.isCenter ? '中心园' : '成员 → ' + row.mergeCenter) : '独立',
  collect: row.active === false ? '已停用' : row.collectEnabled ? (row.collectScope === 'people' ? '仅人员' : '全部') : '未采集',
  state: row.version ? '已报 ' + row.version + ' 次（' + formatTime(row.submittedAt) + '）' : '未填报' })))

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('/api/platform/fund/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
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
  const data = await call('schools')
  if (!isRecord(data) || !Array.isArray(data.schools)) throw new Error('Unexpected response')
  rows.value = data.schools as Row[]
  year.value = Number(data.year)
  total.value = Number(data.total)
  filled.value = Number(data.filled)
}

const setCollect = (row: Row, enabled: boolean, scope?: 'full' | 'people') => run(async () => { await call(`schools/${row.uid}/collect`, 'PUT', { enabled, ...(scope ? { scope } : {}) }); await load() })

async function toggleActive(row: Row, active: boolean) {
  if (!active && !await confirmAction({
    title: '停用学校“' + row.unitName + '”？',
    message: '停用后将同时取消本年度采集，学校不再出现在公开填报和未填报名单中；历史已填报数据保留，可随时恢复启用。',
    confirm: '确认停用',
    danger: true,
  })) return
  void run(async () => {
    await call(`schools/${row.uid}/active`, 'PUT', { active })
    notice.value = active ? `已恢复启用“${row.unitName}”。` : `已停用“${row.unitName}”。`
    await load()
  })
}

function importRoster() {
  // One school per line: 单位名称[,学段[,合并中心园名称[,是否中心园(是/否)]]]
  const schools = rosterText.value.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
    const [unitName, stage, center, isCenter] = line.split(/[,，\t]/).map(part => part.trim())
    return { unitName, ...(stage ? { stage } : {}), ...(center ? { mergeCenter: center } : {}), ...(center ? { isCenter: isCenter === '是' } : {}) }
  })
  void run(async () => { await call('roster', 'POST', { schools }); notice.value = '名单已保存。'; rosterText.value = ''; await load() })
}

onMounted(() => { heading.value?.focus(); void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="fund-admin-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="fund-admin-title" ref="heading" tabindex="-1">经费年报采集（{{ year }} 年度）</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>
    <div class="fund-admin-body">
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <p>应填 {{ total }} 家，已填 {{ filled }} 家。填表地址：<code>/fund/fill</code>（所有学校同一个地址，自行选校）。</p>
      <div class="ui-field"><label for="fund-filter">按名称查找</label><ElInput id="fund-filter" v-model="keyword" clearable /></div>
      <div class="filter-bar">
        <label><input v-model="unfilledOnly" type="checkbox" /> 只看未填报（{{ total - filled }} 家）</label>
        <label v-if="inactiveCount > 0"><input v-model="showInactive" type="checkbox" /> 显示已停用学校（{{ inactiveCount }} 家）</label>
        <a class="el-button el-button--small" href="/api/platform/fund/schools/unfilled-export" download>导出未填报名单</a>
      </div>
      <div class="ui-table-wrap">
        <table>
          <thead><tr><th scope="col">单位</th><th scope="col">学段</th><th scope="col">合并关系</th><th scope="col">采集</th><th scope="col">填报</th><th scope="col">桌面软件密钥</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="row in shown" :key="row.uid" :class="{ 'inactive-row': !row.isActive }">
              <th scope="row">{{ row.unitName }}</th><td>{{ row.stage || '—' }}</td><td>{{ row.group }}</td><td>{{ row.collect }}</td><td>{{ row.state }}</td>
              <td class="token">{{ row.token || '—' }}</td>
              <td class="actions">
                <template v-if="row.isActive">
                  <ElButton size="small" :disabled="busy" @click="setCollect(row, true, 'full')">采集·全部</ElButton>
                  <ElButton size="small" :disabled="busy" @click="setCollect(row, true, 'people')">采集·仅人员</ElButton>
                  <ElButton size="small" :disabled="busy || !row.collectEnabled" @click="setCollect(row, false)">取消采集</ElButton>
                  <ElButton size="small" type="danger" plain :disabled="busy" @click="toggleActive(row, false)">停用</ElButton>
                </template>
                <ElButton v-else size="small" type="primary" plain :disabled="busy" @click="toggleActive(row, true)">恢复启用</ElButton>
              </td>
            </tr>
            <tr v-if="!shown.length"><td colspan="7">名单为空，请先导入名单。</td></tr>
          </tbody>
        </table>
      </div>
      <section class="ui-panel roster" aria-labelledby="fund-roster-title">
        <div class="ui-panel-head"><h2 id="fund-roster-title">维护名单</h2></div>
        <p class="hint">每行一所：单位名称，学段，合并中心园名称，是否中心园（是/否）。后三项可省略；重复导入只更新、不会删除学校。合并关系也可以随时重新导入修改。</p>
        <ElInput v-model="rosterText" type="textarea" :rows="6" :disabled="busy" aria-label="名单" />
        <ElButton type="primary" :disabled="busy || !rosterText.trim()" @click="importRoster">保存名单</ElButton>
      </section>
    </div>
  </section>
</template>

<style scoped>
.fund-admin-body { padding: 1rem; display: grid; gap: 0.75rem; }
.actions { white-space: nowrap; }
.token { font-family: monospace; font-size: 0.75rem; overflow-wrap: anywhere; min-width: 12rem; }
.actions .el-button { margin-left: 0; }
.roster .el-button { margin-left: 0; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; }
.filter-bar a.el-button { text-decoration: none; }
.roster { padding: 1rem; display: grid; gap: 0.75rem; max-width: 44rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
.inactive-row { opacity: 0.65; }
</style>
