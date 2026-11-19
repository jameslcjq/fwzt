<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { navigate } from './router'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

interface SpecialtyTeacher {
  personUid: string
  name: string
  postType: string
  specialtySubject: string | null
}

interface SubjectSummaryItem {
  subjectName: string
  count: number
  teachers: { personUid: string; name: string; postType: string }[]
}

const canWrite = computed(() =>
  !props.readOnly && (props.roles.includes('school_academic') || props.roles.includes('school_hr') || props.roles.includes('school_admin')),
)

const busy = ref(false)
const error = ref('')
const notice = ref('')

const teachers = ref<SpecialtyTeacher[]>([])
const subjects = ref<string[]>([])
const bySubject = ref<SubjectSummaryItem[]>([])
const totalActive = ref(0)
const totalAssigned = ref(0)
const totalUnassigned = ref(0)

const selectedSubject = ref('英语')
const customSubject = ref('')
const searchKeyword = ref('')
const viewFilter = ref<'all' | 'current' | 'unassigned'>('all')

function applyData(data: Record<string, unknown>) {
  teachers.value = Array.isArray(data.teachers) ? (data.teachers as SpecialtyTeacher[]) : []
  subjects.value = Array.isArray(data.subjects) ? (data.subjects as string[]) : []
  if (isRecord(data.summary)) {
    totalActive.value = Number(data.summary.totalActive) || 0
    totalAssigned.value = Number(data.summary.totalAssigned) || 0
    totalUnassigned.value = Number(data.summary.totalUnassigned) || 0
    bySubject.value = Array.isArray(data.summary.bySubject) ? (data.summary.bySubject as SubjectSummaryItem[]) : []
  }
  if (subjects.value.length > 0 && !subjects.value.includes(selectedSubject.value)) {
    selectedSubject.value = subjects.value[0]!
  }
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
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
  const data = await schoolRequest(props.schoolUid, 'timetable/specialties')
  if (isRecord(data)) applyData(data)
}

function subjectCount(sub: string): number {
  return bySubject.value.find(item => item.subjectName === sub)?.count ?? 0
}

function addCustomSubject() {
  const name = customSubject.value.trim()
  if (!name) return
  if (!subjects.value.includes(name)) {
    subjects.value = [...subjects.value, name]
  }
  selectedSubject.value = name
  customSubject.value = ''
}

const filteredTeachers = computed(() => {
  const kw = searchKeyword.value.trim()
  const sub = selectedSubject.value
  return teachers.value
    .filter(t => {
      if (kw && !t.name.includes(kw) && !t.postType.includes(kw)) return false
      if (viewFilter.value === 'current') return t.specialtySubject === sub
      if (viewFilter.value === 'unassigned') return !t.specialtySubject
      return true
    })
    .sort((a, b) => {
      const aCur = a.specialtySubject === sub ? 0 : !a.specialtySubject ? 1 : 2
      const bCur = b.specialtySubject === sub ? 0 : !b.specialtySubject ? 1 : 2
      if (aCur !== bCur) return aCur - bCur
      return a.name.localeCompare(b.name, 'zh-Hans-CN')
    })
})

function toggleTeacherSpecialty(t: SpecialtyTeacher) {
  if (!canWrite.value || busy.value) return
  const targetSub = selectedSubject.value
  const prevSub = t.specialtySubject
  const nextSub = prevSub === targetSub ? null : targetSub

  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'timetable/specialties', {
      method: 'PUT',
      body: { items: [{ personUid: t.personUid, subjectName: nextSub }] },
    })
    if (isRecord(data)) applyData(data)
    if (!nextSub) {
      notice.value = `已取消 ${t.name} 的「${targetSub}」专职设置。`
    } else if (prevSub && prevSub !== targetSub) {
      notice.value = `已将 ${t.name} 由「${prevSub}」改设为「${targetSub}」专职教师（每人仅限 1 个专职学科）。`
    } else {
      notice.value = `已将 ${t.name} 设为「${targetSub}」专职教师。`
    }
  })
}

function handleAutoDetect() {
  if (!canWrite.value) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'timetable/specialties/auto-detect', { method: 'POST' })
    if (isRecord(data)) {
      applyData(data)
      const count = Number(data.detectedCount) || 0
      notice.value = count > 0
        ? `已根据最近学期任课情况自动识别 ${count} 位教师的专职学科（未改动原有设置），请核对微调。`
        : '没有需要自动识别的未设专职教师（或最近学期暂无任课记录）。'
    }
  })
}

function exportExcel() {
  void run(async () => {
    const response = await fetch(
      `/api/schools/${encodeURIComponent(props.schoolUid)}/timetable/specialties/export`,
      { credentials: 'same-origin', cache: 'no-store' },
    )
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('专职教师统计表导出失败')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '专职教师统计表.xlsx'
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = '专职教师统计表 Excel 已开始下载。'
  })
}

onMounted(() => {
  void run(() => load())
})
</script>

<template>
  <section class="spec-page" aria-label="专职教师管理">
    <ToastNotice v-model="notice" />
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

    <div class="spec-top-card">
      <div class="top-row">
        <div class="stats-inline">
          <div class="stat-pill">在职教师 <b>{{ totalActive }}</b> 人</div>
          <div class="stat-pill is-blue">已设专职 <b>{{ totalAssigned }}</b> 人</div>
          <div class="stat-pill is-muted">未设专职 <b>{{ totalUnassigned }}</b> 人</div>
        </div>
        <div class="top-actions">
          <ElButton v-if="canWrite" size="small" plain :loading="busy" @click="handleAutoDetect">
            按最近学期任课自动识别
          </ElButton>
          <ElButton size="small" type="primary" plain :disabled="busy" @click="exportExcel">
            导出专职教师统计 Excel
          </ElButton>
          <ElButton size="small" text @click="navigate({ name: 'school', schoolUid, page: 'timetable', sub: null })">
            前往智能排课 →
          </ElButton>
        </div>
      </div>

      <p class="rule-hint">
        每位教师最多设置 <strong>1 个专职学科</strong>（统计人数不重复）。排课时该学科默认优先显示本科专职教师，点「更多」仍可选其他任课教师；专职教师也可以兼任其他课程。
      </p>

      <div v-if="bySubject.length > 0" class="summary-chips">
        <button
          v-for="item in bySubject"
          :key="item.subjectName"
          type="button"
          class="summary-chip"
          :class="{ active: selectedSubject === item.subjectName }"
          @click="selectedSubject = item.subjectName"
        >
          <span>{{ item.subjectName }}</span>
          <b>{{ item.count }}人</b>
        </button>
      </div>
    </div>

    <div class="spec-layout">
      <!-- Left: subject selector -->
      <aside class="subject-sidebar">
        <h4>选择学科</h4>
        <div class="subject-list">
          <button
            v-for="sub in subjects"
            :key="sub"
            type="button"
            class="subject-btn"
            :class="{ active: selectedSubject === sub }"
            @click="selectedSubject = sub"
          >
            <span>{{ sub }}</span>
            <span class="sub-cnt" :class="{ zero: subjectCount(sub) === 0 }">{{ subjectCount(sub) }}</span>
          </button>
        </div>
        <div v-if="canWrite" class="custom-sub-box">
          <input
            v-model="customSubject"
            type="text"
            placeholder="自定义学科名"
            @keydown.enter.prevent="addCustomSubject"
          />
          <ElButton size="small" plain @click="addCustomSubject">添加</ElButton>
        </div>
      </aside>

      <!-- Right: teacher picker grid -->
      <div class="teacher-panel">
        <div class="panel-head">
          <h4>
            「{{ selectedSubject }}」专职教师
            <span class="sub-count">（已选 {{ subjectCount(selectedSubject) }} 人）</span>
          </h4>
          <div class="filter-bar">
            <input
              v-model="searchKeyword"
              type="text"
              class="search-input"
              placeholder="搜索教师姓名..."
            />
            <div class="seg-btns">
              <button type="button" :class="{ active: viewFilter === 'all' }" @click="viewFilter = 'all'">全部</button>
              <button type="button" :class="{ active: viewFilter === 'current' }" @click="viewFilter = 'current'">本科专职</button>
              <button type="button" :class="{ active: viewFilter === 'unassigned' }" @click="viewFilter = 'unassigned'">未设专职</button>
            </div>
          </div>
        </div>

        <div v-if="filteredTeachers.length === 0" class="empty-tip">
          没有符合条件的在职教师。
        </div>
        <div v-else class="teacher-grid">
          <button
            v-for="t in filteredTeachers"
            :key="t.personUid"
            type="button"
            class="teacher-card"
            :class="{
              'is-selected': t.specialtySubject === selectedSubject,
              'is-other': Boolean(t.specialtySubject && t.specialtySubject !== selectedSubject),
            }"
            :disabled="!canWrite || busy"
            @click="toggleTeacherSpecialty(t)"
          >
            <div class="tc-top">
              <span class="tc-name">{{ t.name }}</span>
              <span class="tc-check">
                {{ t.specialtySubject === selectedSubject ? '✓ 专职' : '+' }}
              </span>
            </div>
            <div class="tc-sub">
              <span>{{ t.postType }}</span>
              <span v-if="t.specialtySubject && t.specialtySubject !== selectedSubject" class="other-tag">
                当前：{{ t.specialtySubject }}专职
              </span>
            </div>
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.spec-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.spec-top-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.top-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.stats-inline {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.stat-pill {
  padding: 4px 12px;
  border-radius: 999px;
  background: #f1f5f9;
  color: #334155;
  font-size: 13px;
}

.stat-pill.is-blue {
  background: #eff6ff;
  color: #1d4ed8;
}

.stat-pill.is-muted {
  color: #64748b;
}

.top-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.rule-hint {
  margin: 0;
  font-size: 13px;
  color: #64748b;
}

.summary-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid #f1f5f9;
}

.summary-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 8px;
  border: 1px solid #cbd5e1;
  background: #fff;
  font-size: 13px;
  color: #334155;
  cursor: pointer;
}

.summary-chip.active {
  border-color: #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
}

.spec-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 14px;
  align-items: start;
}

@media (max-width: 820px) {
  .spec-layout {
    grid-template-columns: 1fr;
  }
}

.subject-sidebar,
.teacher-panel {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 14px;
}

.subject-sidebar h4,
.panel-head h4 {
  margin: 0 0 10px;
  font-size: 15px;
  color: #0f172a;
}

.subject-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 55vh;
  overflow-y: auto;
}

.subject-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: #f8fafc;
  color: #334155;
  font-size: 13px;
  cursor: pointer;
  text-align: left;
}

.subject-btn:hover {
  background: #f1f5f9;
}

.subject-btn.active {
  background: #eff6ff;
  border-color: #2563eb;
  color: #1d4ed8;
  font-weight: 600;
}

.sub-cnt {
  padding: 1px 7px;
  border-radius: 999px;
  background: #dbeafe;
  color: #1d4ed8;
  font-size: 12px;
}

.sub-cnt.zero {
  background: #e2e8f0;
  color: #64748b;
}

.custom-sub-box {
  display: flex;
  gap: 6px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid #f1f5f9;
}

.custom-sub-box input {
  flex: 1;
  min-width: 0;
  padding: 5px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
}

.panel-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}

.panel-head h4 {
  margin: 0;
}

.sub-count {
  font-size: 13px;
  font-weight: 400;
  color: #64748b;
}

.filter-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}

.search-input {
  padding: 6px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
  width: 160px;
}

.seg-btns {
  display: inline-flex;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  overflow: hidden;
}

.seg-btns button {
  padding: 5px 10px;
  border: none;
  background: #fff;
  color: #475569;
  font-size: 12px;
  cursor: pointer;
}

.seg-btns button.active {
  background: #2563eb;
  color: #fff;
}

.empty-tip {
  text-align: center;
  padding: 28px;
  color: #94a3b8;
  font-size: 14px;
}

.teacher-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
  gap: 8px;
}

.teacher-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #fff;
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s, background-color 0.15s;
}

.teacher-card:hover:not(:disabled) {
  background: #f8fafc;
}

.teacher-card.is-selected {
  border-color: #2563eb;
  background: #eff6ff;
}

.teacher-card.is-other {
  border-style: dashed;
}

.tc-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.tc-name {
  font-weight: 600;
  font-size: 14px;
  color: #0f172a;
}

.tc-check {
  font-size: 12px;
  color: #64748b;
}

.is-selected .tc-check {
  color: #1d4ed8;
  font-weight: 600;
}

.tc-sub {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: #64748b;
  gap: 4px;
}

.other-tag {
  padding: 1px 6px;
  border-radius: 4px;
  background: #fef3c7;
  color: #92400e;
  font-size: 11px;
  white-space: nowrap;
}
</style>
