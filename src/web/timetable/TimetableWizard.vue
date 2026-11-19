<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, reactive, ref, watch } from 'vue'
import { selfCheckTimetable } from '../../shared/timetable-check'
import type {
  FixedSlotItem,
  PeriodSlotConfig,
  SubjectRuleItem,
  TeacherResearchGroup,
  TeachingAssignmentItem,
  TimetableConfig,
  WeekMode,
} from '../../shared/timetable-types'
import AssignmentMatrix, { type MatrixTeacherOption } from './AssignmentMatrix.vue'

const props = defineProps<{
  schoolUid: string
  termUid: string
  termName: string
  config: TimetableConfig
  teachers: MatrixTeacherOption[]
  canWrite: boolean
  busy: boolean
}>()

const emit = defineEmits<{
  'save-draft': [patch: Partial<TimetableConfig>]
  'pull-teaching': []
  'generate-first': [patch: Partial<TimetableConfig>]
}>()

const stepLabels = [
  { num: 1, title: '作息设置' },
  { num: 2, title: '班级与课时' },
  { num: 3, title: '任课分配总表' },
  { num: 4, title: '基本规则' },
  { num: 5, title: '确认并生成' },
]

const storageKey = computed(() => `tt_wizard_step_${props.schoolUid}_${props.termUid}`)

function initialStep(): number {
  try {
    const saved = Number(localStorage.getItem(storageKey.value))
    if (saved >= 1 && saved <= 5) return saved
  } catch {
    // ignore storage errors
  }
  if (props.config.assignments.length > 0) return 3
  return 1
}

const step = ref(initialStep())

watch(step, val => {
  try {
    localStorage.setItem(storageKey.value, String(val))
  } catch {
    // ignore storage errors
  }
})

watch(() => props.termUid, () => {
  step.value = initialStep()
  syncFromConfig()
})

// Step 1: schedule structure
const daysPerWeek = ref(5)
const weekMode = ref<WeekMode>('SINGLE_WEEK')
const segCounts = reactive({
  MORNING_READ: 0,
  MORNING: 4,
  AFTERNOON: 3,
  EVENING: 0,
})
const morningReadSchedulable = ref(false)
const eveningSchedulable = ref(false)

function buildPeriodsFromCounts(): PeriodSlotConfig[] {
  const list: PeriodSlotConfig[] = []
  let no = 1
  for (let i = 1; i <= segCounts.MORNING_READ; i++) {
    list.push({ periodNo: no++, label: segCounts.MORNING_READ === 1 ? '早读' : `早读${i}`, segment: 'MORNING_READ', schedulable: morningReadSchedulable.value })
  }
  for (let i = 1; i <= segCounts.MORNING; i++) {
    list.push({ periodNo: no++, label: `上午第${i}节`, segment: 'MORNING', schedulable: true })
  }
  for (let i = 1; i <= segCounts.AFTERNOON; i++) {
    list.push({ periodNo: no++, label: `下午第${i}节`, segment: 'AFTERNOON', schedulable: true })
  }
  for (let i = 1; i <= segCounts.EVENING; i++) {
    list.push({ periodNo: no++, label: `晚自习第${i}节`, segment: 'EVENING', schedulable: eveningSchedulable.value })
  }
  return list
}

const draftPeriods = computed(() => buildPeriodsFromCounts())
const schedulablePerWeek = computed(() => daysPerWeek.value * draftPeriods.value.filter(p => p.schedulable).length)

// Step 2: grades, class counts & subject weekly hours (left blank when no existing teaching records)
const commonGrades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三']
const commonSubjects = ['语文', '数学', '英语', '道法', '科学', '音乐', '体育', '美术', '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学', '班会']

interface GradePlanRow {
  gradeName: string
  classCount: number
  subjectHours: Record<string, number | null>
}

const gradePlans = ref<GradePlanRow[]>([])
const newGradeToAdd = ref('一年级')
const step2Error = ref('')

// Step 3: assignments
const draftAssignments = ref<TeachingAssignmentItem[]>([])

// Step 4: 5 common rule presets
const ruleMainMorning = ref(true)
const rulePeAvoid = ref(true)
const ruleMaxDailyEnabled = ref(true)
const ruleMaxDailyValue = ref(2)
const ruleClassMeeting = ref(false)
const ruleResearchEnabled = ref(false)
const ruleResearchSubject = ref('语文')
const ruleResearchDay = ref(3)
const ruleResearchPeriod = ref(5)
const step4Touched = ref(false)
const step3UnresolvedCount = ref(0)
const step3Error = ref('')

const dayNames = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']

function syncFromConfig() {
  daysPerWeek.value = props.config.daysPerWeek || 5
  weekMode.value = props.config.weekMode || 'SINGLE_WEEK'
  const periods = props.config.periods.length > 0 ? props.config.periods : []
  segCounts.MORNING_READ = periods.filter(p => p.segment === 'MORNING_READ').length
  segCounts.MORNING = periods.length > 0 ? periods.filter(p => p.segment === 'MORNING').length : 4
  segCounts.AFTERNOON = periods.length > 0 ? periods.filter(p => p.segment === 'AFTERNOON').length : 3
  segCounts.EVENING = periods.filter(p => p.segment === 'EVENING').length
  morningReadSchedulable.value = periods.some(p => p.segment === 'MORNING_READ' && p.schedulable)
  eveningSchedulable.value = periods.some(p => p.segment === 'EVENING' && p.schedulable)

  // Hydrate Step 4 presets from saved config so a refresh on Step 5 never loses Step 4 choices
  const hasSavedRules =
    props.config.subjectRules.length > 0
    || props.config.fixedSlots.length > 0
    || props.config.teacherRules.researchGroups.length > 0
  if (hasSavedRules && !step4Touched.value) {
    ruleMainMorning.value = ['语文', '数学', '英语'].some(sub =>
      props.config.subjectRules.some(r => r.subjectName === sub && Object.values(r.periodRules).includes('PREFERRED')),
    )
    rulePeAvoid.value = props.config.subjectRules.some(
      r => r.subjectName === '体育' && Object.values(r.periodRules).includes('FORBIDDEN'),
    )
    const sampleCap = props.config.subjectRules.find(r => r.subjectName !== '体育' && r.maxDailyClasses > 0)
    ruleMaxDailyEnabled.value = Boolean(sampleCap)
    if (sampleCap) ruleMaxDailyValue.value = sampleCap.maxDailyClasses
    ruleClassMeeting.value = props.config.fixedSlots.some(f => f.action === 'FORCED' && f.subjectName === '班会')
    const rg = props.config.teacherRules.researchGroups[0]
    ruleResearchEnabled.value = Boolean(rg)
    if (rg) {
      if (rg.subjectName) ruleResearchSubject.value = rg.subjectName
      const [dStr, pStr] = (rg.forbiddenSlots[0] ?? '').split('|')
      if (Number(dStr) >= 1 && Number(dStr) <= 7) ruleResearchDay.value = Number(dStr)
      if (Number(pStr) >= 1 && Number(pStr) <= 16) ruleResearchPeriod.value = Number(pStr)
    }
  }

  draftAssignments.value = props.config.assignments.map(a => ({ ...a }))

  // Populate gradePlans from existing assignments if present
  const byGrade = new Map<string, { classes: Set<string>; hours: Record<string, number | null> }>()
  for (const a of props.config.assignments) {
    let g = byGrade.get(a.gradeName)
    if (!g) {
      g = { classes: new Set(), hours: {} }
      byGrade.set(a.gradeName, g)
    }
    g.classes.add(a.className)
    if (g.hours[a.subjectName] === undefined) {
      g.hours[a.subjectName] = a.weeklyHours
    }
  }
  gradePlans.value = [...byGrade.entries()].map(([gradeName, info]) => ({
    gradeName,
    classCount: info.classes.size,
    subjectHours: info.hours,
  }))
}

syncFromConfig()

watch(
  () => [props.config.assignments, props.config.periods, props.config.daysPerWeek, props.config.weekMode],
  () => {
    syncFromConfig()
  },
)

function addGradePlan() {
  const g = newGradeToAdd.value.trim()
  if (!g || gradePlans.value.some(item => item.gradeName === g)) return
  // Leave weeklyHours blank (null) for all default subjects
  const subjectHours: Record<string, number | null> = {}
  for (const sub of ['语文', '数学', '英语', '体育', '音乐', '美术']) {
    subjectHours[sub] = null
  }
  gradePlans.value.push({
    gradeName: g,
    classCount: 2,
    subjectHours,
  })
}

function removeGradePlan(index: number) {
  gradePlans.value.splice(index, 1)
}

function toggleSubjectInGrade(row: GradePlanRow, subject: string) {
  if (subject in row.subjectHours) {
    delete row.subjectHours[subject]
  } else {
    row.subjectHours[subject] = null
  }
}

function materializeAssignmentsFromStep2(): boolean {
  step2Error.value = ''
  if (gradePlans.value.length === 0) {
    if (draftAssignments.value.length > 0) return true
    step2Error.value = '请至少添加一个年级并填写周课时，或点击“从任课情况导入”。'
    return false
  }

  const existingByKey = new Map<string, TeachingAssignmentItem>()
  for (const a of draftAssignments.value) {
    existingByKey.set(`${a.gradeName}||${a.className}||${a.subjectName}`, a)
  }

  const next: TeachingAssignmentItem[] = []
  for (const gp of gradePlans.value) {
    const count = Math.max(1, Math.min(30, Math.round(Number(gp.classCount) || 1)))
    const entries = Object.entries(gp.subjectHours).filter(([, h]) => h !== null && h !== undefined && Number(h) > 0)
    if (entries.length === 0) {
      step2Error.value = `请为「${gp.gradeName}」至少填写一门学科的周课时（留空表示不开设）。`
      return false
    }
    for (let i = 1; i <= count; i++) {
      const cls = `${i}班`
      for (const [sub, hrs] of entries) {
        const weeklyHours = Math.max(1, Math.min(40, Math.round(Number(hrs))))
        const prev = existingByKey.get(`${gp.gradeName}||${cls}||${sub}`)
        next.push({
          gradeName: gp.gradeName,
          className: cls,
          subjectName: sub,
          personUid: prev?.personUid ?? '',
          teacherName: prev?.teacherName ?? '',
          weeklyHours,
          isHeadTeacher: prev?.isHeadTeacher ?? false,
        })
      }
    }
  }
  draftAssignments.value = next
  return true
}

function buildStep4Rules(): {
  subjectRules: SubjectRuleItem[]
  fixedSlots: FixedSlotItem[]
  researchGroups: TeacherResearchGroup[]
} {
  const periods = draftPeriods.value
  const morningPeriods = periods.filter(p => p.segment === 'MORNING' && p.schedulable).map(p => p.periodNo)
  const firstMorning = morningPeriods[0] ?? 1
  const firstAfternoon = periods.find(p => p.segment === 'AFTERNOON' && p.schedulable)?.periodNo ?? 5

  const subjectRules: SubjectRuleItem[] = []
  const maxDaily = ruleMaxDailyEnabled.value ? Math.max(1, Math.min(6, Math.round(Number(ruleMaxDailyValue.value) || 2))) : 2

  if (ruleMainMorning.value) {
    for (const sub of ['语文', '数学', '英语']) {
      const periodRules: Record<string, 'PREFERRED'> = {}
      for (const p of morningPeriods) periodRules[String(p)] = 'PREFERRED'
      subjectRules.push({
        gradeName: '*',
        subjectName: sub,
        maxDailyClasses: maxDaily,
        maxConsecutive: 2,
        consecutiveAllowedDays: [],
        periodRules,
      })
    }
  }

  if (rulePeAvoid.value) {
    const periodRules: Record<string, 'FORBIDDEN'> = {
      [String(firstMorning)]: 'FORBIDDEN',
      [String(firstAfternoon)]: 'FORBIDDEN',
    }
    subjectRules.push({
      gradeName: '*',
      subjectName: '体育',
      maxDailyClasses: Math.min(maxDaily, 1),
      maxConsecutive: 1,
      consecutiveAllowedDays: [],
      periodRules,
    })
  }

  if (ruleMaxDailyEnabled.value) {
    const allSubs = new Set(draftAssignments.value.map(a => a.subjectName))
    for (const sub of allSubs) {
      if (subjectRules.some(r => r.subjectName === sub && r.gradeName === '*')) continue
      subjectRules.push({
        gradeName: '*',
        subjectName: sub,
        maxDailyClasses: maxDaily,
        maxConsecutive: 2,
        consecutiveAllowedDays: [],
        periodRules: {},
      })
    }
  }

  const fixedSlots: FixedSlotItem[] = []
  if (ruleClassMeeting.value) {
    fixedSlots.push({
      gradeName: '*',
      className: '*',
      dayOfWeek: 1,
      periodNo: firstMorning,
      action: 'FORCED',
      subjectName: '班会',
    })
  }

  const researchGroups: TeacherResearchGroup[] = []
  if (ruleResearchEnabled.value && ruleResearchSubject.value) {
    const uids = [...new Set(
      draftAssignments.value
        .filter(a => a.subjectName === ruleResearchSubject.value && a.personUid)
        .map(a => a.personUid),
    )]
    if (uids.length > 0) {
      researchGroups.push({
        groupId: 'rg_wizard_1',
        groupName: `${ruleResearchSubject.value}教研组`,
        subjectName: ruleResearchSubject.value,
        personUids: uids,
        forbiddenSlots: [`${ruleResearchDay.value}|${ruleResearchPeriod.value}`],
      })
    }
  }

  return { subjectRules, fixedSlots, researchGroups }
}

const previewConfig = computed<TimetableConfig>(() => {
  const { subjectRules, fixedSlots, researchGroups } = buildStep4Rules()
  return {
    ...props.config,
    enabled: false,
    daysPerWeek: daysPerWeek.value,
    weekMode: weekMode.value,
    periods: draftPeriods.value,
    assignments: draftAssignments.value,
    subjectRules: step.value >= 4 ? subjectRules : props.config.subjectRules,
    fixedSlots: step.value >= 4 ? fixedSlots : props.config.fixedSlots,
    teacherRules: {
      ...props.config.teacherRules,
      researchGroups: step.value >= 4 ? researchGroups : props.config.teacherRules.researchGroups,
    },
  }
})

const checkIssues = computed(() => selfCheckTimetable(previewConfig.value))
const blockingErrors = computed(() => checkIssues.value.filter(i => i.level === 'ERROR'))

const summaryStats = computed(() => {
  const classSet = new Set(draftAssignments.value.map(a => `${a.gradeName}||${a.className}`))
  const teacherSet = new Set(draftAssignments.value.filter(a => a.personUid).map(a => a.personUid))
  const totalLessons = draftAssignments.value.reduce((s, a) => s + (Number(a.weeklyHours) || 0), 0)
  const rulesCount = previewConfig.value.subjectRules.length + previewConfig.value.fixedSlots.length + previewConfig.value.teacherRules.researchGroups.length
  return {
    classes: classSet.size,
    teachers: teacherSet.size,
    totalLessons,
    rulesCount,
  }
})

const availableSubjectsForResearch = computed(() => {
  const set = new Set(draftAssignments.value.map(a => a.subjectName))
  return set.size > 0 ? [...set] : commonSubjects
})

function buildDraftPatch(includeStep4: boolean): Partial<TimetableConfig> {
  const base: Partial<TimetableConfig> = {
    enabled: false,
    daysPerWeek: daysPerWeek.value,
    weekMode: weekMode.value,
    periods: draftPeriods.value,
    assignments: draftAssignments.value,
  }
  if (includeStep4) {
    const { subjectRules, fixedSlots, researchGroups } = buildStep4Rules()
    base.subjectRules = subjectRules
    base.fixedSlots = fixedSlots
    base.teacherRules = {
      ...props.config.teacherRules,
      researchGroups,
    }
  }
  return base
}

watch(
  [ruleMainMorning, rulePeAvoid, ruleMaxDailyEnabled, ruleMaxDailyValue, ruleClassMeeting, ruleResearchEnabled, ruleResearchSubject, ruleResearchDay, ruleResearchPeriod],
  () => {
    if (step.value === 4) step4Touched.value = true
  },
)

function goNext() {
  if (step.value === 1) {
    emit('save-draft', buildDraftPatch(false))
    step.value = 2
    return
  }
  if (step.value === 2) {
    if (!materializeAssignmentsFromStep2()) return
    emit('save-draft', buildDraftPatch(false))
    step.value = 3
    return
  }
  if (step.value === 3) {
    if (step3UnresolvedCount.value > 0) {
      step3Error.value = `任课总表中还有 ${step3UnresolvedCount.value} 处粘贴未匹配的教师（黄色重名或红色未找到），请先选择或清空后再继续。`
      return
    }
    step3Error.value = ''
    emit('save-draft', buildDraftPatch(false))
    step.value = 4
    return
  }
  if (step.value === 4) {
    step4Touched.value = true
    emit('save-draft', buildDraftPatch(true))
    step.value = 5
  }
}

function goPrev() {
  if (step.value > 1) step.value -= 1
}

function handleGenerateFirst() {
  try {
    localStorage.removeItem(storageKey.value)
  } catch {
    // ignore
  }
  const hasSavedRules =
    props.config.subjectRules.length > 0
    || props.config.fixedSlots.length > 0
    || props.config.teacherRules.researchGroups.length > 0
  emit('generate-first', buildDraftPatch(step4Touched.value || !hasSavedRules))
}
</script>

<template>
  <section class="wizard-card">
    <div class="wizard-header">
      <div>
        <h3>{{ termName }} · 首次排课向导</h3>
        <p class="wizard-sub">
          按步骤填好作息、班级课时、任课老师和常用规则，即可一键生成本学期第一版课表。生成后进入工作台随时微调，本向导每学期仅走一遍。
        </p>
      </div>
    </div>

    <ol class="wizard-steps">
      <li
        v-for="s in stepLabels"
        :key="s.num"
        :class="{ active: step === s.num, done: step > s.num }"
        @click="s.num < step ? (step = s.num) : undefined"
      >
        <span class="step-num">{{ step > s.num ? '✓' : s.num }}</span>
        <span class="step-title">{{ s.title }}</span>
      </li>
    </ol>

    <!-- Step 1: Schedule structure -->
    <div v-if="step === 1" class="step-body">
      <h4>第一步：设置每周上课天数与节次</h4>
      <div class="form-grid">
        <label>
          每周上课天数
          <select v-model.number="daysPerWeek" :disabled="!canWrite">
            <option :value="5">5 天（周一至周五）</option>
            <option :value="6">6 天（含周六）</option>
            <option :value="7">7 天（含周末）</option>
          </select>
        </label>
        <label>
          周次模式
          <select v-model="weekMode" :disabled="!canWrite">
            <option value="SINGLE_WEEK">单周（每周课表相同）</option>
            <option value="DOUBLE_WEEK">单双周</option>
            <option value="MIXED">混合单双周</option>
          </select>
        </label>
        <label>
          早读节数
          <input v-model.number="segCounts.MORNING_READ" type="number" min="0" max="2" :disabled="!canWrite" />
        </label>
        <label>
          上午节数
          <input v-model.number="segCounts.MORNING" type="number" min="1" max="6" :disabled="!canWrite" />
        </label>
        <label>
          下午节数
          <input v-model.number="segCounts.AFTERNOON" type="number" min="0" max="6" :disabled="!canWrite" />
        </label>
        <label>
          晚自习节数
          <input v-model.number="segCounts.EVENING" type="number" min="0" max="4" :disabled="!canWrite" />
        </label>
      </div>
      <div class="check-row">
        <label v-if="segCounts.MORNING_READ > 0" class="check-inline">
          <input v-model="morningReadSchedulable" type="checkbox" :disabled="!canWrite" />
          早读参与自动排课
        </label>
        <label v-if="segCounts.EVENING > 0" class="check-inline">
          <input v-model="eveningSchedulable" type="checkbox" :disabled="!canWrite" />
          晚自习参与自动排课
        </label>
      </div>
      <div class="info-pill">
        每班每周可排课总节次：<strong>{{ schedulablePerWeek }} 节</strong>（{{ daysPerWeek }} 天 × 每天 {{ draftPeriods.filter(p => p.schedulable).length }} 节）
      </div>
    </div>

    <!-- Step 2: Grades, Classes & Weekly Hours -->
    <div v-else-if="step === 2" class="step-body">
      <div class="step-title-row">
        <h4>第二步：设置年级、班级数与各科周课时</h4>
        <ElButton v-if="canWrite" size="small" plain :loading="busy" @click="emit('pull-teaching')">
          带入上学期 / 已有任课
        </ElButton>
      </div>
      <p class="step-hint">
        新学期没有任课记录时，周课时默认留空，请按本校课程计划填写；留空的学科不会生成课表任务。
      </p>

      <div v-if="canWrite" class="add-grade-bar">
        <select v-model="newGradeToAdd">
          <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
        </select>
        <ElButton size="small" type="primary" plain @click="addGradePlan">+ 添加年级</ElButton>
      </div>

      <p v-if="step2Error" class="err-text">{{ step2Error }}</p>

      <div v-if="gradePlans.length === 0" class="empty-box">
        还没有添加年级。点击上方“+ 添加年级”或“从已有任课情况导入”。
      </div>

      <div v-for="(gp, gIdx) in gradePlans" :key="gp.gradeName" class="grade-plan-card">
        <div class="gp-head">
          <div class="gp-left">
            <strong>{{ gp.gradeName }}</strong>
            <label class="inline-num">
              班级数
              <input v-model.number="gp.classCount" type="number" min="1" max="30" :disabled="!canWrite" />
            </label>
          </div>
          <ElButton v-if="canWrite" size="small" type="danger" text @click="removeGradePlan(gIdx)">删除年级</ElButton>
        </div>

        <div class="subject-chips">
          <button
            v-for="sub in commonSubjects"
            :key="sub"
            type="button"
            class="chip-btn"
            :class="{ selected: sub in gp.subjectHours }"
            :disabled="!canWrite"
            @click="toggleSubjectInGrade(gp, sub)"
          >
            {{ sub }}
          </button>
        </div>

        <div class="hours-grid">
          <label v-for="sub in Object.keys(gp.subjectHours)" :key="sub" class="hour-item">
            <span>{{ sub }}</span>
            <input
              v-model.number="gp.subjectHours[sub]"
              type="number"
              min="1"
              max="20"
              placeholder="节/周"
              :disabled="!canWrite"
            />
          </label>
        </div>
      </div>
    </div>

    <!-- Step 3: Assignment Matrix -->
    <div v-else-if="step === 3" class="step-body">
      <h4>第三步：填写任课分配总表</h4>
      <p v-if="step3Error" class="ui-error" role="alert">{{ step3Error }}</p>
      <AssignmentMatrix
        v-model:assignments="draftAssignments"
        :teachers="teachers"
        :config="previewConfig"
        :readonly="!canWrite"
        :show-self-check="true"
        @update:unresolved-count="step3UnresolvedCount = $event"
      />
    </div>

    <!-- Step 4: 5 Common Rules -->
    <div v-else-if="step === 4" class="step-body">
      <h4>第四步：勾选常用排课规则（可选）</h4>
      <p class="step-hint">以下 5 项覆盖大多数学校的常见要求。更细的教师禁排、连堂、合班与场地规则，生成课表后可在工作台随时微调。</p>

      <div class="rules-checklist">
        <label class="rule-card">
          <input v-model="ruleMainMorning" type="checkbox" :disabled="!canWrite" />
          <div>
            <strong>语数英上午优先</strong>
            <p>语文、数学、英语优先排在上午节次。</p>
          </div>
        </label>

        <label class="rule-card">
          <input v-model="rulePeAvoid" type="checkbox" :disabled="!canWrite" />
          <div>
            <strong>体育不排第 1 节和午饭后第 1 节</strong>
            <p>避免早晨第 1 节与下午第 1 节安排体育课。</p>
          </div>
        </label>

        <div class="rule-card">
          <input v-model="ruleMaxDailyEnabled" type="checkbox" :disabled="!canWrite" />
          <div class="rule-inline-body">
            <strong>同科单日上限</strong>
            <span>每班同一学科每天最多排</span>
            <input v-model.number="ruleMaxDailyValue" type="number" min="1" max="5" class="mini-num" :disabled="!canWrite || !ruleMaxDailyEnabled" />
            <span>节</span>
          </div>
        </div>

        <label class="rule-card">
          <input v-model="ruleClassMeeting" type="checkbox" :disabled="!canWrite" />
          <div>
            <strong>周一第 1 节固定班会</strong>
            <p>仅当班级任课表中已开设“班会”时生效。</p>
          </div>
        </label>

        <div class="rule-card">
          <input v-model="ruleResearchEnabled" type="checkbox" :disabled="!canWrite" />
          <div class="rule-inline-body">
            <strong>教研活动时间</strong>
            <select v-model="ruleResearchSubject" :disabled="!canWrite || !ruleResearchEnabled">
              <option v-for="sub in availableSubjectsForResearch" :key="sub" :value="sub">{{ sub }}</option>
            </select>
            <span>老师在</span>
            <select v-model.number="ruleResearchDay" :disabled="!canWrite || !ruleResearchEnabled">
              <option v-for="d in daysPerWeek" :key="d" :value="d">{{ dayNames[d] }}</option>
            </select>
            <select v-model.number="ruleResearchPeriod" :disabled="!canWrite || !ruleResearchEnabled">
              <option v-for="p in draftPeriods.filter(x => x.schedulable)" :key="p.periodNo" :value="p.periodNo">
                {{ p.label }}
              </option>
            </select>
            <span>不排课</span>
          </div>
        </div>
      </div>

      <div v-if="checkIssues.length > 0" class="check-box">
        <div class="check-title">规则体检（{{ checkIssues.length }} 项）</div>
        <ul>
          <li v-for="(item, idx) in checkIssues" :key="idx" :class="item.level === 'ERROR' ? 'is-err' : 'is-warn'">
            <span>[{{ item.level === 'ERROR' ? '阻断' : '提醒' }}] {{ item.message }}</span>
          </li>
        </ul>
      </div>
    </div>

    <!-- Step 5: Confirm & Generate -->
    <div v-else class="step-body">
      <h4>第五步：确认并生成本学期第一版课表</h4>
      <div class="summary-grid">
        <div class="stat-card">
          <div class="stat-val">{{ summaryStats.classes }}</div>
          <div class="stat-lbl">参排班级</div>
        </div>
        <div class="stat-card">
          <div class="stat-val">{{ summaryStats.totalLessons }}</div>
          <div class="stat-lbl">每周总课时</div>
        </div>
        <div class="stat-card">
          <div class="stat-val">{{ summaryStats.teachers }}</div>
          <div class="stat-lbl">已分配教师</div>
        </div>
        <div class="stat-card">
          <div class="stat-val">{{ summaryStats.rulesCount }}</div>
          <div class="stat-lbl">生效规则</div>
        </div>
      </div>

      <div v-if="blockingErrors.length > 0" class="check-box is-blocking">
        <div class="check-title">存在 {{ blockingErrors.length }} 项阻断问题，请返回修改后再生成：</div>
        <ul>
          <li v-for="(item, idx) in blockingErrors" :key="idx" class="is-err">{{ item.message }}</li>
        </ul>
      </div>
      <div v-else-if="checkIssues.length > 0" class="check-box">
        <div class="check-title">排课前体检通过（有 {{ checkIssues.length }} 项提醒，可直接生成）：</div>
        <ul>
          <li v-for="(item, idx) in checkIssues" :key="idx" class="is-warn">{{ item.message }}</li>
        </ul>
      </div>
      <div v-else class="ok-box">
        排课前体检全部通过，可以直接生成并发布本学期第一版课表。生成后将自动启用本学期智能排课并同步到任课情况。
      </div>
    </div>

    <div class="wizard-footer">
      <ElButton v-if="step > 1" :disabled="busy" @click="goPrev">上一步</ElButton>
      <div class="footer-spacer" />
      <ElButton v-if="step < 5" type="primary" :loading="busy" :disabled="!canWrite" @click="goNext">
        保存并下一步
      </ElButton>
      <ElButton
        v-else
        type="primary"
        :loading="busy"
        :disabled="!canWrite || blockingErrors.length > 0 || summaryStats.totalLessons === 0"
        @click="handleGenerateFirst"
      >
        生成并发布第一版课表
      </ElButton>
    </div>
  </section>
</template>

<style scoped>
.wizard-card {
  background: #fff;
  border: 1px solid #e2e8f0;
  border-radius: 12px;
  padding: 20px;
}

.wizard-header h3 {
  margin: 0 0 6px;
  font-size: 18px;
  color: #0f172a;
}

.wizard-sub {
  margin: 0 0 16px;
  font-size: 13px;
  color: #64748b;
}

.wizard-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  list-style: none;
  margin: 0 0 20px;
  padding: 0;
}

.wizard-steps li {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 999px;
  background: #f1f5f9;
  color: #64748b;
  font-size: 13px;
}

.wizard-steps li.active {
  background: #2563eb;
  color: #fff;
  font-weight: 600;
}

.wizard-steps li.done {
  background: #dcfce7;
  color: #166534;
  cursor: pointer;
}

.step-num {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  background: rgba(255, 255, 255, 0.25);
}

.step-body h4 {
  margin: 0 0 12px;
  font-size: 16px;
  color: #1e293b;
}

.step-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.step-title-row h4 {
  margin: 0;
}

.step-hint {
  margin: 0 0 12px;
  font-size: 13px;
  color: #64748b;
}

.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 12px;
  margin-bottom: 12px;
}

.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 13px;
  color: #334155;
}

.form-grid input,
.form-grid select {
  padding: 7px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  font-size: 14px;
}

.check-row {
  display: flex;
  gap: 16px;
  margin-bottom: 12px;
  font-size: 13px;
}

.check-inline {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.info-pill {
  padding: 10px 14px;
  border-radius: 8px;
  background: #eff6ff;
  color: #1e40af;
  font-size: 14px;
}

.add-grade-bar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}

.add-grade-bar select {
  padding: 6px 10px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
}

.err-text {
  color: #dc2626;
  font-size: 13px;
  margin: 0 0 10px;
}

.empty-box {
  padding: 28px;
  text-align: center;
  border: 1px dashed #cbd5e1;
  border-radius: 10px;
  color: #64748b;
  font-size: 14px;
}

.grade-plan-card {
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  padding: 12px;
  margin-bottom: 12px;
}

.gp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.gp-left {
  display: flex;
  align-items: center;
  gap: 14px;
}

.inline-num {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  color: #475569;
}

.inline-num input {
  width: 64px;
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
}

.subject-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 10px;
}

.chip-btn {
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid #cbd5e1;
  background: #fff;
  color: #475569;
  font-size: 12px;
  cursor: pointer;
}

.chip-btn.selected {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
}

.hours-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(130px, 1fr));
  gap: 8px;
}

.hour-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  background: #f8fafc;
  font-size: 13px;
}

.hour-item input {
  width: 58px;
  padding: 4px 6px;
  border: 1px solid #cbd5e1;
  border-radius: 4px;
  font-size: 13px;
}

.rules-checklist {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rule-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  background: #f8fafc;
  font-size: 14px;
}

.rule-card p {
  margin: 4px 0 0;
  font-size: 12px;
  color: #64748b;
}

.rule-inline-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.rule-inline-body select,
.mini-num {
  padding: 4px 8px;
  border: 1px solid #cbd5e1;
  border-radius: 6px;
  font-size: 13px;
}

.mini-num {
  width: 56px;
}

.summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: 12px;
  margin-bottom: 14px;
}

.stat-card {
  padding: 14px;
  border-radius: 10px;
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  text-align: center;
}

.stat-val {
  font-size: 24px;
  font-weight: 700;
  color: #1e293b;
}

.stat-lbl {
  font-size: 12px;
  color: #64748b;
  margin-top: 4px;
}

.check-box {
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: 10px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  font-size: 13px;
}

.check-box.is-blocking {
  background: #fef2f2;
  border-color: #fecaca;
}

.check-title {
  font-weight: 600;
  margin-bottom: 6px;
}

.check-box ul {
  margin: 0;
  padding-left: 18px;
}

.is-err {
  color: #b91c1c;
}

.is-warn {
  color: #92400e;
}

.ok-box {
  padding: 12px 14px;
  border-radius: 10px;
  background: #f0fdf4;
  border: 1px solid #bbf7d0;
  color: #166534;
  font-size: 14px;
}

.wizard-footer {
  display: flex;
  align-items: center;
  margin-top: 20px;
  padding-top: 14px;
  border-top: 1px solid #e2e8f0;
}

.footer-spacer {
  flex: 1;
}
</style>
