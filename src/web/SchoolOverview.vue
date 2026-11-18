<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import { isRecord } from './api'

// 各校概况 (2026-11-18): read-only figures per school for 教育局浏览员, 片区浏览员 and the administrators — people on the
// roll, current status, established posts, accounts — with a 片区 filter and totals. Nothing can be changed here.
const emit = defineEmits<{ close: []; expired: [] }>()
interface School { schoolUid: string; name: string; status: string; districtName: string | null; codes: Record<string, string>; people: number; byStatus: Record<string, number>; established: { yes: number; no: number; unknown: number }; accounts: number; hrRows: number }
interface Total { schools: number; people: number; byStatus: Record<string, number>; established: { yes: number; no: number; unknown: number }; accounts: number }
const districts = ref<{ districtUid: string; name: string }[]>([])
const regionWide = ref(true)
const districtUid = ref('')
const search = ref('')
const schools = ref<School[]>([])
const total = ref<Total | null>(null)
const busy = ref(false)
const error = ref('')
const statuses = computed(() => [...new Set(schools.value.flatMap(school => Object.keys(school.byStatus)))].sort((a, b) => (a === '在职' ? -1 : b === '在职' ? 1 : a.localeCompare(b, 'zh-CN'))))
const shown = computed(() => schools.value.filter(school => !search.value.trim() || school.name.includes(search.value.trim())))
const statusNames: Record<string, string> = { active: '启用', inactive: '停用', unverified: '待核实' }

async function get(path: string) {
  const response = await fetch('/api/platform/view/' + path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) throw new Error(response.status === 403 ? '当前岗位不能查看各校概况。' : '暂时无法读取，请稍后再试。')
  return data
}
async function load() {
  busy.value = true
  error.value = ''
  try {
    const data = await get('overview' + (districtUid.value ? '?districtUid=' + encodeURIComponent(districtUid.value) : ''))
    if (!isRecord(data) || !Array.isArray(data.schools) || !isRecord(data.total)) throw new Error('读取失败')
    schools.value = data.schools as School[]
    total.value = data.total as unknown as Total
  } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '读取失败' } finally { busy.value = false }
}
watch(districtUid, () => { void load() })
onMounted(async () => {
  try {
    const data = await get('districts')
    if (isRecord(data) && Array.isArray(data.districts)) districts.value = data.districts as typeof districts.value
    regionWide.value = isRecord(data) && data.regionWide === true
  } catch { /* the overview below reports its own error */ }
  await load()
})
</script>

<template>
  <section class="ui-panel overview" aria-labelledby="overview-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="overview-title">各校概况</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="overview-body">
      <p class="hint">只读。人数取各校当前在册人员，状态和编制取每人最新的“编制与在岗”记录。</p>
      <div class="filter-bar">
        <div v-if="districts.length" class="ui-field"><label for="ov-district">片区</label>
          <select id="ov-district" v-model="districtUid" :disabled="busy"><option v-if="regionWide" value="">全县</option><option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option></select></div>
        <div class="ui-field"><label for="ov-search">按学校名称查找</label><ElInput id="ov-search" v-model="search" clearable /></div>
      </div>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <dl v-if="total" class="totals">
        <div><dt>学校</dt><dd>{{ total.schools }}</dd></div>
        <div><dt>在册人员</dt><dd>{{ total.people }}</dd></div>
        <div v-for="status in statuses" :key="status"><dt>{{ status }}</dt><dd>{{ total.byStatus[status] ?? 0 }}</dd></div>
        <div><dt>在编</dt><dd>{{ total.established.yes }}</dd></div>
        <div><dt>账号</dt><dd>{{ total.accounts }}</dd></div>
      </dl>
      <div class="ui-table-wrap"><table>
        <thead><tr><th scope="col">学校</th><th scope="col">片区</th><th scope="col">财政编码</th><th scope="col" class="num">在册人员</th>
          <th v-for="status in statuses" :key="status" scope="col" class="num">{{ status }}</th><th scope="col" class="num">在编</th><th scope="col" class="num">账号</th><th scope="col">状态</th></tr></thead>
        <tbody>
          <tr v-for="school in shown" :key="school.schoolUid">
            <th scope="row">{{ school.name }}</th><td>{{ school.districtName ?? '—' }}</td><td>{{ school.codes.finance_code ?? '—' }}</td><td class="num">{{ school.people }}</td>
            <td v-for="status in statuses" :key="status" class="num">{{ school.byStatus[status] ?? 0 }}</td><td class="num">{{ school.established.yes }}</td><td class="num">{{ school.accounts }}</td>
            <td>{{ statusNames[school.status] ?? school.status }}</td>
          </tr>
          <tr v-if="!shown.length && !busy"><td :colspan="6 + statuses.length">{{ schools.length ? '没有符合条件的学校。' : '这个范围里还没有学校。' }}</td></tr>
        </tbody>
      </table></div>
    </div>
  </section>
</template>

<style scoped>
.overview-body { padding: 1rem; display: grid; gap: 0.75rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); }
.totals { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; margin: 0; }
.totals div { display: grid; }
.totals dt { color: var(--ui-text-3, #6b7280); font-size: 12px; }
.totals dd { margin: 0; font-size: 1.25rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0; }
</style>
