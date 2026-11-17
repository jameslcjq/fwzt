<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import GenericTable, { type Column } from './GenericTable.vue'
import { isRecord } from './api'

// Region administrator's view of the fund annual report collection: progress, which schools are switched on (and whether
// they fill everything or only people numbers), merge groups, and the school tokens the desktop software uses.
const emit = defineEmits<{ close: []; expired: [] }>()

interface Row { uid: string; unitName: string; stage: string | null; mergeCenter: string | null; isCenter: boolean; collectEnabled: boolean; collectScope: string; version: number; submittedAt: string | null; token: string }
const rows = ref<Row[]>([])
const year = ref(0)
const total = ref(0)
const filled = ref(0)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const keyword = ref('')
const rosterText = ref('')
const heading = ref<HTMLElement>()

const columns: Column[] = [
  { key: 'unitName', label: '单位' }, { key: 'stage', label: '学段' }, { key: 'group', label: '合并关系' }, { key: 'collect', label: '采集' },
  { key: 'state', label: '填报' }, { key: 'token', label: '学校令牌', format: value => value ? String(value) : '—' },
]
const shown = computed(() => rows.value.filter(row => row.unitName.includes(keyword.value.trim())).map(row => ({ ...row,
  group: row.mergeCenter ? (row.isCenter ? '中心园' : '成员 → ' + row.mergeCenter) : '独立', collect: row.collectEnabled ? (row.collectScope === 'people' ? '仅人员' : '全部') : '未采集',
  state: row.version ? '已报 ' + row.version + ' 次（' + row.submittedAt + '）' : '未填报' })))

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
      <ElButton @click="emit('close')">返回工作台</ElButton>
    </header>
    <div class="fund-admin-body">
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>
      <p>应填 {{ total }} 家，已填 {{ filled }} 家。填表地址：<code>/fund/fill</code>（所有学校同一个地址，自行选校）。</p>
      <div class="ui-field"><label for="fund-filter">按名称查找</label><ElInput id="fund-filter" v-model="keyword" clearable /></div>
      <GenericTable :columns="columns" :rows="shown" empty="名单为空，请先导入名单。" />
      <ul class="row-actions">
        <li v-for="row in shown" :key="row.uid">
          <span>{{ row.unitName }}</span>
          <ElButton size="small" :disabled="busy" @click="setCollect(row, true, 'full')">采集·全部</ElButton>
          <ElButton size="small" :disabled="busy" @click="setCollect(row, true, 'people')">采集·仅人员</ElButton>
          <ElButton size="small" :disabled="busy || !row.collectEnabled" @click="setCollect(row, false)">取消采集</ElButton>
        </li>
      </ul>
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
.row-actions { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; }
.row-actions li { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.row-actions .el-button, .roster .el-button { margin-left: 0; }
.roster { padding: 1rem; display: grid; gap: 0.75rem; max-width: 44rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
</style>
