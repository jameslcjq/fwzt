<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { selfCheckTimetable } from '../../shared/timetable-check'
import {
  matchTeacherNames,
  parsePastedBlock,
  teacherWorkload,
  type SimpleTeacher,
} from '../../shared/timetable-matrix'
import type {
  SelfCheckIssue,
  TeachingAssignmentItem,
  TimetableConfig,
} from '../../shared/timetable-types'

export interface MatrixTeacherOption {
  personUid: string
  name: string
  postType: string
  specialtySubject?: string | null
}

const props = withDefaults(defineProps<{
  assignments: TeachingAssignmentItem[]
  teachers: MatrixTeacherOption[]
  config: TimetableConfig
  readonly?: boolean
  showSelfCheck?: boolean
}>(), {
  readonly: false,
  showSelfCheck: true,
})

const emit = defineEmits<{
  'update:assignments': [items: TeachingAssignmentItem[]]
  'update:unresolved-count': [count: number]
}>()

const commonGrades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三']
const commonSubjects = ['语文', '数学', '英语', '道法', '科学', '音乐', '体育', '美术', '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学', '班会']

const gradeOrder = new Map<string, number>([
  ['小班', 0], ['中班', 1], ['大班', 2],
  ['一年级', 3], ['二年级', 4], ['三年级', 5], ['四年级', 6], ['五年级', 7], ['六年级', 8],
  ['七年级', 9], ['八年级', 10], ['九年级', 11], ['高一', 12], ['高二', 13], ['高三', 14],
])

const collator = new Intl.Collator('zh-Hans-CN-u-co-pinyin', { numeric: true })

function compareGrade(a: string, b: string) {
  const ga = gradeOrder.get(a)
  const gb = gradeOrder.get(b)
  if (ga !== undefined && gb !== undefined && ga !== gb) return ga - gb
  if (ga !== undefined) return -1
  if (gb !== undefined) return 1
  return collator.compare(a, b)
}

interface PasteCellIssue {
  kind: 'ambiguous' | 'notFound'
  rawName: string
  candidates: SimpleTeacher[]
}

const pasteIssues = reactive<Record<string, PasteCellIssue>>({})
watch(
  () => Object.keys(pasteIssues).length,
  count => emit('update:unresolved-count', count),
  { immediate: true },
)
const pasteSummary = ref('')
const highlightedTeacherUid = ref('')
const teacherFilter = ref('')

const focusedCell = ref<{ gradeName: string; className: string; subjectName: string } | null>(null)
const pickerOpen = ref(false)
const pickerSearch = ref('')
const pickerHours = ref(1)
const pickerHeadTeacher = ref(false)
const pickerApplyWholeGrade = ref(false)
const pickerShowAll = ref(false)

// Inline batch add panel
const showBatchAdd = ref(false)
const batchGrade = ref('一年级')
const batchClassCount = ref(4)
const batchSubjectsText = ref('语文,数学,英语,体育,音乐,美术')
const batchDefaultHours = ref<number | null>(null)

// Live debounced self-check
const liveIssues = ref<SelfCheckIssue[]>([])
let checkTimer: ReturnType<typeof setTimeout> | null = null

function runLiveCheck() {
  if (!props.showSelfCheck) return
  liveIssues.value = selfCheckTimetable({
    ...props.config,
    assignments: props.assignments,
  })
}

watch(
  () => [props.assignments, props.config.daysPerWeek, props.config.periods, props.config.subjectRules, props.config.teacherRules, props.config.fixedSlots, props.config.groups, props.config.roomCaps],
  () => {
    if (!props.showSelfCheck) return
    if (checkTimer) clearTimeout(checkTimer)
    checkTimer = setTimeout(runLiveCheck, 300)
  },
  { deep: true, immediate: true },
)

onBeforeUnmount(() => {
  if (checkTimer) clearTimeout(checkTimer)
})

const availableSlotsPerClass = computed(() => {
  const sched = props.config.periods.filter(p => p.schedulable).length
  return props.config.daysPerWeek * sched
})

const assignmentMap = computed(() => {
  const map = new Map<string, TeachingAssignmentItem>()
  for (const a of props.assignments) {
    map.set(`${a.gradeName}||${a.className}||${a.subjectName}`, a)
  }
  return map
})

interface GradeMatrix {
  gradeName: string
  classes: string[]
  subjects: string[]
}

const gradeMatrices = computed<GradeMatrix[]>(() => {
  const gradeMap = new Map<string, { classes: Set<string>; subjects: Set<string> }>()
  for (const a of props.assignments) {
    let g = gradeMap.get(a.gradeName)
    if (!g) {
      g = { classes: new Set(), subjects: new Set() }
      gradeMap.set(a.gradeName, g)
    }
    g.classes.add(a.className)
    g.subjects.add(a.subjectName)
  }
  const grades = [...gradeMap.keys()].sort(compareGrade)
  return grades.map(gradeName => {
    const g = gradeMap.get(gradeName)!
    const classes = [...g.classes].sort((a, b) => collator.compare(a, b))
    const subjects = [...g.subjects].sort((a, b) => {
      const ia = commonSubjects.indexOf(a)
      const ib = commonSubjects.indexOf(b)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return collator.compare(a, b)
    })
    return { gradeName, classes, subjects }
  })
})

const workloadRows = computed(() => {
  const rows = teacherWorkload(
    props.assignments,
    props.config.groups.simultaneousGroups,
    props.config,
  )
  const kw = teacherFilter.value.trim()
  if (!kw) return rows
  return rows.filter(r => r.teacherName.includes(kw))
})

const pasteIssueCount = computed(() => Object.keys(pasteIssues).length)

function cellKey(gradeName: string, className: string, subjectName: string) {
  return `${gradeName}||${className}||${subjectName}`
}

function getCell(gradeName: string, className: string, subjectName: string) {
  return assignmentMap.value.get(cellKey(gradeName, className, subjectName)) ?? null
}

function classTotalHours(gradeName: string, className: string) {
  let sum = 0
  for (const a of props.assignments) {
    if (a.gradeName === gradeName && a.className === className) {
      sum += Number(a.weeklyHours) || 0
    }
  }
  return sum
}

function rowQuotaClass(used: number) {
  const avail = availableSlotsPerClass.value
  if (avail <= 0) return 'quota-warn'
  if (used > avail) return 'quota-over'
  if (used === avail) return 'quota-exact'
  return 'quota-under'
}

function emitNext(next: TeachingAssignmentItem[]) {
  emit('update:assignments', next)
}

function selectCell(gradeName: string, className: string, subjectName: string, openPicker = true) {
  focusedCell.value = { gradeName, className, subjectName }
  if (props.readonly || !openPicker) return
  const existing = getCell(gradeName, className, subjectName)
  pickerHours.value = existing?.weeklyHours ?? 2
  pickerHeadTeacher.value = Boolean(existing?.isHeadTeacher)
  pickerApplyWholeGrade.value = false
  pickerShowAll.value = false
  const issue = pasteIssues[cellKey(gradeName, className, subjectName)]
  pickerSearch.value = issue?.kind === 'ambiguous' ? issue.rawName : ''
  pickerOpen.value = true
}

const specialtyTeachersForCell = computed(() => {
  const sub = focusedCell.value?.subjectName
  if (!sub) return []
  return props.teachers.filter(t => t.specialtySubject === sub)
})

const isSpecialtyFiltered = computed(() => {
  return !pickerSearch.value.trim() && !pickerShowAll.value && specialtyTeachersForCell.value.length > 0
})

const filteredPickerTeachers = computed(() => {
  const kw = pickerSearch.value.trim()
  if (kw) {
    return props.teachers.filter(
      t => t.name.includes(kw) || t.postType.includes(kw) || (t.specialtySubject && t.specialtySubject.includes(kw)),
    )
  }
  if (isSpecialtyFiltered.value) {
    return specialtyTeachersForCell.value
  }
  return props.teachers
})

function applyTeacherChoice(teacher: MatrixTeacherOption | null) {
  if (!focusedCell.value || props.readonly) return
  const { gradeName, className, subjectName } = focusedCell.value
  const hours = Math.max(1, Math.min(40, Math.round(Number(pickerHours.value) || 1)))
  const next = props.assignments.map(a => ({ ...a }))

  const targetClasses = pickerApplyWholeGrade.value
    ? (gradeMatrices.value.find(g => g.gradeName === gradeName)?.classes ?? [className])
    : [className]

  for (const cls of targetClasses) {
    const k = cellKey(gradeName, cls, subjectName)
    delete pasteIssues[k]
    const idx = next.findIndex(a => a.gradeName === gradeName && a.className === cls && a.subjectName === subjectName)
    if (idx >= 0) {
      next[idx] = {
        ...next[idx]!,
        personUid: teacher ? teacher.personUid : '',
        teacherName: teacher ? teacher.name : '',
        weeklyHours: cls === className ? hours : next[idx]!.weeklyHours,
        isHeadTeacher: cls === className ? pickerHeadTeacher.value : next[idx]!.isHeadTeacher,
      }
    } else if (teacher) {
      next.push({
        gradeName,
        className: cls,
        subjectName,
        personUid: teacher.personUid,
        teacherName: teacher.name,
        weeklyHours: hours,
        isHeadTeacher: cls === className ? pickerHeadTeacher.value : false,
      })
    }
  }
  emitNext(next)
  pickerOpen.value = false
}

function saveCellHoursOnly() {
  if (!focusedCell.value || props.readonly) return
  const { gradeName, className, subjectName } = focusedCell.value
  const hours = Math.max(1, Math.min(40, Math.round(Number(pickerHours.value) || 1)))
  const next = props.assignments.map(a => ({ ...a }))
  const idx = next.findIndex(a => a.gradeName === gradeName && a.className === className && a.subjectName === subjectName)
  if (idx >= 0) {
    next[idx] = {
      ...next[idx]!,
      weeklyHours: hours,
      isHeadTeacher: pickerHeadTeacher.value,
    }
  } else {
    next.push({
      gradeName,
      className,
      subjectName,
      personUid: '',
      teacherName: '',
      weeklyHours: hours,
      isHeadTeacher: pickerHeadTeacher.value,
    })
  }
  emitNext(next)
  pickerOpen.value = false
}

function removeFocusedAssignment() {
  if (!focusedCell.value || props.readonly) return
  const { gradeName, className, subjectName } = focusedCell.value
  delete pasteIssues[cellKey(gradeName, className, subjectName)]
  const next = props.assignments.filter(
    a => !(a.gradeName === gradeName && a.className === className && a.subjectName === subjectName),
  )
  emitNext(next)
  pickerOpen.value = false
}

function handleKeydown(event: KeyboardEvent) {
  if (props.readonly || pickerOpen.value || !focusedCell.value) return
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    const { gradeName, className, subjectName } = focusedCell.value
    delete pasteIssues[cellKey(gradeName, className, subjectName)]
    const next = props.assignments.map(a =>
      a.gradeName === gradeName && a.className === className && a.subjectName === subjectName
        ? { ...a, personUid: '', teacherName: '' }
        : a,
    )
    emitNext(next)
  }
}

function handlePaste(event: ClipboardEvent) {
  if (props.readonly || pickerOpen.value || !focusedCell.value) return
  const text = event.clipboardData?.getData('text/plain') ?? ''
  if (!text.trim()) return
  event.preventDefault()

  const grid = parsePastedBlock(text)
  if (grid.length === 0) return

  const { gradeName, className, subjectName } = focusedCell.value
  const gm = gradeMatrices.value.find(g => g.gradeName === gradeName)
  if (!gm) return
  const startRow = gm.classes.indexOf(className)
  const startCol = gm.subjects.indexOf(subjectName)
  if (startRow < 0 || startCol < 0) return

  const matchedGrid = matchTeacherNames(grid, props.teachers)

  const next = props.assignments.map(a => ({ ...a }))
  let exactCount = 0
  let ambiguousCount = 0
  let notFoundCount = 0

  for (let r = 0; r < matchedGrid.length; r++) {
    const targetClass = gm.classes[startRow + r]
    if (!targetClass) break
    const row = matchedGrid[r]!
    for (let c = 0; c < row.length; c++) {
      const targetSubject = gm.subjects[startCol + c]
      if (!targetSubject) break
      const matched = row[c]!
      if (matched.status === 'empty') continue

      const k = cellKey(gradeName, targetClass, targetSubject)
      const idx = next.findIndex(
        a => a.gradeName === gradeName && a.className === targetClass && a.subjectName === targetSubject,
      )

      if (matched.status === 'matched' && matched.personUid) {
        delete pasteIssues[k]
        exactCount += 1
        if (idx >= 0) {
          next[idx] = {
            ...next[idx]!,
            personUid: matched.personUid,
            teacherName: matched.teacherName ?? matched.rawName,
            ...(matched.hours !== undefined ? { weeklyHours: matched.hours } : {}),
          }
        } else {
          next.push({
            gradeName,
            className: targetClass,
            subjectName: targetSubject,
            personUid: matched.personUid,
            teacherName: matched.teacherName ?? matched.rawName,
            weeklyHours: matched.hours ?? 2,
            isHeadTeacher: false,
          })
        }
      } else if (matched.status === 'ambiguous') {
        ambiguousCount += 1
        pasteIssues[k] = { kind: 'ambiguous', rawName: matched.rawName, candidates: matched.candidates ?? [] }
        if (idx >= 0) {
          next[idx] = { ...next[idx]!, personUid: '', teacherName: '' }
        }
      } else {
        notFoundCount += 1
        pasteIssues[k] = { kind: 'notFound', rawName: matched.rawName, candidates: [] }
        if (idx >= 0) {
          next[idx] = { ...next[idx]!, personUid: '', teacherName: '' }
        }
      }
    }
  }

  emitNext(next)
  const parts = [`已填入 ${exactCount} 格`]
  if (ambiguousCount > 0) parts.push(`${ambiguousCount} 格重名待选（黄色）`)
  if (notFoundCount > 0) parts.push(`${notFoundCount} 格未在在职人员中找到（红色）`)
  pasteSummary.value = `粘贴完成：${parts.join('，')}。`
}

function addSubjectColumn(gradeName: string) {
  if (props.readonly) return
  const gm = gradeMatrices.value.find(g => g.gradeName === gradeName)
  if (!gm) return
  const unused = commonSubjects.find(s => !gm.subjects.includes(s))
  const subjectName = unused || `选修${gm.subjects.length + 1}`
  const next = [...props.assignments]
  for (const cls of gm.classes) {
    next.push({
      gradeName,
      className: cls,
      subjectName,
      personUid: '',
      teacherName: '',
      weeklyHours: 2,
      isHeadTeacher: false,
    })
  }
  emitNext(next)
}

function addClassRow(gradeName: string) {
  if (props.readonly) return
  const gm = gradeMatrices.value.find(g => g.gradeName === gradeName)
  if (!gm) return
  let nextNum = gm.classes.length + 1
  while (gm.classes.includes(`${nextNum}班`)) nextNum += 1
  const newClass = `${nextNum}班`
  const next = [...props.assignments]
  for (const sub of gm.subjects) {
    const sample = next.find(a => a.gradeName === gradeName && a.subjectName === sub)
    next.push({
      gradeName,
      className: newClass,
      subjectName: sub,
      personUid: '',
      teacherName: '',
      weeklyHours: sample?.weeklyHours ?? 2,
      isHeadTeacher: false,
    })
  }
  emitNext(next)
}

function applyBatchAdd() {
  if (props.readonly) return
  const grade = batchGrade.value.trim()
  const count = Math.max(1, Math.min(30, Math.round(Number(batchClassCount.value) || 1)))
  const subjects = batchSubjectsText.value
    .split(/[,，、\s]+/)
    .map(s => s.trim())
    .filter(Boolean)
  if (!grade || subjects.length === 0) return
  const defaultHrs = batchDefaultHours.value && batchDefaultHours.value > 0 ? Math.round(batchDefaultHours.value) : 2

  const existingKeys = new Set(props.assignments.map(a => cellKey(a.gradeName, a.className, a.subjectName)))
  const next = [...props.assignments]
  for (let i = 1; i <= count; i++) {
    const cls = `${i}班`
    for (const sub of subjects) {
      const k = cellKey(grade, cls, sub)
      if (!existingKeys.has(k)) {
        existingKeys.add(k)
        next.push({
          gradeName: grade,
          className: cls,
          subjectName: sub,
          personUid: '',
          teacherName: '',
          weeklyHours: defaultHrs,
          isHeadTeacher: false,
        })
      }
    }
  }
  emitNext(next)
  showBatchAdd.value = false
}

function toggleHighlightTeacher(personUid: string) {
  highlightedTeacherUid.value = highlightedTeacherUid.value === personUid ? '' : personUid
}
</script>

<template>
  <div class="matrix-shell" tabindex="0" @keydown="handleKeydown" @paste="handlePaste">
    <div class="matrix-main">
      <div class="matrix-toolbar">
        <div class="toolbar-left">
          <ElButton v-if="!readonly" size="small" type="primary" plain @click="showBatchAdd = !showBatchAdd">
            + 批量加年级与班级
          </ElButton>
          <span class="hint-text">
            点击格子选老师与课时；支持从 Excel/WPS 复制姓名后选中起始格 <strong>Ctrl+V</strong> 粘贴，<strong>Delete</strong> 清空。
          </span>
        </div>
        <div v-if="pasteIssueCount > 0" class="paste-issue-pill">
          待处理粘贴异常 {{ pasteIssueCount }} 格
        </div>
      </div>

      <div v-if="pasteSummary" class="paste-banner">
        <span>{{ pasteSummary }}</span>
        <button type="button" class="link-btn" @click="pasteSummary = ''">知道了</button>
      </div>

      <div v-if="showBatchAdd && !readonly" class="batch-panel">
        <label>
          年级
          <select v-model="batchGrade">
            <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
          </select>
        </label>
        <label>
          班级数
          <input v-model.number="batchClassCount" type="number" min="1" max="30" class="narrow-input" />
        </label>
        <label class="wide-label">
          开设学科（逗号分隔）
          <input v-model="batchSubjectsText" type="text" />
        </label>
        <label>
          默认周课时
          <input v-model.number="batchDefaultHours" type="number" min="1" max="20" placeholder="2" class="narrow-input" />
        </label>
        <ElButton size="small" type="primary" @click="applyBatchAdd">生成</ElButton>
        <ElButton size="small" @click="showBatchAdd = false">取消</ElButton>
      </div>

      <div v-if="gradeMatrices.length === 0" class="matrix-empty">
        <p>还没有班级和学科。点击上方“+ 批量加年级与班级”或“从任课情况导入”开始。</p>
      </div>

      <div v-for="gm in gradeMatrices" :key="gm.gradeName" class="grade-card">
        <div class="grade-head">
          <h4>{{ gm.gradeName }} <span class="sub-count">（{{ gm.classes.length }} 个班 · {{ gm.subjects.length }} 门课）</span></h4>
          <div v-if="!readonly" class="grade-actions">
            <ElButton size="small" plain @click="addClassRow(gm.gradeName)">+ 加一班</ElButton>
            <ElButton size="small" plain @click="addSubjectColumn(gm.gradeName)">+ 加一科</ElButton>
          </div>
        </div>

        <div class="table-scroll">
          <table class="matrix-table">
            <thead>
              <tr>
                <th class="col-class">班级</th>
                <th v-for="sub in gm.subjects" :key="sub" class="col-subject">{{ sub }}</th>
                <th class="col-quota">已配 / 可用</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="cls in gm.classes" :key="cls">
                <td class="col-class">{{ cls }}</td>
                <td
                  v-for="sub in gm.subjects"
                  :key="sub"
                  class="matrix-cell"
                  :class="{
                    'is-focused': focusedCell?.gradeName === gm.gradeName && focusedCell?.className === cls && focusedCell?.subjectName === sub,
                    'is-highlighted': highlightedTeacherUid && getCell(gm.gradeName, cls, sub)?.personUid === highlightedTeacherUid,
                    'is-ambiguous': pasteIssues[cellKey(gm.gradeName, cls, sub)]?.kind === 'ambiguous',
                    'is-notfound': pasteIssues[cellKey(gm.gradeName, cls, sub)]?.kind === 'notFound',
                    'is-empty': !getCell(gm.gradeName, cls, sub),
                  }"
                  :title="pasteIssues[cellKey(gm.gradeName, cls, sub)]?.kind === 'notFound'
                    ? `未在在职人员中找到「${pasteIssues[cellKey(gm.gradeName, cls, sub)]?.rawName}」，请点击选择或先到人事档案添加`
                    : pasteIssues[cellKey(gm.gradeName, cls, sub)]?.kind === 'ambiguous'
                      ? `存在同名教师「${pasteIssues[cellKey(gm.gradeName, cls, sub)]?.rawName}」，请点击手动选择`
                      : '点击选择老师或修改周课时'"
                  @click="selectCell(gm.gradeName, cls, sub, true)"
                >
                  <template v-if="pasteIssues[cellKey(gm.gradeName, cls, sub)]">
                    <div class="cell-issue-name">
                      {{ pasteIssues[cellKey(gm.gradeName, cls, sub)]?.rawName }}
                    </div>
                    <div class="cell-issue-tag">
                      {{ pasteIssues[cellKey(gm.gradeName, cls, sub)]?.kind === 'ambiguous' ? '重名待选' : '未找到' }}
                    </div>
                  </template>
                  <template v-else-if="getCell(gm.gradeName, cls, sub)">
                    <div class="cell-teacher" :class="{ muted: !getCell(gm.gradeName, cls, sub)?.teacherName }">
                      {{ getCell(gm.gradeName, cls, sub)?.teacherName || '待选老师' }}
                      <span v-if="getCell(gm.gradeName, cls, sub)?.isHeadTeacher" class="head-badge">班</span>
                    </div>
                    <div class="cell-hours">{{ getCell(gm.gradeName, cls, sub)?.weeklyHours }} 节</div>
                  </template>
                  <template v-else>
                    <div class="cell-add">—</div>
                  </template>
                </td>
                <td class="col-quota" :class="rowQuotaClass(classTotalHours(gm.gradeName, cls))">
                  {{ classTotalHours(gm.gradeName, cls) }} / {{ availableSlotsPerClass }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Live debounced self-check -->
      <div v-if="showSelfCheck && liveIssues.length > 0" class="live-check-box">
        <div class="live-check-title">实时排课体检（{{ liveIssues.length }} 项提醒）</div>
        <ul>
          <li v-for="(item, idx) in liveIssues" :key="idx" :class="item.level === 'ERROR' ? 'issue-err' : 'issue-warn'">
            <span class="badge">{{ item.level === 'ERROR' ? '阻断' : '提醒' }}</span>
            <span>{{ item.message }}</span>
          </li>
        </ul>
      </div>
    </div>

    <!-- Right sidebar: teacher workload -->
    <aside class="workload-sidebar">
      <div class="sidebar-head">
        <h4>教师工作量</h4>
        <span v-if="highlightedTeacherUid" class="clear-hl" @click="highlightedTeacherUid = ''">取消高亮</span>
      </div>
      <input
        v-model="teacherFilter"
        type="text"
        class="sidebar-search"
        placeholder="搜索教师姓名..."
      />
      <div v-if="workloadRows.length === 0" class="sidebar-empty">暂未分配任课教师</div>
      <ul v-else class="workload-list">
        <li
          v-for="row in workloadRows"
          :key="row.personUid"
          class="workload-item"
          :class="{
            'is-over': row.overloaded,
            'is-active': highlightedTeacherUid === row.personUid,
          }"
          @click="toggleHighlightTeacher(row.personUid)"
        >
          <div class="wl-top">
            <span class="wl-name">{{ row.teacherName }}</span>
            <span class="wl-hours">{{ row.totalHours }} 节/周</span>
          </div>
          <div class="wl-sub">
            <span>{{ row.classes.length }} 项任课</span>
            <span v-if="row.overloaded" class="wl-over-tag">超出可用（{{ row.availableSlots }}节）</span>
          </div>
        </li>
      </ul>
    </aside>

    <!-- Teacher picker dialog -->
    <div v-if="pickerOpen && focusedCell" class="picker-backdrop" @click.self="pickerOpen = false">
      <div class="picker-dialog">
        <div class="picker-head">
          <h4>{{ focusedCell.gradeName }}{{ focusedCell.className }} · {{ focusedCell.subjectName }}</h4>
          <button type="button" class="close-btn" @click="pickerOpen = false">×</button>
        </div>

        <div class="picker-row">
          <label>
            周课时
            <input v-model.number="pickerHours" type="number" min="1" max="40" class="narrow-input" />
          </label>
          <label class="check-inline">
            <input v-model="pickerHeadTeacher" type="checkbox" />
            设为班主任
          </label>
          <label class="check-inline">
            <input v-model="pickerApplyWholeGrade" type="checkbox" />
            同年级同学科都用这位老师
          </label>
        </div>

        <input
          v-model="pickerSearch"
          type="text"
          class="picker-search"
          placeholder="输入姓名直接搜索全校在职教师..."
        />

        <div v-if="isSpecialtyFiltered" class="picker-spec-bar">
          <span>已优先显示「{{ focusedCell.subjectName }}」专职教师（{{ specialtyTeachersForCell.length }} 人）</span>
          <button type="button" class="link-btn" @click="pickerShowAll = true">
            更多（查看全校其他教师，共 {{ teachers.length }} 人）
          </button>
        </div>
        <div v-else-if="specialtyTeachersForCell.length > 0 && !pickerSearch.trim()" class="picker-spec-bar">
          <span>当前显示全校在职教师（共 {{ teachers.length }} 人）</span>
          <button type="button" class="link-btn" @click="pickerShowAll = false">
            仅看「{{ focusedCell.subjectName }}」专职
          </button>
        </div>

        <div class="picker-list">
          <button
            v-for="t in filteredPickerTeachers"
            :key="t.personUid"
            type="button"
            class="picker-teacher-btn"
            :class="{ active: getCell(focusedCell.gradeName, focusedCell.className, focusedCell.subjectName)?.personUid === t.personUid }"
            @click="applyTeacherChoice(t)"
          >
            <span>{{ t.name }}</span>
            <span class="post-tag">{{ t.specialtySubject ? `${t.specialtySubject}专职` : t.postType }}</span>
          </button>
          <div v-if="filteredPickerTeachers.length === 0" class="picker-empty">
            未在在职人员中找到匹配教师，请先到人事档案维护。
          </div>
        </div>

        <div class="picker-footer">
          <ElButton size="small" @click="saveCellHoursOnly">仅保存课时</ElButton>
          <ElButton size="small" plain @click="applyTeacherChoice(null)">清空老师</ElButton>
          <ElButton size="small" type="danger" plain @click="removeFocusedAssignment">移除此格</ElButton>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.matrix-shell {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 240px;
  gap: 16px;
  align-items: start;
  outline: none;
}

@media (max-width: 960px) {
  .matrix-shell {
    grid-template-columns: 1fr;
  }
}

.matrix-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 10px;
}

.toolbar-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.hint-text {
  font-size: 13px;
  color: #5c6470;
}

.paste-issue-pill {
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: #fef3c7;
  color: #92400e;
  font-weight: 600;
}

.paste-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  margin-bottom: 10px;
  border-radius: 8px;
  background: #eff6ff;
  border: 1px solid #bfdbfe;
  font-size: 13px;
  color: #1e40af;
}

.link-btn {
  background: none;
  border: none;
  color: #1d4ed8;
  cursor: pointer;
  font-size: 13px;
}

.batch-panel {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 10px;
  padding: 12px;
  margin-bottom: 12px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
}

.batch-panel label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: #475569;
}

.batch-panel input,
.batch-panel select {
  padding: 6px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
}

.narrow-input {
  width: 72px;
}

.wide-label input {
  width: 240px;
}

.matrix-empty {
  padding: 32px 16px;
  text-align: center;
  background: #f8fafc;
  border: 1px dashed #cbd5e1;
  border-radius: 10px;
  color: #64748b;
  font-size: 14px;
}

.grade-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 12px;
  margin-bottom: 14px;
}

.grade-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.grade-head h4 {
  margin: 0;
  font-size: 15px;
  color: #1e293b;
}

.sub-count {
  font-weight: 400;
  font-size: 13px;
  color: #64748b;
}

.grade-actions {
  display: flex;
  gap: 8px;
}

.table-scroll {
  overflow-x: auto;
}

.matrix-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.matrix-table th,
.matrix-table td {
  border: 1px solid #e2e8f0;
  padding: 6px 8px;
  text-align: center;
}

.matrix-table thead th {
  background: #f8fafc;
  color: #334155;
  font-weight: 600;
  white-space: nowrap;
}

.col-class {
  font-weight: 600;
  background: #f8fafc;
  white-space: nowrap;
  min-width: 68px;
}

.col-subject {
  min-width: 84px;
}

.col-quota {
  white-space: nowrap;
  font-weight: 600;
  min-width: 82px;
}

.quota-exact {
  color: #15803d;
  background: #f0fdf4;
}

.quota-under {
  color: #b45309;
  background: #fffbeb;
}

.quota-over {
  color: #b91c1c;
  background: #fef2f2;
}

.matrix-cell {
  cursor: pointer;
  transition: background-color 0.15s, box-shadow 0.15s;
  vertical-align: middle;
}

.matrix-cell:hover {
  background: #f1f5f9;
}

.matrix-cell.is-focused {
  box-shadow: inset 0 0 0 2px #2563eb;
}

.matrix-cell.is-highlighted {
  background: #dbeafe;
}

.matrix-cell.is-ambiguous {
  background: #fef3c7;
}

.matrix-cell.is-notfound {
  background: #fee2e2;
}

.cell-teacher {
  font-weight: 500;
  color: #0f172a;
  line-height: 1.3;
}

.cell-teacher.muted {
  color: #94a3b8;
  font-weight: 400;
}

.head-badge {
  display: inline-block;
  margin-left: 2px;
  padding: 0 4px;
  border-radius: 4px;
  font-size: 11px;
  background: #dbeafe;
  color: #1d4ed8;
}

.cell-hours {
  font-size: 11px;
  color: #64748b;
  margin-top: 2px;
}

.cell-add {
  color: #cbd5e1;
}

.cell-issue-name {
  font-weight: 600;
  color: #92400e;
}

.is-notfound .cell-issue-name {
  color: #b91c1c;
}

.cell-issue-tag {
  font-size: 11px;
  color: #78350f;
}

.is-notfound .cell-issue-tag {
  color: #991b1b;
}

.live-check-box {
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: 10px;
  background: #fffbeb;
  border: 1px solid #fde68a;
}

.live-check-title {
  font-size: 13px;
  font-weight: 600;
  color: #92400e;
  margin-bottom: 6px;
}

.live-check-box ul {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.live-check-box li {
  font-size: 13px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.issue-err .badge {
  background: #dc2626;
  color: #fff;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
}

.issue-warn .badge {
  background: #d97706;
  color: #fff;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 11px;
}

.workload-sidebar {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 12px;
  position: sticky;
  top: 12px;
  max-height: 75vh;
  display: flex;
  flex-direction: column;
}

.sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.sidebar-head h4 {
  margin: 0;
  font-size: 14px;
  color: #1e293b;
}

.clear-hl {
  font-size: 12px;
  color: #2563eb;
  cursor: pointer;
}

.sidebar-search {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
  margin-bottom: 8px;
}

.sidebar-empty {
  font-size: 13px;
  color: #94a3b8;
  text-align: center;
  padding: 16px 0;
}

.workload-list {
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.workload-item {
  padding: 8px 10px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 0.15s, border-color 0.15s;
}

.workload-item:hover {
  background: #f8fafc;
}

.workload-item.is-active {
  border-color: #2563eb;
  background: #eff6ff;
}

.workload-item.is-over {
  border-color: #fca5a5;
  background: #fef2f2;
}

.wl-top {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
  color: #1e293b;
}

.wl-sub {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  color: #64748b;
  margin-top: 2px;
}

.wl-over-tag {
  color: #dc2626;
  font-weight: 600;
}

.picker-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(15, 23, 42, 0.4);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 2000;
}

.picker-dialog {
  width: min(460px, 92vw);
  background: #fff;
  border-radius: 12px;
  padding: 16px;
  box-shadow: 0 20px 45px rgba(15, 23, 42, 0.25);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.picker-head h4 {
  margin: 0;
  font-size: 16px;
  color: #0f172a;
}

.close-btn {
  background: none;
  border: none;
  font-size: 20px;
  color: #64748b;
  cursor: pointer;
}

.picker-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  font-size: 13px;
  color: #334155;
}

.check-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  cursor: pointer;
}

.picker-search {
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  font-size: 14px;
}

.picker-spec-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: #eff6ff;
  color: #1e40af;
  font-size: 12px;
}

.picker-list {
  max-height: 240px;
  overflow-y: auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.picker-teacher-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
  cursor: pointer;
  font-size: 13px;
  color: #1e293b;
}

.picker-teacher-btn:hover {
  background: #f1f5f9;
}

.picker-teacher-btn.active {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-weight: 600;
}

.post-tag {
  font-size: 11px;
  color: #64748b;
}

.picker-empty {
  grid-column: 1 / -1;
  text-align: center;
  padding: 16px;
  font-size: 13px;
  color: #94a3b8;
}

.picker-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid #e2e8f0;
}
</style>
