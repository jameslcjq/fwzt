<script setup lang="ts">
import { ElButton } from 'element-plus'
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ApiError } from './api'
import { formatTime } from './format-time'
import {
  archiveSections, bureauApi, type ArchiveReport, type BureauFinancialOverview, type BureauMonthlyStatus,
  type BureauReportView, type BureauStatusMatrix, type BureauSupervision, type ReportSummary,
} from './bureau-api'
import BureauFinancialOverviewPanel from './BureauFinancialOverview.vue'
import BureauMonthlyStatusPanel from './BureauMonthlyStatus.vue'
import BureauStatusMatrixPanel from './BureauStatusMatrix.vue'
import BureauSupervisionPanel from './BureauSupervision.vue'
import BureauReportTables from './BureauReportTables.vue'

type StatisticsPanel = { kind: 'monthly'; data: BureauMonthlyStatus } | { kind: 'matrix'; data: BureauStatusMatrix } |
  { kind: 'finance'; data: BureauFinancialOverview } | { kind: 'supervision'; data: BureauSupervision }

const emit = defineEmits<{ close: []; expired: [] }>()
const filter = ref('')
const currentMonth = ref('')
const pageStarts = ref<(string | null)[]>([null])
const index = ref(0)
const nextCursor = ref<string | null>(null)
const reports = ref<ReportSummary[]>([])
const view = ref<BureauReportView>('archive')
const currentReportsAvailable = ref(false)
const statistics = ref<StatisticsPanel | null>(null)
const matrixMonths = ref(12)
const selected = ref<ArchiveReport | null>(null)
const section = ref<typeof archiveSections[number][0]>('expense_detail')
const title = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const busy = ref(false)
const error = ref('')
let disposed = false

// UX round 2 (2026-11-18): the five ways of looking at the reports are tabs that load by themselves; the month starts at
// last month (the month schools have just reported), so the page shows something useful without any clicks.
type Tab = 'list' | 'monthly' | 'finance' | 'matrix' | 'supervision'
const tabs: [Tab, string][] = [['list', '报表列表'], ['monthly', '月度统计'], ['finance', '财务汇总'], ['matrix', '多月上报情况'], ['supervision', '监管概览']]
const tab = ref<Tab>('list')
function lastMonth() {
  const now = new Date()
  const date = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0')
}
filter.value = lastMonth()
function refresh() {
  if (tab.value === 'list') return load(filter.value, [null], 0)
  if (!filter.value) { statistics.value = null; return }
  if (tab.value === 'monthly') return loadMonthlyStatus(filter.value)
  if (tab.value === 'finance') return loadFinancialOverview(filter.value)
  if (tab.value === 'matrix') return loadMatrix(filter.value)
  return loadSupervision(filter.value)
}
watch([tab, filter, matrixMonths], () => { void refresh() })
function chooseTab(next: Tab) { tab.value = next }
onMounted(() => {
  title.value?.focus()
  void refresh()
})
onBeforeUnmount(() => { disposed = true })

function sourceLabel(source: ReportSummary['source']) {
  return source === 'api' ? '桌面上报' : '网页填报'
}

function periodLabel(status: string) {
  if (status === 'closed') return '已结账'
  if (status === 'open') return '未结账'
  return status || '—'
}

async function run(task: () => Promise<void>, failureMessage = '暂时无法读取报表归档，请重试。') {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await task()
  } catch (caught) {
    if (disposed) return
    if (caught instanceof ApiError && caught.status === 401) {
      emit('expired')
      return
    }
    if (caught instanceof ApiError && caught.status === 403) {
      reports.value = []
      currentReportsAvailable.value = false
      statistics.value = null
      selected.value = null
      nextCursor.value = null
      index.value = 0
      pageStarts.value = [null]
      error.value = '当前岗位无法查看报表归档。'
      return
    }
    error.value = caught instanceof ApiError && caught.status === 404
      ? '找不到该归档记录。请重新查询。'
      : failureMessage
  } finally {
    busy.value = false
  }
}

async function load(month: string, starts: (string | null)[], page: number, requestedView = view.value) {
  await run(async () => {
    selected.value = null
    const result = await bureauApi.page(month, starts[page], requestedView)
    if (disposed) return
    currentMonth.value = month
    pageStarts.value = starts
    index.value = page
    reports.value = result.reports
    view.value = requestedView
    currentReportsAvailable.value = result.currentReportsAvailable
    nextCursor.value = result.nextCursor
    statistics.value = null
  })
}

function changeView(event: Event) {
  const select = event.currentTarget
  if (!(select instanceof HTMLSelectElement)) return
  const requested = select.value
  select.value = view.value
  if (requested !== 'archive' && requested !== 'current') return
  if (tab.value === 'list') void load(filter.value, [null], 0, requested)
  else { view.value = requested; void refresh() }
}

async function loadMonthlyStatus(month: string) {
  if (!month) return
  await run(async () => {
    selected.value = null
    const result = await bureauApi.monthlyStatus(month, view.value)
    if (disposed) return
    statistics.value = { kind: 'monthly', data: result }
  })
}

async function loadMatrix(month: string) {
  if (!month) return
  await run(async () => {
    selected.value = null
    const result = await bureauApi.statusMatrix(month, matrixMonths.value, view.value)
    if (disposed) return
    statistics.value = { kind: 'matrix', data: result }
  })
}

async function loadFinancialOverview(month: string) {
  if (!month) return
  await run(async () => {
    selected.value = null
    const result = await bureauApi.financialOverview(month, view.value)
    if (disposed) return
    statistics.value = { kind: 'finance', data: result }
  })
}

async function loadSupervision(month: string) {
  if (!month) return
  await run(async () => {
    selected.value = null
    const result = await bureauApi.supervision(month, matrixMonths.value, view.value)
    if (disposed) return
    statistics.value = { kind: 'supervision', data: result }
  })
}

function closeStatistics() {
  statistics.value = null
  selected.value = null
  tab.value = 'list'
}

function forward() {
  if (nextCursor.value) void load(currentMonth.value, [...pageStarts.value.slice(0, index.value + 1), nextCursor.value], index.value + 1)
}

async function openReport(uid: string) {
  await run(async () => {
    selected.value = null
    const report = await bureauApi.report(uid, view.value)
    if (disposed) return
    selected.value = report
    section.value = 'expense_detail'
    await nextTick()
    heading.value?.focus()
  })
}

function saveWorkbook({ blob, filename }: { blob: Blob; filename: string }) {
  if (disposed) return
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  try {
    link.click()
  } finally {
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

function exportReport(uid: string) {
  void run(async () => saveWorkbook(await bureauApi.reportWorkbook(uid, view.value)), '暂时无法导出报表，请重试。')
}

function exportUnreported() {
  const panel = statistics.value
  if (panel?.kind !== 'matrix') return
  const summary = panel.data
  void run(async () => saveWorkbook(await bureauApi.unreportedWorkbook(summary.selectedMonth, summary.months.length, view.value)),
    '暂时无法导出名单，请重试。')
}
</script>

<template>
  <div class="ui-archive">
    <div class="ui-archive-head">
      <div class="ui-page-head">
        <h1 ref="title" tabindex="-1">教育局报表</h1>
        <p>查看各校上报的食堂财务报表和统计。默认显示上个月。</p>
      </div>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </div>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <section class="ui-panel" aria-label="教育局报表列表">
      <div class="archive-tabs" role="tablist" aria-label="查看方式">
        <button v-for="[key, label] in tabs" :key="key" type="button" role="tab" :aria-selected="tab === key" :class="{ active: tab === key }"
          :disabled="busy" @click="chooseTab(key)">{{ label }}</button>
      </div>
      <div class="ui-archive-filter">
        <label for="archive-month">月份</label>
        <input id="archive-month" v-model="filter" type="month" :disabled="busy">
        <ElButton v-if="tab === 'list' && filter" text :disabled="busy" @click="filter = ''">看全部月份</ElButton>
        <template v-if="tab === 'matrix' || tab === 'supervision'">
          <label for="archive-matrix-months">往前看</label>
          <select id="archive-matrix-months" v-model.number="matrixMonths" :disabled="busy">
            <option v-for="count in [3, 6, 12, 24]" :key="count" :value="count">{{ count }} 个月</option>
          </select>
        </template>
        <template v-if="currentReportsAvailable">
          <label for="archive-view">数据口径</label>
          <select id="archive-view" :value="view" :disabled="busy" @change="changeView">
            <option value="archive">学校上报的原件</option>
            <option value="current">含后来修改的最新数据</option>
          </select>
        </template>
        <ElButton text :disabled="busy" @click="refresh()">刷新</ElButton>
      </div>
      <p v-if="tab !== 'list' && !filter" class="ui-archive-status">请先选择月份。</p>
      <p v-if="busy" class="ui-archive-status" role="status">正在读取报表…</p>
      <BureauMonthlyStatusPanel v-if="statistics?.kind === 'monthly'" :key="statistics.data.month" :data="statistics.data" :busy="busy"
        :view="view" @open="openReport" @close="closeStatistics" />
      <BureauStatusMatrixPanel v-else-if="statistics?.kind === 'matrix'" :key="statistics.data.selectedMonth + ':' + statistics.data.months.length" :data="statistics.data"
        :busy="busy" :view="view" @open="openReport" @close="closeStatistics" @download="exportUnreported" />
      <BureauFinancialOverviewPanel v-else-if="statistics?.kind === 'finance'" :key="statistics.data.month" :data="statistics.data" :busy="busy"
        :view="view" @close="closeStatistics" />
      <BureauSupervisionPanel v-else-if="statistics?.kind === 'supervision'" :key="statistics.data.selectedMonth + ':' + statistics.data.months.length"
        :data="statistics.data" :busy="busy" :view="view" @open="openReport" @close="closeStatistics" />
      <div v-else-if="reports.length" class="ui-table-wrap">
        <table>
          <thead><tr>
            <th scope="col">学校编码</th><th scope="col">报表学校</th><th scope="col">月份</th>
            <th scope="col">来源</th><th v-if="view === 'current'" scope="col">上报次数</th>
            <th scope="col">期间状态</th><th scope="col">操作</th>
          </tr></thead>
          <tbody>
            <tr v-for="item in reports" :key="item.uid" :class="{ 'is-selected': selected?.uid === item.uid }">
              <td>{{ item.schoolCode }}</td><td>{{ item.schoolName }}</td><td>{{ item.month }}</td>
              <td>{{ sourceLabel(item.source) }}</td>
              <td v-if="view === 'current'">{{ item.revision ? '第 ' + item.revision + ' 次' : '旧系统迁入' }}</td>
              <td>{{ periodLabel(item.periodStatus) }}</td>
              <td><button type="button" class="ui-table-link" :disabled="busy"
                :aria-label="'查看' + item.schoolName + item.month + '报表'" @click="openReport(item.uid)">查看明细</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-else-if="!busy && !error && tab === 'list'" class="ui-archive-status">{{ filter ? filter + ' 还没有学校上报报表。可以换个月份，或点“看全部月份”。' : '还没有任何上报的报表。' }}</p>
      <div v-if="!statistics && (nextCursor || index > 0)" class="ui-archive-pages">
        <ElButton :disabled="busy || index === 0" @click="load(currentMonth, pageStarts, index - 1)">上一页</ElButton>
        <span>第 {{ index + 1 }} 页</span>
        <ElButton :disabled="busy || !nextCursor" @click="forward">下一页</ElButton>
      </div>
    </section>
    <section v-if="selected" class="ui-panel" aria-labelledby="archive-detail-heading">
      <div class="ui-panel-head ui-archive-head">
        <h2 id="archive-detail-heading" ref="heading" tabindex="-1">{{ selected.schoolName }} · {{ selected.month }}</h2>
        <ElButton :disabled="busy" @click="exportReport(selected.uid)">导出 XLSX</ElButton>
      </div>
      <dl class="ui-overview">
        <div><dt>学校编码</dt><dd>{{ selected.schoolCode }}</dd></div>
        <div><dt>报表来源</dt><dd>{{ sourceLabel(selected.source) }}</dd></div>
        <div v-if="view === 'current'"><dt>上报次数</dt><dd>{{ selected.revision ? '第 ' + selected.revision + ' 次' : '旧系统迁入' }}</dd></div>
        <div><dt>上报时间</dt><dd>{{ formatTime(selected.submittedAt) }}</dd></div>
        <div><dt>接收时间</dt><dd>{{ formatTime(selected.receivedAt) }}</dd></div>
      </dl>
      <div class="ui-archive-filter">
        <label for="archive-section">报表明细</label>
        <select id="archive-section" v-model="section">
          <option v-for="[key, label] in archiveSections" :key="key" :value="key">{{ label }}</option>
        </select>
      </div>
      <BureauReportTables :key="section" :section="section" :value="selected.original[section]" />
    </section>
  </div>
</template>

<style scoped>
.archive-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 12px 16px 0; border-bottom: 1px solid var(--ui-border); }
.archive-tabs button { border: 0; background: none; padding: 8px 12px; font: inherit; cursor: pointer; color: var(--ui-text-2, #374151); border-bottom: 2px solid transparent; margin-bottom: -1px; }
.archive-tabs button.active { color: var(--ui-brand); border-bottom-color: var(--ui-brand); font-weight: 600; }
</style>
