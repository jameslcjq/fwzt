<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, ref, watch } from 'vue'

export interface SheetColumn {
  id: string
  header: string[]
  label: string
  width: number
}

export interface SheetRow {
  personUid: string
  name: string
  cells: Record<string, string>
}

const props = defineProps<{
  title: string
  columns: SheetColumn[]
  rows: SheetRow[]
  loading?: boolean
  emptyHint?: string
  selectedUid?: string | null
  showExport?: boolean
}>()

const emit = defineEmits<{
  select: [row: SheetRow | null]
  export: []
  refresh: []
}>()

const keyword = ref('')
const statusView = ref<'全部' | '在岗' | '不在岗'>('全部')
const page = ref(1)
const pageSize = ref(100)

// Columns excluding redundant seq column (since we render the fixed # index column like 工资报账)
const dataColumns = computed(() =>
  props.columns.filter(col => col.id !== 'seq').map(col => ({
    ...col,
    shortLabel: col.header.length > 1 ? col.header.at(-1)! : col.label,
  })),
)

const hasOnDutyCol = computed(() => props.columns.some(col => col.id === 'onDuty'))

const filteredRows = computed(() => {
  const q = keyword.value.trim()
  return props.rows.filter(row => {
    if (statusView.value === '在岗' && row.cells.onDuty === '否') return false
    if (statusView.value === '不在岗' && row.cells.onDuty !== '否') return false
    if (!q) return true
    return row.name.includes(q) || Object.values(row.cells).some(val => val && val.includes(q))
  })
})

const total = computed(() => filteredRows.value.length)
const totalPages = computed(() => Math.max(1, Math.ceil(total.value / pageSize.value)))
watch([keyword, statusView], () => { page.value = 1 })

const showingFrom = computed(() => (total.value === 0 ? 0 : (page.value - 1) * pageSize.value + 1))
const showingTo = computed(() => Math.min(page.value * pageSize.value, total.value))
const pagedRows = computed(() => filteredRows.value.slice((page.value - 1) * pageSize.value, page.value * pageSize.value))

const activeRow = computed(() => {
  if (!props.selectedUid) return null
  return props.rows.find(r => r.personUid === props.selectedUid) ?? null
})

function onRowClick(row: SheetRow) {
  if (props.selectedUid === row.personUid) emit('select', null)
  else emit('select', row)
}

function cellDisplay(val: string | undefined): string {
  if (!val || !val.trim()) return '—'
  return val.replace(/\s*\n\s*/g, ' · ')
}

// ---- Hero & categorized tabs for the selected row (matching 工资报账 WorksheetView.vue pd-shell) ----
const activeTab = ref<'basic' | 'edu' | 'cert' | 'career' | 'all'>('basic')
watch(() => props.selectedUid, () => { activeTab.value = 'basic' })

function cellOf(ids: string[]): string {
  const r = activeRow.value
  if (!r) return ''
  for (const id of ids) {
    const v = (r.cells[id] ?? '').trim()
    if (v) return v
  }
  return ''
}

const heroName = computed(() => activeRow.value?.name || '—')
const heroInitial = computed(() => heroName.value.slice(-2) || '—')
const heroId = computed(() => cellOf(['identity']))
const heroPhone = computed(() => cellOf(['phone', 'remark']))
const heroUnit = computed(() => cellOf(['school', 'establishedSchool', 'actualUnit']))
const heroPost = computed(() => cellOf(['appointment', 'job', 'jobAndSince']))
const heroGender = computed(() => cellOf(['gender']))
const heroOnDuty = computed(() => cellOf(['onDuty']))
const heroStatus = computed(() => cellOf(['personStatus']))
const heroPolitical = computed(() => cellOf(['political']))
const heroTitle = computed(() => cellOf(['title', 'titleYear', 'postLevel']))
const heroStartTime = computed(() => cellOf(['workStart', 'countyEstablished', 'unitJoined']))
const heroSalary = computed(() => cellOf(['salaryGrade', 'postLevel']))

function copyVal(text: string) {
  if (!text || text === '—') return
  navigator.clipboard?.writeText(text).catch(() => {})
}

const detailTabs = [
  { id: 'basic' as const, label: '基本信息' },
  { id: 'edu' as const, label: '学历职称' },
  { id: 'cert' as const, label: '教师资格' },
  { id: 'career' as const, label: '岗位与履历' },
  { id: 'all' as const, label: '字段详情' },
]

const basicColIds = new Set([
  'school', 'name', 'identity', 'formerName', 'gender', 'birth', 'ethnicity', 'nativePlace',
  'political', 'partyJoined', 'putonghua', 'phone', 'address', 'ownership', 'remark',
])
const eduColIds = new Set([
  'fulltimeEducation', 'highestEducation', 'fulltimeDegree', 'fulltimeMajor',
  'highestDegree', 'highestMajor', 'degreeLevel', 'graduation', 'title', 'titleSubject', 'titleDate', 'titleUnit', 'titleYear',
])
const certColIds = new Set([
  'credentialStage', 'credentialSubject', 'credentialNumber', 'credentialRegistration', 'credential',
])
const careerColIds = new Set([
  'workStart', 'workingYears', 'schoolingYears', 'teachingStart', 'countyEstablished', 'unitJoined',
  'personStatus', 'staffingNature', 'establishmentCategory', 'inEstablishment', 'establishedSchool', 'actualUnit',
  'onDuty', 'postType', 'workNature', 'contractPeriod', 'offDutyReason', 'offDutySince', 'offDutyWhere',
  'postCategory', 'appointment', 'job', 'jobAndSince', 'postLevel', 'postLevelSince', 'salaryGrade',
  'appointingUnit', 'approvalNumber', 'isConcurrent', 'postSince', 'grade', 'experience',
])

function columnsForTab(tab: 'basic' | 'edu' | 'cert' | 'career' | 'all') {
  if (tab === 'all') return dataColumns.value
  const set = tab === 'basic' ? basicColIds : tab === 'edu' ? eduColIds : tab === 'cert' ? certColIds : careerColIds
  return dataColumns.value.filter(col => set.has(col.id))
}
</script>

<template>
  <section
    class="worksheet-view is-personnel-drawer"
    :class="{ 'has-detail-open': Boolean(activeRow) }"
  >
    <header class="ws-header">
      <div class="ws-title">
        <h2>{{ title }}</h2>
      </div>
      <div class="ws-actions">
        <slot name="header-actions" />
        <ElInput
          v-model="keyword"
          placeholder="搜索姓名或表内任意内容"
          clearable
          class="ws-search"
        />
      </div>
    </header>

    <div class="ws-subbar">
      <div class="ws-subbar-left">
        <template v-if="hasOnDutyCol">
          <ElButton
            v-for="v in (['全部', '在岗', '不在岗'] as const)"
            :key="v"
            size="small"
            :type="statusView === v ? 'primary' : 'default'"
            plain
            @click="statusView = v"
          >
            {{ v }}
          </ElButton>
        </template>
        <slot name="subbar-left" />
      </div>
      <div class="ws-subbar-right">
        <ElButton size="small" text :disabled="loading" @click="emit('refresh')">刷新</ElButton>
        <ElButton v-if="showExport !== false" size="small" type="primary" plain :disabled="loading" @click="emit('export')">导出 Excel</ElButton>
        <span class="ws-pagination-info">
          共 {{ total }} 行，{{ showingFrom }}-{{ showingTo }}（{{ page }}/{{ totalPages }} 页）
        </span>
        <select
          class="ws-page-select"
          :value="pageSize >= 9999 ? 'all' : '100'"
          aria-label="每页行数"
          @change="pageSize = ($event.target as HTMLSelectElement).value === 'all' ? 9999 : 100; page = 1"
        >
          <option value="100">100 / 页</option>
          <option value="all">全部</option>
        </select>
        <div class="ws-pager">
          <ElButton size="small" :disabled="page <= 1" @click="page -= 1">‹</ElButton>
          <ElButton size="small" :disabled="page >= totalPages" @click="page += 1">›</ElButton>
        </div>
      </div>
    </div>

    <div class="ws-body">
      <!-- Left: Compact single-line spreadsheet table (matching 工资报账 WorksheetView) -->
      <div class="ws-table-section">
        <div class="ws-table-wrap">
          <div v-if="pagedRows.length" class="ws-grid-scroll">
            <table class="ws-grid-table">
              <thead>
                <tr>
                  <th scope="col" class="col-index sticky-index">#</th>
                  <th
                    v-for="col in dataColumns"
                    :key="col.id"
                    scope="col"
                    :class="{ 'sticky-name': col.id === 'name' }"
                    :style="{ width: Math.max(col.width * 9, col.id === 'name' ? 88 : 96) + 'px', minWidth: Math.max(col.width * 8, col.id === 'name' ? 88 : 84) + 'px' }"
                    :title="col.label"
                  >
                    {{ col.shortLabel }}
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(row, rIdx) in pagedRows"
                  :key="row.personUid"
                  :class="{ 'is-selected-row': row.personUid === selectedUid }"
                  @click="onRowClick(row)"
                >
                  <td class="col-index sticky-index">{{ showingFrom + rIdx }}</td>
                  <td
                    v-for="col in dataColumns"
                    :key="col.id"
                    :class="{ 'sticky-name': col.id === 'name', 'name-cell': col.id === 'name' }"
                  >
                    <span class="virtual-cell-text" :title="row.cells[col.id] || ''">
                      {{ cellDisplay(row.cells[col.id]) }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="ws-empty">
            <strong>暂无数据</strong>
            <span>{{ rows.length ? '没有匹配当前筛选条件的记录' : (emptyHint || '本校还没有人员记录，请先在左侧“初始化”中导入生成人事档案。') }}</span>
          </div>
        </div>
      </div>

      <!-- Right: Personnel detail card (matching 工资报账 pd-shell) -->
      <transition name="detail-slide">
        <aside v-if="activeRow" class="ws-detail-panel" aria-label="人员详情">
          <div class="pd-toolbar">
            <slot name="detail-toolbar" :row="activeRow" />
            <div class="pd-spacer" />
            <button type="button" class="pd-close-btn" title="关闭详情" @click="emit('select', null)">×</button>
          </div>

          <div class="pd-scroll">
            <div class="pd-shell">
              <!-- Hero card -->
              <div class="pd-hero">
                <div class="pd-hero-main">
                  <div class="pd-avatar">{{ heroInitial }}</div>
                  <div class="pd-hero-text">
                    <h2 class="pd-name">
                      <span class="pd-nm">{{ heroName }}</span>
                      <span v-if="heroPost" class="pd-pos-job">{{ heroPost }}</span>
                    </h2>
                    <div class="pd-id-line">
                      <span v-if="heroId" class="pd-copyable" title="点击复制证件号" @click="copyVal(heroId)">{{ heroId }}</span>
                      <template v-if="heroPhone && heroPhone !== heroId">
                        <span class="pd-sep">·</span>
                        <span class="pd-copyable" title="点击复制电话" @click="copyVal(heroPhone)">{{ heroPhone }}</span>
                      </template>
                      <template v-if="heroUnit">
                        <span class="pd-sep">·</span>
                        <span>{{ heroUnit }}</span>
                      </template>
                    </div>
                    <div class="pd-tag-row">
                      <span v-if="heroGender" class="pd-tag pd-tag-gray">{{ heroGender }}</span>
                      <span v-if="heroOnDuty === '是'" class="pd-tag pd-tag-green">在岗</span>
                      <span v-else-if="heroOnDuty === '否'" class="pd-tag pd-tag-warn">不在岗</span>
                      <span v-if="heroStatus && !['是', '否'].includes(heroStatus)" class="pd-tag pd-tag-green">{{ heroStatus }}</span>
                      <span v-if="heroPolitical" class="pd-tag pd-tag-blue">{{ heroPolitical }}</span>
                    </div>
                  </div>
                </div>
                <div class="pd-quick-stats">
                  <div class="pd-qs">
                    <span class="pd-qk">职称/岗位</span>
                    <span class="pd-qv">{{ heroTitle || '—' }}</span>
                  </div>
                  <div class="pd-qs">
                    <span class="pd-qk">时间</span>
                    <span class="pd-qv pd-mono">{{ heroStartTime || '—' }}</span>
                  </div>
                  <div class="pd-qs">
                    <span class="pd-qk">薪级</span>
                    <span class="pd-qv pd-mono">{{ heroSalary || '—' }}</span>
                  </div>
                </div>
              </div>

              <!-- Custom detail body slot (used by 人事档案 for interactive structured records + sub-tables) or default tabbed view -->
              <slot name="detail-body" :row="activeRow">
                <div class="pd-tab-bar" role="tablist">
                  <div
                    v-for="(tab, i) in detailTabs"
                    :key="tab.id"
                    role="tab"
                    :aria-selected="activeTab === tab.id"
                    :class="['pd-tab', activeTab === tab.id ? 'pd-tab-active' : '']"
                    @click="activeTab = tab.id"
                  >
                    {{ tab.label }}<span class="pd-tab-num">{{ i + 1 }}</span>
                  </div>
                </div>

                <div class="pd-pane">
                  <div class="pd-section">
                    <h3 class="pd-section-title">{{ detailTabs.find(t => t.id === activeTab)?.label }}</h3>
                    <div v-if="!columnsForTab(activeTab).length" class="pd-muted pd-empty-tip">本表无此类别字段</div>
                    <div v-else class="pd-kv-grid pd-kv-grid-wide">
                      <div
                        v-for="col in columnsForTab(activeTab)"
                        :key="col.id"
                        class="pd-kv"
                        :class="{ 'pd-kv-multiline': (activeRow.cells[col.id] ?? '').includes('\n') }"
                      >
                        <span class="pd-k">{{ col.shortLabel }}</span>
                        <span :class="['pd-v', !(activeRow.cells[col.id] ?? '').trim() ? 'pd-muted' : '']">
                          {{ (activeRow.cells[col.id] ?? '').trim() || '—' }}
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              </slot>
            </div>
          </div>
        </aside>
      </transition>
    </div>
  </section>
</template>

<style scoped>
.worksheet-view {
  --bg: #f5f7fb;
  --surface: #ffffff;
  --surface-2: #fafbff;
  --border: #e5e7eb;
  --border-strong: #d1d5db;
  --text: #1f2937;
  --text-2: #374151;
  --text-3: #6b7280;
  --text-muted: #9ca3af;
  --primary: #2f54eb;
  --primary-soft: #e7eefe;
  --success: #16a34a;
  --success-soft: #f0fdf4;
  --warn: #d97706;
  --warn-soft: #fffbeb;
  --gray-soft: #f3f4f6;
  --gray-text: #374151;
  --radius: 6px;
  --radius-sm: 4px;
  --shadow-sm: 0 1px 2px rgba(16, 24, 40, 0.04);
  --mono: ui-monospace, "Cascadia Mono", Consolas, "Roboto Mono", monospace;

  display: flex;
  flex-direction: column;
  height: calc(100vh - 125px);
  min-height: 520px;
  min-width: 0;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}

.ws-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  gap: 12px;
  flex-wrap: wrap;
}

.ws-title {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ws-title h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text);
}

.ws-actions {
  display: flex;
  flex: 1;
  gap: 8px;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
}

.ws-search {
  width: 220px;
}

.ws-subbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  gap: 8px;
  flex-wrap: wrap;
}

.ws-subbar-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ws-subbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--text-3);
  font-size: 12.5px;
  margin-left: auto;
}

.ws-pagination-info {
  color: var(--text-3);
  font-size: 12px;
  font-family: var(--mono);
}

.ws-page-select {
  height: 26px;
  padding: 0 6px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: #fff;
  font-size: 12px;
  color: var(--text-2);
}

.ws-pager {
  display: inline-flex;
  gap: 2px;
}

/* ===== Body: Table + Right Detail Panel ===== */
.ws-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 12px;
  padding: 12px 16px 16px;
  align-items: stretch;
  background: var(--bg);
  overflow: hidden;
}

.ws-table-section {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.worksheet-view.is-personnel-drawer.has-detail-open .ws-table-section {
  flex: 1 1 50%;
}

.ws-table-wrap {
  flex: 1;
  min-height: 0;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.ws-grid-scroll {
  flex: 1;
  overflow: auto;
}

.ws-grid-table {
  border-collapse: separate;
  border-spacing: 0;
  width: max-content;
  min-width: 100%;
  font-size: 12px;
  table-layout: fixed;
}

.ws-grid-table th {
  position: sticky;
  top: 0;
  z-index: 2;
  height: 40px;
  padding: 0 10px;
  background: var(--surface-2);
  color: var(--text-2);
  font-weight: 600;
  text-align: left;
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  user-select: none;
}

.ws-grid-table td {
  height: 38px;
  max-height: 38px;
  padding: 0 10px;
  border-bottom: 1px solid var(--border);
  border-right: 1px solid var(--border);
  color: var(--text);
  background: var(--surface);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ws-grid-table tbody tr {
  cursor: pointer;
}

.ws-grid-table tbody tr:hover td {
  background: #eef4ff;
}

.ws-grid-table tbody tr.is-selected-row td {
  background: #eaf2ff !important;
}

.col-index {
  width: 54px;
  min-width: 54px;
  max-width: 54px;
  text-align: center !important;
  color: var(--text-3) !important;
  font-family: var(--mono);
}

.sticky-index {
  position: sticky;
  left: 0;
  z-index: 1;
}

.ws-grid-table th.sticky-index {
  z-index: 3;
}

.sticky-name {
  position: sticky;
  left: 54px;
  z-index: 1;
}

.ws-grid-table th.sticky-name {
  z-index: 3;
}

.name-cell {
  font-weight: 600;
  color: var(--text);
}

.virtual-cell-text {
  display: block;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-empty {
  display: grid;
  place-content: center;
  gap: 8px;
  height: 100%;
  padding: 2rem;
  color: var(--text-3);
  text-align: center;
}

.ws-empty strong {
  color: var(--text);
  font-size: 15px;
}

.ws-empty span {
  font-size: 12.5px;
  color: var(--text-3);
}

/* ===== Right Detail Panel (matching 工资报账 pd-*) ===== */
.ws-detail-panel {
  flex: 1 1 50%;
  min-width: 480px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  background: var(--surface);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.pd-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.pd-spacer { flex: 1; }

.pd-close-btn {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text-3);
  cursor: pointer;
  font-size: 16px;
  line-height: 1;
}
.pd-close-btn:hover { background: var(--gray-soft); color: var(--text); }

.pd-scroll {
  flex: 1;
  overflow-y: auto;
  background: var(--bg);
}

.pd-shell {
  background: var(--surface);
  margin: 12px 14px 18px;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  overflow: hidden;
}

.pd-hero {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  padding: 16px 18px 12px;
  align-items: flex-start;
  border-bottom: 1px solid var(--border);
}

.pd-hero-main {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  gap: 12px;
  align-items: flex-start;
}

.pd-hero-text { flex: 1; min-width: 0; }

.pd-avatar {
  width: 48px;
  height: 48px;
  border-radius: 10px;
  background: var(--primary);
  color: #fff;
  display: grid;
  place-items: center;
  font-weight: 700;
  font-size: 17px;
  flex-shrink: 0;
}

.pd-name {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
  color: var(--text);
}

.pd-nm { white-space: nowrap; }

.pd-pos-job {
  font-size: 12.5px;
  color: var(--text-2);
  font-weight: 500;
}

.pd-id-line {
  font-size: 12px;
  color: var(--text-3);
  font-family: var(--mono);
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}

.pd-copyable {
  cursor: pointer;
  border-bottom: 1px dashed var(--border-strong);
  padding-bottom: 1px;
}
.pd-copyable:hover { color: var(--primary); border-bottom-color: var(--primary); }

.pd-sep { color: var(--text-muted); }

.pd-tag-row {
  margin-top: 7px;
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.pd-tag {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 3px;
  font-weight: 500;
}
.pd-tag-gray  { background: var(--gray-soft);    color: var(--gray-text); }
.pd-tag-green { background: var(--success-soft); color: var(--success); }
.pd-tag-warn  { background: var(--warn-soft);    color: var(--warn); }
.pd-tag-blue  { background: var(--primary-soft); color: var(--primary); }

.pd-quick-stats {
  display: flex;
  gap: 16px;
  text-align: right;
  padding-left: 12px;
  border-left: 1px solid var(--border);
  flex-wrap: wrap;
}

.pd-qs {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 54px;
}
.pd-qk { font-size: 10.5px; color: var(--text-3); }
.pd-qv { font-size: 13px; font-weight: 600; color: var(--text); }
.pd-mono { font-family: var(--mono); font-size: 12px; font-weight: 500; }

.pd-tab-bar {
  display: flex;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
  padding: 0 12px;
  flex-wrap: wrap;
}

.pd-tab {
  padding: 9px 12px 10px;
  font-size: 12.5px;
  color: var(--text-2);
  cursor: pointer;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  user-select: none;
}
.pd-tab:hover { color: var(--text); }
.pd-tab-active {
  color: var(--primary);
  border-bottom-color: var(--primary);
  font-weight: 600;
}

.pd-tab-num {
  font-family: var(--mono);
  font-size: 10px;
  color: var(--text-muted);
  background: var(--gray-soft);
  border-radius: 3px;
  padding: 1px 4px;
}
.pd-tab-active .pd-tab-num { background: var(--primary-soft); color: var(--primary); }

.pd-pane { padding: 0 0 8px; }

.pd-section {
  padding: 14px 18px 10px;
  border-bottom: 1px solid var(--border);
}
.pd-section:last-child { border-bottom: none; }

.pd-section-title {
  margin: 0 0 10px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-2);
}

.pd-kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
  gap: 0;
}

.pd-kv-grid-wide {
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
}

.pd-kv {
  display: grid;
  grid-template-columns: auto 1fr;
  align-items: baseline;
  gap: 0 8px;
  padding: 5px 6px;
  border-bottom: 1px solid var(--border);
}
.pd-kv-multiline {
  grid-column: 1 / -1;
}
.pd-kv-multiline .pd-v {
  white-space: pre-line;
}

.pd-k {
  font-size: 11.5px;
  color: var(--text-3);
  font-weight: 500;
  white-space: nowrap;
}

.pd-v {
  font-size: 12.5px;
  color: var(--text);
  word-break: break-all;
  min-width: 0;
}
.pd-muted { color: var(--text-muted) !important; }

.detail-slide-enter-active,
.detail-slide-leave-active {
  transition: transform 0.18s ease, opacity 0.18s ease;
}
.detail-slide-enter-from,
.detail-slide-leave-to {
  transform: translateX(16px);
  opacity: 0;
}

@media (max-width: 1100px) {
  .worksheet-view {
    height: auto;
  }
  .ws-body {
    flex-direction: column;
    overflow: visible;
  }
  .ws-detail-panel {
    min-width: 0;
  }
}
</style>
