<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import QrCodeBox from './QrCodeBox.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { navigate } from './router'
import { describeSchoolError, schoolRequest } from './school-api'

// 任课情况（一级菜单，与“年度考核”同级）：
// - 顶部按教务学期快捷切换（默认当前学期，历史学期永久保留）。
// - 按姓名拼音排序展示全校教师的本学期任课明细（一人多条独立任课记录：年级、班级、学科、周课时、是否班主任）、总周课时、是否班主任。
// - 支持：一键复制教师自助填报链接（教师端提交后直接入库）、从历史学期一键复制任课、单人多条任课维护（支持同年级同科多班快捷勾选与解锁重填）、导出 Excel。
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

interface TeachingItem {
  recordUid?: string
  年级: string
  班级: string
  学科: string
  周课时: number
  是否班主任: '是' | '否'
}

interface PersonTeachingRow {
  personUid: string
  name: string
  status: string
  postType: string
  retired: boolean
  items: TeachingItem[]
  totalHours: number
  isHeadTeacher: boolean
  filled: boolean
}

interface TermOption {
  termUid: string
  termName: string
  schoolYear: string
  startDate: string | null
  endDate: string | null
  isDefault: boolean
  teacherCount: number
  recordCount: number
}

interface TeachingSummary {
  totalStaff: number
  filledStaff: number
  unfilledStaff: number
  headTeacherCount: number
  totalWeeklyHours: number
}

const commonGrades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三', '小班', '中班', '大班']
const commonClasses = Array.from({ length: 16 }, (_, i) => `${i + 1}班`)
const commonSubjects = ['语文', '数学', '英语', '道法', '道德与法治', '科学', '音乐', '体育', '美术', '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学', '综合实践', '幼儿保教']

const canWrite = computed(() =>
  !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin') || props.roles.includes('school_academic')),
)

const termUid = ref('')
const currentTermName = ref('')
const terms = ref<TermOption[]>([])
const rows = ref<PersonTeachingRow[]>([])
const summary = ref<TeachingSummary | null>(null)
const smartTimetableEnabled = ref(false)
const fileInputRef = ref<HTMLInputElement | null>(null)

const searchText = ref('')
const statusFilter = ref<'all' | 'filled' | 'unfilled' | 'head'>('all')
const subjectFilter = ref('')

const busy = ref(false)
const error = ref('')
const notice = ref('')

const allSubjectsInTerm = computed(() => {
  const set = new Set<string>()
  for (const r of rows.value) {
    for (const i of r.items) if (i.学科) set.add(i.学科)
  }
  return [...set].sort((a, b) => a.localeCompare(b, 'zh'))
})

const filteredRows = computed(() => {
  const q = searchText.value.trim()
  return rows.value.filter(row => {
    if (statusFilter.value === 'filled' && !row.filled) return false
    if (statusFilter.value === 'unfilled' && row.filled) return false
    if (statusFilter.value === 'head' && !row.isHeadTeacher) return false
    if (subjectFilter.value && !row.items.some(i => i.学科 === subjectFilter.value)) return false
    if (q && !row.name.includes(q) && !row.items.some(i => `${i.年级}${i.班级}${i.学科}`.includes(q))) return false
    return true
  })
})

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally {
    busy.value = false
  }
}

async function load() {
  const q = termUid.value ? `?termUid=${encodeURIComponent(termUid.value)}` : ''
  const data = await schoolRequest(props.schoolUid, 'teaching' + q)
  if (!isRecord(data) || !Array.isArray(data.rows)) throw new Error('Unexpected teaching response')
  rows.value = data.rows as unknown as PersonTeachingRow[]
  terms.value = Array.isArray(data.terms) ? data.terms as unknown as TermOption[] : []
  summary.value = isRecord(data.summary) ? data.summary as unknown as TeachingSummary : null
  smartTimetableEnabled.value = Boolean(data.smartTimetableEnabled)
  if (isRecord(data.term)) {
    termUid.value = String(data.term.termUid ?? '')
    currentTermName.value = String(data.term.termName ?? '当前学期')
  }
}

function switchTerm(targetUid: string) {
  if (busy.value || termUid.value === targetUid) return
  termUid.value = targetUid
  void run(load)
}

// ---- Edit one teacher's multi-row teaching assignments ----
const editing = reactive({
  open: false,
  personUid: '',
  personName: '',
  rows: [] as TeachingItem[],
  hasDefaultPlaceholder: false,
})

const quickMulti = reactive({
  open: false,
  年级: '一年级',
  学科: '音乐',
  周课时: 2,
  classes: [] as string[],
})

function openEdit(row: PersonTeachingRow) {
  editing.personUid = row.personUid
  editing.personName = row.name
  editing.hasDefaultPlaceholder = row.items.length === 0
  editing.rows = row.items.length
    ? row.items.map(i => ({ ...i }))
    : [{ 年级: '一年级', 班级: '1班', 学科: '语文', 周课时: 6, 是否班主任: '否' }]
  quickMulti.open = false
  quickMulti.classes = []
  editing.open = true
  error.value = ''
}

function addEditRow() {
  editing.hasDefaultPlaceholder = false
  const last = editing.rows.at(-1)
  editing.rows.push({
    年级: last?.年级 || '一年级',
    班级: '1班',
    学科: last?.学科 || '语文',
    周课时: last?.周课时 || 4,
    是否班主任: '否',
  })
}

function toggleQuickClass(cls: string) {
  const idx = quickMulti.classes.indexOf(cls)
  if (idx >= 0) quickMulti.classes.splice(idx, 1)
  else quickMulti.classes.push(cls)
}

function applyQuickMulti() {
  if (!quickMulti.classes.length) {
    error.value = '请至少勾选一个班级'
    return
  }
  error.value = ''
  if (
    editing.hasDefaultPlaceholder
    && editing.rows.length === 1
    && editing.rows[0]?.年级 === '一年级'
    && editing.rows[0]?.班级 === '1班'
    && editing.rows[0]?.学科 === '语文'
    && editing.rows[0]?.周课时 === 6
    && editing.rows[0]?.是否班主任 === '否'
  ) {
    editing.rows.splice(0, 1)
  }
  editing.hasDefaultPlaceholder = false
  for (const cls of quickMulti.classes) {
    if (!editing.rows.some(r => r.年级 === quickMulti.年级 && r.班级 === cls && r.学科 === quickMulti.学科)) {
      editing.rows.push({
        年级: quickMulti.年级,
        班级: cls,
        学科: quickMulti.学科,
        周课时: Number(quickMulti.周课时) || 2,
        是否班主任: '否',
      })
    }
  }
  quickMulti.classes = []
  quickMulti.open = false
}

const editingTotalHours = computed(() =>
  editing.rows.reduce((sum, r) => sum + (Number(r.周课时) || 0), 0),
)

function saveEdit() {
  if (!editing.personUid) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `people/${encodeURIComponent(editing.personUid)}/teaching`, {
      method: 'PUT',
      body: { termUid: termUid.value, items: editing.rows },
    })
    editing.open = false
    notice.value = editing.rows.length
      ? `已保存 ${editing.personName} 的 ${editing.rows.length} 条任课记录。`
      : `已清空 ${editing.personName} 本学期任课记录（该教师可在自助端重新填报）。`
    await load()
  })
}

// ---- Copy from another term ----
const copyTermModal = reactive({
  open: false,
  fromTermUid: '',
})

const otherTermsWithData = computed(() =>
  terms.value.filter(t => t.termUid !== termUid.value && t.teacherCount > 0),
)

function openCopyTerm() {
  copyTermModal.fromTermUid = otherTermsWithData.value[0]?.termUid ?? ''
  copyTermModal.open = true
  error.value = ''
}

function executeCopyTerm() {
  if (!copyTermModal.fromTermUid) {
    error.value = '请选择要复制的源学期'
    return
  }
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'teaching/copy-term', {
      method: 'POST',
      body: { fromTermUid: copyTermModal.fromTermUid, toTermUid: termUid.value },
    })
    copyTermModal.open = false
    const copiedTeachers = isRecord(res) ? Number(res.copiedTeachers ?? 0) : 0
    const copiedRecords = isRecord(res) ? Number(res.copiedRecords ?? 0) : 0
    notice.value = `已为 ${copiedTeachers} 位未填报教师复制 ${copiedRecords} 条任课记录。`
    await load()
  })
}

// ---- Self-service link drawer ----
const selfLink = reactive({
  open: false,
  slug: '',
  enabled: true,
})
const selfServiceUrl = computed(() =>
  selfLink.slug ? `${window.location.origin}/hr/self?s=${encodeURIComponent(selfLink.slug)}` : '',
)

function openSelfLink() {
  selfLink.open = true
  error.value = ''
  void run(async () => {
    const settings = await schoolRequest(props.schoolUid, 'self-service/settings')
    if (isRecord(settings)) {
      selfLink.slug = String(settings.slug ?? '')
      selfLink.enabled = Boolean(settings.enabled)
    }
  })
}

async function copySelfUrl() {
  if (!selfServiceUrl.value) return
  try {
    await navigator.clipboard.writeText(selfServiceUrl.value)
    notice.value = '已复制教师自助查询与任课填报链接，可发送到学校教师群。'
  } catch {
    notice.value = '请选中链接框中的地址复制。'
  }
}

// ---- Excel Export & Import ----
function triggerImportExcel() {
  fileInputRef.value?.click()
}

function onImportFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  void run(async () => {
    const buf = await file.arrayBuffer()
    const bytes = new Uint8Array(buf)
    let binary = ''
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
    const dataBase64 = btoa(binary)
    const res = await schoolRequest(props.schoolUid, 'teaching/import', {
      method: 'POST',
      body: { termUid: termUid.value, dataBase64 },
    })
    const teachersCount = isRecord(res) ? Number(res.importedTeachers ?? 0) : 0
    const recordsCount = isRecord(res) ? Number(res.importedRecords ?? 0) : 0
    notice.value = `成功导入 ${teachersCount} 位教师的 ${recordsCount} 条任课记录。`
    await load()
  })
}

function downloadExcel() {
  void run(async () => {
    const q = termUid.value ? `?termUid=${encodeURIComponent(termUid.value)}` : ''
    const response = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/teaching/export${q}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('任课情况表导出未完成，请稍后再试。')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `${currentTermName.value || '当前学期'}-任课情况表.xlsx`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = '任课情况表已开始下载。'
  })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="teaching-page" aria-label="任课情况">
    <ToastNotice v-model="notice" />
    <p v-if="error && !editing.open && !copyTermModal.open" class="ui-error" role="alert">{{ error }}</p>

    <!-- 顶部栏：学期快捷切换 + 统计概览 + 自助填报链接 / 复制历史学期 / 导出 Excel -->
    <div class="top-bar">
      <div class="term-switcher">
        <span class="term-label">教务学期</span>
        <div class="term-pills" role="tablist" aria-label="快捷切换教务学期">
          <button
            v-for="t in terms"
            :key="t.termUid"
            type="button"
            class="term-pill"
            :class="{ active: termUid === t.termUid }"
            :disabled="busy"
            @click="switchTerm(t.termUid)"
          >
            <span>{{ t.termName }}</span>
            <small v-if="t.isDefault" class="term-pill-tag is-cur">当前学期</small>
            <small v-if="t.teacherCount > 0" class="term-pill-tag">{{ t.teacherCount }}人/{{ t.recordCount }}条</small>
          </button>
        </div>
      </div>

      <div v-if="summary" class="stat-pills">
        <span class="stat-pill">应采集 <b>{{ summary.totalStaff }}</b> 人</span>
        <span class="stat-pill stat-ok">已填报入库 <b>{{ summary.filledStaff }}</b> 人</span>
        <span class="stat-pill" :class="{ 'stat-warn': summary.unfilledStaff > 0 }">未填报 <b>{{ summary.unfilledStaff }}</b> 人</span>
        <span class="stat-pill stat-head">班主任 <b>{{ summary.headTeacherCount }}</b> 人</span>
        <span class="stat-pill">全校总周课时 <b>{{ summary.totalWeeklyHours }}</b> 节</span>
      </div>

      <div class="top-actions">
        <input
          ref="fileInputRef"
          type="file"
          accept=".xlsx"
          style="display: none"
          @change="onImportFilePicked"
        >
        <template v-if="canWrite && !smartTimetableEnabled">
          <ElButton type="primary" plain :disabled="busy" @click="triggerImportExcel">
            导入任课表 Excel
          </ElButton>
          <ElButton type="primary" plain :disabled="busy" @click="openSelfLink">
            教师自助填报链接
          </ElButton>
          <ElButton v-if="otherTermsWithData.length" plain :disabled="busy" @click="openCopyTerm">
            从其他学期复制任课
          </ElButton>
        </template>
        <ElButton type="primary" plain :disabled="busy" @click="downloadExcel">
          导出任课表 Excel
        </ElButton>
        <ElButton plain :disabled="busy" @click="navigate({ name: 'school', schoolUid, page: 'timetable', sub: null })">
          {{ smartTimetableEnabled ? '前往智能排课 →' : '智能排课' }}
        </ElButton>
      </div>
    </div>

    <div v-if="smartTimetableEnabled" class="smart-hosted-banner" role="status">
      <span>
        ⚡ <strong>本学期已启用「智能排课」</strong>：全校教师的任课班级、学科与周课时均由智能排课自动生成与同步，<strong>无需 Excel 导入或教师自助填报</strong>。如需修改任课分工，请前往「智能排课」。
      </span>
      <ElButton size="small" type="primary" @click="navigate({ name: 'school', schoolUid, page: 'timetable', sub: null })">
        去智能排课修改 →
      </ElButton>
    </div>

    <!-- 筛选与搜索栏 -->
    <div class="filter-bar">
      <div class="filter-left">
        <ElInput v-model="searchText" clearable placeholder="搜教师姓名 / 年级 / 班级 / 学科" style="width: 14rem" />
        <div class="status-tabs">
          <button type="button" :class="{ active: statusFilter === 'all' }" @click="statusFilter = 'all'">
            全部（{{ summary?.totalStaff ?? 0 }}）
          </button>
          <button type="button" :class="{ active: statusFilter === 'filled' }" @click="statusFilter = 'filled'">
            已入库（{{ summary?.filledStaff ?? 0 }}）
          </button>
          <button type="button" :class="{ active: statusFilter === 'unfilled' }" @click="statusFilter = 'unfilled'">
            未填报（{{ summary?.unfilledStaff ?? 0 }}）
          </button>
          <button type="button" :class="{ active: statusFilter === 'head' }" @click="statusFilter = 'head'">
            班主任（{{ summary?.headTeacherCount ?? 0 }}）
          </button>
        </div>
        <select v-if="allSubjectsInTerm.length" v-model="subjectFilter" class="subject-select" aria-label="按任教学科筛选">
          <option value="">全部任教学科</option>
          <option v-for="s in allSubjectsInTerm" :key="s" :value="s">{{ s }}</option>
        </select>
      </div>
      <span class="hint-text">提示：教师通过“教师自助填报链接”提交本学期任课后直接自动入库；如教师核对发现有误，点击对应教师右侧“维护任课”即可修改。</span>
    </div>

    <!-- 全校教师任课总览列表（按姓名拼音排序，一人多条任课记录标签） -->
    <div v-if="filteredRows.length" class="table-card">
      <table class="teaching-table">
        <thead>
          <tr>
            <th style="width: 3.5rem">#</th>
            <th style="width: 7.5rem">姓名</th>
            <th style="width: 6rem">岗位类别</th>
            <th style="width: 5.5rem">班主任</th>
            <th style="width: 6.5rem">总周课时</th>
            <th>{{ currentTermName }} · 任课明细（一人多条独立记录：年级 · 班级 · 学科 · 周课时）</th>
            <th style="width: 10rem">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, idx) in filteredRows" :key="row.personUid" :class="{ 'is-unfilled': !row.filled }">
            <td class="td-index">{{ idx + 1 }}</td>
            <td class="td-name">
              <strong>{{ row.name }}</strong>
              <small v-if="row.retired" class="retired-tag">已退休</small>
            </td>
            <td>{{ row.postType || '—' }}</td>
            <td>
              <span v-if="row.isHeadTeacher" class="head-badge">班主任</span>
              <span v-else class="muted-text">否</span>
            </td>
            <td>
              <b v-if="row.filled">{{ row.totalHours }} 节</b>
              <span v-else class="muted-text">—</span>
            </td>
            <td>
              <div v-if="row.items.length" class="teaching-chips">
                <span
                  v-for="(item, i) in row.items"
                  :key="item.recordUid ?? i"
                  class="teaching-chip"
                  :class="{ 'is-head-chip': item.是否班主任 === '是' }"
                >
                  <b>{{ item.年级 }}{{ item.班级 }}</b>
                  <span>· {{ item.学科 }}</span>
                  <span>· {{ item.周课时 }}节</span>
                  <em v-if="item.是否班主任 === '是'" class="chip-head-tag">班主任</em>
                </span>
              </div>
              <span v-else class="unfilled-pill">尚未填报本学期任课</span>
            </td>
            <td class="td-actions">
              <ElButton v-if="canWrite && !smartTimetableEnabled" size="small" type="primary" plain @click="openEdit(row)">
                {{ row.filled ? '修改任课' : '+ 录入任课' }}
              </ElButton>
              <ElButton size="small" text @click="navigate({ name: 'school', schoolUid, page: 'records', sub: row.personUid })">
                档案
              </ElButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty-box">
      {{ rows.length ? '没有匹配当前筛选条件的教师。' : '本校暂无在册人员，请先完成人事档案初始化。' }}
    </div>

    <!-- 单人多条任课维护侧滑面板 -->
    <SidePanel v-if="editing.open" :title="`${editing.personName} · ${currentTermName} 任课维护`" wide @close="editing.open = false">
      <div class="panel-stack">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint-text">
          一位教师可维护多条任课记录（每班每科一条独立记录）。若点击“清空本学期任课”并保存，该教师即可在自助端重新填报本学期任课。
        </p>

        <div class="panel-toolbar">
          <ElButton size="small" type="primary" plain @click="addEditRow">+ 添加一条任课记录</ElButton>
          <ElButton size="small" plain @click="quickMulti.open = !quickMulti.open">
            {{ quickMulti.open ? '收起多班快捷勾选' : '+ 同年级同科多班快捷勾选' }}
          </ElButton>
          <ElButton v-if="editing.rows.length" size="small" type="warning" plain @click="editing.rows = []">
            清空本学期任课（解锁重填）
          </ElButton>
        </div>

        <div v-if="quickMulti.open" class="quick-multi-box">
          <div class="quick-multi-row">
            <label class="ui-field">
              <span>年级</span>
              <select v-model="quickMulti.年级">
                <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
              </select>
            </label>
            <label class="ui-field">
              <span>任教学科</span>
              <input v-model="quickMulti.学科" list="teach-subject-list" placeholder="如：音乐">
            </label>
            <label class="ui-field">
              <span>每班周课时（节）</span>
              <input v-model.number="quickMulti.周课时" type="number" min="1" max="40" style="width: 5.5rem">
            </label>
          </div>
          <div>
            <span class="small-label">勾选任教班级（可多选）：</span>
            <div class="class-chip-grid">
              <button
                v-for="cls in commonClasses"
                :key="cls"
                type="button"
                class="class-pick-chip"
                :class="{ active: quickMulti.classes.includes(cls) }"
                @click="toggleQuickClass(cls)"
              >
                {{ cls }}
              </button>
            </div>
          </div>
          <div>
            <ElButton size="small" type="primary" @click="applyQuickMulti">
              生成 {{ quickMulti.classes.length }} 条任课明细行
            </ElButton>
          </div>
        </div>

        <datalist id="teach-grade-list">
          <option v-for="g in commonGrades" :key="g" :value="g" />
        </datalist>
        <datalist id="teach-class-list">
          <option v-for="c in commonClasses" :key="c" :value="c" />
        </datalist>
        <datalist id="teach-subject-list">
          <option v-for="s in commonSubjects" :key="s" :value="s" />
        </datalist>

        <table v-if="editing.rows.length" class="edit-table">
          <thead>
            <tr>
              <th style="width: 3rem">#</th>
              <th>年级</th>
              <th>班级</th>
              <th>任教学科</th>
              <th style="width: 6rem">周课时</th>
              <th style="width: 7.5rem">是否该班班主任</th>
              <th style="width: 4.5rem">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, idx) in editing.rows" :key="idx">
              <td>{{ idx + 1 }}</td>
              <td><input v-model="r.年级" list="teach-grade-list" class="cell-input" placeholder="如：三年级"></td>
              <td><input v-model="r.班级" list="teach-class-list" class="cell-input" placeholder="如：1班"></td>
              <td><input v-model="r.学科" list="teach-subject-list" class="cell-input" placeholder="如：数学"></td>
              <td><input v-model.number="r.周课时" type="number" min="1" max="50" class="cell-input"></td>
              <td>
                <select v-model="r.是否班主任" class="cell-input">
                  <option value="否">否</option>
                  <option value="是">是（班主任）</option>
                </select>
              </td>
              <td>
                <ElButton size="small" type="danger" text @click="editing.rows.splice(idx, 1)">删除</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="hint-text">当前无任课记录（点击下方“保存任课信息”后，该教师可在自助端重新填报）。</p>

        <div v-if="editing.rows.length" class="edit-summary">
          共 <b>{{ editing.rows.length }}</b> 条任课记录 · 合计周课时 <b>{{ editingTotalHours }}</b> 节 · 是否任班主任：<b>{{ editing.rows.some(r => r.是否班主任 === '是') ? '是' : '否' }}</b>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy" @click="saveEdit">保存任课信息</ElButton>
        <ElButton :disabled="busy" @click="editing.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- 从其他学期复制任课侧滑面板 -->
    <SidePanel v-if="copyTermModal.open" title="从其他学期复制任课到当前学期" @close="copyTermModal.open = false">
      <div class="panel-stack">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint-text">
          将所选历史学期的任课记录复制到 <strong>{{ currentTermName }}</strong>（仅针对当前学期尚未填报任课的在岗教师，已填报的教师不会被覆盖）。
        </p>
        <label class="ui-field">
          <span>选择源学期</span>
          <select v-model="copyTermModal.fromTermUid" class="cell-input">
            <option v-for="t in otherTermsWithData" :key="t.termUid" :value="t.termUid">
              {{ t.termName }}（已有 {{ t.teacherCount }} 人 / {{ t.recordCount }} 条任课）
            </option>
          </select>
        </label>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy || !copyTermModal.fromTermUid" @click="executeCopyTerm">确认复制</ElButton>
        <ElButton :disabled="busy" @click="copyTermModal.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- 教师自助填报链接侧滑面板 -->
    <SidePanel v-if="selfLink.open" title="教师自助任课填报与档案查询链接" @close="selfLink.open = false">
      <div class="panel-stack">
        <p class="hint-text">
          将下方链接发到学校教师群，教师输入<strong>本人姓名和完整 18 位身份证号码</strong>即可进入“本学期任课填报”，添加本人多条任课记录后<strong>直接自动入库</strong>；如教师核对发现填错，可由人事在本页面点击该教师“修改任课”调整。
        </p>
        <QrCodeBox
          :url="selfServiceUrl"
          caption="教师微信或手机扫码即可自助填报本学期任课与查询档案"
          download-name="教师自助任课填报二维码"
        />
        <label class="ui-field">
          <span>学校专属自助链接</span>
          <ElInput :model-value="selfServiceUrl" readonly />
        </label>
        <div>
          <ElButton type="primary" :disabled="!selfServiceUrl" @click="copySelfUrl">复制链接</ElButton>
        </div>
      </div>
      <template #footer>
        <ElButton @click="selfLink.open = false">关闭</ElButton>
      </template>
    </SidePanel>
  </section>
</template>

<style scoped>
.teaching-page {
  display: grid;
  gap: 0.75rem;
}
.smart-hosted-banner {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem;
  padding: 0.75rem 1rem;
  border-radius: 8px;
  border: 1px solid #93c5fd;
  background: #eff6ff;
  color: #1e3a8a;
  font-size: 0.9rem;
}
.top-bar,
.filter-bar {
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
.term-switcher {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.term-label {
  font-size: 0.875rem;
  font-weight: 600;
  color: #374151;
}
.term-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.term-pill {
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
}
.term-pill.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
  font-weight: 600;
}
.term-pill-tag {
  font-size: 0.72rem;
  padding: 1px 5px;
  border-radius: 4px;
  background: rgba(0, 0, 0, 0.07);
}
.term-pill.active .term-pill-tag {
  background: rgba(255, 255, 255, 0.22);
  color: #fff;
}
.term-pill:not(.active) .term-pill-tag.is-cur {
  background: #dcfce7;
  color: #166534;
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
.stat-ok {
  background: #dcfce7;
  color: #166534;
}
.stat-warn {
  background: #fef3c7;
  color: #b45309;
}
.stat-head {
  background: #dbeafe;
  color: #1d4ed8;
}
.top-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.filter-left {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
}
.status-tabs {
  display: inline-flex;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  overflow: hidden;
}
.status-tabs button {
  appearance: none;
  border: 0;
  border-right: 1px solid #d1d5db;
  background: #fff;
  padding: 4px 10px;
  font-size: 0.82rem;
  color: #374151;
  cursor: pointer;
}
.status-tabs button:last-child {
  border-right: 0;
}
.status-tabs button.active {
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}
.subject-select {
  min-height: 32px;
  padding: 0 0.55rem;
  border: 1px solid #d1d5db;
  border-radius: 6px;
  font-size: 0.84rem;
}
.hint-text {
  margin: 0;
  font-size: 0.82rem;
  color: #6b7280;
}
.table-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  overflow-x: auto;
}
.teaching-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.86rem;
}
.teaching-table th,
.teaching-table td {
  padding: 0.55rem 0.7rem;
  border-bottom: 1px solid #e5e7eb;
  text-align: left;
  vertical-align: middle;
}
.teaching-table th {
  background: #f9fafb;
  font-weight: 600;
  color: #374151;
  white-space: nowrap;
}
.teaching-table tr:hover {
  background: #f8fafc;
}
.td-index {
  color: #9ca3af;
  font-family: ui-monospace, Consolas, monospace;
}
.td-name {
  white-space: nowrap;
}
.retired-tag {
  margin-left: 4px;
  padding: 1px 4px;
  font-size: 0.72rem;
  background: #f3f4f6;
  color: #6b7280;
  border-radius: 3px;
}
.head-badge {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 0.76rem;
  font-weight: 600;
}
.muted-text {
  color: #9ca3af;
}
.teaching-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.teaching-chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 8px;
  border-radius: 5px;
  background: #f1f5f9;
  border: 1px solid #e2e8f0;
  color: #1e293b;
  font-size: 0.82rem;
}
.teaching-chip.is-head-chip {
  background: #eff6ff;
  border-color: #bfdbfe;
}
.chip-head-tag {
  font-style: normal;
  font-size: 0.72rem;
  padding: 0 4px;
  border-radius: 3px;
  background: #2563eb;
  color: #fff;
  margin-left: 2px;
}
.unfilled-pill {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 4px;
  background: #fef3c7;
  color: #b45309;
  font-size: 0.78rem;
}
.td-actions {
  white-space: nowrap;
  display: flex;
  gap: 0.35rem;
  align-items: center;
}
.empty-box {
  padding: 2rem;
  text-align: center;
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  color: #6b7280;
}
.panel-stack {
  display: grid;
  gap: 0.75rem;
}
.panel-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.quick-multi-box {
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 0.75rem;
  display: grid;
  gap: 0.65rem;
}
.quick-multi-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
}
.quick-multi-row select,
.quick-multi-row input {
  min-height: 32px;
  padding: 0.2rem 0.5rem;
  border: 1px solid #d1d5db;
  border-radius: 4px;
}
.small-label {
  font-size: 0.8rem;
  color: #4b5563;
}
.class-chip-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.3rem;
}
.class-pick-chip {
  appearance: none;
  border: 1px solid #cbd5e1;
  background: #fff;
  border-radius: 5px;
  padding: 2px 8px;
  font-size: 0.8rem;
  cursor: pointer;
}
.class-pick-chip.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
  font-weight: 600;
}
.edit-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
}
.edit-table th,
.edit-table td {
  border: 1px solid #e5e7eb;
  padding: 0.4rem 0.5rem;
  text-align: left;
}
.edit-table th {
  background: #f9fafb;
}
.cell-input {
  width: 100%;
  min-height: 30px;
  padding: 0.2rem 0.4rem;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  font: inherit;
}
.edit-summary {
  background: #f1f5f9;
  padding: 0.5rem 0.75rem;
  border-radius: 6px;
  font-size: 0.86rem;
}
</style>
