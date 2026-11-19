<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'

// 各校概况与全县档案缺漏汇总 (2026-11-18, upgraded 2026-11-19):
// Read-only views for 教育局浏览员, 片区浏览员 and the administrators.
// Tab 1: 各校概况 (people, status, established, accounts, archive completeness rate, drill-down to school detail).
// Tab 2: 全县档案缺漏汇总与明细 (by-field rollup, by-school ranking, person-level missing details without sensitive ID/phone/address, 3-sheet Excel export).
const emit = defineEmits<{ close: []; expired: [] }>()

interface SchoolCompleteness { checked: number; complete: number; incomplete: number; rate: number }
interface School {
  schoolUid: string
  name: string
  status: string
  districtName: string | null
  codes: Record<string, string>
  people: number
  byStatus: Record<string, number>
  established: { yes: number; no: number; unknown: number }
  accounts: number
  hrRows: number
  completeness?: SchoolCompleteness
}
interface Total {
  schools: number
  people: number
  byStatus: Record<string, number>
  established: { yes: number; no: number; unknown: number }
  accounts: number
  completeness?: SchoolCompleteness
}

type RegionPreset = 'default' | 'basicInfo' | 'staffInfo' | 'assessment' | 'custom'
type Scope = 'active' | 'onDuty' | 'offDuty' | 'all'

interface CatalogField { key: string; label: string; group: string; conditionHint?: string }
interface RegionFieldStat {
  key: string
  label: string
  group: string
  conditionHint?: string
  applicableCount: number
  missingCount: number
  missingRate: number
  schoolCount?: number
}
interface SchoolRollup {
  schoolUid: string
  schoolName: string
  districtUid: string | null
  districtName: string | null
  checked: number
  complete: number
  incomplete: number
  rate: number
  totalMissingCells: number
  topMissingFields: { key: string; label: string; count: number }[]
}
interface RegionPersonRow {
  personUid: string
  name: string
  schoolUid: string
  schoolName: string
  districtUid: string | null
  districtName: string | null
  status: string | null
  onDuty: string | null
  postType: string | null
  applicableCount: number
  missingCount: number
  missingFields: { key: string; label: string; group: string; reason?: string }[]
}
interface RegionReport {
  preset: RegionPreset
  scope: Scope
  activeFieldKeys: string[]
  catalog: CatalogField[]
  summary: {
    schoolCount: number
    completeSchoolCount: number
    totalPeople: number
    completePeople: number
    incompletePeople: number
    completenessRate: number
    totalMissingCells: number
  }
  bySchool: SchoolRollup[]
  byField: RegionFieldStat[]
  people: RegionPersonRow[]
}

const activeTab = ref<'overview' | 'completeness'>('overview')
const districts = ref<{ districtUid: string; name: string }[]>([])
const regionWide = ref(true)
const districtUid = ref('')
const search = ref('')
const sortByRate = ref(false)
const schools = ref<School[]>([])
const total = ref<Total | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

// Tab 2 state
const compSchoolUid = ref('')
const compPreset = ref<RegionPreset>('default')
const compScope = ref<Scope>('active')
const compCustomKeys = ref<string[]>([])
const compPickerOpen = ref(false)
const compSelectedFields = ref<string[]>([])
const compOnlyIncomplete = ref(true)
const compKeyword = ref('')
const compPage = ref(1)
const compPageSize = 50
const compReport = ref<RegionReport | null>(null)
const compBusy = ref(false)

const presetOptions: { value: RegionPreset; label: string }[] = [
  { value: 'default', label: '系统常用（统一口径）' },
  { value: 'basicInfo', label: '附件1 基本信息表' },
  { value: 'staffInfo', label: '事业单位信息表' },
  { value: 'assessment', label: '附件4 年度考核表' },
  { value: 'custom', label: '自定义勾选' },
]

const scopeOptions: { value: Scope; label: string }[] = [
  { value: 'active', label: '在职（不含退休）' },
  { value: 'onDuty', label: '仅在岗' },
  { value: 'offDuty', label: '仅不在岗' },
  { value: 'all', label: '全部在册' },
]

const statuses = computed(() =>
  [...new Set(schools.value.flatMap(school => Object.keys(school.byStatus)))]
    .sort((a, b) => (a === '在职' ? -1 : b === '在职' ? 1 : a.localeCompare(b, 'zh-CN'))),
)

const shown = computed(() => {
  const list = schools.value.filter(school => !search.value.trim() || school.name.includes(search.value.trim()))
  if (!sortByRate.value) return list
  return [...list].sort((a, b) => (a.completeness?.rate ?? 100) - (b.completeness?.rate ?? 100) || (b.completeness?.incomplete ?? 0) - (a.completeness?.incomplete ?? 0))
})

const statusNames: Record<string, string> = { active: '启用', inactive: '停用', unverified: '待核实' }

function rateTone(rate: number, checked: number) {
  if (checked === 0) return 'is-neutral'
  if (rate >= 95) return 'is-good'
  if (rate >= 80) return 'is-mid'
  return 'is-low'
}

async function get(path: string) {
  const response = await fetch('/api/platform/view/' + path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) throw new Error(response.status === 403 ? '当前岗位不能查看各校概况。' : '暂时无法读取，请稍后再试。')
  return data
}

let overviewSeq = 0
async function loadOverview() {
  const seq = ++overviewSeq
  busy.value = true
  error.value = ''
  try {
    const data = await get('overview' + (districtUid.value ? '?districtUid=' + encodeURIComponent(districtUid.value) : ''))
    if (seq !== overviewSeq) return
    if (!isRecord(data) || !Array.isArray(data.schools) || !isRecord(data.total)) throw new Error('读取失败')
    schools.value = data.schools as School[]
    total.value = data.total as unknown as Total
  } catch (failure) {
    if (seq !== overviewSeq) return
    if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '读取失败'
  } finally {
    if (seq === overviewSeq) busy.value = false
  }
}

function buildCompletenessQuery() {
  const params = new URLSearchParams()
  if (districtUid.value) params.set('districtUid', districtUid.value)
  if (compSchoolUid.value) params.set('schoolUid', compSchoolUid.value)
  params.set('preset', compPreset.value)
  params.set('scope', compScope.value)
  if (compPreset.value === 'custom' && compCustomKeys.value.length) {
    params.set('fields', compCustomKeys.value.join(','))
  }
  return params.toString()
}

let compSeq = 0
let lastLoadedCompQuery = ''
async function loadCompleteness(force = false) {
  const q = buildCompletenessQuery()
  if (!force && compReport.value && q === lastLoadedCompQuery) return
  const seq = ++compSeq
  compBusy.value = true
  error.value = ''
  try {
    const data = await get('completeness?' + q)
    if (seq !== compSeq) return
    if (!isRecord(data) || !isRecord(data.summary)) throw new Error('读取全县缺漏统计失败')
    compReport.value = data as unknown as RegionReport
    lastLoadedCompQuery = q
    const valid = new Set(compReport.value.byField.map(f => f.key))
    compSelectedFields.value = compSelectedFields.value.filter(k => valid.has(k))
    compPage.value = 1
  } catch (failure) {
    if (seq !== compSeq) return
    if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '读取失败'
  } finally {
    if (seq === compSeq) compBusy.value = false
  }
}

function drillToSchool(schoolUid: string) {
  compSchoolUid.value = schoolUid
  activeTab.value = 'completeness'
}

function toggleCompField(key: string) {
  const idx = compSelectedFields.value.indexOf(key)
  if (idx >= 0) compSelectedFields.value.splice(idx, 1)
  else compSelectedFields.value.push(key)
  compPage.value = 1
}

function toggleCompCustomKey(key: string) {
  const idx = compCustomKeys.value.indexOf(key)
  if (idx >= 0) compCustomKeys.value.splice(idx, 1)
  else compCustomKeys.value.push(key)
}

function applyCompCustom() {
  if (!compCustomKeys.value.length) {
    error.value = '请至少勾选一项要统计的字段'
    return
  }
  compPickerOpen.value = false
  compPreset.value = 'custom'
  void loadCompleteness(true)
}

const groupedCompCatalog = computed(() => {
  const groups = new Map<string, CatalogField[]>()
  for (const item of compReport.value?.catalog ?? []) {
    const list = groups.get(item.group) ?? []
    list.push(item)
    groups.set(item.group, list)
  }
  return [...groups.entries()].map(([group, fields]) => ({ group, fields }))
})

const compMissingFields = computed(() => (compReport.value?.byField ?? []).filter(f => f.missingCount > 0))

const compFilteredPeople = computed(() => {
  const list = compReport.value?.people ?? []
  const q = compKeyword.value.trim()
  const chosen = new Set(compSelectedFields.value)
  return list.filter(p => {
    if (compOnlyIncomplete.value && p.missingCount === 0) return false
    if (chosen.size > 0 && !p.missingFields.some(f => chosen.has(f.key))) return false
    if (q && !p.name.includes(q) && !p.schoolName.includes(q) && !p.missingFields.some(f => f.label.includes(q))) return false
    return true
  })
})

const compTotalPages = computed(() => Math.max(1, Math.ceil(compFilteredPeople.value.length / compPageSize)))
const compPagedPeople = computed(() =>
  compFilteredPeople.value.slice((compPage.value - 1) * compPageSize, compPage.value * compPageSize),
)

// When fields are selected, recompute school table counts for those selected fields so bureau sees which schools miss them most.
const compDisplaySchools = computed(() => {
  const report = compReport.value
  if (!report) return []
  if (!compSelectedFields.value.length) return report.bySchool
  const chosen = new Set(compSelectedFields.value)
  const counts = new Map<string, { checked: number; miss: number }>()
  for (const p of report.people) {
    const acc = counts.get(p.schoolUid) ?? { checked: 0, miss: 0 }
    acc.checked += 1
    if (p.missingFields.some(f => chosen.has(f.key))) acc.miss += 1
    counts.set(p.schoolUid, acc)
  }
  return report.bySchool
    .map(s => {
      const c = counts.get(s.schoolUid) ?? { checked: s.checked, miss: 0 }
      const complete = c.checked - c.miss
      return {
        ...s,
        checked: c.checked,
        complete,
        incomplete: c.miss,
        rate: c.checked ? Math.round((complete / c.checked) * 1000) / 10 : 100,
      }
    })
    .sort((a, b) => b.incomplete - a.incomplete || a.rate - b.rate)
})

async function exportRegionExcel() {
  compBusy.value = true
  error.value = ''
  try {
    const response = await fetch('/api/platform/view/completeness/export?' + buildCompletenessQuery(), {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('导出失败，请稍后重试')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '全县人事档案缺漏汇总与明细.xlsx'
    link.click()
    URL.revokeObjectURL(url)
    notice.value = '已导出全县人事档案缺漏汇总与明细 Excel（含按学校汇总、按字段统计、人员明细 3 张表）。'
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '导出失败'
  } finally {
    compBusy.value = false
  }
}

watch(districtUid, () => {
  compSchoolUid.value = ''
  void loadOverview()
})
watch([activeTab, districtUid, compSchoolUid, compScope, compPreset], ([tab, , , , preset], [, , , , prevPreset]) => {
  if (preset === 'custom' && prevPreset !== 'custom') {
    if (!compCustomKeys.value.length && compReport.value) {
      compCustomKeys.value = [...compReport.value.activeFieldKeys]
    }
    compPickerOpen.value = true
    return
  }
  if (tab !== 'completeness') return
  if (preset === 'custom' && !compCustomKeys.value.length) return
  void loadCompleteness()
})
watch([compOnlyIncomplete, compKeyword], () => { compPage.value = 1 })

onMounted(async () => {
  try {
    const data = await get('districts')
    if (isRecord(data) && Array.isArray(data.districts)) districts.value = data.districts as typeof districts.value
    regionWide.value = isRecord(data) && data.regionWide === true
  } catch { /* overview below reports its own error */ }
  await loadOverview()
})
</script>

<template>
  <section class="ui-panel overview" aria-labelledby="overview-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="overview-title">各校概况与档案完整度</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>

    <div class="overview-body">
      <ToastNotice v-model="notice" />
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

      <div class="ov-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'overview'"
          :class="['ov-tab', activeTab === 'overview' ? 'is-active' : '']"
          @click="activeTab = 'overview'"
        >
          各校概况
        </button>
        <button
          type="button"
          role="tab"
          :aria-selected="activeTab === 'completeness'"
          :class="['ov-tab', activeTab === 'completeness' ? 'is-active' : '']"
          @click="activeTab = 'completeness'"
        >
          全县档案缺漏汇总与明细
          <span
            v-if="total?.completeness && total.completeness.incomplete > 0"
            class="ov-badge is-warn"
          >
            {{ total.completeness.incomplete }} 人有缺项
          </span>
        </button>
      </div>

      <!-- TAB 1: Original School Overview + Completeness Rate -->
      <template v-if="activeTab === 'overview'">
        <p class="hint">只读。人数取各校当前在册人员；档案完整率按全县统一常用口径统计在职人员，点击缺项数字可查看该校人员缺漏明细。</p>
        <div class="filter-bar">
          <div v-if="districts.length" class="ui-field">
            <label for="ov-district">片区</label>
            <select id="ov-district" v-model="districtUid" :disabled="busy">
              <option v-if="regionWide" value="">全县</option>
              <option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="ov-search">按学校名称查找</label>
            <ElInput id="ov-search" v-model="search" clearable />
          </div>
          <label class="inline-check">
            <input v-model="sortByRate" type="checkbox">
            <span>按完整率从低到高排序</span>
          </label>
        </div>

        <dl v-if="total" class="totals">
          <div><dt>学校</dt><dd>{{ total.schools }}</dd></div>
          <div><dt>在册人员</dt><dd>{{ total.people }}</dd></div>
          <div v-for="status in statuses" :key="status"><dt>{{ status }}</dt><dd>{{ total.byStatus[status] ?? 0 }}</dd></div>
          <div><dt>在编</dt><dd>{{ total.established.yes }}</dd></div>
          <div v-if="total.completeness">
            <dt>在职档案完整率</dt>
            <dd :class="rateTone(total.completeness.rate, total.completeness.checked)">
              {{ total.completeness.checked ? `${total.completeness.rate}%` : '—' }}
              <small v-if="total.completeness.checked">（{{ total.completeness.complete }}/{{ total.completeness.checked }}）</small>
            </dd>
          </div>
          <div><dt>账号</dt><dd>{{ total.accounts }}</dd></div>
        </dl>

        <div class="ui-table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">学校</th>
                <th scope="col">片区</th>
                <th scope="col">财政编码</th>
                <th scope="col" class="num">在册人员</th>
                <th v-for="status in statuses" :key="status" scope="col" class="num">{{ status }}</th>
                <th scope="col" class="num">在编</th>
                <th scope="col" class="num">资料齐备/缺项</th>
                <th scope="col" class="num">完整率</th>
                <th scope="col" class="num">账号</th>
                <th scope="col">状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="school in shown" :key="school.schoolUid">
                <th scope="row">{{ school.name }}</th>
                <td>{{ school.districtName ?? '—' }}</td>
                <td>{{ school.codes.finance_code ?? '—' }}</td>
                <td class="num">{{ school.people }}</td>
                <td v-for="status in statuses" :key="status" class="num">{{ school.byStatus[status] ?? 0 }}</td>
                <td class="num">{{ school.established.yes }}</td>
                <td class="num">
                  <template v-if="school.completeness && school.completeness.checked > 0">
                    <span>{{ school.completeness.complete }}</span>
                    <span> / </span>
                    <button
                      type="button"
                      class="drill-link"
                      :class="{ 'is-zero': school.completeness.incomplete === 0 }"
                      @click="drillToSchool(school.schoolUid)"
                    >
                      {{ school.completeness.incomplete }}缺项
                    </button>
                  </template>
                  <span v-else>—</span>
                </td>
                <td class="num">
                  <span
                    v-if="school.completeness && school.completeness.checked > 0"
                    :class="['rate-pill', rateTone(school.completeness.rate, school.completeness.checked)]"
                  >
                    {{ school.completeness.rate }}%
                  </span>
                  <span v-else>—</span>
                </td>
                <td class="num">{{ school.accounts }}</td>
                <td>{{ statusNames[school.status] ?? school.status }}</td>
              </tr>
              <tr v-if="!shown.length && !busy">
                <td :colspan="9 + statuses.length">{{ schools.length ? '没有符合条件的学校。' : '这个范围里还没有学校。' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <!-- TAB 2: County / District Completeness Rollup & Person Details -->
      <template v-else>
        <p class="hint">只读汇总与明细。按统一口径统计全县或片区各校缺漏情况，明细仅显示学校、姓名和缺失字段名称（不含身份证号、电话、住址）。</p>

        <div class="filter-bar">
          <div v-if="districts.length" class="ui-field">
            <label for="c-district">片区</label>
            <select id="c-district" v-model="districtUid" :disabled="compBusy">
              <option v-if="regionWide" value="">全县</option>
              <option v-for="item in districts" :key="item.districtUid" :value="item.districtUid">{{ item.name }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="c-school">学校</label>
            <select id="c-school" v-model="compSchoolUid" :disabled="compBusy">
              <option value="">全部学校（{{ schools.length }}）</option>
              <option v-for="s in schools" :key="s.schoolUid" :value="s.schoolUid">{{ s.name }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="c-preset">核查口径</label>
            <select id="c-preset" v-model="compPreset" :disabled="compBusy">
              <option v-for="p in presetOptions" :key="p.value" :value="p.value">{{ p.label }}</option>
            </select>
          </div>
          <div class="ui-field">
            <label for="c-scope">人员范围</label>
            <select id="c-scope" v-model="compScope" :disabled="compBusy">
              <option v-for="s in scopeOptions" :key="s.value" :value="s.value">{{ s.label }}</option>
            </select>
          </div>
          <div class="c-bar-actions">
            <ElButton v-if="compPreset === 'custom'" size="small" plain :disabled="compBusy" @click="compPickerOpen = true">
              重选字段（{{ compCustomKeys.length }}）
            </ElButton>
            <ElButton size="small" type="primary" plain :disabled="compBusy" @click="exportRegionExcel">
              导出汇总与明细 Excel
            </ElButton>
            <ElButton size="small" text :disabled="compBusy" @click="loadCompleteness(true)">刷新</ElButton>
          </div>
        </div>

        <dl v-if="compReport" class="totals">
          <div><dt>核查学校</dt><dd>{{ compReport.summary.schoolCount }}</dd></div>
          <div><dt>核查人数</dt><dd>{{ compReport.summary.totalPeople }}</dd></div>
          <div><dt>全部齐备</dt><dd class="is-good">{{ compReport.summary.completePeople }}</dd></div>
          <div><dt>存在缺项</dt><dd :class="compReport.summary.incompletePeople > 0 ? 'is-low' : 'is-good'">{{ compReport.summary.incompletePeople }}</dd></div>
          <div>
            <dt>整体完整率</dt>
            <dd :class="rateTone(compReport.summary.completenessRate, compReport.summary.totalPeople)">
              {{ compReport.summary.totalPeople ? `${compReport.summary.completenessRate}%` : '—' }}
            </dd>
          </div>
        </dl>

        <!-- Section 1: By-field stats -->
        <div v-if="compReport" class="ov-card">
          <div class="ov-card-head">
            <div>
              <h3>按字段缺失统计</h3>
              <span class="hint">点击任意字段，下方按学校统计和人员明细自动聚焦该字段</span>
            </div>
            <ElButton v-if="compSelectedFields.length" size="small" text @click="compSelectedFields = []">
              清除字段筛选（已选 {{ compSelectedFields.length }}）
            </ElButton>
          </div>
          <div v-if="compMissingFields.length" class="field-chips">
            <button
              v-for="f in compMissingFields"
              :key="f.key"
              type="button"
              :class="['field-chip', compSelectedFields.includes(f.key) ? 'is-selected' : '']"
              :title="`${f.group} · 适用 ${f.applicableCount} 人，涉及 ${f.schoolCount ?? 0} 所学校`"
              @click="toggleCompField(f.key)"
            >
              <span>{{ f.label }}</span>
              <span class="fc-num">缺 {{ f.missingCount }}人 / {{ f.schoolCount ?? 0 }}校</span>
            </button>
          </div>
          <p v-else class="is-good" style="margin: 0; font-size: 0.9rem">当前范围内所有核查字段均已填写齐备。</p>
        </div>

        <!-- Section 2: By-school ranking -->
        <div v-if="compReport && compDisplaySchools.length > 1" class="ov-card">
          <div class="ov-card-head">
            <h3>按学校汇总统计（{{ compDisplaySchools.length }} 所）</h3>
            <span class="hint">点击学校名称可在下方只看该校人员缺漏明细</span>
          </div>
          <div class="ui-table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width: 3rem">#</th>
                  <th>学校</th>
                  <th>片区</th>
                  <th class="num">核查人数</th>
                  <th class="num">齐备</th>
                  <th class="num">缺项</th>
                  <th class="num">完整率</th>
                  <th>主要缺失字段（前3项）</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(s, idx) in compDisplaySchools" :key="s.schoolUid">
                  <td>{{ idx + 1 }}</td>
                  <td>
                    <button type="button" class="drill-link" @click="compSchoolUid = s.schoolUid">
                      {{ s.schoolName }}
                    </button>
                  </td>
                  <td>{{ s.districtName ?? '—' }}</td>
                  <td class="num">{{ s.checked }}</td>
                  <td class="num">{{ s.complete }}</td>
                  <td class="num">{{ s.incomplete }}</td>
                  <td class="num">
                    <span v-if="s.checked" :class="['rate-pill', rateTone(s.rate, s.checked)]">{{ s.rate }}%</span>
                    <span v-else>—</span>
                  </td>
                  <td>
                    <span v-if="s.topMissingFields.length" class="top-miss">
                      {{ s.topMissingFields.map(t => `${t.label}(${t.count})`).join('、') }}
                    </span>
                    <span v-else class="is-good">无缺项</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Section 3: Person-level missing detail -->
        <div v-if="compReport" class="ov-card">
          <div class="ov-card-head">
            <div class="detail-head-left">
              <h3>人员缺漏明细（共 {{ compFilteredPeople.length }} 人）</h3>
              <label class="inline-check">
                <input v-model="compOnlyIncomplete" type="checkbox">
                <span>只看有缺项</span>
              </label>
              <ElButton v-if="compSchoolUid" size="small" text type="primary" @click="compSchoolUid = ''">
                返回查看全部学校
              </ElButton>
            </div>
            <ElInput v-model="compKeyword" placeholder="搜索学校、姓名或缺失字段" clearable size="small" style="width: 16rem" />
          </div>

          <div v-if="compPagedPeople.length" class="ui-table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width: 3rem">#</th>
                  <th>片区</th>
                  <th>学校</th>
                  <th>姓名</th>
                  <th>状态 / 岗位</th>
                  <th class="num">缺项数</th>
                  <th>未填写字段明细</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(p, idx) in compPagedPeople" :key="p.personUid">
                  <td>{{ (compPage - 1) * compPageSize + idx + 1 }}</td>
                  <td>{{ p.districtName ?? '—' }}</td>
                  <td>{{ p.schoolName }}</td>
                  <td><strong>{{ p.name }}</strong></td>
                  <td class="muted">{{ p.onDuty === '否' ? '不在岗' : (p.status || '在职') }}<template v-if="p.postType"> · {{ p.postType }}</template></td>
                  <td class="num">
                    <span :class="['cnt-pill', p.missingCount === 0 ? 'is-ok' : 'is-warn']">{{ p.missingCount }}</span>
                  </td>
                  <td>
                    <div v-if="p.missingFields.length" class="miss-tags">
                      <span v-for="m in p.missingFields" :key="m.key" class="miss-tag">
                        {{ m.label }}<template v-if="m.reason">（{{ m.reason }}）</template>
                      </span>
                    </div>
                    <span v-else class="is-good">全部齐备</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else class="hint">当前筛选条件下没有匹配的人员记录。</p>

          <div v-if="compTotalPages > 1" class="pager">
            <span>第 {{ compPage }} / {{ compTotalPages }} 页（共 {{ compFilteredPeople.length }} 人）</span>
            <ElButton size="small" :disabled="compPage <= 1" @click="compPage -= 1">上一页</ElButton>
            <ElButton size="small" :disabled="compPage >= compTotalPages" @click="compPage += 1">下一页</ElButton>
          </div>
        </div>
      </template>
    </div>

    <SidePanel v-if="compPickerOpen" title="自定义全县核查字段" wide @close="compPickerOpen = false">
      <div class="cfg-groups">
        <div v-for="g in groupedCompCatalog" :key="g.group" class="cfg-group">
          <h4>{{ g.group }}</h4>
          <div class="cfg-grid">
            <label v-for="f in g.fields" :key="f.key" class="cfg-item">
              <input type="checkbox" :checked="compCustomKeys.includes(f.key)" @change="toggleCompCustomKey(f.key)">
              <span>{{ f.label }}</span>
            </label>
          </div>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="compBusy" @click="applyCompCustom">按所选 {{ compCustomKeys.length }} 项统计</ElButton>
        <ElButton :disabled="compBusy" @click="compPickerOpen = false">取消</ElButton>
      </template>
    </SidePanel>
  </section>
</template>

<style scoped>
.overview-body { padding: 1rem; display: grid; gap: 0.75rem; }
.ov-tabs { display: flex; flex-wrap: wrap; gap: 0.4rem; border-bottom: 1px solid var(--ui-border, #e5e7eb); padding-bottom: 0.45rem; }
.ov-tab { border: 1px solid transparent; background: transparent; color: #4b5563; border-radius: 6px; padding: 0.4rem 0.9rem; font: inherit; font-size: 0.9rem; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 0.45rem; }
.ov-tab:hover { background: #f3f4f6; color: #111827; }
.ov-tab.is-active { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; font-weight: 600; }
.ov-badge { font-size: 0.75rem; padding: 1px 7px; border-radius: 999px; font-weight: 600; }
.ov-badge.is-warn { background: #fee2e2; color: #b91c1c; }

.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); background: #fff; }
.c-bar-actions { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; }
.inline-check { display: inline-flex; align-items: center; gap: 0.35rem; font-size: 0.86rem; color: #374151; cursor: pointer; min-height: 36px; }

.totals { display: flex; flex-wrap: wrap; gap: 0.5rem 1.5rem; margin: 0; padding: 0.65rem 0.85rem; background: #f9fafb; border-radius: 8px; border: 1px solid var(--ui-border, #e5e7eb); }
.totals div { display: grid; }
.totals dt { color: var(--ui-text-3, #6b7280); font-size: 12px; }
.totals dd { margin: 0; font-size: 1.25rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.totals dd small { font-size: 0.78rem; font-weight: 400; color: #6b7280; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.hint { color: var(--ui-text-3, #6b7280); font-size: 0.85rem; margin: 0; }
.muted { color: #6b7280; font-size: 0.84rem; white-space: nowrap; }

.is-good { color: #047857; }
.is-mid { color: #b45309; }
.is-low { color: #b91c1c; }
.is-neutral { color: #6b7280; }

.rate-pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 0.8rem; font-weight: 600; }
.rate-pill.is-good { background: #d1fae5; color: #047857; }
.rate-pill.is-mid { background: #fef3c7; color: #b45309; }
.rate-pill.is-low { background: #fee2e2; color: #b91c1c; }

.drill-link { border: 0; background: none; padding: 0; font: inherit; color: #1d4ed8; font-weight: 600; cursor: pointer; text-align: left; }
.drill-link:hover { text-decoration: underline; }
.drill-link.is-zero { color: #047857; font-weight: 500; }

.ov-card { border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; padding: 0.85rem 1rem; display: grid; gap: 0.65rem; background: #fff; }
.ov-card-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.5rem; }
.ov-card-head h3 { margin: 0; font-size: 0.95rem; }
.detail-head-left { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }

.field-chips { display: flex; flex-wrap: wrap; gap: 0.45rem; }
.field-chip { border: 1px solid #e5e7eb; background: #f9fafb; color: #1f2937; border-radius: 999px; padding: 0.28rem 0.7rem; font: inherit; font-size: 0.83rem; cursor: pointer; display: inline-flex; align-items: center; gap: 0.45rem; }
.field-chip:hover { border-color: #2f54eb; background: #eff6ff; }
.field-chip.is-selected { background: #1d4ed8; border-color: #1d4ed8; color: #fff; }
.fc-num { font-size: 0.75rem; padding: 1px 6px; border-radius: 999px; background: #fee2e2; color: #b91c1c; font-weight: 600; }
.field-chip.is-selected .fc-num { background: rgba(255, 255, 255, .22); color: #fff; }

.top-miss { font-size: 0.83rem; color: #4b5563; }
.cnt-pill { display: inline-block; min-width: 1.5rem; text-align: center; padding: 1px 6px; border-radius: 999px; font-size: 0.78rem; font-weight: 600; }
.cnt-pill.is-warn { background: #fee2e2; color: #b91c1c; }
.cnt-pill.is-ok { background: #d1fae5; color: #047857; }
.miss-tags { display: flex; flex-wrap: wrap; gap: 0.3rem; }
.miss-tag { font-size: 0.78rem; padding: 1px 6px; border-radius: 4px; background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
.pager { display: flex; align-items: center; justify-content: flex-end; gap: 0.5rem; font-size: 0.84rem; color: #4b5563; }

.cfg-groups { display: grid; gap: 0.85rem; }
.cfg-group h4 { margin: 0 0 0.35rem; font-size: 0.85rem; color: #374151; border-bottom: 1px solid #f3f4f6; padding-bottom: 0.2rem; }
.cfg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: 0.35rem 0.65rem; }
.cfg-item { display: flex; align-items: center; gap: 0.35rem; font-size: 0.84rem; cursor: pointer; }
</style>
