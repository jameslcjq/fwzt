<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import GenericTable, { type Column } from './GenericTable.vue'
import SidePanel from './SidePanel.vue'
import { isRecord } from './api'
import type { PivotAggregation, PivotConfig, PivotResult, StatReportDef, StatReportResult, StatReportRow } from '../shared/stats'

// 统计分析 (2026-11-18), ported from the 工资报账 desktop: 17 reports (政府样表 and 自由统计) plus 自定义透视, on the 人事信息
// data of the schools in view. `base` is the API prefix: one school's /api/schools/<uid>/statistics, or the viewers'
// /api/platform/view (then the page offers a 片区 and school filter and can split the free reports by school).
// Clicking a number lists the people behind it; identity numbers, phones and addresses are never sent to the page.
const props = defineProps<{ base: string; multiSchool: boolean; title?: string }>()
const emit = defineEmits<{ expired: []; close: [] }>()
const reports = ref<StatReportDef[]>([])
const pivotFields = ref<string[]>([])
const pivotWorksheetId = ref('hr-info')
const selected = ref('')
const mode = ref<'report' | 'pivot'>('report')
const result = ref<StatReportResult | null>(null)
const sourceRows = ref(0)
const sources = ref<{ archivePeople: number; migratedPeople: number }>({ archivePeople: 0, migratedPeople: 0 })
const busy = ref(false)
const error = ref('')
// Viewer filters.
const districts = ref<{ districtUid: string; name: string }[]>([])
const schools = ref<{ schoolUid: string; name: string; districtUid: string | null }[]>([])
const districtUid = ref('')
const schoolUid = ref('')
const bySchool = ref(false)
const shownSchools = computed(() => schools.value.filter(school => !districtUid.value || school.districtUid === districtUid.value))
const groups = computed(() => ['政府样表', '自由统计'].map(category => ({ category, items: reports.value.filter(report => report.category === category) })).filter(group => group.items.length))
const current = computed(() => reports.value.find(report => report.id === selected.value))

function query(extra: Record<string, string> = {}) {
  const params = new URLSearchParams()
  if (props.multiSchool) {
    if (districtUid.value) params.set('districtUid', districtUid.value)
    if (schoolUid.value) params.set('schoolUid', schoolUid.value)
  }
  for (const [key, value] of Object.entries(extra)) params.set(key, value)
  const text = params.toString()
  return text ? '?' + text : ''
}
async function get(path: string) {
  const response = await fetch(props.base + path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : response.status === 403 ? '当前岗位不能查看统计。' : '暂时无法统计，请稍后再试。')
  return data
}
let activeRuns = 0
async function run(action: () => Promise<void>) {
  activeRuns += 1
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法统计。' } finally {
    activeRuns -= 1
    if (activeRuns <= 0) { activeRuns = 0; busy.value = false }
  }
}
let reportSeq = 0
let drillSeq = 0
async function loadReport() {
  if (!selected.value) return
  const seq = ++reportSeq
  drillSeq += 1
  const splitting = props.multiSchool && bySchool.value && current.value?.category === '自由统计'
  const data = await get('/stats/' + encodeURIComponent(selected.value) + query(splitting ? { bySchool: '1' } : {}))
  if (seq !== reportSeq) return
  if (!isRecord(data) || !isRecord(data.result)) throw new Error('统计结果读取失败')
  result.value = data.result as unknown as StatReportResult
  sourceRows.value = Number(data.sourceRows ?? 0)
  const from = isRecord(data.sources) ? data.sources : {}
  sources.value = { archivePeople: Number(from.archivePeople ?? 0), migratedPeople: Number(from.migratedPeople ?? 0) }
}
function choose(report: StatReportDef) { selected.value = report.id; mode.value = 'report' }
watch(districtUid, () => { if (schoolUid.value && !shownSchools.value.some(school => school.schoolUid === schoolUid.value)) schoolUid.value = '' })
watch([selected, districtUid, schoolUid, bySchool], () => { if (mode.value === 'report') void run(loadReport) })

// ---- Drill-down ----
const drill = ref<{ title: string; fields: string[]; people: Record<string, unknown>[] } | null>(null)
function openDrill(row: StatReportRow, columnKey: string) {
  if (row.isSectionHeader) return
  const value = row.values[columnKey]
  if (typeof value !== 'number' || value <= 0) return
  const seq = ++drillSeq
  void run(async () => {
    const data = await get('/stats/' + encodeURIComponent(selected.value) + '/drill' + query({ row: row.key, column: columnKey }))
    if (seq !== drillSeq) return
    if (!isRecord(data) || !Array.isArray(data.people) || !Array.isArray(data.fields)) throw new Error('名单读取失败')
    const column = result.value?.columns.find(item => item.key === columnKey)?.label ?? ''
    drill.value = { title: row.label + (column ? ' · ' + column : '') + '（' + data.people.length + ' 人）', fields: data.fields as string[], people: data.people as Record<string, unknown>[] }
  })
}
const drillColumns = computed<Column[]>(() => (drill.value?.fields ?? []).filter(field => drill.value?.people.some(person => person[field] !== null && person[field] !== '')).map(field => ({ key: field, label: field })))
function exportReport() {
  const splitting = props.multiSchool && bySchool.value && current.value?.category === '自由统计'
  window.location.href = props.base + '/stats/' + encodeURIComponent(selected.value) + '/export' + query(splitting ? { bySchool: '1' } : {})
}

// ---- 自定义透视: one row field, an optional column field, one value with its aggregation, optional filter ----
const pivot = ref({ row: '', column: '', value: '姓名', agg: 'count' as PivotAggregation, filterField: '', filterValue: '' })
const pivotResult = ref<PivotResult | null>(null)
const aggregations: [PivotAggregation, string][] = [['count', '计数'], ['count_distinct', '去重计数'], ['sum', '求和'], ['avg', '平均'], ['max', '最大'], ['min', '最小']]
function pivotConfig(): PivotConfig {
  const field = (fieldName: string) => ({ worksheetId: pivotWorksheetId.value, fieldName })
  return { name: '自定义透视', primaryWorksheetId: pivotWorksheetId.value, joins: [], rows: pivot.value.row ? [field(pivot.value.row)] : [],
    columns: pivot.value.column ? [field(pivot.value.column)] : [], values: [{ ...field(pivot.value.value), agg: pivot.value.agg }],
    filters: pivot.value.filterField && pivot.value.filterValue.trim() ? [{ ...field(pivot.value.filterField), op: 'eq' as const, values: [pivot.value.filterValue.trim()] }] : [],
    showRowSubtotal: false, showRowGrandTotal: true, showColumnGrandTotal: true }
}
async function post(path: string, body: unknown) {
  return fetch(props.base + path + query(), { method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
function runPivot() {
  if (!pivot.value.row) { error.value = '请先选择“按什么分行”'; return }
  void run(async () => {
    const response = await post('/stats-pivot', pivotConfig())
    if (response.status === 401) { emit('expired'); return }
    const data: unknown = await response.json()
    if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '透视失败')
    pivotResult.value = data as PivotResult
  })
}
const pivotColumns = computed<Column[]>(() => pivotResult.value ? [...pivotResult.value.rowDimensions, ...Object.keys(pivotResult.value.rows[0] ?? {}).filter(key => !pivotResult.value?.rowDimensions.includes(key))].map(key => ({ key, label: key })) : [])
function exportPivot() {
  void run(async () => {
    const response = await post('/stats-pivot/export', pivotConfig())
    if (!response.ok) throw new Error('导出失败')
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = '自定义透视.xlsx'
    link.click()
    URL.revokeObjectURL(url)
  })
}

onMounted(() => {
  void run(async () => {
    const data = await get('/stats')
    if (!isRecord(data) || !Array.isArray(data.reports)) throw new Error('统计报表读取失败')
    reports.value = data.reports as StatReportDef[]
    pivotFields.value = Array.isArray(data.pivotFields) ? data.pivotFields as string[] : []
    if (typeof data.pivotWorksheetId === 'string') pivotWorksheetId.value = data.pivotWorksheetId
    if (props.multiSchool) {
      const [districtData, overview] = await Promise.all([get('/districts'), get('/overview')])
      if (isRecord(districtData) && Array.isArray(districtData.districts)) districts.value = districtData.districts as typeof districts.value
      if (isRecord(overview) && Array.isArray(overview.schools)) schools.value = (overview.schools as { schoolUid: string; name: string; districtUid: string | null }[]).map(({ schoolUid, name, districtUid }) => ({ schoolUid, name, districtUid }))
    }
    selected.value = reports.value.find(report => report.category === '自由统计')?.id ?? reports.value[0]?.id ?? ''
  })
})
</script>

<template>
  <section class="stats-page" aria-label="统计分析">
    <header v-if="title" class="ui-panel-head ui-archive-head"><h1>{{ title }}</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div v-if="multiSchool" class="filter-bar">
      <div class="ui-field"><label for="stats-district">片区</label>
        <select id="stats-district" v-model="districtUid" :disabled="busy"><option value="">{{ districts.length ? '全部' : '（未设片区）' }}</option><option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option></select></div>
      <div class="ui-field"><label for="stats-school">学校</label>
        <select id="stats-school" v-model="schoolUid" :disabled="busy"><option value="">全部学校（{{ shownSchools.length }} 所）</option><option v-for="item in shownSchools" :key="item.schoolUid" :value="item.schoolUid">{{ item.name }}</option></select></div>
      <label class="check"><input v-model="bySchool" type="checkbox" :disabled="busy || Boolean(schoolUid) || current?.category !== '自由统计'" /> 按学校分列（自由统计）</label>
    </div>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <div class="stats-body">
      <nav class="report-list" aria-label="统计报表">
        <template v-for="group in groups" :key="group.category">
          <p class="group">{{ group.category }}</p>
          <button v-for="report in group.items" :key="report.id" type="button" :class="{ current: mode === 'report' && selected === report.id }" @click="choose(report)">{{ report.name }}</button>
        </template>
        <p class="group">其他</p>
        <button type="button" :class="{ current: mode === 'pivot' }" @click="mode = 'pivot'">自定义透视</button>
      </nav>

      <div class="report-main">
        <template v-if="mode === 'report'">
          <div class="report-head">
            <div><h2>{{ current?.name ?? '统计报表' }}</h2><p class="hint">{{ current?.description }}<template v-if="result"> 共统计 {{ result.dataCount }} 人（在职）。点数字可查看名单。</template></p></div>
            <ElButton :disabled="busy || !result" @click="exportReport">导出 Excel</ElButton>
          </div>
          <p v-if="busy" role="status">正在统计…</p>
          <p v-else-if="result && !sourceRows" class="hint">这些学校还没有人事档案。在“人事档案”里录入或用“登记表导入导出”导入后就能统计。</p>
          <p v-if="result && sourceRows && sources.migratedPeople" class="hint">数据来源：{{ sources.archivePeople }} 人按人事档案；{{ sources.migratedPeople }} 人还没有建人事档案，按旧系统迁入的人事信息统计。</p>
          <div v-if="result && sourceRows" class="ui-table-wrap">
            <table class="report-table">
              <thead><tr><th scope="col">项目</th><th v-for="column in result.columns" :key="column.key" scope="col" class="num">{{ column.label }}</th></tr></thead>
              <tbody>
                <tr v-for="row in result.rows" :key="row.key" :class="{ total: row.isTotal, section: row.isSectionHeader }">
                  <th scope="row" :style="{ paddingLeft: 8 + row.indent * 16 + 'px' }">{{ row.label }}</th>
                  <td v-for="column in result.columns" :key="column.key" class="num">
                    <button v-if="typeof row.values[column.key] === 'number' && (row.values[column.key] as number) > 0 && !row.isSectionHeader" type="button" class="cell-link" @click="openDrill(row, column.key)">{{ row.values[column.key] }}</button>
                    <span v-else>{{ row.values[column.key] ?? '' }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>

        <template v-else>
          <div class="report-head"><div><h2>自定义透视</h2><p class="hint">在“人事信息”上自己选分行、分列和汇总方式。证件号码、电话、住址不能用于透视。</p></div></div>
          <div class="pivot-form">
            <div class="ui-field"><label for="pv-row">按什么分行</label><select id="pv-row" v-model="pivot.row"><option value="">请选择</option><option v-for="field in pivotFields" :key="field" :value="field">{{ field }}</option></select></div>
            <div class="ui-field"><label for="pv-col">按什么分列（可不选）</label><select id="pv-col" v-model="pivot.column"><option value="">不分列</option><option v-for="field in pivotFields" :key="field" :value="field">{{ field }}</option></select></div>
            <div class="ui-field"><label for="pv-val">汇总哪一列</label><select id="pv-val" v-model="pivot.value"><option v-for="field in pivotFields" :key="field" :value="field">{{ field }}</option></select></div>
            <div class="ui-field"><label for="pv-agg">怎么汇总</label><select id="pv-agg" v-model="pivot.agg"><option v-for="[key, label] in aggregations" :key="key" :value="key">{{ label }}</option></select></div>
            <div class="ui-field"><label for="pv-ff">只看（可不选）</label><select id="pv-ff" v-model="pivot.filterField"><option value="">全部</option><option v-for="field in pivotFields" :key="field" :value="field">{{ field }}</option></select></div>
            <div v-if="pivot.filterField" class="ui-field"><label for="pv-fv">等于</label><input id="pv-fv" v-model="pivot.filterValue" class="text" placeholder="例如：在职" /></div>
          </div>
          <div class="actions"><ElButton type="primary" :disabled="busy" @click="runPivot">生成透视表</ElButton><ElButton :disabled="busy || !pivotResult" @click="exportPivot">导出 Excel</ElButton></div>
          <GenericTable v-if="pivotResult" :columns="pivotColumns" :rows="pivotResult.rows as Record<string, unknown>[]" empty="没有符合条件的数据。" />
        </template>
      </div>
    </div>

    <SidePanel v-if="drill" :title="drill.title" wide @close="drill = null">
      <GenericTable :columns="drillColumns" :rows="drill.people" empty="没有人员。" />
    </SidePanel>
  </section>
</template>

<style scoped>
.stats-page { display: grid; gap: 0.75rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar select, .pivot-form select, .text { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); }
.check { display: inline-flex; gap: 0.35rem; align-items: center; }
.stats-body { display: grid; grid-template-columns: 15rem minmax(0, 1fr); gap: 1rem; align-items: start; }
.report-list { display: grid; gap: 2px; position: sticky; top: 8px; }
.report-list .group { margin: 10px 0 4px; font-size: 12px; color: var(--ui-text-3, #6b7280); }
.report-list button { text-align: left; border: 0; background: none; padding: 6px 8px; border-radius: 6px; font: inherit; cursor: pointer; color: var(--ui-text); border-left: 3px solid transparent; }
.report-list button:hover { background: var(--ui-brand-soft); }
.report-list button.current { background: var(--ui-brand-soft); color: var(--ui-brand); border-left-color: var(--ui-brand); font-weight: 600; }
.report-main { display: grid; gap: 0.75rem; min-width: 0; }
.report-head { display: flex; justify-content: space-between; gap: 1rem; align-items: start; }
.report-head h2 { margin: 0; font-size: 1rem; }
.report-table .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.report-table tr.total th, .report-table tr.total td { font-weight: 600; background: var(--ui-surface-2, #fafbff); }
.report-table tr.section th { font-weight: 600; }
.cell-link { border: 0; background: none; padding: 0; font: inherit; color: var(--ui-brand); text-decoration: underline; cursor: pointer; }
.pivot-form { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; }
.actions { display: flex; gap: 0.5rem; }
.actions .el-button { margin-left: 0; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0.2rem 0 0; }
@media (max-width: 900px) { .stats-body { grid-template-columns: minmax(0, 1fr); } .report-list { position: static; } }
</style>
