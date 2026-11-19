export type WeekMode = 'SINGLE_WEEK' | 'DOUBLE_WEEK' | 'MIXED'
export type WeekType = 'SINGLE' | 'DOUBLE' | 'BOTH'
export type PeriodSegment = 'MORNING_READ' | 'MORNING' | 'AFTERNOON' | 'EVENING'
export type RuleLevel = 'GUARANTEED' | 'PREFERRED' | 'NORMAL' | 'AVOID' | 'FORBIDDEN'

export interface PeriodSlotConfig {
  periodNo: number
  label: string
  segment: PeriodSegment
  schedulable: boolean
}

export interface TeachingAssignmentItem {
  gradeName: string
  className: string
  subjectName: string
  personUid: string
  teacherName: string
  weeklyHours: number
  isHeadTeacher?: boolean
  singleDoubleMode?: WeekMode
  singleWeekHours?: number
  doubleWeekHours?: number
}

export interface SubjectRuleItem {
  gradeName: string // '*' means applies to all grades
  subjectName: string
  maxDailyClasses: number
  maxConsecutive: number
  consecutiveAllowedDays: number[] // empty = all days allowed
  // Key can be "${periodNo}" (all days) or "${dayOfWeek}|${periodNo}"
  periodRules: Record<string, RuleLevel>
}

export interface TeacherResearchGroup {
  groupId: string
  groupName: string
  subjectName?: string
  personUids: string[]
  // "day|period"
  forbiddenSlots: string[]
}

export interface TeacherMutexGroup {
  groupId: string
  groupName: string
  relationType: 'HARD' | 'SOFT' | 'FOLLOW'
  personUids: string[]
  maxConcurrent?: number
  leaderUid?: string
  followerUid?: string
  followMaxGap?: number
}

export interface TeacherRulesConfig {
  // personUid -> ["day|period", ...] (day=0 means every day)
  forbiddenSlots: Record<string, string[]>
  // personUid -> max daily lessons
  maxDailyHours: Record<string, number>
  researchGroups: TeacherResearchGroup[]
  mutexGroups: TeacherMutexGroup[]
}

export interface FixedSlotItem {
  gradeName: string // '*' = all grades
  className: string // '*' = all classes in grade
  dayOfWeek: number
  periodNo: number
  weekType?: WeekType
  action: 'BLOCKED' | 'FORCED'
  subjectName?: string
}

export interface SimultaneousGroupItem {
  groupId: string
  groupName: string
  subjectName: string
  classes: { gradeName: string; className: string }[]
}

export interface SubjectMutexGroupItem {
  groupId: string
  groupName: string
  gradeName?: string
  subjects: string[]
}

export interface TimetableGroupsConfig {
  simultaneousGroups: SimultaneousGroupItem[]
  subjectMutexGroups: SubjectMutexGroupItem[]
}

export interface RoomCapacityItem {
  roomType: string
  subjects: string[]
  maxConcurrentClasses: number
}

export interface TimetableConfig {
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
  groups: TimetableGroupsConfig
  roomCaps: RoomCapacityItem[]
  updatedAt: string
}

export interface TimetableCell {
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

export interface SelfCheckIssue {
  level: 'ERROR' | 'WARN'
  code: string
  target: string
  message: string
}

export type PlanConflictKind =
  | 'HOURS_MISSING'
  | 'HOURS_EXTRA'
  | 'PERIOD_REMOVED'
  | 'TEACHER_COLLISION'
  | 'SIMULTANEOUS_MISALIGNED'
  | 'RULE_HARD'
  | 'RULE_SOFT'

export interface PlanConflictItem {
  kind: PlanConflictKind
  level: 'ERROR' | 'WARN'
  message: string
  gradeName: string
  className: string
  subjectName?: string
  dayOfWeek?: number
  periodNo?: number
  cellUid?: string
}

export interface SolveTimetableInput {
  config: TimetableConfig
  lockedCells: TimetableCell[]
  timeLimitMs?: number
}

export interface SolveTimetableOutput {
  success: boolean
  relaxed: boolean
  message: string
  bScore: number
  cScore: number
  totalLessons: number
  assignedCount: number
  elapsedMs: number
  cells: TimetableCell[]
  violations: string[]
}

export interface CandidateSlotEvaluation {
  dayOfWeek: number
  periodNo: number
  color: 'GREEN' | 'YELLOW' | 'RED'
  reasons: string[]
  scoreDelta: number
  targetCell: TimetableCell | null
}

export function defaultPeriods(): PeriodSlotConfig[] {
  return [
    { periodNo: 1, label: '上午第1节', segment: 'MORNING', schedulable: true },
    { periodNo: 2, label: '上午第2节', segment: 'MORNING', schedulable: true },
    { periodNo: 3, label: '上午第3节', segment: 'MORNING', schedulable: true },
    { periodNo: 4, label: '上午第4节', segment: 'MORNING', schedulable: true },
    { periodNo: 5, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
    { periodNo: 6, label: '下午第2节', segment: 'AFTERNOON', schedulable: true },
    { periodNo: 7, label: '下午第3节', segment: 'AFTERNOON', schedulable: true },
  ]
}
