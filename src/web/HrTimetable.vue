<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import type { PlanConflictItem } from '../shared/timetable-types'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { confirmAction } from './dialog'
import { navigate } from './router'
import { describeSchoolError, schoolRequest } from './school-api'
import AssignmentMatrix from './timetable/AssignmentMatrix.vue'
import ConflictBar from './timetable/ConflictBar.vue'
import TimetableWizard from './timetable/TimetableWizard.vue'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

type PeriodSegment = 'MORNING_READ' | 'MORNING' | 'AFTERNOON' | 'EVENING'
type RuleLevel = 'GUARANTEED' | 'PREFERRED' | 'NORMAL' | 'AVOID' | 'FORBIDDEN'
type WeekMode = 'SINGLE_WEEK' | 'DOUBLE_WEEK' | 'MIXED'
type WeekType = 'SINGLE' | 'DOUBLE' | 'BOTH'

interface PeriodSlotConfig {
  periodNo: number
  label: string
  segment: PeriodSegment
  schedulable: boolean
}

interface TeachingAssignmentItem {
  gradeName: string
  className: string
  subjectName: string
  personUid: string
  teacherName: string
  weeklyHours: number
  isHeadTeacher?: boolean
}

interface SubjectRuleItem {
  gradeName: string
  subjectName: string
  maxDailyClasses: number
  maxConsecutive: number
  consecutiveAllowedDays: number[]
  periodRules: Record<string, RuleLevel>
}

interface TeacherResearchGroup {
  groupId: string
  groupName: string
  subjectName?: string
  personUids: string[]
  forbiddenSlots: string[]
}

interface TeacherMutexGroup {
  groupId: string
  groupName: string
  relationType: 'HARD' | 'SOFT' | 'FOLLOW'
  personUids: string[]
  maxConcurrent?: number
  leaderUid?: string
  followerUid?: string
  followMaxGap?: number
}

interface TeacherRulesConfig {
  forbiddenSlots: Record<string, string[]>
  maxDailyHours: Record<string, number>
  researchGroups: TeacherResearchGroup[]
  mutexGroups: TeacherMutexGroup[]
}

interface FixedSlotItem {
  gradeName: string
  className: string
  dayOfWeek: number
  periodNo: number
  action: 'BLOCKED' | 'FORCED'
  subjectName?: string
}

interface SimultaneousGroupItem {
  groupId: string
  groupName: string
  subjectName: string
  classes: { gradeName: string; className: string }[]
}

interface SubjectMutexGroupItem {
  groupId: string
  groupName: string
  gradeName?: string
  subjects: string[]
}

interface RoomCapacityItem {
  roomType: string
  subjects: string[]
  maxConcurrentClasses: number
}

interface TimetableConfig {
  configUid: string
  schoolUid: string
  termUid: string
  enabled: boolean
  daysPerWeek: number
  weekMode: WeekMode
  periods: PeriodSlotConfig[]
  assignments: TeachingAssignmentItem[]
  subjectRules: SubjectRuleItem[]
  teacherRules: TeacherRulesConfig
  fixedSlots: FixedSlotItem[]
  groups: {
    simultaneousGroups: SimultaneousGroupItem[]
    subjectMutexGroups: SubjectMutexGroupItem[]
  }
  roomCaps: RoomCapacityItem[]
  updatedAt: string
}

interface TimetableCell {
  cellUid?: string
  gradeName: string
  className: string
  subjectName: string
  personUid: string | null
  teacherName: string
  dayOfWeek: number
  periodNo: number
  weekType: WeekType
  locked: boolean
  remark?: string | null
}

interface SelfCheckIssue {
  level: 'ERROR' | 'WARN'
  code: string
  target: string
  message: string
}

interface TimetablePlanSummary {
  planUid: string
  planName: string
  isPublished: boolean
  bScore: number
  cScore: number
  totalLessons: number
  assignedCount: number
  elapsedMs: number
  violations: string[]
  updatedAt: string
}

interface CandidateSlotEvaluation {
  dayOfWeek: number
  periodNo: number
  color: 'GREEN' | 'YELLOW' | 'RED'
  reasons: string[]
  scoreDelta: number
  targetCell: TimetableCell | null
}

interface TeacherOption {
  personUid: string
  name: string
  postType: string
  specialtySubject?: string | null
}

interface TermOption {
  termUid: string
  termName: string
  isDefault: boolean
  smartEnabled: boolean
}

const commonGrades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三']
const commonSubjects = ['语文', '数学', '英语', '道法', '科学', '音乐', '体育', '美术', '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学', '班会']
const dayLabels = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
const ruleCycle: RuleLevel[] = ['NORMAL', 'PREFERRED', 'AVOID', 'FORBIDDEN', 'GUARANTEED']
const ruleText: Record<RuleLevel, string> = {
  NORMAL: '常规',
  PREFERRED: '优选',
  AVOID: '尽量不排',
  FORBIDDEN: '禁排',
  GUARANTEED: '必排',
}

const canWrite = computed(() =>
  !props.readOnly && (props.roles.includes('school_academic') || props.roles.includes('school_hr') || props.roles.includes('school_admin')),
)

const activeStep = ref<'setup' | 'rules' | 'schedule' | 'export'>('setup')
const ruleTab = ref<'subject' | 'teacher' | 'fixed' | 'room'>('subject')
const exportViewMode = ref<'class' | 'teacher' | 'master'>('class')

const busy = ref(false)
const error = ref('')
const notice = ref('')

const termUid = ref('')
const currentTermName = ref('')
const terms = ref<TermOption[]>([])
const teachers = ref<TeacherOption[]>([])
const selfCheck = ref<SelfCheckIssue[]>([])
const plans = ref<TimetablePlanSummary[]>([])
const currentPlan = ref<TimetablePlanSummary | null>(null)
const cells = ref<TimetableCell[]>([])
const conflicts = ref<PlanConflictItem[]>([])
const loaded = ref(false)
const showWizard = computed(() => loaded.value && !config.enabled && plans.value.length === 0)
const placeSlotTarget = ref<{ dayOfWeek: number; periodNo: number } | null>(null)

const config = reactive<TimetableConfig>({
  configUid: '',
  schoolUid: '',
  termUid: '',
  enabled: false,
  daysPerWeek: 5,
  weekMode: 'SINGLE_WEEK',
  periods: [],
  assignments: [],
  subjectRules: [],
  teacherRules: { forbiddenSlots: {}, maxDailyHours: {}, researchGroups: [], mutexGroups: [] },
  fixedSlots: [],
  groups: { simultaneousGroups: [], subjectMutexGroups: [] },
  roomCaps: [],
  updatedAt: '',
})

const selectedClassKey = ref('')
const selectedTeacherUid = ref('')
const activeSourceSlot = ref<{ dayOfWeek: number; periodNo: number } | null>(null)
const slotEvaluations = ref<CandidateSlotEvaluation[]>([])
const conflictMode = ref<'STRICT' | 'CONFIRM'>('STRICT')

const daysList = computed(() => Array.from({ length: config.daysPerWeek }, (_, i) => i + 1))
const schedulablePeriods = computed(() => config.periods.filter(p => p.schedulable))
const totalWeekSlotsPerClass = computed(() => config.daysPerWeek * schedulablePeriods.value.length)

const classList = computed(() => {
  const map = new Map<string, { key: string; gradeName: string; className: string; label: string; totalHours: number; headTeacher: string }>()
  for (const a of config.assignments) {
    const key = `${a.gradeName}||${a.className}`
    let item = map.get(key)
    if (!item) {
      item = {
        key,
        gradeName: a.gradeName,
        className: a.className,
        label: `${a.gradeName}${a.className}`,
        totalHours: 0,
        headTeacher: '',
      }
      map.set(key, item)
    }
    item.totalHours += Number(a.weeklyHours) || 0
    if (a.isHeadTeacher && a.teacherName) item.headTeacher = a.teacherName
  }
  for (const c of cells.value) {
    const key = `${c.gradeName}||${c.className}`
    if (!map.has(key)) {
      map.set(key, {
        key,
        gradeName: c.gradeName,
        className: c.className,
        label: `${c.gradeName}${c.className}`,
        totalHours: 0,
        headTeacher: '',
      })
    }
  }
  return [...map.values()]
})

const distinctSubjects = computed(() => {
  const set = new Set<string>()
  for (const a of config.assignments) if (a.subjectName) set.add(a.subjectName)
  for (const s of commonSubjects.slice(0, 10)) set.add(s)
  return [...set]
})

const currentClassObj = computed(() =>
  classList.value.find(c => c.key === selectedClassKey.value) ?? classList.value[0] ?? null,
)

const currentClassAssignments = computed(() => {
  const cls = currentClassObj.value
  if (!cls) return []
  return config.assignments.filter(a => a.gradeName === cls.gradeName && a.className === cls.className)
})

const teacherNameMap = computed(() => new Map(teachers.value.map(t => [t.personUid, t.name])))

function applyWorkspace(data: Record<string, unknown>) {
  if (isRecord(data.term)) {
    termUid.value = String(data.term.termUid ?? '')
    currentTermName.value = String(data.term.termName ?? '当前学期')
  }
  terms.value = Array.isArray(data.terms) ? (data.terms as TermOption[]) : []
  teachers.value = Array.isArray(data.teachers) ? (data.teachers as TeacherOption[]) : []
  selfCheck.value = Array.isArray(data.selfCheck) ? (data.selfCheck as SelfCheckIssue[]) : []
  plans.value = Array.isArray(data.plans) ? (data.plans as TimetablePlanSummary[]) : []
  currentPlan.value = isRecord(data.currentPlan) ? (data.currentPlan as unknown as TimetablePlanSummary) : null
  cells.value = Array.isArray(data.cells) ? (data.cells as TimetableCell[]) : []
  conflicts.value = Array.isArray(data.conflicts) ? (data.conflicts as PlanConflictItem[]) : []
  loaded.value = true

  if (isRecord(data.config)) {
    const c = data.config as unknown as TimetableConfig
    config.configUid = c.configUid
    config.schoolUid = c.schoolUid
    config.termUid = c.termUid
    config.enabled = Boolean(c.enabled)
    config.daysPerWeek = Number(c.daysPerWeek) || 5
    config.weekMode = c.weekMode || 'SINGLE_WEEK'
    config.periods = Array.isArray(c.periods) ? c.periods.map(p => ({ ...p })) : []
    config.assignments = Array.isArray(c.assignments) ? c.assignments.map(a => ({ ...a })) : []
    config.subjectRules = Array.isArray(c.subjectRules) ? c.subjectRules : []
    config.teacherRules = {
      forbiddenSlots: c.teacherRules?.forbiddenSlots ?? {},
      maxDailyHours: c.teacherRules?.maxDailyHours ?? {},
      researchGroups: Array.isArray(c.teacherRules?.researchGroups) ? c.teacherRules.researchGroups : [],
      mutexGroups: Array.isArray(c.teacherRules?.mutexGroups) ? c.teacherRules.mutexGroups : [],
    }
    config.fixedSlots = Array.isArray(c.fixedSlots) ? c.fixedSlots : []
    config.groups = {
      simultaneousGroups: Array.isArray(c.groups?.simultaneousGroups) ? c.groups.simultaneousGroups : [],
      subjectMutexGroups: Array.isArray(c.groups?.subjectMutexGroups) ? c.groups.subjectMutexGroups : [],
    }
    config.roomCaps = Array.isArray(c.roomCaps) ? c.roomCaps : []
    config.updatedAt = c.updatedAt || ''
  }

  if (!selectedClassKey.value && classList.value.length > 0) {
    selectedClassKey.value = classList.value[0]!.key
  }
  if (!selectedTeacherUid.value && teachers.value.length > 0) {
    selectedTeacherUid.value = teachers.value[0]!.personUid
  }
  activeSourceSlot.value = null
  slotEvaluations.value = []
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

async function load(planUid?: string) {
  const params = new URLSearchParams()
  if (termUid.value) params.set('termUid', termUid.value)
  if (planUid) params.set('planUid', planUid)
  const qs = params.toString() ? `?${params.toString()}` : ''
  const data = await schoolRequest(props.schoolUid, `timetable${qs}`)
  if (!isRecord(data)) throw new Error('排课数据返回格式异常')
  applyWorkspace(data)
}

function switchTerm(nextTermUid: string) {
  if (busy.value || termUid.value === nextTermUid) return
  termUid.value = nextTermUid
  selectedClassKey.value = ''
  void run(() => load())
}

function switchPlan(nextPlanUid: string) {
  if (busy.value) return
  void run(() => load(nextPlanUid))
}

const matrixUnresolvedCount = ref(0)

function saveAllConfig(customNotice?: string) {
  if (matrixUnresolvedCount.value > 0) {
    error.value = `任课总表中还有 ${matrixUnresolvedCount.value} 处粘贴未匹配的教师（黄色重名或红色未找到），请先选择或清空后再保存。`
    return
  }
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'timetable/config', {
      method: 'PUT',
      body: {
        termUid: termUid.value,
        enabled: config.enabled,
        daysPerWeek: config.daysPerWeek,
        weekMode: config.weekMode,
        periods: config.periods,
        assignments: config.assignments,
        subjectRules: config.subjectRules,
        teacherRules: config.teacherRules,
        fixedSlots: config.fixedSlots,
        groups: config.groups,
        roomCaps: config.roomCaps,
      },
    })
    let syncedCount = 0
    if (isRecord(data)) {
      if (typeof data.syncedTeacherCellsCount === 'number') syncedCount = data.syncedTeacherCellsCount
      applyWorkspace(data)
    }
    const baseMsg = customNotice ?? (config.enabled
      ? '排课配置已保存，并已自动同步更新本学期「任课情况」档案！'
      : '排课配置已保存。')
    notice.value = syncedCount > 0 ? `${baseMsg}（已把 ${syncedCount} 节课的任课老师改成新老师）` : baseMsg
  })
}

function handleWizardSaveDraft(patch: Partial<TimetableConfig>) {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'timetable/config', {
      method: 'PUT',
      body: {
        termUid: termUid.value,
        enabled: false,
        daysPerWeek: patch.daysPerWeek ?? config.daysPerWeek,
        weekMode: patch.weekMode ?? config.weekMode,
        periods: patch.periods ?? config.periods,
        assignments: patch.assignments ?? config.assignments,
        subjectRules: patch.subjectRules ?? config.subjectRules,
        teacherRules: patch.teacherRules ?? config.teacherRules,
        fixedSlots: patch.fixedSlots ?? config.fixedSlots,
        groups: patch.groups ?? config.groups,
        roomCaps: patch.roomCaps ?? config.roomCaps,
      },
    })
    if (isRecord(data)) applyWorkspace(data)
  })
}

function handleWizardGenerateFirst(patch: Partial<TimetableConfig>) {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'timetable/config', {
      method: 'PUT',
      body: {
        termUid: termUid.value,
        enabled: false,
        daysPerWeek: patch.daysPerWeek ?? config.daysPerWeek,
        weekMode: patch.weekMode ?? config.weekMode,
        periods: patch.periods ?? config.periods,
        assignments: patch.assignments ?? config.assignments,
        subjectRules: patch.subjectRules ?? config.subjectRules,
        teacherRules: patch.teacherRules ?? config.teacherRules,
        fixedSlots: patch.fixedSlots ?? config.fixedSlots,
        groups: patch.groups ?? config.groups,
        roomCaps: patch.roomCaps ?? config.roomCaps,
      },
    })
    const res = await schoolRequest(props.schoolUid, 'timetable/generate', {
      method: 'POST',
      body: {
        termUid: termUid.value,
        publishImmediately: true,
      },
    })
    if (isRecord(res)) {
      if (isRecord(res.workspace)) applyWorkspace(res.workspace)
      activeStep.value = 'schedule'
      if (isRecord(res.solved)) {
        notice.value = String(res.solved.message ?? '已生成并发布本学期第一版课表！')
      }
    }
  })
}

function handleFocusConflict(item: PlanConflictItem) {
  activeStep.value = 'schedule'
  selectedClassKey.value = `${item.gradeName}||${item.className}`
  placeSlotTarget.value = null
  if (item.dayOfWeek && item.periodNo) {
    selectSourceSlotForEval(item.dayOfWeek, item.periodNo)
  } else {
    activeSourceSlot.value = null
    slotEvaluations.value = []
  }
}

function handleRescheduleFromConflict() {
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'timetable/generate', {
      method: 'POST',
      body: {
        termUid: termUid.value,
        keepLockedFromPlanUid: keepLockedOnGenerate.value && currentPlan.value ? currentPlan.value.planUid : undefined,
        publishImmediately: false,
      },
    })
    if (isRecord(res)) {
      if (isRecord(res.workspace)) applyWorkspace(res.workspace)
      activeStep.value = 'schedule'
      notice.value = '已按新设置生成新草稿方案，满意后可点击「设为本学期生效课表」。'
    }
  })
}

function handleManualAdjustFromConflict() {
  activeStep.value = 'schedule'
  const first = conflicts.value[0]
  if (first) {
    selectedClassKey.value = `${first.gradeName}||${first.className}`
  }
}

async function removePeriodRow(idx: number) {
  if (plans.value.length > 0) {
    const ok = await confirmAction({
      title: '确认删除该节次？',
      message: '本学期已有课表方案，删除节次可能导致已有课表出现节次冲突，是否继续？',
      confirm: '确认删除',
      danger: true,
    })
    if (!ok) return
  }
  config.periods.splice(idx, 1)
  config.periods.forEach((p, i) => { p.periodNo = i + 1 })
}

function toggleSmartMode(nextEnabled: boolean) {
  config.enabled = nextEnabled
  saveAllConfig(
    nextEnabled
      ? '已启用本学期智能排课！任课情况将由智能排课自动生成与同步（已自动关闭导入与教师自助填报任课）。'
      : '已停用本学期智能排课，已恢复「任课情况」Excel 导入与教师自助填报模式。',
  )
}

const pullDialog = reactive({
  open: false,
  sourceTermUid: '',
  promoteGrade: false,
  includeSchedule: false,
  mergeMode: 'replace' as 'replace' | 'fill_empty',
})

function openPullDialog() {
  const curIdx = terms.value.findIndex(t => t.termUid === termUid.value)
  const prevTerm = curIdx > 0
    ? terms.value[curIdx - 1]
    : terms.value.find(t => t.termUid !== termUid.value) ?? terms.value[0]
  pullDialog.sourceTermUid = prevTerm?.termUid ?? termUid.value
  pullDialog.promoteGrade = false
  pullDialog.includeSchedule = false
  pullDialog.mergeMode = config.assignments.length > 0 ? 'fill_empty' : 'replace'
  pullDialog.open = true
}

function confirmPullTeaching() {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'timetable/pull-teaching', {
      method: 'POST',
      body: {
        termUid: termUid.value,
        sourceTermUid: pullDialog.sourceTermUid || termUid.value,
        promoteGrade: pullDialog.promoteGrade,
        includeSchedule: pullDialog.includeSchedule,
        mergeMode: pullDialog.mergeMode,
      },
    })
    pullDialog.open = false
    if (isRecord(data)) {
      applyWorkspace(data)
      if (isRecord(data.pullSummary)) {
        const s = data.pullSummary as {
          importedCount?: number
          skippedGraduatedCount?: number
          clearedInactiveTeacherCount?: number
          scheduleCopied?: boolean
        }
        const parts = [`已带入 ${s.importedCount ?? 0} 项任课`]
        if (s.skippedGraduatedCount) parts.push(`跳过 ${s.skippedGraduatedCount} 项毕业年级`)
        if (s.clearedInactiveTeacherCount) parts.push(`${s.clearedInactiveTeacherCount} 项原教师已不在岗已置空`)
        if (s.scheduleCopied) parts.push('已同步带入作息节次')
        notice.value = `${parts.join('，')}。`
        return
      }
    }
    notice.value = '已带入所选学期的任课安排。'
  })
}

// ---- Batch generator for class teaching tasks ----
const batchBuilder = reactive({
  open: false,
  gradeName: '一年级',
  classCount: 4,
  subjects: [
    { subjectName: '语文', weeklyHours: 7 },
    { subjectName: '数学', weeklyHours: 5 },
    { subjectName: '英语', weeklyHours: 3 },
    { subjectName: '体育', weeklyHours: 3 },
    { subjectName: '音乐', weeklyHours: 2 },
    { subjectName: '美术', weeklyHours: 2 },
    { subjectName: '科学', weeklyHours: 2 },
    { subjectName: '道法', weeklyHours: 2 },
    { subjectName: '劳动', weeklyHours: 1 },
    { subjectName: '班会', weeklyHours: 1 },
  ],
})

function applyBatchBuilder() {
  const validSubjects = batchBuilder.subjects.filter(s => s.subjectName.trim() && s.weeklyHours > 0)
  if (!validSubjects.length) {
    error.value = '请至少填写一门学科及周课时'
    return
  }
  for (let c = 1; c <= batchBuilder.classCount; c++) {
    const className = `${c}班`
    for (const sub of validSubjects) {
      const existing = config.assignments.find(
        a => a.gradeName === batchBuilder.gradeName && a.className === className && a.subjectName === sub.subjectName.trim(),
      )
      if (existing) {
        existing.weeklyHours = sub.weeklyHours
      } else {
        config.assignments.push({
          gradeName: batchBuilder.gradeName,
          className,
          subjectName: sub.subjectName.trim(),
          personUid: '',
          teacherName: '',
          weeklyHours: sub.weeklyHours,
          isHeadTeacher: false,
        })
      }
    }
  }
  batchBuilder.open = false
  selectedClassKey.value = `${batchBuilder.gradeName}||1班`
  saveAllConfig(`已批量生成 ${batchBuilder.gradeName} 1～${batchBuilder.classCount}班 的课程任务，请为各班指定任课教师。`)
}

const newAssign = reactive({
  gradeName: '一年级',
  className: '1班',
  subjectName: '语文',
  personUid: '',
  weeklyHours: 5,
  isHeadTeacher: false,
})

function addSingleAssignment() {
  const cls = currentClassObj.value
  const grade = cls ? cls.gradeName : newAssign.gradeName.trim()
  const className = cls ? cls.className : newAssign.className.trim()
  const sub = newAssign.subjectName.trim()
  if (!grade || !className || !sub) {
    error.value = '请填写年级、班级、学科'
    return
  }
  const t = teachers.value.find(item => item.personUid === newAssign.personUid)
  const existing = config.assignments.find(a => a.gradeName === grade && a.className === className && a.subjectName === sub)
  if (existing) {
    existing.personUid = t?.personUid ?? ''
    existing.teacherName = t?.name ?? ''
    existing.weeklyHours = Number(newAssign.weeklyHours) || 2
    existing.isHeadTeacher = newAssign.isHeadTeacher
  } else {
    config.assignments.push({
      gradeName: grade,
      className,
      subjectName: sub,
      personUid: t?.personUid ?? '',
      teacherName: t?.name ?? '',
      weeklyHours: Number(newAssign.weeklyHours) || 2,
      isHeadTeacher: newAssign.isHeadTeacher,
    })
  }
}

function onTeacherSelectChange(item: TeachingAssignmentItem) {
  const t = teachers.value.find(x => x.personUid === item.personUid)
  item.teacherName = t?.name ?? ''
}

function removeAssignment(item: TeachingAssignmentItem) {
  const idx = config.assignments.indexOf(item)
  if (idx >= 0) config.assignments.splice(idx, 1)
}

function addPeriodRow() {
  if (config.periods.length >= 16) {
    error.value = '每天最多支持设置 16 节课'
    return
  }
  const nextNo = config.periods.reduce((max, p) => Math.max(max, p.periodNo), 0) + 1
  config.periods.push({
    periodNo: nextNo,
    label: `第${nextNo}节`,
    segment: nextNo <= 4 ? 'MORNING' : 'AFTERNOON',
    schedulable: true,
  })
}

// ---- Tab 2: Rule Helpers ----
const activeRuleSubject = ref('语文')

function getOrCreateSubjectRule(subjectName: string): SubjectRuleItem {
  let rule = config.subjectRules.find(r => r.subjectName === subjectName && r.gradeName === '*')
  if (!rule) {
    rule = {
      gradeName: '*',
      subjectName,
      maxDailyClasses: ['语文', '数学', '英语'].includes(subjectName) ? 2 : 1,
      maxConsecutive: 2,
      consecutiveAllowedDays: [],
      periodRules: {},
    }
    config.subjectRules.push(rule)
  }
  return rule
}

const currentSubjectRule = computed(() => getOrCreateSubjectRule(activeRuleSubject.value))

function getSubjectSlotRule(day: number, period: number): RuleLevel {
  const r = currentSubjectRule.value
  return r.periodRules[`${day}|${period}`] ?? r.periodRules[String(period)] ?? 'NORMAL'
}

function cycleSubjectSlotRule(day: number, period: number) {
  if (!canWrite.value) return
  const r = currentSubjectRule.value
  const key = `${day}|${period}`
  const periodWideKey = String(period)
  const cur = getSubjectSlotRule(dNumber(day), period)
  const next = ruleCycle[(ruleCycle.indexOf(cur) + 1) % ruleCycle.length]!
  // If the wizard created a whole-period rule (e.g. periodRules["1"]), expand it to per-day keys first so cycling
  // one slot back to NORMAL actually clears it instead of falling back to the whole-period rule.
  if (r.periodRules[periodWideKey] !== undefined) {
    const baseRule = r.periodRules[periodWideKey]!
    delete r.periodRules[periodWideKey]
    for (const d of daysList.value) {
      const k = `${d}|${period}`
      if (r.periodRules[k] === undefined && baseRule !== 'NORMAL') {
        r.periodRules[k] = baseRule
      }
    }
  }
  if (next === 'NORMAL') delete r.periodRules[key]
  else r.periodRules[key] = next
}

function setTeacherMaxDaily(uid: string, raw: string) {
  const trimmed = raw.trim()
  const n = Number(trimmed)
  if (!trimmed || !Number.isFinite(n) || n <= 0) {
    delete config.teacherRules.maxDailyHours[uid]
  } else {
    config.teacherRules.maxDailyHours[uid] = Math.min(16, Math.floor(n))
  }
}

function dNumber(d: number) {
  return d
}

function toggleConsecutiveDay(day: number) {
  if (!canWrite.value) return
  const list = currentSubjectRule.value.consecutiveAllowedDays
  const idx = list.indexOf(day)
  if (idx >= 0) list.splice(idx, 1)
  else list.push(day)
}

// Teacher forbidden slots & research groups & mutex groups
const ruleTeacherUid = ref('')
const effectiveRuleTeacherUid = computed(() => ruleTeacherUid.value || teachers.value[0]?.personUid || '')

function isTeacherSlotForbidden(personUid: string, day: number, period: number): boolean {
  const list = config.teacherRules.forbiddenSlots[personUid] ?? []
  return list.includes(`${day}|${period}`)
}

function toggleTeacherSlotForbidden(personUid: string, day: number, period: number) {
  if (!canWrite.value || !personUid) return
  const key = `${day}|${period}`
  const list = config.teacherRules.forbiddenSlots[personUid] ?? []
  const idx = list.indexOf(key)
  if (idx >= 0) list.splice(idx, 1)
  else list.push(key)
  config.teacherRules.forbiddenSlots[personUid] = [...list]
}

const newResearchGroup = reactive({
  groupName: '语文教研组',
  dayOfWeek: 3,
  selectedPeriods: [5, 6] as number[],
  personUids: [] as string[],
})

function addResearchGroup() {
  if (newResearchGroup.personUids.length === 0) {
    error.value = '请至少勾选 1 位教研组教师'
    return
  }
  if (newResearchGroup.selectedPeriods.length === 0) {
    error.value = '请至少勾选 1 个教研禁排节次'
    return
  }
  config.teacherRules.researchGroups.push({
    groupId: 'rg_' + Date.now(),
    groupName: newResearchGroup.groupName.trim() || '教研组禁排',
    personUids: [...newResearchGroup.personUids],
    forbiddenSlots: newResearchGroup.selectedPeriods.map(p => `${newResearchGroup.dayOfWeek}|${p}`),
  })
  newResearchGroup.personUids = []
}

const newMutexGroup = reactive({
  groupName: '不能同时上课组',
  relationType: 'HARD' as 'HARD' | 'SOFT' | 'FOLLOW',
  personUids: [] as string[],
  maxConcurrent: 1,
  leaderUid: '',
  followerUid: '',
  followMaxGap: 1,
})

function addTeacherMutexGroup() {
  if (newMutexGroup.relationType === 'FOLLOW') {
    if (!newMutexGroup.leaderUid || !newMutexGroup.followerUid || newMutexGroup.leaderUid === newMutexGroup.followerUid) {
      error.value = '师徒跟随组请选择两位不同的教师（师傅与徒弟）'
      return
    }
    config.teacherRules.mutexGroups.push({
      groupId: 'tmg_' + Date.now(),
      groupName: newMutexGroup.groupName.trim() || '师徒跟随组',
      relationType: 'FOLLOW',
      personUids: [newMutexGroup.leaderUid, newMutexGroup.followerUid],
      leaderUid: newMutexGroup.leaderUid,
      followerUid: newMutexGroup.followerUid,
      followMaxGap: Math.max(0, Number(newMutexGroup.followMaxGap) || 1),
    })
    return
  }
  if (newMutexGroup.personUids.length < 2) {
    error.value = '教师互斥组请至少勾选 2 位教师'
    return
  }
  config.teacherRules.mutexGroups.push({
    groupId: 'tmg_' + Date.now(),
    groupName: newMutexGroup.groupName.trim() || (newMutexGroup.relationType === 'HARD' ? '硬互斥组' : '软互斥组'),
    relationType: newMutexGroup.relationType,
    personUids: [...newMutexGroup.personUids],
    maxConcurrent: newMutexGroup.relationType === 'SOFT' ? Math.max(1, Number(newMutexGroup.maxConcurrent) || 1) : 1,
  })
  newMutexGroup.personUids = []
}

// Fixed slots, simultaneous groups & subject mutex groups
const newFixed = reactive({
  gradeName: '*',
  className: '*',
  dayOfWeek: 1,
  periodNo: 1,
  action: 'FORCED' as 'FORCED' | 'BLOCKED',
  subjectName: '班会',
})

function addFixedSlot() {
  config.fixedSlots.push({
    gradeName: newFixed.gradeName,
    className: newFixed.className,
    dayOfWeek: Number(newFixed.dayOfWeek),
    periodNo: Number(newFixed.periodNo),
    action: newFixed.action,
    subjectName: newFixed.action === 'FORCED' ? newFixed.subjectName.trim() : undefined,
  })
}

const newSimGroup = reactive({
  groupName: '一年级体育合班',
  subjectName: '体育',
  selectedClassKeys: [] as string[],
})

function addSimultaneousGroup() {
  if (newSimGroup.selectedClassKeys.length < 2) {
    error.value = '合班课请至少勾选 2 个班级'
    return
  }
  config.groups.simultaneousGroups.push({
    groupId: 'sim_' + Date.now(),
    groupName: newSimGroup.groupName.trim() || `${newSimGroup.subjectName}合班`,
    subjectName: newSimGroup.subjectName.trim(),
    classes: newSimGroup.selectedClassKeys.map(k => {
      const [gradeName, className] = k.split('||')
      return { gradeName: gradeName || '', className: className || '' }
    }),
  })
  newSimGroup.selectedClassKeys = []
}

const newSubMutex = reactive({
  groupName: '理化不同天',
  gradeName: '*',
  subjects: [] as string[],
})

function addSubjectMutexGroup() {
  if (newSubMutex.subjects.length < 2) {
    error.value = '同天互斥学科组请至少勾选 2 门学科'
    return
  }
  config.groups.subjectMutexGroups.push({
    groupId: 'smg_' + Date.now(),
    groupName: newSubMutex.groupName.trim() || '同天互斥学科',
    gradeName: newSubMutex.gradeName,
    subjects: [...newSubMutex.subjects],
  })
  newSubMutex.subjects = []
}

const newRoomCap = reactive({
  roomType: '微机室',
  subjectName: '信息技术',
  maxConcurrentClasses: 2,
})

function addRoomCap() {
  if (!newRoomCap.roomType.trim() || !newRoomCap.subjectName.trim()) return
  config.roomCaps.push({
    roomType: newRoomCap.roomType.trim(),
    subjects: [newRoomCap.subjectName.trim()],
    maxConcurrentClasses: Math.max(1, Number(newRoomCap.maxConcurrentClasses) || 1),
  })
}

// ---- Tab 3: Auto-Scheduling & Red/Yellow/Green Click + Drag Adjustment ----
const keepLockedOnGenerate = ref(true)

function triggerAutoSchedule() {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'timetable/config', {
      method: 'PUT',
      body: {
        termUid: termUid.value,
        enabled: true,
        daysPerWeek: config.daysPerWeek,
        weekMode: config.weekMode,
        periods: config.periods,
        assignments: config.assignments,
        subjectRules: config.subjectRules,
        teacherRules: config.teacherRules,
        fixedSlots: config.fixedSlots,
        groups: config.groups,
        roomCaps: config.roomCaps,
      },
    })
    const res = await schoolRequest(props.schoolUid, 'timetable/generate', {
      method: 'POST',
      body: {
        termUid: termUid.value,
        keepLockedFromPlanUid: keepLockedOnGenerate.value && currentPlan.value ? currentPlan.value.planUid : undefined,
        publishImmediately: true,
      },
    })
    if (isRecord(res)) {
      if (isRecord(res.workspace)) applyWorkspace(res.workspace)
      if (isRecord(res.solved)) {
        notice.value = String(res.solved.message ?? '自动排课已完成！')
      }
    }
  })
}

function cellAtClassSlot(day: number, period: number): TimetableCell | null {
  const cls = currentClassObj.value
  if (!cls) return null
  return (
    cells.value.find(
      c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === day && c.periodNo === period,
    ) ?? null
  )
}

function cellsAtTeacherSlot(day: number, period: number, targetUid?: string): TimetableCell[] {
  const uid = targetUid ?? selectedTeacherUid.value
  if (!uid) return []
  return cells.value.filter(c => c.personUid === uid && c.dayOfWeek === day && c.periodNo === period)
}

const activeSelectedCell = computed(() => {
  if (!activeSourceSlot.value) return null
  return cellAtClassSlot(activeSourceSlot.value.dayOfWeek, activeSourceSlot.value.periodNo)
})

function evalAtSlot(day: number, period: number): CandidateSlotEvaluation | null {
  return slotEvaluations.value.find(e => e.dayOfWeek === day && e.periodNo === period) ?? null
}

function selectSourceSlotForEval(day: number, period: number) {
  const cls = currentClassObj.value
  const plan = currentPlan.value
  if (!cls || !plan) return
  const clickedCell = cellAtClassSlot(day, period)
  if (!clickedCell) return
  activeSourceSlot.value = { dayOfWeek: day, periodNo: period }
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `timetable/plans/${encodeURIComponent(plan.planUid)}/evaluate-swap`, {
      method: 'POST',
      body: {
        gradeName: cls.gradeName,
        className: cls.className,
        dayOfWeek: day,
        periodNo: period,
      },
    })
    if (isRecord(res) && Array.isArray(res.evaluations)) {
      slotEvaluations.value = res.evaluations as CandidateSlotEvaluation[]
    }
  })
}

async function executeSlotMoveOrSwap(toDay: number, toPeriod: number) {
  const cls = currentClassObj.value
  const plan = currentPlan.value
  const from = activeSourceSlot.value
  if (!cls || !plan || !from) return
  if (from.dayOfWeek === toDay && from.periodNo === toPeriod) {
    activeSourceSlot.value = null
    slotEvaluations.value = []
    return
  }

  const targetEval = evalAtSlot(toDay, toPeriod)
  let forceHardConflict = false
  if (targetEval?.color === 'RED') {
    if (conflictMode.value === 'STRICT') {
      error.value = `无法调至此节次（严格阻断模式）：${targetEval.reasons.join('；')}`
      return
    }
    const ok = await confirmAction({
      title: '检测到硬冲突，确认强制调课？',
      message: `冲突原因：${targetEval.reasons.join('；')}。强制调课后请留意相关班级或教师是否撞课。`,
      confirm: '强制调课',
      danger: true,
    })
    if (!ok) return
    forceHardConflict = true
  }

  activeSourceSlot.value = null
  slotEvaluations.value = []

  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `timetable/plans/${encodeURIComponent(plan.planUid)}/move`, {
      method: 'POST',
      body: {
        gradeName: cls.gradeName,
        className: cls.className,
        fromDay: from.dayOfWeek,
        fromPeriod: from.periodNo,
        toDay,
        toPeriod,
        forceHardConflict,
      },
    })
    if (isRecord(res)) applyWorkspace(res)
    notice.value = '已调整课表节次，质量评分已实时更新。'
  })
}

const missingSubjectsForCurrentClass = computed(() => {
  const cls = currentClassObj.value
  if (!cls) return []
  return conflicts.value
    .filter(c => c.kind === 'HOURS_MISSING' && c.gradeName === cls.gradeName && c.className === cls.className && c.subjectName)
    .map(c => c.subjectName!)
})

function cellHasConflict(day: number, period: number): boolean {
  const cls = currentClassObj.value
  if (!cls) return false
  return conflicts.value.some(
    c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === day && c.periodNo === period,
  )
}

function onClickClassSlot(day: number, period: number) {
  if (!activeSourceSlot.value) {
    const existing = cellAtClassSlot(day, period)
    if (!existing && canWrite.value && missingSubjectsForCurrentClass.value.length > 0) {
      placeSlotTarget.value = { dayOfWeek: day, periodNo: period }
      return
    }
    selectSourceSlotForEval(day, period)
    return
  }
  void executeSlotMoveOrSwap(day, period)
}

function placeMissingSubject(subjectName: string) {
  const cls = currentClassObj.value
  const plan = currentPlan.value
  const target = placeSlotTarget.value
  if (!cls || !plan || !target) return
  placeSlotTarget.value = null
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `timetable/plans/${encodeURIComponent(plan.planUid)}/cells`, {
      method: 'POST',
      body: {
        gradeName: cls.gradeName,
        className: cls.className,
        subjectName,
        dayOfWeek: target.dayOfWeek,
        periodNo: target.periodNo,
      },
    })
    if (isRecord(res)) applyWorkspace(res)
    notice.value = `已在${dayLabels[target.dayOfWeek]}第${target.periodNo}节补排「${subjectName}」。`
  })
}

function removePlanCell(cell: TimetableCell, event: Event) {
  event.stopPropagation()
  if (!canWrite.value || !currentPlan.value || !cell.cellUid || cell.locked) return
  const planUid = currentPlan.value.planUid
  void run(async () => {
    const res = await schoolRequest(
      props.schoolUid,
      `timetable/plans/${encodeURIComponent(planUid)}/cells/${encodeURIComponent(cell.cellUid!)}`,
      { method: 'DELETE' },
    )
    if (isRecord(res)) applyWorkspace(res)
    notice.value = `已移除「${cell.subjectName}」。`
  })
}

function onDragStartSlot(day: number, period: number) {
  if (!canWrite.value) return
  selectSourceSlotForEval(day, period)
}

function onDropSlot(day: number, period: number) {
  if (!canWrite.value || !activeSourceSlot.value) return
  void executeSlotMoveOrSwap(day, period)
}

function toggleLock(cell: TimetableCell, event: Event) {
  event.stopPropagation()
  if (!canWrite.value || !currentPlan.value || !cell.cellUid) return
  const planUid = currentPlan.value.planUid
  void run(async () => {
    const res = await schoolRequest(
      props.schoolUid,
      `timetable/plans/${encodeURIComponent(planUid)}/cells/${encodeURIComponent(cell.cellUid!)}/lock`,
      {
        method: 'PUT',
        body: { locked: !cell.locked },
      },
    )
    if (isRecord(res)) applyWorkspace(res)
    notice.value = !cell.locked ? `已锁定「${cell.subjectName}」，重新排课时将保持原位。` : `已解锁「${cell.subjectName}」。`
  })
}

function publishCurrentPlan() {
  if (!currentPlan.value) return
  const planUid = currentPlan.value.planUid
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `timetable/plans/${encodeURIComponent(planUid)}/publish`, {
      method: 'POST',
    })
    if (isRecord(res)) applyWorkspace(res)
    notice.value = '已发布为本学期生效课表，并已同步全校教师任课记录与教师端个人课表！'
  })
}

async function removeCurrentPlan() {
  if (!currentPlan.value) return
  const plan = currentPlan.value
  const ok = await confirmAction({
    title: `删除排课方案「${plan.planName}」`,
    message: '删除后该方案的课表排布将移除，已同步到人事档案的任课记录不会丢失。',
    confirm: '确认删除',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, `timetable/plans/${encodeURIComponent(plan.planUid)}`, {
      method: 'DELETE',
    })
    if (isRecord(res)) applyWorkspace(res)
    notice.value = `已删除方案「${plan.planName}」。`
  })
}

function exportExcel(mode: 'class' | 'teacher' | 'master') {
  if (!currentPlan.value) return
  const planUid = currentPlan.value.planUid
  void run(async () => {
    const response = await fetch(
      `/api/schools/${encodeURIComponent(props.schoolUid)}/timetable/plans/${encodeURIComponent(planUid)}/export?mode=${mode}`,
      { credentials: 'same-origin', cache: 'no-store' },
    )
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('课表 Excel 导出失败')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    const label = mode === 'class' ? '班级课表' : mode === 'teacher' ? '教师课表' : '全校总课表'
    link.download = `${currentTermName.value || '当前学期'}-${label}.xlsx`
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = `${label} Excel 已开始下载。`
  })
}

function printCurrentView() {
  window.print()
}

onMounted(() => {
  void run(() => load())
})
</script>

<template>
  <section class="timetable-page" aria-label="智能排课">
    <ToastNotice v-model="notice" />
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

    <!-- 顶部栏：学期切换 + 智能排课模式总开关 + 步骤导航 -->
    <div class="top-bar no-print">
      <div class="term-row">
        <div class="term-pills" role="tablist" aria-label="教务学期">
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
            <small v-if="t.smartEnabled" class="mode-tag is-on">已启用智能排课</small>
          </button>
        </div>

        <div class="mode-switch-box">
          <span class="mode-status" :class="{ enabled: config.enabled }">
            {{ config.enabled ? '当前模式：智能排课托管（自动生成任课情况，免导入与教师填报）' : '当前模式：未启用智能排课（使用任课 Excel 导入或教师自助填报）' }}
          </span>
          <ElButton
            v-if="canWrite && !showWizard"
            size="small"
            :type="config.enabled ? 'warning' : 'primary'"
            plain
            :disabled="busy"
            @click="toggleSmartMode(!config.enabled)"
          >
            {{ config.enabled ? '停用本学期智能排课' : '启用本学期智能排课' }}
          </ElButton>
          <ElButton size="small" text @click="navigate({ name: 'school', schoolUid, page: 'specialties', sub: null })">
            专职教师设置 →
          </ElButton>
          <ElButton size="small" text @click="navigate({ name: 'school', schoolUid, page: 'records', sub: 'teaching' })">
            查看任课情况 →
          </ElButton>
        </div>
      </div>

      <!-- 4 步工作台页签（首次未启用的学期先走一次性向导） -->
      <div v-if="!showWizard" class="step-tabs" role="tablist">
        <button type="button" class="step-tab" :class="{ active: activeStep === 'setup' }" @click="activeStep = 'setup'">
          <b>1. 作息与任课总表</b>
          <small>{{ classList.length }} 个班 · {{ config.assignments.length }} 项任务</small>
        </button>
        <button type="button" class="step-tab" :class="{ active: activeStep === 'rules' }" @click="activeStep = 'rules'">
          <b>2. 排课规则设置</b>
          <small>禁排 / 偏好 / 教研组 / 合班</small>
        </button>
        <button type="button" class="step-tab" :class="{ active: activeStep === 'schedule' }" @click="activeStep = 'schedule'">
          <b>3. 一键排课与微调</b>
          <small>{{ currentPlan ? `偏好${currentPlan.bScore}分 · 质量${currentPlan.cScore}分` : 'CSP+遗传算法求解' }}</small>
        </button>
        <button type="button" class="step-tab" :class="{ active: activeStep === 'export' }" @click="activeStep = 'export'">
          <b>4. 课表总览与打印导出</b>
          <small>班级表 / 教师表 / 全校大总表</small>
        </button>
      </div>
    </div>

    <!-- ==================== 首次排课向导（每学期仅走一遍） ==================== -->
    <TimetableWizard
      v-if="showWizard"
      :school-uid="schoolUid"
      :term-uid="termUid"
      :term-name="currentTermName"
      :config="config"
      :teachers="teachers"
      :can-write="canWrite"
      :busy="busy"
      @save-draft="handleWizardSaveDraft"
      @pull-teaching="openPullDialog"
      @generate-first="handleWizardGenerateFirst"
    />

    <template v-else>
      <!-- 顶部冲突常驻提示条 -->
      <ConflictBar
        class="no-print"
        :conflicts="conflicts"
        :has-plan="Boolean(currentPlan)"
        :can-write="canWrite"
        :busy="busy"
        @focus-conflict="handleFocusConflict"
        @reschedule="handleRescheduleFromConflict"
        @manual-adjust="handleManualAdjustFromConflict"
      />

    <!-- ==================== 步骤 1：作息与教学任务 ==================== -->
    <div v-if="activeStep === 'setup'" class="step-body">
      <!-- 作息节次结构 -->
      <div class="ui-card" style="margin-bottom: 1rem">
        <div class="card-head">
          <h3>作息节次与周模式</h3>
          <div class="inline-controls">
            <label>
              每周天数：
              <select v-model.number="config.daysPerWeek" class="cell-input" :disabled="!canWrite">
                <option :value="5">5 天（周一至周五）</option>
                <option :value="6">6 天（周一至周六）</option>
                <option :value="7">7 天</option>
              </select>
            </label>
            <label>
              周模式：
              <select v-model="config.weekMode" class="cell-input" :disabled="!canWrite">
                <option value="SINGLE_WEEK">每周固定课表</option>
                <option value="DOUBLE_WEEK">单双周轮换课表</option>
                <option value="MIXED">单双周混合</option>
              </select>
            </label>
            <ElButton v-if="canWrite" size="small" plain @click="addPeriodRow">+ 加一节</ElButton>
            <ElButton v-if="canWrite" size="small" type="primary" :disabled="busy" @click="saveAllConfig()">
              保存全部设置
            </ElButton>
          </div>
        </div>
        <table class="compact-table">
          <thead>
            <tr>
              <th>节次</th>
              <th>名称</th>
              <th>所属时段</th>
              <th>参与排课</th>
              <th v-if="canWrite">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(p, idx) in config.periods" :key="idx">
              <td>第 {{ idx + 1 }} 节</td>
              <td><input v-model="p.label" class="cell-input" :disabled="!canWrite"></td>
              <td>
                <select v-model="p.segment" class="cell-input" :disabled="!canWrite">
                  <option value="MORNING_READ">早读</option>
                  <option value="MORNING">上午</option>
                  <option value="AFTERNOON">下午</option>
                  <option value="EVENING">晚自习</option>
                </select>
              </td>
              <td>
                <input v-model="p.schedulable" type="checkbox" :disabled="!canWrite">
              </td>
              <td v-if="canWrite">
                <ElButton size="small" type="danger" text @click="removePeriodRow(idx)">删除</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
        <p class="hint-text">
          每班每周可排课总节次：<b>{{ totalWeekSlotsPerClass }}</b> 节（{{ config.daysPerWeek }} 天 × 每天 {{ schedulablePeriods.length }} 节）。
        </p>
      </div>

      <!-- 班级 × 学科 任课分配总表 -->
      <div class="ui-card">
        <div class="card-head">
          <h3>任课分配总表（班级 × 学科）</h3>
          <div class="inline-controls">
            <ElButton v-if="canWrite" size="small" plain @click="openPullDialog">
              带入上学期 / 已有任课
            </ElButton>
            <ElButton v-if="canWrite" size="small" type="primary" :disabled="busy" @click="saveAllConfig()">
              保存并同步到任课情况
            </ElButton>
          </div>
        </div>

        <AssignmentMatrix
          v-model:assignments="config.assignments"
          :teachers="teachers"
          :config="config"
          :readonly="!canWrite"
          :show-self-check="true"
          @update:unresolved-count="matrixUnresolvedCount = $event"
        />
      </div>
    </div>

    <!-- ==================== 步骤 2：排课规则设置 ==================== -->
    <div v-if="activeStep === 'rules'" class="step-body">
      <div class="sub-nav-bar">
        <div class="sub-tabs">
          <button type="button" :class="{ active: ruleTab === 'subject' }" @click="ruleTab = 'subject'">① 学科时段偏好与连堂</button>
          <button type="button" :class="{ active: ruleTab === 'teacher' }" @click="ruleTab = 'teacher'">② 教师禁排、教研组与互斥</button>
          <button type="button" :class="{ active: ruleTab === 'fixed' }" @click="ruleTab = 'fixed'">③ 固定课、合班课与学科互斥</button>
          <button type="button" :class="{ active: ruleTab === 'room' }" @click="ruleTab = 'room'">④ 专用场地容量</button>
        </div>
        <ElButton v-if="canWrite" type="primary" size="small" :disabled="busy" @click="saveAllConfig('排课规则已保存！')">
          保存全部排课规则
        </ElButton>
      </div>

      <!-- 2.1 学科规则 -->
      <div v-if="ruleTab === 'subject'" class="ui-card">
        <div class="subject-pills">
          <button
            v-for="s in distinctSubjects"
            :key="s"
            type="button"
            class="class-pill"
            :class="{ active: activeRuleSubject === s }"
            @click="activeRuleSubject = s"
          >
            {{ s }}
          </button>
        </div>
        <div class="inline-controls" style="margin: 0.5rem 0">
          <label>
            「{{ activeRuleSubject }}」单日最多节数：
            <input v-model.number="currentSubjectRule.maxDailyClasses" type="number" min="1" max="6" class="cell-input" style="width: 4.5rem">
          </label>
          <label>
            最大连堂节数：
            <input v-model.number="currentSubjectRule.maxConsecutive" type="number" min="1" max="4" class="cell-input" style="width: 4.5rem">
          </label>
          <div class="inline-controls">
            <span>允许连堂星期（不勾选表示每天均可）：</span>
            <label v-for="d in daysList" :key="d" class="chk-label">
              <input
                type="checkbox"
                :checked="currentSubjectRule.consecutiveAllowedDays.includes(d)"
                :disabled="!canWrite"
                @change="toggleConsecutiveDay(d)"
              >
              {{ dayLabels[d] }}
            </label>
          </div>
        </div>
        <p class="hint-text">点击下方时间格可循环切换：常规 → 优选（绿）→ 尽量不排（黄）→ 禁排（红）→ 必排（蓝）</p>
        <table class="grid-table">
          <thead>
            <tr>
              <th>节次</th>
              <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in schedulablePeriods" :key="p.periodNo">
              <td class="period-col">{{ p.label }}</td>
              <td
                v-for="d in daysList"
                :key="d"
                class="rule-cell"
                :class="`rule-${getSubjectSlotRule(d, p.periodNo)}`"
                @click="cycleSubjectSlotRule(d, p.periodNo)"
              >
                {{ ruleText[getSubjectSlotRule(d, p.periodNo)] }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 2.2 教师个人禁排 + 教研组集体禁排 + 教师互斥/跟随组 -->
      <div v-if="ruleTab === 'teacher'" class="card-grid-2">
        <div class="ui-card">
          <h3>教师个人禁排与单日上限</h3>
          <div class="inline-controls">
            <label>
              选择教师：
              <select v-model="ruleTeacherUid" class="cell-input" style="width: 11rem">
                <option v-for="t in teachers" :key="t.personUid" :value="t.personUid">{{ t.name }}</option>
              </select>
            </label>
            <label v-if="effectiveRuleTeacherUid">
              单日最多课时：
              <input
                :value="config.teacherRules.maxDailyHours[effectiveRuleTeacherUid] ?? ''"
                type="number"
                min="1"
                max="16"
                placeholder="不限"
                class="cell-input"
                style="width: 5rem"
                @input="setTeacherMaxDaily(effectiveRuleTeacherUid, ($event.target as HTMLInputElement).value)"
              >
            </label>
          </div>
          <p class="hint-text">点击下方格子可将该时段设为该教师“个人禁排”</p>
          <table v-if="effectiveRuleTeacherUid" class="grid-table">
            <thead>
              <tr>
                <th>节次</th>
                <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in schedulablePeriods" :key="p.periodNo">
                <td class="period-col">{{ p.label }}</td>
                <td
                  v-for="d in daysList"
                  :key="d"
                  class="rule-cell"
                  :class="isTeacherSlotForbidden(effectiveRuleTeacherUid, d, p.periodNo) ? 'rule-FORBIDDEN' : 'rule-NORMAL'"
                  @click="toggleTeacherSlotForbidden(effectiveRuleTeacherUid, d, p.periodNo)"
                >
                  {{ isTeacherSlotForbidden(effectiveRuleTeacherUid, d, p.periodNo) ? '禁排' : '可排' }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="panel-stack" style="display: grid; gap: 1rem">
          <!-- 教研组集体禁排 -->
          <div class="ui-card">
            <h3>教研组 / 备课组集体禁排（如：周三下午教研活动）</h3>
            <div v-if="canWrite" class="panel-stack" style="display: grid; gap: 0.5rem">
              <div class="add-row-bar">
                <input v-model="newResearchGroup.groupName" class="cell-input" placeholder="如：数学教研组" style="width: 9rem">
                <select v-model.number="newResearchGroup.dayOfWeek" class="cell-input" style="width: 5.5rem">
                  <option v-for="d in daysList" :key="d" :value="d">{{ dayLabels[d] }}</option>
                </select>
                <span class="hint-text">禁排节次：</span>
                <label v-for="p in schedulablePeriods" :key="p.periodNo" class="chk-label">
                  <input v-model="newResearchGroup.selectedPeriods" type="checkbox" :value="p.periodNo">
                  第{{ p.periodNo }}节
                </label>
                <ElButton size="small" type="primary" plain @click="addResearchGroup">+ 添加教研禁排</ElButton>
              </div>
              <div class="class-pills">
                <span class="hint-text">勾选组内教师：</span>
                <label v-for="t in teachers" :key="t.personUid" class="chk-label">
                  <input v-model="newResearchGroup.personUids" type="checkbox" :value="t.personUid">
                  {{ t.name }}
                </label>
              </div>
            </div>
            <table class="compact-table">
              <thead>
                <tr>
                  <th>教研组名称</th>
                  <th>成员教师</th>
                  <th>禁排时段</th>
                  <th v-if="canWrite">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(rg, idx) in config.teacherRules.researchGroups" :key="rg.groupId">
                  <td>{{ rg.groupName }}</td>
                  <td>{{ rg.personUids.map(u => teacherNameMap.get(u) || u).join('、') }}</td>
                  <td>{{ rg.forbiddenSlots.map(s => `${dayLabels[Number(s.split('|')[0])]}第${s.split('|')[1]}节`).join('、') }}</td>
                  <td v-if="canWrite">
                    <ElButton size="small" type="danger" text @click="config.teacherRules.researchGroups.splice(idx, 1)">删除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 教师互斥组 / 师徒跟随组 -->
          <div class="ui-card">
            <h3>教师互斥组 / 师徒跟随组</h3>
            <div v-if="canWrite" class="panel-stack" style="display: grid; gap: 0.5rem">
              <div class="add-row-bar">
                <input v-model="newMutexGroup.groupName" class="cell-input" placeholder="分组名称" style="width: 8.5rem">
                <select v-model="newMutexGroup.relationType" class="cell-input" style="width: 11rem">
                  <option value="HARD">硬互斥（禁止同时上课）</option>
                  <option value="SOFT">软互斥（限制同时上课人数）</option>
                  <option value="FOLLOW">师徒跟随（徒弟紧跟师傅上课）</option>
                </select>
                <label v-if="newMutexGroup.relationType === 'SOFT'">
                  同时最多几人：
                  <input v-model.number="newMutexGroup.maxConcurrent" type="number" min="1" max="10" class="cell-input" style="width: 4rem">
                </label>
                <template v-if="newMutexGroup.relationType === 'FOLLOW'">
                  <select v-model="newMutexGroup.leaderUid" class="cell-input" style="width: 7.5rem">
                    <option value="">选择师傅</option>
                    <option v-for="t in teachers" :key="t.personUid" :value="t.personUid">{{ t.name }}</option>
                  </select>
                  <select v-model="newMutexGroup.followerUid" class="cell-input" style="width: 7.5rem">
                    <option value="">选择徒弟</option>
                    <option v-for="t in teachers" :key="t.personUid" :value="t.personUid">{{ t.name }}</option>
                  </select>
                  <label>
                    最大间隔节次：
                    <input v-model.number="newMutexGroup.followMaxGap" type="number" min="0" max="5" class="cell-input" style="width: 4rem">
                  </label>
                </template>
                <ElButton size="small" type="primary" plain @click="addTeacherMutexGroup">+ 添加分组</ElButton>
              </div>
              <div v-if="newMutexGroup.relationType !== 'FOLLOW'" class="class-pills">
                <span class="hint-text">勾选互斥教师：</span>
                <label v-for="t in teachers" :key="t.personUid" class="chk-label">
                  <input v-model="newMutexGroup.personUids" type="checkbox" :value="t.personUid">
                  {{ t.name }}
                </label>
              </div>
            </div>
            <table class="compact-table">
              <thead>
                <tr>
                  <th>分组名称</th>
                  <th>类型</th>
                  <th>涉及教师 / 规则</th>
                  <th v-if="canWrite">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(mg, idx) in config.teacherRules.mutexGroups" :key="mg.groupId">
                  <td>{{ mg.groupName }}</td>
                  <td>{{ mg.relationType === 'HARD' ? '硬互斥' : mg.relationType === 'SOFT' ? `软互斥(≤${mg.maxConcurrent ?? 1}人)` : '师徒跟随' }}</td>
                  <td>
                    <span v-if="mg.relationType === 'FOLLOW'">
                      师傅：{{ teacherNameMap.get(mg.leaderUid || '') || mg.leaderUid }} → 徒弟：{{ teacherNameMap.get(mg.followerUid || '') || mg.followerUid }}（间隔≤{{ mg.followMaxGap ?? 1 }}节）
                    </span>
                    <span v-else>{{ mg.personUids.map(u => teacherNameMap.get(u) || u).join('、') }}</span>
                  </td>
                  <td v-if="canWrite">
                    <ElButton size="small" type="danger" text @click="config.teacherRules.mutexGroups.splice(idx, 1)">删除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- 2.3 固定课、合班课与学科互斥组 -->
      <div v-if="ruleTab === 'fixed'" class="card-grid-2">
        <div class="ui-card">
          <h3>班级固定课 / 禁排封禁时段</h3>
          <div v-if="canWrite" class="add-row-bar">
            <select v-model="newFixed.gradeName" class="cell-input" style="width: 6.5rem">
              <option value="*">全部年级</option>
              <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
            </select>
            <select v-model.number="newFixed.dayOfWeek" class="cell-input" style="width: 5.5rem">
              <option v-for="d in daysList" :key="d" :value="d">{{ dayLabels[d] }}</option>
            </select>
            <select v-model.number="newFixed.periodNo" class="cell-input" style="width: 7rem">
              <option v-for="p in schedulablePeriods" :key="p.periodNo" :value="p.periodNo">{{ p.label }}</option>
            </select>
            <select v-model="newFixed.action" class="cell-input" style="width: 6.5rem">
              <option value="FORCED">固定排某科</option>
              <option value="BLOCKED">封禁不排课</option>
            </select>
            <input v-if="newFixed.action === 'FORCED'" v-model="newFixed.subjectName" class="cell-input" placeholder="如：班会" style="width: 6rem">
            <ElButton size="small" type="primary" plain @click="addFixedSlot">+ 添加</ElButton>
          </div>
          <table class="compact-table">
            <thead>
              <tr>
                <th>适用范围</th>
                <th>时段</th>
                <th>类型</th>
                <th v-if="canWrite">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(f, idx) in config.fixedSlots" :key="idx">
                <td>{{ f.gradeName === '*' ? '全校' : f.gradeName }}{{ f.className === '*' ? '各班' : f.className }}</td>
                <td>{{ dayLabels[f.dayOfWeek] }} · 第{{ f.periodNo }}节</td>
                <td>{{ f.action === 'BLOCKED' ? '封禁不排课' : `固定排：${f.subjectName}` }}</td>
                <td v-if="canWrite">
                  <ElButton size="small" type="danger" text @click="config.fixedSlots.splice(idx, 1)">删除</ElButton>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="panel-stack" style="display: grid; gap: 1rem">
          <div class="ui-card">
            <h3>合班课 / 同时上课组（强制对齐同一节次）</h3>
            <div v-if="canWrite" class="panel-stack" style="display: grid; gap: 0.5rem">
              <div class="add-row-bar">
                <input v-model="newSimGroup.groupName" class="cell-input" placeholder="组名（如：一年级体育合班）" style="width: 10rem">
                <input v-model="newSimGroup.subjectName" list="tt-subject-list" class="cell-input" placeholder="学科（如：体育）" style="width: 7rem">
                <ElButton size="small" type="primary" plain @click="addSimultaneousGroup">+ 建立合班组</ElButton>
              </div>
              <div class="class-pills">
                <label v-for="cls in classList" :key="cls.key" class="chk-label">
                  <input v-model="newSimGroup.selectedClassKeys" type="checkbox" :value="cls.key">
                  {{ cls.label }}
                </label>
              </div>
            </div>
            <table class="compact-table">
              <thead>
                <tr>
                  <th>组名称</th>
                  <th>学科</th>
                  <th>同时上课班级</th>
                  <th v-if="canWrite">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(g, idx) in config.groups.simultaneousGroups" :key="g.groupId">
                  <td>{{ g.groupName }}</td>
                  <td>{{ g.subjectName }}</td>
                  <td>{{ g.classes.map(c => `${c.gradeName}${c.className}`).join('、') }}</td>
                  <td v-if="canWrite">
                    <ElButton size="small" type="danger" text @click="config.groups.simultaneousGroups.splice(idx, 1)">删除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="ui-card">
            <h3>学科同天互斥组（如：理化尽量不排同一天）</h3>
            <div v-if="canWrite" class="panel-stack" style="display: grid; gap: 0.5rem">
              <div class="add-row-bar">
                <input v-model="newSubMutex.groupName" class="cell-input" placeholder="组名（如：理化不同天）" style="width: 9rem">
                <select v-model="newSubMutex.gradeName" class="cell-input" style="width: 6.5rem">
                  <option value="*">全部年级</option>
                  <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
                </select>
                <ElButton size="small" type="primary" plain @click="addSubjectMutexGroup">+ 添加互斥学科组</ElButton>
              </div>
              <div class="class-pills">
                <label v-for="s in distinctSubjects" :key="s" class="chk-label">
                  <input v-model="newSubMutex.subjects" type="checkbox" :value="s">
                  {{ s }}
                </label>
              </div>
            </div>
            <table class="compact-table">
              <thead>
                <tr>
                  <th>组名称</th>
                  <th>适用年级</th>
                  <th>同天互斥学科</th>
                  <th v-if="canWrite">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(smg, idx) in config.groups.subjectMutexGroups" :key="smg.groupId">
                  <td>{{ smg.groupName }}</td>
                  <td>{{ !smg.gradeName || smg.gradeName === '*' ? '全部年级' : smg.gradeName }}</td>
                  <td>{{ smg.subjects.join('、') }}</td>
                  <td v-if="canWrite">
                    <ElButton size="small" type="danger" text @click="config.groups.subjectMutexGroups.splice(idx, 1)">删除</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- 2.4 专用场地容量 -->
      <div v-if="ruleTab === 'room'" class="ui-card">
        <h3>专用教室 / 场地并发容量限制</h3>
        <div v-if="canWrite" class="add-row-bar">
          <input v-model="newRoomCap.roomType" class="cell-input" placeholder="场地名称（如：微机室）" style="width: 9rem">
          <input v-model="newRoomCap.subjectName" list="tt-subject-list" class="cell-input" placeholder="使用学科（如：信息技术）" style="width: 9rem">
          <label>
            同一节次最多容纳几个班同时上：
            <input v-model.number="newRoomCap.maxConcurrentClasses" type="number" min="1" max="20" class="cell-input" style="width: 4.5rem">
          </label>
          <ElButton size="small" type="primary" plain @click="addRoomCap">+ 添加场地限制</ElButton>
        </div>
        <table class="compact-table">
          <thead>
            <tr>
              <th>场地名称</th>
              <th>关联学科</th>
              <th>同一时段最大并发班级数</th>
              <th v-if="canWrite">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(rc, idx) in config.roomCaps" :key="idx">
              <td>{{ rc.roomType }}</td>
              <td>{{ rc.subjects.join('、') }}</td>
              <td>{{ rc.maxConcurrentClasses }} 个班</td>
              <td v-if="canWrite">
                <ElButton size="small" type="danger" text @click="config.roomCaps.splice(idx, 1)">删除</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <!-- ==================== 步骤 3：一键排课与红黄绿拖拽微调 ==================== -->
    <div v-if="activeStep === 'schedule'" class="step-body">
      <!-- 排课前规则自检诊断条 -->
      <div class="self-check-banner" :class="selfCheck.some(i => i.level === 'ERROR') ? 'has-error' : 'is-ok'">
        <div class="check-head">
          <strong>排课前规则自检：</strong>
          <span v-if="selfCheck.length === 0">✅ 全部班级课时与教师时段核对通过，无自相矛盾规则。</span>
          <span v-else>共发现 {{ selfCheck.filter(i => i.level === 'ERROR').length }} 项硬冲突、{{ selfCheck.filter(i => i.level === 'WARN').length }} 项提醒</span>
        </div>
        <ul v-if="selfCheck.length" class="issue-list">
          <li v-for="(iss, idx) in selfCheck" :key="idx" :class="iss.level === 'ERROR' ? 'iss-err' : 'iss-warn'">
            <b>[{{ iss.level === 'ERROR' ? '冲突' : '提醒' }} · {{ iss.target }}]</b> {{ iss.message }}
          </li>
        </ul>
      </div>

      <!-- 排课动作栏 -->
      <div class="schedule-toolbar">
        <div class="inline-controls">
          <ElButton
            v-if="canWrite"
            type="primary"
            :disabled="busy || config.assignments.length === 0"
            @click="triggerAutoSchedule"
          >
            {{ busy ? '正在后台计算最优课表...' : '⚡ 一键智能排课（CSP+遗传算法）' }}
          </ElButton>
          <label v-if="currentPlan" class="chk-label">
            <input v-model="keepLockedOnGenerate" type="checkbox">
            重排时保留已锁定的课程位置
          </label>
          <label v-if="currentPlan && canWrite" class="chk-label">
            调课冲突模式：
            <select v-model="conflictMode" class="cell-input">
              <option value="STRICT">严格阻断红格（推荐）</option>
              <option value="CONFIRM">弹窗确认后允许强制调课</option>
            </select>
          </label>
        </div>

        <div v-if="plans.length" class="inline-controls">
          <label>
            排课方案：
            <select :value="currentPlan?.planUid" class="cell-input" @change="switchPlan(($event.target as HTMLSelectElement).value)">
              <option v-for="p in plans" :key="p.planUid" :value="p.planUid">
                {{ p.planName }} {{ p.isPublished ? '（当前生效）' : '' }} [偏好{{ p.bScore }}/质量{{ p.cScore }}]
              </option>
            </select>
          </label>
          <ElButton
            v-if="canWrite && currentPlan && !currentPlan.isPublished"
            size="small"
            type="success"
            plain
            @click="publishCurrentPlan"
          >
            设为本学期生效课表
          </ElButton>
          <ElButton
            v-if="canWrite && currentPlan"
            size="small"
            type="danger"
            plain
            @click="removeCurrentPlan"
          >
            删除此方案
          </ElButton>
        </div>
      </div>

      <!-- 若降级排课有未完全满足的约束提醒，展示明细 -->
      <div v-if="currentPlan && currentPlan.violations.length > 0" class="self-check-banner has-error">
        <strong>当前方案剩余规则提醒（{{ currentPlan.violations.length }} 项，可在下方点击或拖拽微调）：</strong>
        <ul class="issue-list">
          <li v-for="(v, idx) in currentPlan.violations.slice(0, 15)" :key="idx" class="iss-warn">{{ v }}</li>
        </ul>
      </div>

      <!-- 班级微调课表网格 + 选中教师课表同屏联动 -->
      <div v-if="currentPlan && currentClassObj" :class="activeSelectedCell?.personUid ? 'card-grid-2' : ''">
        <div class="ui-card">
          <div class="class-pills" style="margin-bottom: 0.5rem">
            <button
              v-for="cls in classList"
              :key="cls.key"
              type="button"
              class="class-pill"
              :class="{ active: currentClassObj?.key === cls.key }"
              @click="selectedClassKey = cls.key; activeSourceSlot = null; slotEvaluations = []"
            >
              <b>{{ cls.label }}</b>
            </button>
          </div>

          <div class="adjust-legend">
            <span>💡 <b>微调方法</b>：点击或直接鼠标拖拽任意一节课，全表实时标出可换位置：</span>
            <span class="leg-item leg-green">🟢 绿色：0冲突安全互换（显示质量分变化）</span>
            <span class="leg-item leg-yellow">🟡 黄色：违反软偏好（可换）</span>
            <span class="leg-item leg-red">🔴 红色：教师撞课或硬禁排（悬浮看原因）</span>
          </div>

          <table class="grid-table timetable-grid">
            <thead>
              <tr>
                <th style="width: 7rem">节次</th>
                <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in schedulablePeriods" :key="p.periodNo">
                <td class="period-col">{{ p.label }}</td>
                <td
                  v-for="d in daysList"
                  :key="d"
                  class="tt-cell"
                  :class="{
                    'is-selected': activeSourceSlot?.dayOfWeek === d && activeSourceSlot?.periodNo === p.periodNo,
                    'has-conflict': cellHasConflict(d, p.periodNo),
                    'eval-GREEN': evalAtSlot(d, p.periodNo)?.color === 'GREEN',
                    'eval-YELLOW': evalAtSlot(d, p.periodNo)?.color === 'YELLOW',
                    'eval-RED': evalAtSlot(d, p.periodNo)?.color === 'RED',
                  }"
                  :draggable="canWrite && Boolean(cellAtClassSlot(d, p.periodNo)) && !cellAtClassSlot(d, p.periodNo)?.locked"
                  :title="evalAtSlot(d, p.periodNo)?.reasons.join('；') || ''"
                  @click="onClickClassSlot(d, p.periodNo)"
                  @dragstart="onDragStartSlot(d, p.periodNo)"
                  @dragover.prevent
                  @drop="onDropSlot(d, p.periodNo)"
                >
                  <template v-if="cellAtClassSlot(d, p.periodNo)">
                    <div class="tt-cell-main">
                      <strong>{{ cellAtClassSlot(d, p.periodNo)!.subjectName }}</strong>
                      <span class="cell-tools">
                        <button
                          v-if="canWrite"
                          type="button"
                          class="lock-btn"
                          :class="{ locked: cellAtClassSlot(d, p.periodNo)!.locked }"
                          :title="cellAtClassSlot(d, p.periodNo)!.locked ? '已锁定（点击解锁）' : '点击锁定该节次'"
                          @click="toggleLock(cellAtClassSlot(d, p.periodNo)!, $event)"
                        >
                          {{ cellAtClassSlot(d, p.periodNo)!.locked ? '🔒' : '🔓' }}
                        </button>
                        <button
                          v-if="canWrite && !cellAtClassSlot(d, p.periodNo)!.locked"
                          type="button"
                          class="remove-cell-btn"
                          title="移除此节课"
                          @click="removePlanCell(cellAtClassSlot(d, p.periodNo)!, $event)"
                        >
                          ×
                        </button>
                      </span>
                    </div>
                    <div class="tt-cell-sub">{{ cellAtClassSlot(d, p.periodNo)!.teacherName || '未指定教师' }}</div>
                  </template>
                  <div v-else class="tt-cell-empty">
                    {{ canWrite && missingSubjectsForCurrentClass.length > 0 ? '+ 补排' : '—' }}
                  </div>

                  <div v-if="evalAtSlot(d, p.periodNo) && !(activeSourceSlot?.dayOfWeek === d && activeSourceSlot?.periodNo === p.periodNo)" class="eval-hint">
                    <span v-if="evalAtSlot(d, p.periodNo)!.color === 'GREEN'">
                      可换 ({{ evalAtSlot(d, p.periodNo)!.scoreDelta >= 0 ? `+${evalAtSlot(d, p.periodNo)!.scoreDelta}` : evalAtSlot(d, p.periodNo)!.scoreDelta }})
                    </span>
                    <span v-else>{{ evalAtSlot(d, p.periodNo)!.reasons[0] }}</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="placeSlotTarget && missingSubjectsForCurrentClass.length > 0" class="place-picker-bar">
            <span>在 <b>{{ dayLabels[placeSlotTarget.dayOfWeek] }}第{{ placeSlotTarget.periodNo }}节</b> 补排哪门少排的课？</span>
            <ElButton
              v-for="sub in missingSubjectsForCurrentClass"
              :key="sub"
              size="small"
              type="primary"
              plain
              @click="placeMissingSubject(sub)"
            >
              + {{ sub }}
            </ElButton>
            <ElButton size="small" text @click="placeSlotTarget = null">取消</ElButton>
          </div>
        </div>

        <!-- 同屏联动：当前选中课程的任课教师个人全周课表对照 -->
        <div v-if="activeSelectedCell?.personUid" class="ui-card">
          <h3>
            👨‍🏫 {{ activeSelectedCell.teacherName }} 老师 · 全周排课对照
          </h3>
          <p class="hint-text">
            当前正准备调整 <b>{{ currentClassObj.label }} · {{ activeSelectedCell.subjectName }}</b>。下方为 {{ activeSelectedCell.teacherName }} 老师在全校各班的占用分布：
          </p>
          <table class="grid-table">
            <thead>
              <tr>
                <th>节次</th>
                <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="p in schedulablePeriods" :key="p.periodNo">
                <td class="period-col">{{ p.label }}</td>
                <td
                  v-for="d in daysList"
                  :key="d"
                  :class="{
                    'rule-FORBIDDEN': isTeacherSlotForbidden(activeSelectedCell.personUid!, d, p.periodNo),
                    'rule-PREFERRED': cellsAtTeacherSlot(d, p.periodNo, activeSelectedCell.personUid!).length === 0 && !isTeacherSlotForbidden(activeSelectedCell.personUid!, d, p.periodNo),
                  }"
                >
                  <div v-for="(tc, idx) in cellsAtTeacherSlot(d, p.periodNo, activeSelectedCell.personUid!)" :key="idx">
                    <b>{{ tc.gradeName }}{{ tc.className }}</b>
                    <div class="tt-cell-sub">{{ tc.subjectName }}</div>
                  </div>
                  <small v-if="cellsAtTeacherSlot(d, p.periodNo, activeSelectedCell.personUid!).length === 0">
                    {{ isTeacherSlotForbidden(activeSelectedCell.personUid!, d, p.periodNo) ? '个人禁排' : '空闲' }}
                  </small>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div v-else class="empty-box">
        尚未生成排课方案，请点击上方「⚡ 一键智能排课」按钮自动生成本学期课表。
      </div>
    </div>

    <!-- ==================== 步骤 4：课表总览、导出与打印 ==================== -->
    <div v-if="activeStep === 'export'" class="step-body">
      <div class="sub-nav-bar no-print">
        <div class="sub-tabs">
          <button type="button" :class="{ active: exportViewMode === 'class' }" @click="exportViewMode = 'class'">班级课表</button>
          <button type="button" :class="{ active: exportViewMode === 'teacher' }" @click="exportViewMode = 'teacher'">教师课表</button>
          <button type="button" :class="{ active: exportViewMode === 'master' }" @click="exportViewMode = 'master'">全校大总表</button>
        </div>
        <div v-if="currentPlan" class="inline-controls">
          <ElButton size="small" type="primary" plain @click="exportExcel('class')">导出班级课表 Excel</ElButton>
          <ElButton size="small" type="primary" plain @click="exportExcel('teacher')">导出教师课表 Excel</ElButton>
          <ElButton size="small" type="primary" plain @click="exportExcel('master')">导出全校总表 Excel</ElButton>
          <ElButton size="small" @click="printCurrentView">直接打印当前页</ElButton>
        </div>
      </div>

      <div v-if="!currentPlan" class="empty-box">
        当前学期尚未生成课表方案，请先在「3. 一键排课与微调」中生成课表。
      </div>

      <!-- 4.1 班级课表预览 -->
      <div v-else-if="exportViewMode === 'class' && currentClassObj" class="ui-card print-sheet">
        <div class="class-pills no-print" style="margin-bottom: 0.75rem">
          <button
            v-for="cls in classList"
            :key="cls.key"
            type="button"
            class="class-pill"
            :class="{ active: currentClassObj?.key === cls.key }"
            @click="selectedClassKey = cls.key"
          >
            {{ cls.label }}
          </button>
        </div>
        <h2 class="print-title">{{ currentTermName }} · {{ currentClassObj.label }} 课程表</h2>
        <p class="print-meta">班主任：{{ currentClassObj.headTeacher || '—' }} · 共 {{ currentClassObj.totalHours }} 节/周</p>
        <table class="grid-table">
          <thead>
            <tr>
              <th>节次</th>
              <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in schedulablePeriods" :key="p.periodNo">
              <td class="period-col">{{ p.label }}</td>
              <td v-for="d in daysList" :key="d" class="tt-cell">
                <template v-if="cellAtClassSlot(d, p.periodNo)">
                  <strong>{{ cellAtClassSlot(d, p.periodNo)!.subjectName }}</strong>
                  <div class="tt-cell-sub">{{ cellAtClassSlot(d, p.periodNo)!.teacherName }}</div>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 4.2 教师课表预览 -->
      <div v-else-if="exportViewMode === 'teacher'" class="ui-card print-sheet">
        <div class="class-pills no-print" style="margin-bottom: 0.75rem">
          <button
            v-for="t in teachers"
            :key="t.personUid"
            type="button"
            class="class-pill"
            :class="{ active: selectedTeacherUid === t.personUid }"
            @click="selectedTeacherUid = t.personUid"
          >
            {{ t.name }}
          </button>
        </div>
        <h2 class="print-title">
          {{ currentTermName }} · {{ teachers.find(t => t.personUid === selectedTeacherUid)?.name || '' }} 老师任课表
        </h2>
        <table class="grid-table">
          <thead>
            <tr>
              <th>节次</th>
              <th v-for="d in daysList" :key="d">{{ dayLabels[d] }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="p in schedulablePeriods" :key="p.periodNo">
              <td class="period-col">{{ p.label }}</td>
              <td v-for="d in daysList" :key="d" class="tt-cell">
                <div v-for="(c, idx) in cellsAtTeacherSlot(d, p.periodNo)" :key="idx">
                  <strong>{{ c.gradeName }}{{ c.className }}</strong>
                  <div class="tt-cell-sub">{{ c.subjectName }}</div>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 4.3 全校大总表预览 -->
      <div v-else-if="exportViewMode === 'master'" class="ui-card print-sheet master-scroll">
        <h2 class="print-title">{{ currentTermName }} · 全校总课程表</h2>
        <table class="grid-table master-table">
          <thead>
            <tr>
              <th rowspan="2">班级</th>
              <th v-for="d in daysList" :key="d" :colspan="schedulablePeriods.length">{{ dayLabels[d] }}</th>
            </tr>
            <tr>
              <template v-for="d in daysList" :key="d">
                <th v-for="p in schedulablePeriods" :key="`${d}-${p.periodNo}`">第{{ p.periodNo }}节</th>
              </template>
            </tr>
          </thead>
          <tbody>
            <tr v-for="cls in classList" :key="cls.key">
              <td class="period-col"><b>{{ cls.label }}</b></td>
              <template v-for="d in daysList" :key="d">
                <td v-for="p in schedulablePeriods" :key="`${d}-${p.periodNo}`" class="master-cell">
                  <template v-if="cells.find(c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === d && c.periodNo === p.periodNo)">
                    <b>{{ cells.find(c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === d && c.periodNo === p.periodNo)!.subjectName }}</b>
                    <small>{{ cells.find(c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === d && c.periodNo === p.periodNo)!.teacherName }}</small>
                  </template>
                </td>
              </template>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
    </template>

    <!-- 按年级批量建班设课时侧滑面板 -->
    <SidePanel v-if="batchBuilder.open" title="按年级批量生成班级与课程周课时" wide @close="batchBuilder.open = false">
      <div class="panel-stack">
        <div class="inline-controls">
          <label>
            选择年级：
            <select v-model="batchBuilder.gradeName" class="cell-input">
              <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
            </select>
          </label>
          <label>
            该年级班级数量（1班～N班）：
            <input v-model.number="batchBuilder.classCount" type="number" min="1" max="25" class="cell-input" style="width: 5rem">
          </label>
          <ElButton size="small" plain @click="batchBuilder.subjects.push({ subjectName: '', weeklyHours: 2 })">+ 添加学科</ElButton>
        </div>
        <table class="compact-table">
          <thead>
            <tr>
              <th>学科名称</th>
              <th>每班周课时（节）</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(s, idx) in batchBuilder.subjects" :key="idx">
              <td><input v-model="s.subjectName" list="tt-subject-list" class="cell-input"></td>
              <td><input v-model.number="s.weeklyHours" type="number" min="1" max="25" class="cell-input"></td>
              <td><ElButton size="small" type="danger" text @click="batchBuilder.subjects.splice(idx, 1)">删除</ElButton></td>
            </tr>
          </tbody>
        </table>
      </div>
      <template #footer>
        <ElButton type="primary" @click="applyBatchBuilder">确认批量生成</ElButton>
        <ElButton @click="batchBuilder.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- 带入上学期 / 已有任课弹窗 -->
    <div v-if="pullDialog.open" class="pull-backdrop" @click.self="pullDialog.open = false">
      <div class="pull-dialog">
        <div class="pull-head">
          <h4>带入上学期 / 已有任课情况</h4>
          <button type="button" class="pull-close" @click="pullDialog.open = false">×</button>
        </div>
        <div class="pull-body">
          <label class="pull-field">
            <span>选择来源学期</span>
            <select v-model="pullDialog.sourceTermUid" class="cell-input">
              <option v-for="t in terms" :key="t.termUid" :value="t.termUid">
                {{ t.termName }}{{ t.termUid === termUid ? '（本学期任课档案）' : '' }}
              </option>
            </select>
          </label>

          <label class="pull-check">
            <input v-model="pullDialog.promoteGrade" type="checkbox">
            <span>升一个年级（一年级→二年级…毕业年级自动跳过，适合秋季新学年）</span>
          </label>

          <label v-if="pullDialog.sourceTermUid !== termUid" class="pull-check">
            <input v-model="pullDialog.includeSchedule" type="checkbox">
            <span>同时带入该学期的作息节次（每周天数、节次安排）</span>
          </label>

          <div v-if="config.assignments.length > 0" class="pull-merge-box">
            <span>本学期已有 {{ config.assignments.length }} 项任课，带入方式：</span>
            <label class="pull-check">
              <input v-model="pullDialog.mergeMode" type="radio" value="fill_empty">
              <span>仅补充空白（保留本学期已填班级学科）</span>
            </label>
            <label class="pull-check">
              <input v-model="pullDialog.mergeMode" type="radio" value="replace">
              <span>覆盖本学期现有任课</span>
            </label>
          </div>

          <p class="pull-note">
            注：原任课教师如已退休或调离，系统会保留学科与周课时、把教师留空待重新指定。
          </p>
        </div>
        <div class="pull-footer">
          <ElButton size="small" @click="pullDialog.open = false">取消</ElButton>
          <ElButton size="small" type="primary" :loading="busy" @click="confirmPullTeaching">确认带入</ElButton>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.timetable-page { display: grid; gap: 1rem; }
.top-bar { display: grid; gap: 0.75rem; background: var(--ui-surface, #fff); padding: 0.85rem 1rem; border: 1px solid var(--ui-border, #e2e8f0); border-radius: 8px; }
.term-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; }
.term-pills, .class-pills, .subject-pills { display: flex; flex-wrap: wrap; gap: 0.45rem; }
.term-pill, .class-pill { display: inline-flex; align-items: center; gap: 0.4rem; padding: 0.35rem 0.75rem; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; cursor: pointer; font-size: 0.9rem; }
.term-pill.active, .class-pill.active { background: #1e40af; color: #fff; border-color: #1e40af; }
.class-pill.is-full { border-color: #16a34a; }
.class-pill.is-over { border-color: #dc2626; background: #fef2f2; color: #991b1b; }
.mode-tag { font-size: 0.75rem; padding: 0.1rem 0.35rem; border-radius: 4px; background: #dcfce7; color: #166534; }
.mode-switch-box { display: flex; align-items: center; flex-wrap: wrap; gap: 0.6rem; }
.mode-status { font-size: 0.85rem; padding: 0.25rem 0.6rem; border-radius: 6px; background: #f1f5f9; color: #475569; }
.mode-status.enabled { background: #dcfce7; color: #166534; font-weight: 600; }
.step-tabs { display: grid; grid-template-columns: repeat(4, 1fr); gap: 0.5rem; }
.step-tab { display: flex; flex-direction: column; align-items: flex-start; padding: 0.6rem 0.85rem; border: 1px solid #cbd5e1; border-radius: 6px; background: #f8fafc; cursor: pointer; text-align: left; }
.step-tab.active { background: #eff6ff; border-color: #2563eb; color: #1e3a8a; }
.tt-cell.has-conflict { box-shadow: inset 0 0 0 2px #dc2626; }
.cell-tools { display: inline-flex; align-items: center; gap: 2px; }
.remove-cell-btn { background: none; border: none; color: #94a3b8; font-size: 14px; line-height: 1; cursor: pointer; padding: 0 2px; }
.remove-cell-btn:hover { color: #dc2626; }
.place-picker-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 10px; padding: 8px 12px; border-radius: 8px; background: #eff6ff; border: 1px solid #bfdbfe; font-size: 13px; }
.pull-backdrop { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.4); display: flex; align-items: center; justify-content: center; z-index: 2000; }
.pull-dialog { width: min(460px, 92vw); background: #fff; border-radius: 12px; padding: 16px; box-shadow: 0 20px 45px rgba(15, 23, 42, 0.25); display: flex; flex-direction: column; gap: 12px; }
.pull-head { display: flex; align-items: center; justify-content: space-between; }
.pull-head h4 { margin: 0; font-size: 16px; color: #0f172a; }
.pull-close { background: none; border: none; font-size: 20px; color: #64748b; cursor: pointer; }
.pull-body { display: flex; flex-direction: column; gap: 10px; font-size: 13px; color: #334155; }
.pull-field { display: flex; flex-direction: column; gap: 4px; }
.pull-check { display: flex; align-items: flex-start; gap: 6px; cursor: pointer; }
.pull-merge-box { display: flex; flex-direction: column; gap: 6px; padding: 10px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0; }
.pull-note { margin: 0; font-size: 12px; color: #64748b; }
.pull-footer { display: flex; justify-content: flex-end; gap: 8px; padding-top: 8px; border-top: 1px solid #e2e8f0; }
.step-tab small { font-size: 0.78rem; color: #64748b; margin-top: 0.15rem; }
.card-grid-2 { display: grid; grid-template-columns: 1fr 1.45fr; gap: 1rem; align-items: start; }
.ui-card { background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 1rem; display: grid; gap: 0.75rem; }
.card-head, .sub-nav-bar, .schedule-toolbar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; }
.inline-controls, .add-row-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.compact-table, .grid-table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }
.compact-table th, .compact-table td, .grid-table th, .grid-table td { border: 1px solid #cbd5e1; padding: 0.45rem 0.6rem; text-align: center; }
.compact-table th, .grid-table th { background: #f8fafc; font-weight: 600; }
.cell-input { padding: 0.28rem 0.45rem; border: 1px solid #cbd5e1; border-radius: 4px; font-size: 0.88rem; }
.period-col { background: #f8fafc; font-weight: 600; width: 6.5rem; }
.rule-cell { cursor: pointer; user-select: none; font-weight: 600; }
.rule-NORMAL { background: #fff; color: #475569; }
.rule-PREFERRED { background: #dcfce7; color: #166534; }
.rule-AVOID { background: #fef9c3; color: #854d0e; }
.rule-FORBIDDEN { background: #fee2e2; color: #991b1b; }
.rule-GUARANTEED { background: #dbeafe; color: #1e40af; }
.sub-tabs { display: flex; gap: 0.4rem; flex-wrap: wrap; }
.sub-tabs button { padding: 0.4rem 0.8rem; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; cursor: pointer; }
.sub-tabs button.active { background: #1e40af; color: #fff; border-color: #1e40af; }
.self-check-banner { padding: 0.75rem 1rem; border-radius: 8px; border: 1px solid #86efac; background: #f0fdf4; }
.self-check-banner.has-error { border-color: #fca5a5; background: #fef2f2; }
.issue-list { margin: 0.5rem 0 0; padding-left: 1.2rem; font-size: 0.86rem; }
.iss-err { color: #b91c1c; }
.iss-warn { color: #92400e; }
.adjust-legend { display: flex; flex-wrap: wrap; gap: 0.8rem; font-size: 0.85rem; padding: 0.5rem 0.75rem; background: #f8fafc; border-radius: 6px; }
.tt-cell { cursor: pointer; min-width: 7.5rem; height: 3.6rem; vertical-align: middle; position: relative; transition: background 0.12s; }
.tt-cell.is-selected { outline: 3px solid #2563eb; background: #dbeafe; }
.tt-cell.eval-GREEN { background: #dcfce7; }
.tt-cell.eval-YELLOW { background: #fef9c3; }
.tt-cell.eval-RED { background: #fee2e2; cursor: not-allowed; }
.tt-cell-main { display: flex; justify-content: center; align-items: center; gap: 0.3rem; }
.tt-cell-sub { font-size: 0.78rem; color: #475569; }
.eval-hint { font-size: 0.72rem; margin-top: 0.15rem; color: #1e293b; }
.lock-btn { border: none; background: transparent; cursor: pointer; font-size: 0.8rem; opacity: 0.45; padding: 0; }
.lock-btn.locked, .tt-cell:hover .lock-btn { opacity: 1; }
.master-scroll { overflow-x: auto; }
.master-cell { font-size: 0.76rem; min-width: 3.6rem; }
.master-cell small { display: block; color: #64748b; }
.print-title { text-align: center; margin: 0.25rem 0; }
.print-meta { text-align: center; color: #475569; margin: 0 0 0.5rem; font-size: 0.9rem; }
.hint-text { font-size: 0.84rem; color: #64748b; margin: 0; }
.chk-label { display: inline-flex; align-items: center; gap: 0.25rem; font-size: 0.86rem; cursor: pointer; }
.empty-box { padding: 2rem; text-align: center; color: #64748b; background: #fff; border: 1px dashed #cbd5e1; border-radius: 8px; }
@media (max-width: 960px) {
  .card-grid-2, .step-tabs { grid-template-columns: 1fr; }
}
@media print {
  .no-print { display: none !important; }
  .ui-card { border: none; padding: 0; }
}
</style>
