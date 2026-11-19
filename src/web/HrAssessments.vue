<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import PersonnelSheetView, { type SheetColumn, type SheetRow } from './PersonnelSheetView.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { askReason, confirmAction } from './dialog'
import { navigate } from './router'
import { describeSchoolError, schoolRequest } from './school-api'

// 年度考核:
// - 按姓名拼音排序，5 列竖排（每列从上到下按拼音顺序），点击卡片即可勾选/取消勾选（支持 Shift 连续多选、全选、反选、按等次筛选）。
// - 批量选中一批人后，直接点顶部等次按钮（优秀 / 合格 / 基本合格 / 不合格 / 不确定等次）即可成批设定并保存。
// - 优秀比例默认 30%，顶部可直接修改并实时换算上限人数。
// - 最后点击“定稿”，自动将所有人员（含保持默认“合格”的人员）写入本年度考核记录并锁定定稿。
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

interface Row {
  personUid: string
  name: string
  assessmentUid: string | null
  grade: string
  remark: string | null
  revision: number
  updatedAt: string | null
  updatedBy: string | null
  gradeSaved: boolean
  retired: boolean
}
interface Summary { total: number; graded: number; ungraded: number; excellent: number; byGrade: Record<string, number> }
interface Settings { requiredGrade: string; excellentCap: number; finalized: boolean; finalizedBy: string | null; finalizedAt: string | null }
interface YearOption { year: number; isDefault: boolean; finalized: boolean; gradedCount: number; excellentCount: number }

const pinyinCollator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true })
const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin')))
const year = ref(new Date().getFullYear() - 1)
const yearOptions = ref<YearOption[]>([])
const grades = ref<string[]>(['优秀', '合格', '基本合格', '不合格', '不定等次'])
const rows = ref<Row[]>([])
const summary = ref<Summary | null>(null)
const settings = ref<Settings>({ requiredGrade: '合格', excellentCap: 30, finalized: false, finalizedBy: null, finalizedAt: null })
const picked = reactive<Record<string, boolean>>({})
const lastClickedIndex = ref<number | null>(null)
const searchText = ref('')
const gradeFilter = ref('')
const newCap = ref(30)
const newDefault = ref('合格')

const remarkEditing = ref<{ personUid: string; name: string; grade: string; remark: string; revision: number } | null>(null)
const history = ref<{ title: string; items: { revision: number; text: string; actorName: string; recordedAt: string }[] } | null>(null)
const showRegisterView = ref(false)
const sheetTitle = ref('')
const sheetColumns = ref<SheetColumn[]>([])
const sheetRows = ref<SheetRow[]>([])
const selectedUid = ref<string | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

// Sorted by Chinese Pinyin
const sortedRows = computed(() =>
  [...rows.value].sort((a, b) => pinyinCollator.compare(a.name, b.name) || a.personUid.localeCompare(b.personUid)),
)

const filteredRows = computed(() => {
  const q = searchText.value.trim()
  return sortedRows.value.filter(row => {
    if (gradeFilter.value && row.grade !== gradeFilter.value) return false
    if (q && !row.name.includes(q)) return false
    return true
  })
})

const selectedRows = computed(() => sortedRows.value.filter(row => picked[row.personUid]))
const selectedCount = computed(() => selectedRows.value.length)
const maxExcellentCount = computed(() => Math.floor((settings.value.excellentCap / 100) * (summary.value?.total ?? 0)))
const previewCapCount = computed(() => {
  const pct = Number(newCap.value)
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return null
  return Math.floor((pct / 100) * (summary.value?.total ?? 0))
})
const capDirty = computed(() => Number(newCap.value) !== settings.value.excellentCap)
const overCap = computed(() => summary.value !== null && summary.value.excellent > maxExcellentCount.value)

// Responsive column count for vertical (column-first) pinyin ordering: 5 cols on desktop, 3 on tablet, 2 on phone.
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
const onResize = () => { viewportWidth.value = window.innerWidth }
const columnCount = computed(() => (viewportWidth.value <= 680 ? 2 : viewportWidth.value <= 1100 ? 3 : 5))
const verticalColumns = computed(() => {
  const list = filteredRows.value
  if (!list.length) return [] as { row: Row; idx: number }[][]
  const cols = Math.min(columnCount.value, list.length)
  const perCol = Math.ceil(list.length / cols)
  const out: { row: Row; idx: number }[][] = []
  for (let c = 0; c < cols; c += 1) {
    const start = c * perCol
    const slice = list.slice(start, start + perCol)
    if (slice.length) {
      out.push(slice.map((row, offset) => ({ row, idx: start + offset })))
    }
  }
  return out
})

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { busy.value = false }
}

async function load() {
  const data = await schoolRequest(props.schoolUid, 'assessments?year=' + encodeURIComponent(String(year.value)))
  if (!isRecord(data) || !Array.isArray(data.rows) || !Array.isArray(data.grades) || !isRecord(data.summary) || !isRecord(data.settings)) {
    throw new Error('Unexpected assessments response')
  }
  grades.value = data.grades as string[]
  rows.value = data.rows as Row[]
  summary.value = data.summary as unknown as Summary
  settings.value = data.settings as unknown as Settings
  if (Array.isArray(data.years)) yearOptions.value = data.years as YearOption[]
  newCap.value = settings.value.excellentCap
  newDefault.value = settings.value.requiredGrade
  if (showRegisterView.value) await loadRegisterView()
}

function switchYear(targetYear: number) {
  if (busy.value || year.value === targetYear) return
  year.value = targetYear
  clearSelection()
  void run(load)
}

async function loadRegisterView() {
  const data = await schoolRequest(props.schoolUid, 'registers/assessment/view?year=' + encodeURIComponent(String(year.value)))
  if (isRecord(data)) {
    sheetTitle.value = String(data.title ?? '')
    sheetColumns.value = Array.isArray(data.columns) ? data.columns as SheetColumn[] : []
    sheetRows.value = Array.isArray(data.rows) ? data.rows as SheetRow[] : []
  }
}

function toggleRegisterView() {
  showRegisterView.value = !showRegisterView.value
  if (showRegisterView.value) void run(loadRegisterView)
}

function toggleTile(row: Row, idx: number, event: MouseEvent) {
  if (!canWrite.value || settings.value.finalized) return
  const nextVal = !picked[row.personUid]
  if (event.shiftKey && lastClickedIndex.value !== null) {
    const start = Math.min(lastClickedIndex.value, idx)
    const end = Math.max(lastClickedIndex.value, idx)
    for (let i = start; i <= end; i += 1) {
      const target = filteredRows.value[i]
      if (target) {
        if (nextVal) picked[target.personUid] = true
        else delete picked[target.personUid]
      }
    }
  } else {
    if (nextVal) picked[row.personUid] = true
    else delete picked[row.personUid]
  }
  lastClickedIndex.value = idx
}

function selectAllFiltered() {
  for (const row of filteredRows.value) picked[row.personUid] = true
}

function invertFilteredSelection() {
  for (const row of filteredRows.value) {
    if (picked[row.personUid]) delete picked[row.personUid]
    else picked[row.personUid] = true
  }
}

function clearSelection() {
  for (const key of Object.keys(picked)) delete picked[key]
  lastClickedIndex.value = null
}

// Batch-set the selected people to `targetGrade` and immediately persist to server
function applyGradeToSelected(targetGrade: string) {
  if (!selectedRows.value.length) {
    error.value = '请先在下方点击勾选要设置等次的人员'
    return
  }
  void run(async () => {
    const items = selectedRows.value.map(row => ({
      personUid: row.personUid,
      grade: targetGrade,
      remark: row.remark,
      baseRevision: row.revision,
    }))
    await schoolRequest(props.schoolUid, 'assessments', {
      method: 'POST',
      body: { year: year.value, items },
    })
    const count = items.length
    clearSelection()
    await load()
    notice.value = `已将选中的 ${count} 人设为“${targetGrade}”并保存。`
  })
}

function openRemark(row: Row) {
  remarkEditing.value = {
    personUid: row.personUid,
    name: row.name,
    grade: row.grade,
    remark: row.remark ?? '',
    revision: row.revision,
  }
}

function saveRemark() {
  const target = remarkEditing.value
  if (!target) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments', {
      method: 'POST',
      body: {
        year: year.value,
        items: [{
          personUid: target.personUid,
          grade: target.grade,
          remark: target.remark.trim() || null,
          baseRevision: target.revision,
        }],
      },
    })
    remarkEditing.value = null
    await load()
    notice.value = `已更新 ${target.name} 的考核等次与备注。`
  })
}

function saveSettings() {
  const cap = Number(newCap.value)
  if (!Number.isInteger(cap) || cap < 0 || cap > 100) {
    error.value = '优秀比例须为 0 至 100 之间的整数百分数'
    return
  }
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments/settings', {
      method: 'PUT',
      body: { year: year.value, requiredGrade: newDefault.value, excellentCap: cap },
    })
    await load()
    notice.value = `考核设置已保存：优秀比例上限 ${cap}%（最多 ${maxExcellentCount.value} 人）。`
  })
}

async function finalize() {
  if (!await confirmAction({
    title: year.value + ' 年度考核定稿？',
    message: '定稿时将自动把所有尚未单独保存的人员按当前显示的默认等次（' + settings.value.requiredGrade + '）一并落库保存；定稿后本年度等次锁定只读。',
    confirm: '确认定稿',
  })) return
  void run(async () => {
    // Save any ungraded (default-grade) people first so every eligible person has their grade recorded for export
    const unsaved = rows.value.filter(r => !r.gradeSaved)
    if (unsaved.length > 0) {
      await schoolRequest(props.schoolUid, 'assessments', {
        method: 'POST',
        body: {
          year: year.value,
          items: unsaved.map(r => ({ personUid: r.personUid, grade: r.grade, remark: r.remark, baseRevision: r.revision })),
        },
      })
    }
    await schoolRequest(props.schoolUid, 'assessments/finalize', { method: 'PUT', body: { year: year.value, finalized: true } })
    clearSelection()
    notice.value = `${year.value} 年度考核已完成定稿。`
    await load()
  })
}

async function unfinalize() {
  const reason = await askReason({
    title: '取消 ' + year.value + ' 年度考核的定稿？',
    message: '取消后可以继续修改等次，原因会记入修改历史。',
    confirm: '取消定稿',
    label: '取消原因',
    placeholder: '例如：教育局要求更正一人的等次',
  })
  if (reason === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments/finalize', { method: 'PUT', body: { year: year.value, finalized: false, reason } })
    notice.value = '已取消定稿，现在可继续批量修改等次。'
    await load()
  })
}

async function download() {
  await run(async () => {
    const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/registers/assessment/export?year=' + encodeURIComponent(String(year.value)), {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    })
    if (!response.ok) {
      const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json().catch(() => undefined) : undefined
      if (response.status === 401) { emit('expired'); return }
      throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '登记表导出未完成，请稍后再试。')
    }
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '年度考核结果登记表-' + year.value + '.xlsx'
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = '年度考核结果登记表已开始下载。'
  })
}

function showHistory(row: Row) {
  if (!row.assessmentUid) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'assessments/' + encodeURIComponent(row.assessmentUid as string) + '/events')
    if (!Array.isArray(data)) throw new Error('Unexpected history response')
    history.value = {
      title: row.name + ' · ' + year.value + ' 年度修改历史',
      items: data.filter(isRecord).map(item => {
        const before = isRecord(item.before) ? String(item.before.grade) : '（无）'
        const after = isRecord(item.after) ? String(item.after.grade) : ''
        return {
          revision: Number(item.revision),
          text: before + ' → ' + after,
          actorName: String(item.actorName),
          recordedAt: new Date(String(item.recordedAt).replace(' ', 'T')).toLocaleString('zh-CN'),
        }
      }),
    }
  })
}

function gradeBadgeClass(grade: string): string {
  if (grade === '优秀') return 'grade-excellent'
  if (grade === '合格') return 'grade-pass'
  if (grade === '基本合格') return 'grade-warn'
  if (grade === '不合格') return 'grade-fail'
  return 'grade-neutral'
}

onMounted(() => {
  window.addEventListener('resize', onResize)
  void run(load)
})
onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <section class="assessment-page" aria-labelledby="assessment-title">
    <ToastNotice v-model="notice" />
    <p v-if="error && !remarkEditing" class="ui-error" role="alert">{{ error }}</p>

    <!-- 顶部栏：年度切换 + 统计概览 + 预览/导出 + 定稿 -->
    <div class="top-bar">
      <div class="year-switcher">
        <span class="year-label">考核年度</span>
        <div class="year-pills" role="tablist" aria-label="快捷切换考核年度">
          <button
            v-for="opt in yearOptions"
            :key="opt.year"
            type="button"
            class="year-pill"
            :class="{ active: year === opt.year, finalized: opt.finalized }"
            :disabled="busy"
            @click="switchYear(opt.year)"
          >
            <span>{{ opt.year }} 年度</span>
            <small v-if="opt.finalized" class="year-pill-tag is-fin">已定稿</small>
            <small v-else-if="opt.isDefault" class="year-pill-tag is-cur">当前应考</small>
            <small v-else-if="opt.gradedCount > 0" class="year-pill-tag">{{ opt.gradedCount }}人</small>
          </button>
        </div>
        <form class="year-form" @submit.prevent="run(load)">
          <ElInput id="assessment-year" v-model.number="year" type="number" min="2000" max="2200" :disabled="busy" style="width: 5.5rem" size="small" />
          <ElButton size="small" native-type="submit" :disabled="busy">跳转</ElButton>
        </form>
      </div>

      <div v-if="summary" class="stat-pills">
        <span class="stat-pill">应考核 <b>{{ summary.total }}</b> 人</span>
        <span class="stat-pill stat-excellent">优秀 <b>{{ summary.excellent }}</b> / 上限 {{ maxExcellentCount }} 人（{{ settings.excellentCap }}%）</span>
        <form v-if="canWrite && !settings.finalized" class="cap-inline-form" @submit.prevent="saveSettings">
          <label for="excellent-cap-input" class="cap-label">优秀比例</label>
          <input
            id="excellent-cap-input"
            v-model.number="newCap"
            type="number"
            min="0"
            max="100"
            step="1"
            class="cap-input"
            :disabled="busy"
          >
          <span class="cap-unit">%</span>
          <span v-if="capDirty && previewCapCount !== null" class="cap-preview">→ 上限 {{ previewCapCount }} 人</span>
          <ElButton size="small" :type="capDirty ? 'primary' : 'default'" plain native-type="submit" :disabled="busy">
            {{ capDirty ? '保存比例' : '修改' }}
          </ElButton>
        </form>
        <span v-for="[g, n] in Object.entries(summary.byGrade).filter(([k]) => k !== '优秀')" :key="g" class="stat-pill">
          {{ g }} <b>{{ n }}</b> 人
        </span>
        <span v-if="settings.finalized" class="stat-pill stat-finalized">已定稿</span>
      </div>

      <div class="top-actions">
        <ElButton plain :disabled="busy" @click="toggleRegisterView">
          {{ showRegisterView ? '返回批量定等次' : '预览年度考核结果登记表' }}
        </ElButton>
        <ElButton type="primary" plain :disabled="busy" @click="download">导出结果登记表 Excel</ElButton>
        <template v-if="canWrite">
          <ElButton v-if="!settings.finalized" type="primary" :disabled="busy || overCap || !rows.length" @click="finalize">
            定稿锁定
          </ElButton>
          <ElButton v-else type="warning" plain :disabled="busy" @click="unfinalize">
            取消定稿
          </ElButton>
        </template>
      </div>
    </div>

    <p v-if="overCap" class="ui-error" role="alert">
      当前优秀人数（{{ summary?.excellent }} 人）超过优秀比例上限（{{ maxExcellentCount }} 人），请调整后再定稿。
    </p>
    <p v-else-if="summary && summary.total > 0 && settings.excellentCap > 0 && maxExcellentCount === 0" class="zero-cap-tip" role="status">
      提示：本校应考核 {{ summary.total }} 人，按当前 {{ settings.excellentCap }}% 比例向下取整折算优秀上限为 0 人；若中心校或教育局已分配优秀名额，请先在上方“优秀比例”中调高百分比并点“保存比例”。
    </p>

    <!-- 模式 A：预览 19 列《年度考核结果登记表》电子表格视图 -->
    <PersonnelSheetView
      v-if="showRegisterView"
      :title="sheetTitle || (year + ' 年度考核结果登记表')"
      :columns="sheetColumns"
      :rows="sheetRows"
      :loading="busy"
      :selected-uid="selectedUid"
      @select="row => { selectedUid = row?.personUid ?? null }"
      @export="download"
      @refresh="run(loadRegisterView)"
    >
      <template #detail-toolbar="{ row }">
        <ElButton
          size="small"
          type="primary"
          plain
          @click="navigate({ name: 'school', schoolUid, page: 'records', sub: row.personUid })"
        >
          在人事档案中编辑
        </ElButton>
      </template>
    </PersonnelSheetView>

    <!-- 模式 B：按姓名拼音排序、一行 5 人批量勾选定等次 -->
    <template v-else>
      <div v-if="canWrite && !settings.finalized" class="batch-bar">
        <div class="batch-left">
          <ElInput v-model="searchText" clearable placeholder="搜姓名" style="width: 8.5rem" />
          <select v-model="gradeFilter" class="grade-filter" aria-label="按等次筛选">
            <option value="">全部等次（{{ sortedRows.length }}）</option>
            <option v-for="g in grades" :key="g" :value="g">{{ g }}（{{ summary?.byGrade[g] ?? 0 }}）</option>
          </select>
          <ElButton size="small" :disabled="busy" @click="selectAllFiltered">全选当前（{{ filteredRows.length }}）</ElButton>
          <ElButton size="small" :disabled="busy" @click="invertFilteredSelection">反选</ElButton>
          <ElButton v-if="selectedCount" size="small" :disabled="busy" @click="clearSelection">清空已选</ElButton>
          <span class="selected-counter">已勾选 <b>{{ selectedCount }}</b> 人<small class="hint-inline">（可点击姓名卡或按住 Shift 连选）</small></span>
        </div>

        <div class="batch-right">
          <span class="set-label">将已选 {{ selectedCount }} 人设为：</span>
          <button
            v-for="g in grades"
            :key="g"
            type="button"
            class="grade-action-btn"
            :class="[gradeBadgeClass(g), { disabled: busy || selectedCount === 0 }]"
            :disabled="busy || selectedCount === 0"
            @click="applyGradeToSelected(g)"
          >
            {{ g }}
          </button>

          <label class="default-grade-inline">
            <span>默认等次</span>
            <select v-model="newDefault" class="grade-filter" :disabled="busy" @change="saveSettings">
              <option v-for="g in grades" :key="g" :value="g">{{ g }}</option>
            </select>
          </label>
        </div>
      </div>

      <!-- 多列竖排（按列从上到下拼音排序） -->
      <div
        v-if="verticalColumns.length"
        class="person-columns"
        :style="{ '--cols': columnCount }"
        role="group"
        aria-label="按姓名拼音竖排的人员考核网格"
      >
        <div v-for="(col, cIdx) in verticalColumns" :key="cIdx" class="person-col">
          <div
            v-for="entry in col"
            :key="entry.row.personUid"
            class="person-tile"
            :class="{
              'is-picked': Boolean(picked[entry.row.personUid]),
              'is-excellent': entry.row.grade === '优秀',
              'is-readonly': !canWrite || settings.finalized,
            }"
            @click="toggleTile(entry.row, entry.idx, $event)"
          >
            <input
              v-if="canWrite && !settings.finalized"
              type="checkbox"
              class="tile-check"
              :checked="Boolean(picked[entry.row.personUid])"
              :aria-label="'勾选 ' + entry.row.name"
              @click.stop
              @change="toggleTile(entry.row, entry.idx, $event as unknown as MouseEvent)"
            >
            <span class="tile-index">{{ entry.idx + 1 }}</span>
            <span class="tile-name" :title="entry.row.name + (entry.row.remark ? '（备注：' + entry.row.remark + '）' : '')">
              {{ entry.row.name }}
              <small v-if="entry.row.retired" class="tile-retired-tag">已退休</small>
            </span>
            <span class="tile-grade" :class="gradeBadgeClass(entry.row.grade)">{{ entry.row.grade }}</span>
            <button
              v-if="canWrite && !settings.finalized"
              type="button"
              class="tile-more"
              :title="entry.row.remark ? '备注：' + entry.row.remark : '单独修改或写备注'"
              @click.stop="openRemark(entry.row)"
            >
              {{ entry.row.remark ? '注' : '⋯' }}
            </button>
            <button
              v-if="entry.row.assessmentUid"
              type="button"
              class="tile-more"
              title="查看修改历史"
              @click.stop="showHistory(entry.row)"
            >
              历
            </button>
          </div>
        </div>
      </div>

      <div v-else class="empty-box">
        {{ rows.length ? '没有匹配筛选条件的人员。' : '本校还没有应考核的人员（人员来自人事档案，退休人员不参加考核）。' }}
      </div>
    </template>

    <!-- 单人备注/等次微调抽屉 -->
    <SidePanel v-if="remarkEditing" :title="remarkEditing.name + ' · 考核等次与备注'" @close="remarkEditing = null">
      <form id="remark-form" class="remark-form" @submit.prevent="saveRemark">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field">
          <label for="single-grade">考核等次</label>
          <select id="single-grade" v-model="remarkEditing.grade" class="full-select">
            <option v-for="g in grades" :key="g" :value="g">{{ g }}</option>
          </select>
        </div>
        <div class="ui-field">
          <label for="single-remark">备注（选填）</label>
          <ElInput id="single-remark" v-model="remarkEditing.remark" type="textarea" :rows="3" maxlength="200" placeholder="可填写考核说明或备注" />
        </div>
      </form>
      <template #footer>
        <ElButton type="primary" native-type="submit" form="remark-form" :disabled="busy">保存</ElButton>
        <ElButton :disabled="busy" @click="remarkEditing = null">取消</ElButton>
      </template>
    </SidePanel>

    <!-- 历史抽屉 -->
    <SidePanel v-if="history" :title="history.title" @close="history = null">
      <ol class="history-list">
        <li v-for="item in history.items" :key="item.revision">
          <strong>第 {{ item.revision }} 版</strong> · {{ item.recordedAt }} · {{ item.actorName }}：{{ item.text }}
        </li>
      </ol>
    </SidePanel>
  </section>
</template>

<style scoped>
.assessment-page {
  display: grid;
  gap: 0.75rem;
}

.top-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem 1rem;
  align-items: center;
  justify-content: space-between;
  padding: 0.65rem 0.9rem;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
}

.year-switcher {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}

.year-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  align-items: center;
}

.year-pill {
  appearance: none;
  border: 1px solid #d1d5db;
  background: #f9fafb;
  color: #374151;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 0.84rem;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  transition: all 0.12s;
}

.year-pill:hover:not(:disabled) {
  border-color: #93c5fd;
  background: #eff6ff;
}

.year-pill.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
  font-weight: 600;
}

.year-pill-tag {
  font-size: 0.72rem;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.07);
}

.year-pill.active .year-pill-tag {
  background: rgba(255, 255, 255, 0.22);
  color: #fff;
}

.year-pill:not(.active) .year-pill-tag.is-fin {
  background: #dbeafe;
  color: #1d4ed8;
}

.year-pill:not(.active) .year-pill-tag.is-cur {
  background: #dcfce7;
  color: #166534;
}

.tile-retired-tag {
  font-size: 0.7rem;
  padding: 0 4px;
  border-radius: 3px;
  background: #f3f4f6;
  color: #6b7280;
  margin-left: 3px;
  font-weight: normal;
}

.year-form {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.year-label {
  font-size: 0.875rem;
  font-weight: 600;
  color: #374151;
}

.stat-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  align-items: center;
}

.stat-pill {
  padding: 3px 9px;
  border-radius: 999px;
  background: #f3f4f6;
  color: #374151;
  font-size: 0.82rem;
}

.stat-excellent {
  background: #dcfce7;
  color: #166534;
}

.stat-finalized {
  background: #dbeafe;
  color: #1d4ed8;
  font-weight: 600;
}

.zero-cap-tip {
  margin: 0;
  padding: 0.55rem 0.85rem;
  border-radius: 6px;
  border: 1px solid #fde68a;
  background: #fffbeb;
  color: #92400e;
  font-size: 0.85rem;
}

.top-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: center;
}

.batch-bar {
  position: sticky;
  top: 0;
  z-index: 4;
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem 1rem;
  align-items: center;
  justify-content: space-between;
  padding: 0.65rem 0.9rem;
  background: #fafbff;
  border: 1px solid #dbeafe;
  border-radius: 6px;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
}

.batch-left,
.batch-right {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  align-items: center;
}

.grade-filter {
  height: 32px;
  padding: 0 8px;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  background: #fff;
  font-size: 0.85rem;
  color: #374151;
}

.selected-counter {
  font-size: 0.875rem;
  color: #1f2937;
  margin-left: 0.25rem;
}

.selected-counter b {
  color: #2f54eb;
  font-size: 0.95rem;
}

.hint-inline {
  color: #6b7280;
  margin-left: 0.25rem;
}

.set-label {
  font-size: 0.85rem;
  font-weight: 600;
  color: #374151;
}

.grade-action-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 4px;
  border: 1px solid transparent;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
  transition: transform 0.08s ease, opacity 0.12s ease;
}

.grade-action-btn:hover:not(.disabled) {
  transform: translateY(-1px);
}

.grade-action-btn.disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.cap-inline-form {
  display: inline-flex;
  align-items: center;
  gap: 0.3rem;
  padding: 2px 6px 2px 8px;
  border-radius: 6px;
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  font-size: 0.82rem;
}

.cap-label {
  color: #374151;
  font-weight: 500;
  white-space: nowrap;
}

.cap-input {
  width: 3.4rem;
  height: 24px;
  padding: 0 4px;
  border: 1px solid #cbd5e1;
  border-radius: 4px;
  text-align: center;
  font: inherit;
  font-weight: 600;
  color: #111827;
  background: #fff;
}

.cap-unit {
  color: #4b5563;
}

.cap-preview {
  color: #2563eb;
  font-weight: 600;
  white-space: nowrap;
}

.default-grade-inline {
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
  font-size: 0.82rem;
  color: #4b5563;
  margin-left: 0.35rem;
}

/* ===== 多列竖排（按列从上到下拼音排序） ===== */
.person-columns {
  display: grid;
  grid-template-columns: repeat(var(--cols, 5), minmax(0, 1fr));
  gap: 10px;
  align-items: start;
}

.person-col {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.person-tile {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 42px;
  padding: 0 10px;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
  transition: background 0.1s, border-color 0.1s, box-shadow 0.1s;
  min-width: 0;
}

.person-tile:hover:not(.is-readonly) {
  border-color: #93c5fd;
  background: #f8fafc;
}

.person-tile.is-picked {
  background: #eaf2ff;
  border-color: #2f54eb;
  box-shadow: 0 0 0 1px rgba(47, 84, 235, 0.25);
}

.person-tile.is-excellent:not(.is-picked) {
  background: #f0fdf4;
  border-color: #bbf7d0;
}

.person-tile.is-readonly {
  cursor: default;
}

.tile-check {
  width: 15px;
  height: 15px;
  margin: 0;
  cursor: pointer;
  flex-shrink: 0;
}

.tile-index {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  color: #9ca3af;
  min-width: 20px;
  text-align: right;
  flex-shrink: 0;
}

.tile-name {
  font-size: 13.5px;
  font-weight: 600;
  color: #1f2937;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}

.tile-grade {
  font-size: 11.5px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}

.grade-excellent {
  background: #dcfce7;
  color: #166534;
  border-color: #86efac;
}

.grade-pass {
  background: #f1f5f9;
  color: #334155;
  border-color: #cbd5e1;
}

.grade-warn {
  background: #fef3c7;
  color: #92400e;
  border-color: #fde68a;
}

.grade-fail {
  background: #fee2e2;
  color: #b91c1c;
  border-color: #fecaca;
}

.grade-neutral {
  background: #f3f4f6;
  color: #4b5563;
  border-color: #d1d5db;
}

.tile-more {
  border: 0;
  background: transparent;
  color: #9ca3af;
  font-size: 11px;
  padding: 2px 4px;
  border-radius: 3px;
  cursor: pointer;
  flex-shrink: 0;
}

.tile-more:hover {
  background: #e5e7eb;
  color: #1f2937;
}

.empty-box {
  padding: 2.5rem 1rem;
  text-align: center;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  color: #6b7280;
}

.remark-form {
  display: grid;
  gap: 0.75rem;
}

.full-select {
  min-height: 36px;
  padding: 0.35rem 0.55rem;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  width: 100%;
  font: inherit;
}

.history-list {
  margin: 0;
  padding-left: 1.2rem;
  display: grid;
  gap: 0.5rem;
  font-size: 0.875rem;
}
</style>
