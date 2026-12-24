<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import DateField from './DateField.vue'
import SidePanel from './SidePanel.vue'
import ToastHost from './ToastHost.vue'
import ToastNotice from './ToastNotice.vue'
import {
  dateFields,
  definitions,
  ethnicGroups,
  fieldOptions,
  kindLabels,
  type RecordKind,
} from '../shared/profile-fields'
import { formatCardNoSpaced, validateIcbcCardNumber } from '../shared/icbc-payroll'

// Teacher self-service query & modification submission page: /hr/self?s=<slug>
// Teachers verify with Name + 18-digit ID number, view their atomic HR archive fields,
// and submit modifications/additions for HR confirmation.
type EditableKind = 'basic' | 'education' | 'title' | 'credential' | 'registration' | 'experience'

interface Rec {
  recordUid: string
  personUid: string
  kind: RecordKind
  revision: number
  status: string
  datePrecision: string
  validFrom: string | null
  validTo: string | null
  values: Record<string, unknown>
  basis: string
}

interface ChangeReq {
  requestUid: string
  kind: EditableKind
  targetRecordUid: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown>
  validFrom: string | null
  validTo: string | null
  status: 'pending' | 'approved' | 'rejected'
  submittedAt: string
  reviewedByName: string | null
  reviewedAt: string | null
  reviewNote: string | null
}

interface CustomField {
  kind: RecordKind
  name: string
  type: 'text' | 'number' | 'date' | 'select'
  options: string[]
}

interface PersonAssessment {
  assessmentUid: string
  year: number
  grade: string
  remark: string | null
  finalized: boolean
  updatedAt: string
}

interface AcademicTerm {
  termUid: string
  termName: string
  schoolYear: string
  startDate: string | null
  endDate: string | null
}

interface TeachingDraftRow {
  年级: string
  班级: string
  学科: string
  周课时: number
  是否班主任: '是' | '否'
}

const commonGrades = ['一年级', '二年级', '三年级', '四年级', '五年级', '六年级', '七年级', '八年级', '九年级', '高一', '高二', '高三', '小班', '中班', '大班']
const commonClasses = Array.from({ length: 16 }, (_, i) => `${i + 1}班`)
const commonSubjects = ['语文', '数学', '英语', '道法', '道德与法治', '科学', '音乐', '体育', '美术', '信息技术', '心理健康', '劳动', '历史', '地理', '生物', '物理', '化学', '综合实践', '幼儿保教']

const slug = new URLSearchParams(window.location.search).get('s') ?? ''
const schoolName = ref('')
const pageState = ref<'loading' | 'ready' | 'missing'>('loading')
const verified = ref(false)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const auth = reactive({ name: '', identity: '' })
interface MyTimetableView {
  termUid: string
  termName: string
  planUid: string
  planName: string
  daysPerWeek: number
  periods: { periodNo: number; label: string; segment: string; schedulable: boolean }[]
  cells: { gradeName: string; className: string; subjectName: string; dayOfWeek: number; periodNo: number }[]
}

interface MissingItem {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  reason?: string
  selfEditable: boolean
  pendingApproval?: boolean
}

const profile = reactive({
  personUid: '',
  name: '',
  identity: '',
  payrollOnly: false,
  records: [] as Rec[],
  requests: [] as ChangeReq[],
  assessments: [] as PersonAssessment[],
  activeTerm: null as AcademicTerm | null,
  terms: [] as AcademicTerm[],
  customFields: [] as CustomField[],
  smartTimetableEnabled: false,
  myTimetable: null as MyTimetableView | null,
  missingItems: [] as MissingItem[],
  completenessSummary: { applicableCount: 0, missingCount: 0, selfEditableMissingCount: 0 },
  publishedAdjustmentCount: 0,
  bankCard: null as { cardNo: string; source: string; updatedAt: string } | null,
})

const activeTab = ref<'basic' | 'payroll' | 'bankCard' | 'archiveImages' | 'teaching' | 'edu' | 'cert' | 'career' | 'requests'>('basic')

const bankCardInput = ref('')
const bankCardBusy = ref(false)
const bankCardError = ref('')
const bankCardWarning = ref('')
const bankCardLiveCheck = computed(() => {
  const raw = bankCardInput.value.trim()
  if (!raw) return null
  return validateIcbcCardNumber(raw)
})

async function submitSelfBankCard() {
  if (bankCardBusy.value) return
  const check = validateIcbcCardNumber(bankCardInput.value)
  bankCardError.value = ''
  bankCardWarning.value = ''
  if (!check.ok) {
    bankCardError.value = check.error ?? '工行卡号格式不正确'
    return
  }
  bankCardBusy.value = true
  try {
    const res = await fetch('/api/public/hr/bank-card', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        name: auth.name.trim(),
        identity: auth.identity,
        cardNo: check.cardNo,
      }),
    })
    const data = await res.json().catch(() => ({})) as {
      bankCard?: { cardNo: string; source: string; updatedAt: string }
      warning?: string
      changed?: boolean
      message?: string
    }
    if (!res.ok) {
      bankCardError.value = data.message || '保存工行卡号失败，请稍后再试'
      return
    }
    if (data.bankCard) profile.bankCard = data.bankCard
    bankCardInput.value = ''
    bankCardWarning.value = data.warning ?? ''
    notice.value = data.changed === false
      ? '您输入的卡号与当前已登记卡号一致，无需重复更新。'
      : '您的工行代发卡号已校验通过并立即生效！'
  } catch (err) {
    bankCardError.value = err instanceof Error ? err.message : '网络异常，请稍后重试'
  } finally {
    bankCardBusy.value = false
  }
}

interface SelfArchivePageItem {
  pageUid: string
  pageKind: 'collective' | 'personal'
  title: string
  docNumber: string
  effectiveDate: string | null
  pageNo: number
  summary: string
  createdAt: number
}
const archiveImagesEnabled = ref(false)
const archivePages = ref<SelfArchivePageItem[]>([])
const archiveLoading = ref(false)
const archiveError = ref('')
const archivePreview = reactive<{ open: boolean; title: string; subtitle: string; blobUrl: string; loading: boolean; error: string }>({
  open: false,
  title: '',
  subtitle: '',
  blobUrl: '',
  loading: false,
  error: '',
})

function closeArchivePreview() {
  if (archivePreview.blobUrl) {
    URL.revokeObjectURL(archivePreview.blobUrl)
    archivePreview.blobUrl = ''
  }
  archivePreview.open = false
  archivePreview.loading = false
  archivePreview.error = ''
}

onUnmounted(() => {
  closeArchivePreview()
})

async function loadSelfArchiveImages() {
  if (archiveLoading.value) return
  archiveLoading.value = true
  archiveError.value = ''
  try {
    const res = await fetch('/api/public/hr/archive-images', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: auth.name.trim(), identity: auth.identity }),
    })
    const data = await res.json().catch(() => null) as { enabled?: boolean; items?: SelfArchivePageItem[]; message?: string } | null
    if (!res.ok) throw new Error(data?.message || '暂时无法加载档案查验列表')
    archiveImagesEnabled.value = data?.enabled === true
    archivePages.value = Array.isArray(data?.items) ? data.items : []
  } catch (err) {
    archiveError.value = err instanceof Error ? err.message : '暂时无法加载档案查验列表'
  } finally {
    archiveLoading.value = false
  }
}

async function openSelfArchiveImage(item: SelfArchivePageItem) {
  closeArchivePreview()
  archivePreview.open = true
  archivePreview.title = item.title
  archivePreview.subtitle = [item.docNumber, item.effectiveDate, `第 ${item.pageNo} 页`].filter(Boolean).join(' · ')
  archivePreview.loading = true
  archivePreview.error = ''
  try {
    const res = await fetch(`/api/public/hr/archive-images/${encodeURIComponent(item.pageUid)}/image`, {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: auth.name.trim(), identity: auth.identity }),
    })
    if (!res.ok) {
      const data = await res.json().catch(() => null) as { message?: string } | null
      throw new Error(data?.message || '暂时无法生成本人档案查验图')
    }
    const blob = await res.blob()
    archivePreview.blobUrl = URL.createObjectURL(blob)
  } catch (err) {
    archivePreview.error = err instanceof Error ? err.message : '暂时无法生成本人档案查验图'
  } finally {
    archivePreview.loading = false
  }
}

interface SelfPayrollRow {
  name: string
  category: string
  batch: string
  department: string
  netPay: number
  values: Record<string, string | number | null>
}
interface SelfPayrollPeriod {
  period: string
  publishedAt: string | null
  rows: SelfPayrollRow[]
}
interface SelfAdjustmentItem {
  batchUid: string
  title: string
  effectivePeriod: string
  description: string
  publishedAt: string | null
  sheetName: string
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
  columns: string[]
  values: Record<string, string | number | null>
}
const payrollPeriods = ref<SelfPayrollPeriod[]>([])
const payrollAdjustments = ref<SelfAdjustmentItem[]>([])
const payrollLoading = ref(false)
const payrollLoaded = ref(false)
const payrollError = ref('')
const showZeroPayrollItems = ref(false)

async function loadSelfPayroll() {
  if (payrollLoading.value) return
  payrollLoading.value = true
  payrollError.value = ''
  try {
    const queryName = auth.name.trim()
    const res = await fetch('/api/public/hr/payroll', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: queryName, identity: auth.identity }),
    })
    const data = await res.json().catch(() => null) as {
      periods?: SelfPayrollPeriod[]
      adjustments?: SelfAdjustmentItem[]
      message?: string
    } | null
    if (!res.ok) throw new Error(data?.message || '暂时无法查询工资明细')
    payrollPeriods.value = Array.isArray(data?.periods) ? data.periods : []
    payrollAdjustments.value = Array.isArray(data?.adjustments) ? data.adjustments : []
    payrollLoaded.value = true
  } catch (err) {
    payrollError.value = err instanceof Error ? err.message : '暂时无法查询工资明细'
  } finally {
    payrollLoading.value = false
  }
}

function fmtSignedMoney(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(Number(val))) return '—'
  const n = Number(val)
  const formatted = Math.abs(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return n > 0 ? `+${formatted}` : n < 0 ? `-${formatted}` : '0.00'
}

function fmtPlainMoney(val: unknown): string {
  if (val == null || val === '') return '—'
  const n = Number(val)
  if (!Number.isFinite(n)) return String(val)
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

interface AdjustmentCompareRow {
  label: string
  before: number | null
  after: number | null
  delta: number | null
  months: number | null
}

function extractAdjustmentComparison(adj: SelfAdjustmentItem): {
  compareRows: AdjustmentCompareRow[]
  extraEntries: [string, string | number | null][]
} {
  const vals = adj.values ?? {}
  const used = new Set<string>()
  const take = (re: RegExp): string | undefined => {
    const found = adj.columns.find(c => !used.has(c) && re.test(c))
    if (found) used.add(found)
    return found
  }
  const compareRows: AdjustmentCompareRow[] = []
  const items: { label: string; beforeRe: RegExp; afterRe: RegExp; deltaRe: RegExp; monthsRe: RegExp }[] = [
    {
      label: '岗位工资',
      beforeRe: /^岗位工资.*变动前/,
      afterRe: /^岗位工资.*变动后/,
      deltaRe: /^岗位工资(?!.*变动[前后])(?!.*月数).*变动/,
      monthsRe: /^岗位(工资)?变动.*月数/,
    },
    {
      label: '薪级工资',
      beforeRe: /^薪级工资.*变动前/,
      afterRe: /^薪级工资.*变动后/,
      deltaRe: /^薪级工资(?!.*变动[前后])(?!.*月数).*变动/,
      monthsRe: /^薪级.*月数/,
    },
    {
      label: '岗位津贴',
      beforeRe: /^岗位津贴.*变动前/,
      afterRe: /^岗位津贴.*变动后/,
      deltaRe: /^岗位津贴(?!.*变动[前后])(?!.*月数).*变动/,
      monthsRe: /^岗位津贴.*月数/,
    },
  ]
  for (const spec of items) {
    const kBefore = take(spec.beforeRe)
    const kAfter = take(spec.afterRe)
    const kDelta = take(spec.deltaRe)
    const kMonths = take(spec.monthsRe)
    if (kBefore || kAfter || kDelta) {
      const before = kBefore && vals[kBefore] != null ? Number(vals[kBefore]) : null
      const after = kAfter && vals[kAfter] != null ? Number(vals[kAfter]) : null
      const delta = kDelta && vals[kDelta] != null
        ? Number(vals[kDelta])
        : (before !== null && after !== null ? Math.round((after - before) * 100) / 100 : null)
      compareRows.push({
        label: spec.label,
        before,
        after,
        delta,
        months: kMonths && vals[kMonths] != null ? Number(vals[kMonths]) : null,
      })
    }
  }
  const summarySkipped = /^(变动类别|调资类别|变动类型|备注|说明)$|当月.*增减|补发|补扣|总金额|变动总额|调资总金额|合计金额/
  const extraEntries = adj.columns
    .filter(c => !used.has(c) && !summarySkipped.test(c))
    .map(c => [c, vals[c]] as [string, string | number | null])
    .filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '')
  return { compareRows, extraEntries }
}

function visiblePayrollEntries(values: Record<string, string | number | null>) {
  return Object.entries(values).filter(([key, val]) => {
    if (key === '实发合计') return false
    if (showZeroPayrollItems.value) return val !== null && val !== ''
    if (typeof val === 'number') return val !== 0
    const text = String(val ?? '').trim()
    return text !== '' && text !== '0' && text !== '0.0' && text !== '0.00'
  })
}

const teachingDrafts = ref<TeachingDraftRow[]>([
  { 年级: '一年级', 班级: '1班', 学科: '语文', 周课时: 6, 是否班主任: '否' },
])
const quickMulti = reactive({
  open: false,
  年级: '一年级',
  学科: '音乐',
  周课时: 2,
  classes: [] as string[],
})

onMounted(async () => {
  if (!slug) { pageState.value = 'missing'; return }
  try {
    const res = await fetch('/api/public/hr/school?s=' + encodeURIComponent(slug), { cache: 'no-store', credentials: 'omit' })
    const data = res.ok ? await res.json() as { schoolName?: string } : null
    if (data?.schoolName) {
      schoolName.value = data.schoolName
      pageState.value = 'ready'
    } else {
      pageState.value = 'missing'
    }
  } catch {
    pageState.value = 'missing'
  }
})

async function queryProfile() {
  if (busy.value) return
  const name = auth.name.trim()
  const identity = auth.identity.trim().toUpperCase()
  if (!name) {
    error.value = '请输入您的姓名'
    return
  }
  if (!/^\d{17}[\dX]$/.test(identity)) {
    error.value = '请输入您的完整 18 位身份证号码'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const res = await fetch('/api/public/hr/query', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name, identity }),
    })
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    if (!res.ok) {
      error.value = String(data.message ?? '姓名与完整 18 位身份证号码不匹配，请核对后重试')
      return
    }
    auth.name = name
    auth.identity = identity
    profile.personUid = String(data.personUid ?? '')
    profile.name = String(data.name ?? '')
    profile.identity = String(data.identity ?? '')
    profile.payrollOnly = Boolean(data.payrollOnly)
    profile.records = Array.isArray(data.records) ? data.records as Rec[] : []
    profile.requests = Array.isArray(data.requests) ? data.requests as ChangeReq[] : []
    profile.assessments = Array.isArray(data.assessments) ? data.assessments as PersonAssessment[] : []
    profile.activeTerm = data.activeTerm && typeof data.activeTerm === 'object' ? data.activeTerm as AcademicTerm : null
    profile.terms = Array.isArray(data.terms) ? data.terms as AcademicTerm[] : []
    profile.customFields = Array.isArray(data.customFields) ? data.customFields as CustomField[] : []
    profile.smartTimetableEnabled = Boolean(data.smartTimetableEnabled)
    profile.myTimetable = data.myTimetable && typeof data.myTimetable === 'object' ? data.myTimetable as MyTimetableView : null
    profile.missingItems = Array.isArray(data.missingItems) ? data.missingItems as MissingItem[] : []
    if (data.completenessSummary && typeof data.completenessSummary === 'object') {
      const s = data.completenessSummary as Record<string, unknown>
      profile.completenessSummary = {
        applicableCount: Number(s.applicableCount ?? 0),
        missingCount: Number(s.missingCount ?? 0),
        selfEditableMissingCount: Number(s.selfEditableMissingCount ?? 0),
      }
    }
    profile.publishedAdjustmentCount = Number(data.publishedAdjustmentCount ?? 0)
    profile.bankCard = data.bankCard && typeof data.bankCard === 'object'
      ? data.bankCard as { cardNo: string; source: string; updatedAt: string }
      : null
    bankCardInput.value = ''
    bankCardError.value = ''
    bankCardWarning.value = ''
    payrollPeriods.value = []
    payrollAdjustments.value = []
    payrollLoaded.value = false
    payrollError.value = ''
    archiveImagesEnabled.value = false
    archivePages.value = []
    archiveError.value = ''
    closeArchivePreview()
    activeTab.value = profile.payrollOnly ? 'payroll' : 'basic'
    verified.value = true
    if (profile.payrollOnly) {
      void loadSelfPayroll()
    }
    void loadSelfArchiveImages()
  } catch {
    error.value = '网络异常，请稍后重试'
  } finally {
    busy.value = false
  }
}

function logoutQuery() {
  verified.value = false
  archiveImagesEnabled.value = false
  archivePages.value = []
  archiveError.value = ''
  closeArchivePreview()
  auth.name = ''
  auth.identity = ''
  profile.personUid = ''
  profile.name = ''
  profile.identity = ''
  profile.payrollOnly = false
  profile.records = []
  profile.requests = []
  profile.assessments = []
  profile.myTimetable = null
  profile.missingItems = []
  profile.publishedAdjustmentCount = 0
  payrollPeriods.value = []
  payrollAdjustments.value = []
  payrollLoaded.value = false
  payrollError.value = ''
  activeTab.value = 'basic'
  error.value = ''
  notice.value = ''
}

const liveOf = (kind: RecordKind) => profile.records.filter(r => r.kind === kind && r.status !== 'voided')
const currentOf = (kind: RecordKind) =>
  [...liveOf(kind)].sort((a, b) =>
    (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)
    || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0)
    || String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? ''))
    || b.revision - a.revision,
  )[0] ?? null
const basicRec = computed(() => currentOf('basic'))
const empRec = computed(() => currentOf('employment'))
const appRec = computed(() => currentOf('appointment'))
const eduRecs = computed(() => liveOf('education'))
const titleRecs = computed(() => liveOf('title'))
const credRecs = computed(() => liveOf('credential'))
const regRecs = computed(() => liveOf('registration'))
const expRecs = computed(() => liveOf('experience'))
const teachingRecs = computed(() => liveOf('teaching'))
const currentTermTeaching = computed(() => {
  const termUid = profile.activeTerm?.termUid
  return termUid ? teachingRecs.value.filter(r => r.values.学期编号 === termUid) : teachingRecs.value
})
const historicalTeaching = computed(() => {
  const termUid = profile.activeTerm?.termUid
  return termUid ? teachingRecs.value.filter(r => r.values.学期编号 !== termUid) : []
})
const termNameOf = (uid: unknown) => profile.terms.find(t => t.termUid === uid)?.termName || String(uid || '历史学期')
const currentTermTotalHours = computed(() =>
  currentTermTeaching.value.reduce((sum, r) => sum + (Number(r.values.周课时) || 0), 0),
)
const currentTermIsHead = computed(() =>
  currentTermTeaching.value.some(r => r.values.是否班主任 === '是'),
)
const draftTotalHours = computed(() =>
  teachingDrafts.value.reduce((sum, r) => sum + (Number(r.周课时) || 0), 0),
)
const draftIsHead = computed(() =>
  teachingDrafts.value.some(r => r.是否班主任 === '是'),
)
const pendingCount = computed(() => profile.requests.filter(r => r.status === 'pending').length)
const selfMissingEditable = computed(() => profile.missingItems.filter(item => item.selfEditable))
const selfMissingHrOnly = computed(() => profile.missingItems.filter(item => !item.selfEditable))

function openMissingItem(item: MissingItem) {
  if (!item.selfEditable) return
  if (item.kind === 'teaching') {
    activeTab.value = 'teaching'
    return
  }
  if (item.kind === 'basic') {
    activeTab.value = 'basic'
    openEdit('basic', basicRec.value ?? undefined)
  } else if (item.kind === 'education') {
    activeTab.value = 'edu'
    const ft = eduRecs.value.find(r => r.values.学习形式 === '全日制')
    openEdit('education', item.field === '专业' && ft ? ft : undefined)
  } else if (item.kind === 'title') {
    activeTab.value = 'edu'
    const existing = titleRecs.value[0]
    openEdit('title', item.field === '获得日期' && existing ? existing : undefined)
  } else if (item.kind === 'credential') {
    activeTab.value = 'cert'
    openEdit('credential', credRecs.value[0])
  } else if (item.kind === 'registration') {
    activeTab.value = 'cert'
    openEdit('registration', regRecs.value[0])
  } else if (item.kind === 'experience') {
    activeTab.value = 'career'
    openEdit('experience')
  }
}

function addTeachingRow() {
  const last = teachingDrafts.value.at(-1)
  teachingDrafts.value.push({
    年级: last?.年级 || '一年级',
    班级: '1班',
    学科: last?.学科 || '语文',
    周课时: last?.周课时 || 4,
    是否班主任: '否',
  })
}

function removeTeachingRow(index: number) {
  teachingDrafts.value.splice(index, 1)
}

function toggleQuickClass(cls: string) {
  const i = quickMulti.classes.indexOf(cls)
  if (i >= 0) quickMulti.classes.splice(i, 1)
  else quickMulti.classes.push(cls)
}

function applyQuickMultiClasses() {
  if (!quickMulti.classes.length) {
    error.value = '请至少勾选一个班级'
    return
  }
  error.value = ''
  // Remove untouched default placeholder row (一年级 1班 语文 6节) so quick-select never submits an unintended class
  if (
    teachingDrafts.value.length === 1
    && teachingDrafts.value[0]?.年级 === '一年级'
    && teachingDrafts.value[0]?.班级 === '1班'
    && teachingDrafts.value[0]?.学科 === '语文'
    && teachingDrafts.value[0]?.周课时 === 6
    && teachingDrafts.value[0]?.是否班主任 === '否'
  ) {
    teachingDrafts.value.splice(0, 1)
  }
  for (const cls of quickMulti.classes) {
    const exists = teachingDrafts.value.some(r => r.年级 === quickMulti.年级 && r.班级 === cls && r.学科 === quickMulti.学科)
    if (!exists) {
      teachingDrafts.value.push({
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

async function submitCurrentTermTeaching() {
  if (busy.value) return
  if (!teachingDrafts.value.length) {
    error.value = '请至少添加一条本学期任课记录'
    return
  }
  busy.value = true
  error.value = ''
  try {
    const res = await fetch('/api/public/hr/teaching', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        name: auth.name.trim(),
        identity: auth.identity.trim().toUpperCase(),
        termUid: profile.activeTerm?.termUid,
        items: teachingDrafts.value,
      }),
    })
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    if (!res.ok) {
      error.value = String(data.message ?? '提交任课信息未完成，请核对填写内容')
      return
    }
    notice.value = `本学期（${profile.activeTerm?.termName ?? ''}）共 ${teachingDrafts.value.length} 条任课记录已直接入库！`
    // Reload profile so currentTermTeaching switches to the locked saved state
    const qRes = await fetch('/api/public/hr/query', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: auth.name.trim(), identity: auth.identity.trim().toUpperCase() }),
    })
    if (qRes.ok) {
      const qData = await qRes.json() as Record<string, unknown>
      profile.records = Array.isArray(qData.records) ? qData.records as Rec[] : profile.records
      profile.missingItems = Array.isArray(qData.missingItems) ? qData.missingItems as MissingItem[] : profile.missingItems
    }
  } catch {
    error.value = '网络异常，请稍后重试'
  } finally {
    busy.value = false
  }
}

const lockedBasicFields = new Set(['姓名', '身份证号码', '财政单位编码', '单位名称', '证件类型', '核定工龄调整依据'])
const hiddenInternalFields = new Set(['核实状态', '依据', '依据编号'])

const editableFieldsOf = (kind: EditableKind) => {
  const base = definitions[kind].fields.filter(f => !hiddenInternalFields.has(f) && (kind !== 'basic' || !lockedBasicFields.has(f)))
  const custom = profile.customFields.filter(f => f.kind === kind).map(f => f.name)
  return [...base, ...custom]
}
const customOf = (kind: RecordKind, name: string) => profile.customFields.find(f => f.kind === kind && f.name === name)
const optionsOf = (kind: RecordKind, name: string): readonly string[] | undefined => {
  if (name === '民族') return ethnicGroups
  if (name === '性别') return ['男', '女']
  if (name === '政治面貌') return ['中共党员', '中共预备党员', '共青团员', '群众', '民革党员', '民盟盟员', '民建会员', '民进会员', '农工党党员', '致公党党员', '九三学社社员', '台盟盟员', '无党派人士']
  return fieldOptions[name] ?? (customOf(kind, name)?.type === 'select' ? customOf(kind, name)?.options : undefined)
}
const isDate = (kind: RecordKind, name: string) => dateFields.includes(name) || customOf(kind, name)?.type === 'date'

const editing = ref<{
  kind: EditableKind
  targetRecordUid: string | null
  title: string
} | null>(null)

const form = reactive({
  values: {} as Record<string, string>,
  validFrom: '',
  validTo: '',
})

function openEdit(kind: EditableKind, record?: Rec) {
  const values: Record<string, string> = {}
  for (const field of editableFieldsOf(kind)) {
    values[field] = record?.values[field] == null ? '' : String(record.values[field])
  }
  if (!record && kind === 'education') {
    values.学习形式 = '全日制'
    values.取得状态 = '已取得'
  }
  if (!record && kind === 'credential') {
    values.证书状态 = '有效'
  }
  if (!record && kind === 'registration' && credRecs.value[0]) {
    values.资格记录号 = credRecs.value[0].recordUid
    values.注册结论 = '合格'
  }
  form.values = values
  form.validFrom = record?.validFrom ?? ''
  form.validTo = record?.validTo ?? ''
  editing.value = {
    kind,
    targetRecordUid: record?.recordUid ?? null,
    title: (record ? '申请修改' : '申请新增') + kindLabels[kind],
  }
  error.value = ''
}

async function submitEdit() {
  if (!editing.value || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const res = await fetch('/api/public/hr/requests', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug,
        name: auth.name.trim(),
        identity: auth.identity.trim().toUpperCase(),
        kind: editing.value.kind,
        targetRecordUid: editing.value.targetRecordUid,
        values: form.values,
        validFrom: form.validFrom,
        validTo: form.validTo,
      }),
    })
    const data = await res.json().catch(() => ({})) as Record<string, unknown>
    if (!res.ok) {
      error.value = String(data.message ?? '提交失败，请检查填写内容')
      return
    }
    editing.value = null
    notice.value = '已提交修改申请，待学校人事确认采纳后正式生效。'
    // Reload profile & requests list
    const qRes = await fetch('/api/public/hr/query', {
      method: 'POST',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: auth.name.trim(), identity: auth.identity.trim().toUpperCase() }),
    })
    if (qRes.ok) {
      const qData = await qRes.json() as Record<string, unknown>
      profile.records = Array.isArray(qData.records) ? qData.records as Rec[] : profile.records
      profile.requests = Array.isArray(qData.requests) ? qData.requests as ChangeReq[] : profile.requests
      profile.missingItems = Array.isArray(qData.missingItems) ? qData.missingItems as MissingItem[] : profile.missingItems
    }
  } catch {
    error.value = '网络异常，请稍后重试'
  } finally {
    busy.value = false
  }
}

function diffEntries(req: ChangeReq): { field: string; before: string; after: string }[] {
  const ignore = new Set(['核实状态', '依据', '姓名', '身份证号码'])
  const before = req.before ?? {}
  const after = req.after ?? {}
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => !ignore.has(k))
  return keys
    .filter(k => req.before === null ? String(after[k] ?? '') !== '' : String(before[k] ?? '') !== String(after[k] ?? ''))
    .map(k => ({
      field: k === '资格记录号' ? '关联资格证' : k,
      before: String(before[k] ?? '—'),
      after: String(after[k] ?? '—'),
    }))
}

const credentialLabel = (uid: unknown) => {
  const c = credRecs.value.find(r => r.recordUid === uid)
  return c ? `${c.values.学段 ?? ''}${c.values.学科 ?? ''}（${c.values.证书号码 ?? ''}）` : String(uid || '—')
}

const statusText: Record<ChangeReq['status'], string> = {
  pending: '待人事确认',
  approved: '已确认采纳',
  rejected: '已驳回',
}
</script>

<template>
  <main class="self-page">
    <ToastHost />
    <ToastNotice v-model="notice" />

    <!-- Verify Screen -->
    <section v-if="!verified" class="self-auth-wrap">
      <div class="self-auth-card">
        <div class="self-school-badge">{{ schoolName || '学校人事档案' }}</div>
        <h1 class="self-auth-title">教师自助查询与填报</h1>
        <p class="self-auth-sub">请输入本人姓名和完整 18 位身份证号码，即可查询个人档案、工资明细、填报本学期任课或申请完善资料。</p>

        <p v-if="pageState === 'loading'" class="self-status">正在加载学校信息…</p>
        <p v-else-if="pageState === 'missing'" class="ui-error" role="alert">
          该校自助查询链接无效、已暂停或已被重置，请联系学校人事获取最新链接。
        </p>
        <form v-else class="self-auth-form" @submit.prevent="queryProfile">
          <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
          <label class="ui-field">
            <span>姓名</span>
            <ElInput v-model="auth.name" placeholder="请输入本人姓名" maxlength="30" />
          </label>
          <label class="ui-field">
            <span>完整 18 位身份证号码</span>
            <ElInput v-model="auth.identity" placeholder="请输入完整 18 位身份证号码（末位可填 X 或 x）" maxlength="18" />
          </label>
          <ElButton type="primary" native-type="submit" :loading="busy" style="width: 100%; margin-top: 0.5rem">
            核验并进入
          </ElButton>
        </form>
      </div>
    </section>

    <!-- Verified Profile Screen -->
    <section v-else class="self-profile-wrap">
      <header class="self-topbar">
        <div class="self-topbar-left">
          <div class="self-avatar">{{ profile.name.slice(0, 1) }}</div>
          <div>
            <div class="self-person-title">
              <strong>{{ profile.name }}</strong>
              <span class="self-school-tag">{{ schoolName }}</span>
              <span v-if="empRec?.values.人员状态" class="self-status-tag">{{ empRec.values.人员状态 }}</span>
            </div>
            <div class="self-person-sub">身份证号码：{{ profile.identity }}</div>
          </div>
        </div>
        <div class="self-topbar-right">
          <ElButton
            v-if="!profile.payrollOnly"
            size="small"
            :type="currentTermTeaching.length === 0 ? 'primary' : 'success'"
            @click="activeTab = 'teaching'"
          >
            {{ currentTermTeaching.length === 0 ? '填报本学期任课（直接入库）' : `本学期任课（已入库 ${currentTermTeaching.length} 条）` }}
          </ElButton>
          <ElButton v-if="!profile.payrollOnly" size="small" @click="activeTab = 'requests'">
            我的提交记录{{ pendingCount ? `（${pendingCount} 条待确认）` : '' }}
          </ElButton>
          <ElButton size="small" @click="logoutQuery">退出查询</ElButton>
        </div>
      </header>

      <div v-if="profile.missingItems.length" class="self-missing-card" role="region" aria-label="待完善档案提醒">
        <div class="self-missing-head">
          <strong>您当前有 {{ profile.missingItems.length }} 项档案信息尚未完善</strong>
          <span v-if="selfMissingEditable.length">点击下方标签可直接补充提交</span>
        </div>
        <div v-if="selfMissingEditable.length" class="self-missing-group">
          <span class="self-missing-label">可本人补充：</span>
          <button
            v-for="item in selfMissingEditable"
            :key="item.key"
            type="button"
            :class="['self-missing-chip', item.pendingApproval ? 'is-pending' : '']"
            @click="openMissingItem(item)"
          >
            {{ item.label }}<template v-if="item.reason">（{{ item.reason }}）</template>
            <em v-if="item.pendingApproval">待人事确认</em>
          </button>
        </div>
        <div v-if="selfMissingHrOnly.length" class="self-missing-group">
          <span class="self-missing-label">由学校人事核定：</span>
          <span v-for="item in selfMissingHrOnly" :key="item.key" class="self-missing-readonly">
            {{ item.label }}
          </span>
        </div>
      </div>
      <div v-else-if="profile.completenessSummary.applicableCount > 0" class="self-complete-banner">
        您当前的档案必查项已全部齐备，感谢配合！
      </div>

      <nav class="self-tabs">
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'basic' }" @click="activeTab = 'basic'">基本信息与编制聘任</button>
        <button type="button" :class="{ active: activeTab === 'payroll' }" @click="activeTab = 'payroll'; void loadSelfPayroll()">
          工资查询
          <span v-if="profile.publishedAdjustmentCount > 0" class="self-badge">有变动</span>
        </button>
        <button type="button" :class="{ active: activeTab === 'bankCard' }" @click="activeTab = 'bankCard'">
          我的工行卡号
          <span v-if="!profile.bankCard" class="self-badge">待登记</span>
          <span v-else class="self-badge is-ok">已登记</span>
        </button>
        <button v-if="archiveImagesEnabled" type="button" :class="{ active: activeTab === 'archiveImages' }" @click="activeTab = 'archiveImages'; void loadSelfArchiveImages()">
          档案查验
          <span v-if="archivePages.length > 0" class="self-badge is-ok">{{ archivePages.length }}</span>
        </button>
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'teaching' }" @click="activeTab = 'teaching'">
          {{ profile.smartTimetableEnabled ? '本学期任课与课表' : '本学期任课填报' }}
          <span v-if="profile.smartTimetableEnabled" class="self-badge is-ok">智能排课生成</span>
          <span v-else-if="currentTermTeaching.length === 0" class="self-badge">待填报</span>
          <span v-else class="self-badge is-ok">已入库</span>
        </button>
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'edu' }" @click="activeTab = 'edu'">学历与职称</button>
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'cert' }" @click="activeTab = 'cert'">教师资格与注册</button>
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'career' }" @click="activeTab = 'career'">工作履历</button>
        <button v-if="!profile.payrollOnly" type="button" :class="{ active: activeTab === 'requests' }" @click="activeTab = 'requests'">
          我的提交记录
          <span v-if="pendingCount" class="self-badge">{{ pendingCount }}</span>
        </button>
      </nav>

      <!-- Tab: Self-Service ICBC Bank Card -->
      <div v-if="activeTab === 'bankCard'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>我的工行代发卡号</h3>
              <span class="self-section-hint">用于学校工作量补助等工行批量代发；校验通过后立即生效，姓名由系统锁定不可修改</span>
            </div>
          </div>

          <div class="self-bank-summary">
            <div class="self-bank-row">
              <span class="self-bank-label">持卡人姓名（已锁定）</span>
              <strong>{{ profile.name }}</strong>
            </div>
            <div class="self-bank-row">
              <span class="self-bank-label">当前已登记工行卡号</span>
              <strong v-if="profile.bankCard" class="self-bank-cardno">{{ formatCardNoSpaced(profile.bankCard.cardNo) }}</strong>
              <span v-else class="self-bank-missing">暂未登记工行代发卡号，请在下方填写</span>
            </div>
            <div v-if="profile.bankCard" class="self-bank-row">
              <span class="self-bank-label">最近更新时间</span>
              <span class="ui-muted">{{ profile.bankCard.updatedAt.slice(0, 19).replace('T', ' ') }}</span>
            </div>
          </div>

          <form class="self-bank-form" @submit.prevent="submitSelfBankCard">
            <label for="self-icbc-card-input" class="self-bank-form-label">
              {{ profile.bankCard ? '更新为新的 19 位 62 开头工行实体储蓄卡号' : '填写本人 19 位 62 开头工行实体储蓄卡号' }}
            </label>
            <div class="self-bank-input-row">
              <ElInput
                id="self-icbc-card-input"
                v-model="bankCardInput"
                placeholder="请输入 62 开头的 19 位工行实体储蓄卡号（可带空格，系统自动去空格）"
                inputmode="numeric"
                maxlength="25"
                clearable
                :disabled="bankCardBusy"
              />
              <ElButton type="primary" native-type="submit" :loading="bankCardBusy" :disabled="!bankCardInput.trim()">
                {{ profile.bankCard ? '校验并立即更新' : '校验并立即登记' }}
              </ElButton>
            </div>
            <p v-if="bankCardLiveCheck && !bankCardLiveCheck.ok" class="ui-error" style="margin:0.4rem 0 0;">
              {{ bankCardLiveCheck.error }}
            </p>
            <p v-else-if="bankCardLiveCheck && bankCardLiveCheck.warning" class="self-bank-warn">
              提示：{{ bankCardLiveCheck.warning }}
            </p>
            <p v-else-if="bankCardLiveCheck && bankCardLiveCheck.ok" class="self-bank-ok">
              校验通过：{{ formatCardNoSpaced(bankCardLiveCheck.cardNo) }}（19 位工行借记卡，点击右侧按钮保存生效）
            </p>
            <p v-if="bankCardError" class="ui-error" role="alert" style="margin:0.4rem 0 0;">{{ bankCardError }}</p>
            <p v-if="bankCardWarning" class="self-bank-warn">{{ bankCardWarning }}</p>
          </form>
        </div>
      </div>

      <!-- Tab: Self-Service Payroll Slips & Salary Adjustments -->
      <div v-if="activeTab === 'archiveImages'" class="self-tab-body">
        <p v-if="archiveError" class="ui-error" role="alert">{{ archiveError }}</p>
        <p v-else-if="archiveLoading" class="ui-muted">正在加载本人可查验档案页…</p>
        <div v-else class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>个人档案查验图</h3>
              <span class="self-section-hint">集体审批表仅展示表头、本人已确认行及页眉公章，其他人员信息已在服务端涂白隐藏，并带有个人核对水印</span>
            </div>
          </div>
          <p v-if="!archivePages.length" class="ui-muted">暂无已复核且可自助查看的档案查验页。</p>
          <div v-else class="self-archive-list">
            <article v-for="item in archivePages" :key="item.pageUid" class="self-archive-item">
              <div class="self-archive-meta">
                <strong>{{ item.title }}</strong>
                <div class="self-adj-meta">
                  <span class="self-readonly-pill is-saved">{{ item.pageKind === 'collective' ? '集体审批表' : '个人档案页' }}</span>
                  <span v-if="item.docNumber" class="self-readonly-pill">{{ item.docNumber }}</span>
                  <span v-if="item.effectiveDate" class="self-readonly-pill is-open">{{ item.effectiveDate }}</span>
                  <span class="ui-muted">第 {{ item.pageNo }} 页</span>
                </div>
                <p v-if="item.summary" class="ui-muted" style="margin:0.25rem 0 0;">{{ item.summary }}</p>
              </div>
              <ElButton type="primary" size="small" @click="openSelfArchiveImage(item)">查看本人查验图</ElButton>
            </article>
          </div>
        </div>
        <div v-if="archivePreview.open" class="self-archive-modal" role="dialog" aria-modal="true" aria-label="本人档案查验图">
          <div class="self-archive-dialog">
            <div class="self-archive-dialog-head">
              <div>
                <strong>{{ archivePreview.title }}</strong>
                <span v-if="archivePreview.subtitle" class="ui-muted" style="margin-left:0.5rem;">{{ archivePreview.subtitle }}</span>
              </div>
              <ElButton size="small" @click="closeArchivePreview">关闭</ElButton>
            </div>
            <p class="self-archive-tip">仅供个人核对：其他人员明细已在服务端像素级隐藏，请勿外传。</p>
            <p v-if="archivePreview.loading" class="ui-muted" style="padding:1.5rem 0;text-align:center;">正在服务端实时生成脱敏查验图…</p>
            <p v-else-if="archivePreview.error" class="ui-error" role="alert">{{ archivePreview.error }}</p>
            <div v-else-if="archivePreview.blobUrl" class="self-archive-img-wrap">
              <img :src="archivePreview.blobUrl" :alt="archivePreview.title" class="self-archive-img" />
            </div>
          </div>
        </div>
      </div>

      <div v-if="activeTab === 'payroll'" class="self-tab-body">
        <p v-if="payrollError" class="ui-error" role="alert">{{ payrollError }}</p>
        <p v-else-if="payrollLoading" class="ui-muted">正在加载工资与变动明细…</p>
        <template v-else>
          <!-- Salary Adjustments Section -->
          <div v-if="payrollAdjustments.length" class="self-section-card">
            <div class="self-section-head">
              <div>
                <h3>工资变动明细</h3>
                <span class="self-section-hint">由学校财务核定发布，展示个人调资前后标准与补发/补扣明细</span>
              </div>
            </div>
            <div style="display:grid;gap:1rem;">
              <article
                v-for="(adj, aIdx) in payrollAdjustments"
                :key="adj.batchUid + '-' + adj.sheetName + '-' + aIdx"
                class="self-adj-card"
              >
                <div class="self-adj-head">
                  <div>
                    <strong class="self-adj-title">{{ adj.title }}</strong>
                    <div class="self-adj-meta">
                      <span v-if="adj.effectivePeriod" class="self-readonly-pill is-open">{{ adj.effectivePeriod }}</span>
                      <span v-if="adj.changeCategory" class="self-readonly-pill is-saved">{{ adj.changeCategory }}</span>
                    </div>
                  </div>
                </div>

                <div class="self-adj-kpis">
                  <div v-if="adj.monthlyDelta !== null" class="self-adj-kpi">
                    <span>当月月增减额</span>
                    <strong :class="adj.monthlyDelta > 0 ? 'is-pos' : adj.monthlyDelta < 0 ? 'is-neg' : ''">
                      {{ fmtSignedMoney(adj.monthlyDelta) }} 元/月
                    </strong>
                  </div>
                  <div v-if="adj.retroactiveAmount !== null" class="self-adj-kpi">
                    <span>以前月份补发/补扣额</span>
                    <strong :class="adj.retroactiveAmount > 0 ? 'is-pos' : adj.retroactiveAmount < 0 ? 'is-neg' : ''">
                      {{ fmtSignedMoney(adj.retroactiveAmount) }} 元
                    </strong>
                  </div>
                  <div v-if="adj.totalAmount !== null" class="self-adj-kpi is-total">
                    <span>本次变动总金额</span>
                    <strong :class="adj.totalAmount > 0 ? 'is-pos' : adj.totalAmount < 0 ? 'is-neg' : ''">
                      {{ fmtSignedMoney(adj.totalAmount) }} 元
                    </strong>
                  </div>
                </div>

                <div v-if="extractAdjustmentComparison(adj).compareRows.length" class="self-adj-table-wrap">
                  <table class="self-adj-table">
                    <thead>
                      <tr>
                        <th>项目</th>
                        <th class="num">变动前</th>
                        <th class="num">变动后</th>
                        <th class="num">月变动</th>
                        <th class="num">变动月数</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="item in extractAdjustmentComparison(adj).compareRows" :key="item.label">
                        <td><strong>{{ item.label }}</strong></td>
                        <td class="num">{{ fmtPlainMoney(item.before) }}</td>
                        <td class="num">{{ fmtPlainMoney(item.after) }}</td>
                        <td :class="['num', (item.delta ?? 0) > 0 ? 'is-pos' : (item.delta ?? 0) < 0 ? 'is-neg' : 'ui-muted']">
                          {{ fmtSignedMoney(item.delta) }}
                        </td>
                        <td class="num">{{ item.months != null ? `${item.months} 个月` : '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                <div v-if="extractAdjustmentComparison(adj).extraEntries.length" class="self-adj-extras">
                  <div v-for="[k, v] in extractAdjustmentComparison(adj).extraEntries" :key="k" class="self-adj-extra-item">
                    <span>{{ k }}</span>
                    <strong>{{ typeof v === 'number' ? fmtPlainMoney(v) : v }}</strong>
                  </div>
                </div>

                <p v-if="adj.remark" class="self-adj-remark">
                  <strong>备注：</strong>{{ adj.remark }}
                </p>
              </article>
            </div>
          </div>

          <!-- Monthly Payroll Slips Section -->
          <div class="self-section-card">
            <div class="self-section-head">
              <div>
                <h3>月度工资明细</h3>
                <span class="self-section-hint">仅显示学校财务已发布的月份；默认折叠金额为 0 的项目</span>
              </div>
              <label style="display:inline-flex;align-items:center;gap:0.35rem;font-size:0.86rem;cursor:pointer;">
                <input v-model="showZeroPayrollItems" type="checkbox">
                <span>显示全部项目（含 0 元项）</span>
              </label>
            </div>
            <p v-if="payrollLoaded && !payrollPeriods.length && !payrollAdjustments.length" class="ui-muted">
              暂无已发布的个人工资或变动记录，请联系学校财务确认是否已发布。
            </p>
            <p v-else-if="payrollLoaded && !payrollPeriods.length" class="ui-muted">
              暂无已发布的月度工资条（上方已显示本校发布的工资变动明细）。
            </p>
            <div v-else style="display:grid;gap:0.9rem;">
              <div v-for="period in payrollPeriods" :key="period.period" style="border:1px solid #e5e7eb;border-radius:8px;padding:0.85rem;background:#fff;">
                <div v-for="(row, rIdx) in period.rows" :key="rIdx" :style="rIdx > 0 ? 'margin-top:0.85rem;padding-top:0.85rem;border-top:1px dashed #e5e7eb;' : ''">
                  <div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:0.5rem;margin-bottom:0.6rem;">
                    <strong>{{ period.period }} · {{ row.category }}{{ row.batch ? '（' + row.batch + '）' : '' }}</strong>
                    <span style="font-size:1.05rem;font-weight:700;color:#1d4ed8;">实发合计：{{ Number(row.netPay ?? 0).toFixed(2) }} 元</span>
                  </div>
                  <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:0.45rem 0.75rem;font-size:0.88rem;">
                    <div v-for="[k, v] in visiblePayrollEntries(row.values)" :key="k" style="display:flex;justify-content:space-between;gap:0.5rem;padding:0.25rem 0.4rem;background:#f8fafc;border-radius:4px;">
                      <span style="color:#475569;">{{ k }}</span>
                      <strong>{{ typeof v === 'number' ? v.toFixed(2) : v }}</strong>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </template>
      </div>

      <!-- Tab 1: Basic Info + Read-Only Employment & Appointment -->
      <div v-else-if="activeTab === 'basic'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>个人基本资料</h3>
              <span class="self-section-hint">姓名与身份证号码已锁定；其余个人资料可申请修改</span>
            </div>
            <ElButton type="primary" size="small" @click="openEdit('basic', basicRec ?? undefined)">
              申请修改基本资料
            </ElButton>
          </div>
          <div class="self-kv-grid">
            <div class="self-kv-item">
              <span class="self-kv-k">姓名（只读）</span>
              <span class="self-kv-v">{{ profile.name }}</span>
            </div>
            <div class="self-kv-item">
              <span class="self-kv-k">身份证号码（只读）</span>
              <span class="self-kv-v">{{ profile.identity }}</span>
            </div>
            <div v-for="field in editableFieldsOf('basic')" :key="field" class="self-kv-item">
              <span class="self-kv-k">{{ field }}</span>
              <span class="self-kv-v">{{ basicRec?.values[field] ?? '—' }}</span>
            </div>
          </div>
        </div>

        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>编制与在岗 <span class="self-readonly-pill">由学校人事核定 · 只读</span></h3>
              <span class="self-section-hint">如有异议请直接向学校人事反映</span>
            </div>
          </div>
          <div v-if="empRec" class="self-kv-grid">
            <div v-for="f in ['人员性质', '编制类别', '是否在编', '编制单位', '实际工作单位', '人员状态', '是否在岗', '岗位类别', '在岗开始日期']" :key="f" class="self-kv-item">
              <span class="self-kv-k">{{ f }}</span>
              <span class="self-kv-v">{{ f === '在岗开始日期' ? (empRec.validFrom || '—') : (empRec.values[f] ?? '—') }}</span>
            </div>
          </div>
          <p v-else class="self-empty">学校人事尚未录入编制与在岗记录。</p>
        </div>

        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>岗位聘任 <span class="self-readonly-pill">由学校人事/工资册核定 · 只读</span></h3>
              <span class="self-section-hint">岗位等级、聘用时间、薪级由学校人事核定</span>
            </div>
          </div>
          <div v-if="appRec" class="self-kv-grid">
            <div v-for="f in ['职务类别', '岗位职务', '岗位等级', '岗位等级聘用时间', '薪级', '是否兼任']" :key="f" class="self-kv-item">
              <span class="self-kv-k">{{ f }}</span>
              <span class="self-kv-v">{{ appRec.values[f] ?? '—' }}</span>
            </div>
          </div>
          <p v-else class="self-empty">学校人事尚未录入岗位聘任记录。</p>
        </div>

        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>历年年度考核结果 <span class="self-readonly-pill">由学校年度考核核定 · 只读</span></h3>
              <span class="self-section-hint">展示您在库中已保存的各年度考核等次</span>
            </div>
          </div>
          <div v-if="profile.assessments.length" class="self-kv-grid">
            <div v-for="a in profile.assessments" :key="a.year" class="self-kv-item">
              <span class="self-kv-k">{{ a.year }} 年度（{{ a.finalized ? '已定稿' : '未定稿' }}）</span>
              <span class="self-kv-v">{{ a.grade }}<template v-if="a.remark"> · {{ a.remark }}</template></span>
            </div>
          </div>
          <p v-else class="self-empty">暂无已保存的历年年度考核记录。</p>
        </div>
      </div>

      <!-- Tab: Current Term Teaching Self-Service Collection (Direct Save to DB) -->
      <div v-else-if="activeTab === 'teaching'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>
                本学期任课情况（{{ profile.activeTerm?.termName || '当前学期' }}）
                <span v-if="profile.smartTimetableEnabled" class="self-readonly-pill is-saved">智能排课统一生成 · 免自助填报</span>
                <span v-else-if="currentTermTeaching.length > 0" class="self-readonly-pill is-saved">已自动入库 · 只读核对</span>
                <span v-else class="self-readonly-pill is-open">教师自助填报 · 提交后直接入库</span>
              </h3>
              <span class="self-section-hint">
                {{ profile.smartTimetableEnabled
                  ? '本校本学期已使用「智能排课」，您的任课班级、学科与周课时由学校排课系统自动生成，无需手工填报。'
                  : currentTermTeaching.length > 0
                    ? '您本学期的任课记录已正式入库。如自行核对后发现有误，请联系学校人事在后台修改。'
                    : '一位教师可添加多条任课记录（教几个班就填几条），核对无误后点击下方“确认提交本学期任课（直接入库）”。'
                }}
              </span>
            </div>
          </div>

          <p v-if="error && !editing" class="ui-error" role="alert">{{ error }}</p>

          <!-- Already Saved View or Smart Timetable Managed View (Read-Only) -->
          <template v-if="currentTermTeaching.length > 0 || profile.smartTimetableEnabled">
            <div v-if="currentTermTeaching.length > 0" class="self-teaching-summary">
              <span>本学期共 <b>{{ currentTermTeaching.length }}</b> 条任课记录</span>
              <span>合计周课时 <b>{{ currentTermTotalHours }}</b> 节</span>
              <span>是否任班主任：<b>{{ currentTermIsHead ? '是' : '否' }}</b></span>
            </div>
            <table v-if="currentTermTeaching.length > 0" class="self-table">
              <thead>
                <tr>
                  <th>序号</th>
                  <th>年级</th>
                  <th>班级</th>
                  <th>学科</th>
                  <th>周课时（节）</th>
                  <th>是否该班班主任</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(rec, idx) in currentTermTeaching" :key="rec.recordUid">
                  <td>{{ idx + 1 }}</td>
                  <td>{{ rec.values.年级 || '—' }}</td>
                  <td>{{ rec.values.班级 || '—' }}</td>
                  <td>{{ rec.values.学科 || '—' }}</td>
                  <td>{{ rec.values.周课时 ?? '—' }}</td>
                  <td>{{ rec.values.是否班主任 || '否' }}</td>
                </tr>
              </tbody>
            </table>
            <p v-else class="self-empty">学校正在使用智能排课安排本学期课程，排定后将在此自动显示您的任课明细。</p>

            <!-- Personal Weekly Timetable if Published -->
            <div v-if="profile.myTimetable" style="margin-top: 1.25rem">
              <h4 style="margin: 0 0 0.5rem">我的本学期周课程表（{{ profile.myTimetable.planName }}）</h4>
              <table class="self-table">
                <thead>
                  <tr>
                    <th>节次</th>
                    <th v-for="d in profile.myTimetable.daysPerWeek" :key="d">星期{{ ['一','二','三','四','五','六','日'][d - 1] || d }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="p in profile.myTimetable.periods.filter(x => x.schedulable)" :key="p.periodNo">
                    <td><b>{{ p.label }}</b></td>
                    <td v-for="d in profile.myTimetable.daysPerWeek" :key="d">
                      <div
                        v-for="(c, cIdx) in profile.myTimetable.cells.filter(x => x.dayOfWeek === d && x.periodNo === p.periodNo)"
                        :key="cIdx"
                      >
                        <b>{{ c.gradeName }}{{ c.className }}</b> · {{ c.subjectName }}
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>

          <!-- Editable Multi-Row Entry Form -->
          <template v-else>
            <div class="self-teaching-toolbar">
              <ElButton size="small" type="primary" plain @click="addTeachingRow">+ 添加一条任课记录</ElButton>
              <ElButton size="small" plain @click="quickMulti.open = !quickMulti.open">
                {{ quickMulti.open ? '收起多班快捷勾选' : '+ 同年级同科多班快捷勾选（适合科任老师）' }}
              </ElButton>
            </div>

            <!-- Quick Multi-Class Generator for Subject Teachers -->
            <div v-if="quickMulti.open" class="self-quick-multi-box">
              <div class="self-quick-multi-row">
                <label class="ui-field">
                  <span>年级</span>
                  <select v-model="quickMulti.年级" class="ui-select">
                    <option v-for="g in commonGrades" :key="g" :value="g">{{ g }}</option>
                  </select>
                </label>
                <label class="ui-field">
                  <span>任教学科</span>
                  <input v-model="quickMulti.学科" list="self-subject-list" class="ui-select" placeholder="如：音乐">
                </label>
                <label class="ui-field">
                  <span>每班周课时（节）</span>
                  <input v-model.number="quickMulti.周课时" type="number" min="1" max="40" class="ui-select" style="width: 6rem">
                </label>
              </div>
              <div class="self-quick-classes">
                <span class="self-kv-k">勾选任教班级（可多选）：</span>
                <div class="self-class-chips">
                  <button
                    v-for="cls in commonClasses"
                    :key="cls"
                    type="button"
                    class="self-class-chip"
                    :class="{ active: quickMulti.classes.includes(cls) }"
                    @click="toggleQuickClass(cls)"
                  >
                    {{ cls }}
                  </button>
                </div>
              </div>
              <div>
                <ElButton size="small" type="primary" @click="applyQuickMultiClasses">
                  生成 {{ quickMulti.classes.length }} 条任课明细行
                </ElButton>
              </div>
            </div>

            <datalist id="self-grade-list">
              <option v-for="g in commonGrades" :key="g" :value="g" />
            </datalist>
            <datalist id="self-class-list">
              <option v-for="c in commonClasses" :key="c" :value="c" />
            </datalist>
            <datalist id="self-subject-list">
              <option v-for="s in commonSubjects" :key="s" :value="s" />
            </datalist>

            <table class="self-table" style="margin-top: 0.75rem">
              <thead>
                <tr>
                  <th style="width: 3.5rem">序号</th>
                  <th>年级</th>
                  <th>班级</th>
                  <th>任教学科</th>
                  <th style="width: 7.5rem">周课时（节）</th>
                  <th style="width: 8.5rem">是否该班班主任</th>
                  <th style="width: 5rem">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, idx) in teachingDrafts" :key="idx">
                  <td>{{ idx + 1 }}</td>
                  <td>
                    <input v-model="row.年级" list="self-grade-list" class="self-cell-input" placeholder="如：三年级">
                  </td>
                  <td>
                    <input v-model="row.班级" list="self-class-list" class="self-cell-input" placeholder="如：2班">
                  </td>
                  <td>
                    <input v-model="row.学科" list="self-subject-list" class="self-cell-input" placeholder="如：数学">
                  </td>
                  <td>
                    <input v-model.number="row.周课时" type="number" min="1" max="50" class="self-cell-input">
                  </td>
                  <td>
                    <select v-model="row.是否班主任" class="self-cell-input">
                      <option value="否">否</option>
                      <option value="是">是（班主任）</option>
                    </select>
                  </td>
                  <td>
                    <ElButton size="small" type="danger" text :disabled="teachingDrafts.length <= 1" @click="removeTeachingRow(idx)">
                      删除
                    </ElButton>
                  </td>
                </tr>
              </tbody>
            </table>

            <div class="self-teaching-footer">
              <div class="self-teaching-summary">
                <span>待入库汇总：共 <b>{{ teachingDrafts.length }}</b> 条任课记录</span>
                <span>合计周课时 <b>{{ draftTotalHours }}</b> 节</span>
                <span>是否任班主任：<b>{{ draftIsHead ? '是' : '否' }}</b></span>
              </div>
              <ElButton type="primary" :loading="busy" @click="submitCurrentTermTeaching">
                核对无误，提交本学期任课（直接入库）
              </ElButton>
            </div>
          </template>
        </div>

        <!-- Historical Terms Teaching Records -->
        <div v-if="historicalTeaching.length > 0" class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>往年/历史学期任课记录 <span class="self-readonly-pill">历史归档 · 只读</span></h3>
            </div>
          </div>
          <table class="self-table">
            <thead>
              <tr>
                <th>学期</th>
                <th>年级</th>
                <th>班级</th>
                <th>学科</th>
                <th>周课时（节）</th>
                <th>是否班主任</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rec in historicalTeaching" :key="rec.recordUid">
                <td>{{ termNameOf(rec.values.学期编号) }}</td>
                <td>{{ rec.values.年级 || '—' }}</td>
                <td>{{ rec.values.班级 || '—' }}</td>
                <td>{{ rec.values.学科 || '—' }}</td>
                <td>{{ rec.values.周课时 ?? '—' }}</td>
                <td>{{ rec.values.是否班主任 || '否' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- Tab 2: Education & Titles -->
      <div v-else-if="activeTab === 'edu'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>学历经历（全日制与最高学历分字段展示）</h3>
              <span class="self-section-hint">每条学历的学历、毕业院校、专业、毕业日期独立分字段保存</span>
            </div>
            <ElButton type="primary" size="small" @click="openEdit('education')">+ 申请新增学历</ElButton>
          </div>
          <div v-if="eduRecs.length" class="self-item-list">
            <div v-for="rec in eduRecs" :key="rec.recordUid" class="self-item-box">
              <div class="self-item-top">
                <strong>{{ rec.values.学习形式 || '学历' }} · {{ rec.values.学历 || '—' }}</strong>
                <ElButton size="small" @click="openEdit('education', rec)">申请修改</ElButton>
              </div>
              <div class="self-kv-grid">
                <div v-for="f in ['学习形式', '学历', '学位', '毕业院校', '专业', '入学日期', '毕业日期', '证书号', '取得状态', '核实状态']" :key="f" class="self-kv-item">
                  <span class="self-kv-k">{{ f }}</span>
                  <span class="self-kv-v">{{ rec.values[f] ?? '—' }}</span>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="self-empty">暂无学历记录，可点击右上角“+ 申请新增学历”补充。</p>
        </div>

        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>职称资格</h3>
              <span class="self-section-hint">已取得的职称资格记录</span>
            </div>
            <ElButton type="primary" size="small" @click="openEdit('title')">+ 申请新增职称</ElButton>
          </div>
          <div v-if="titleRecs.length" class="self-item-list">
            <div v-for="rec in titleRecs" :key="rec.recordUid" class="self-item-box">
              <div class="self-item-top">
                <strong>{{ rec.values.职称 || '职称' }}</strong>
                <ElButton size="small" @click="openEdit('title', rec)">申请修改</ElButton>
              </div>
              <div class="self-kv-grid">
                <div v-for="f in ['职称', '学科', '获得日期', '评审单位']" :key="f" class="self-kv-item">
                  <span class="self-kv-k">{{ f }}</span>
                  <span class="self-kv-v">{{ rec.values[f] ?? '—' }}</span>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="self-empty">暂无职称记录，可点击右上角“+ 申请新增职称”补充。</p>
        </div>
      </div>

      <!-- Tab 3: Credentials & Registrations -->
      <div v-else-if="activeTab === 'cert'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>教师资格证</h3>
              <span class="self-section-hint">学段、学科、证书号码、取得日期独立分字段展示</span>
            </div>
            <ElButton type="primary" size="small" @click="openEdit('credential')">+ 申请新增资格证</ElButton>
          </div>
          <div v-if="credRecs.length" class="self-item-list">
            <div v-for="rec in credRecs" :key="rec.recordUid" class="self-item-box">
              <div class="self-item-top">
                <strong>{{ rec.values.学段 || '教师资格' }} · {{ rec.values.学科 || '—' }}</strong>
                <ElButton size="small" @click="openEdit('credential', rec)">申请修改</ElButton>
              </div>
              <div class="self-kv-grid">
                <div v-for="f in ['学段', '学科', '证书号码', '取得日期', '证书状态', '核实状态']" :key="f" class="self-kv-item">
                  <span class="self-kv-k">{{ f }}</span>
                  <span class="self-kv-v">{{ rec.values[f] ?? '—' }}</span>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="self-empty">暂无教师资格证记录，可点击右上角“+ 申请新增资格证”补充。</p>
        </div>

        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>定期注册</h3>
              <span class="self-section-hint">教师资格定期注册记录</span>
            </div>
            <ElButton type="primary" size="small" :disabled="!credRecs.length" @click="openEdit('registration')">
              + 申请新增定期注册
            </ElButton>
          </div>
          <div v-if="regRecs.length" class="self-item-list">
            <div v-for="rec in regRecs" :key="rec.recordUid" class="self-item-box">
              <div class="self-item-top">
                <strong>{{ rec.values.注册结论 || '定期注册' }}</strong>
                <ElButton size="small" @click="openEdit('registration', rec)">申请修改</ElButton>
              </div>
              <div class="self-kv-grid">
                <div class="self-kv-item">
                  <span class="self-kv-k">关联资格证</span>
                  <span class="self-kv-v">{{ credentialLabel(rec.values.资格记录号) }}</span>
                </div>
                <div class="self-kv-item">
                  <span class="self-kv-k">注册结论</span>
                  <span class="self-kv-v">{{ rec.values.注册结论 ?? '—' }}</span>
                </div>
                <div class="self-kv-item">
                  <span class="self-kv-k">注册生效日期</span>
                  <span class="self-kv-v">{{ rec.validFrom || '—' }}</span>
                </div>
                <div class="self-kv-item">
                  <span class="self-kv-k">注册截止日期</span>
                  <span class="self-kv-v">{{ rec.validTo || '—' }}</span>
                </div>
                <div class="self-kv-item">
                  <span class="self-kv-k">办理日期</span>
                  <span class="self-kv-v">{{ rec.values.办理日期 ?? '—' }}</span>
                </div>
              </div>
            </div>
          </div>
          <p v-else class="self-empty">暂无定期注册记录。</p>
        </div>
      </div>

      <!-- Tab 4: Work Experience -->
      <div v-else-if="activeTab === 'career'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>工作履历</h3>
              <span class="self-section-hint">每段工作经历按开始日期、结束日期、工作单位、职务岗位分列展示</span>
            </div>
            <ElButton type="primary" size="small" @click="openEdit('experience')">+ 申请新增工作履历</ElButton>
          </div>
          <table v-if="expRecs.length" class="self-table">
            <thead>
              <tr>
                <th>开始日期</th>
                <th>结束日期</th>
                <th>工作单位</th>
                <th>职务岗位</th>
                <th>经历类型</th>
                <th>说明</th>
                <th>核实状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="rec in expRecs" :key="rec.recordUid">
                <td>{{ rec.validFrom || '—' }}</td>
                <td>{{ rec.validTo || '至今' }}</td>
                <td>{{ rec.values.工作单位 || '—' }}</td>
                <td>{{ rec.values.职务岗位 || '—' }}</td>
                <td>{{ rec.values.经历类型 || '—' }}</td>
                <td>{{ rec.values.说明 || '—' }}</td>
                <td>{{ rec.values.核实状态 || '—' }}</td>
                <td><ElButton size="small" @click="openEdit('experience', rec)">申请修改</ElButton></td>
              </tr>
            </tbody>
          </table>
          <p v-else class="self-empty">暂无工作履历记录，可点击右上角“+ 申请新增工作履历”补充。</p>
        </div>
      </div>

      <!-- Tab 5: Submitted Requests -->
      <div v-else-if="activeTab === 'requests'" class="self-tab-body">
        <div class="self-section-card">
          <div class="self-section-head">
            <div>
              <h3>我的提交记录</h3>
              <span class="self-section-hint">展示您提交的所有档案修改与新增申请及其审核进度</span>
            </div>
          </div>
          <div v-if="profile.requests.length" class="self-item-list">
            <div v-for="req in profile.requests" :key="req.requestUid" class="self-item-box">
              <div class="self-item-top">
                <div class="self-req-head">
                  <strong>{{ kindLabels[req.kind] }} · {{ req.targetRecordUid ? '修改' : '新增' }}</strong>
                  <span class="self-req-status" :class="`is-${req.status}`">{{ statusText[req.status] }}</span>
                </div>
                <span class="self-req-time">提交时间：{{ req.submittedAt.slice(0, 19).replace('T', ' ') }}</span>
              </div>
              <div class="self-diff-list">
                <div v-if="req.validFrom || req.validTo" class="self-diff-row">
                  <span class="self-diff-k">起止日期：</span>
                  <span class="self-diff-after">{{ req.validFrom || '—' }} 至 {{ req.validTo || '至今' }}</span>
                </div>
                <div v-for="d in diffEntries(req)" :key="d.field" class="self-diff-row">
                  <span class="self-diff-k">{{ d.field }}：</span>
                  <template v-if="req.before !== null">
                    <span class="self-diff-before">{{ d.before }}</span>
                    <span class="self-diff-arrow">→</span>
                  </template>
                  <span class="self-diff-after">{{ d.after }}</span>
                </div>
              </div>
              <div v-if="req.reviewedAt" class="self-req-review">
                审核人：{{ req.reviewedByName || '学校人事' }} · 审核时间：{{ req.reviewedAt.slice(0, 19).replace('T', ' ') }}
                <span v-if="req.reviewNote"> · 审核说明：{{ req.reviewNote }}</span>
              </div>
            </div>
          </div>
          <p v-else class="self-empty">您还没有提交过修改或新增申请。</p>
        </div>
      </div>
    </section>

    <!-- Slide-out Edit Panel -->
    <SidePanel v-if="editing" :title="editing.title" @close="editing = null">
      <form class="ui-stack" @submit.prevent="submitEdit">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

        <div v-if="editing.kind === 'experience' || editing.kind === 'registration'" class="ui-form-grid">
          <label class="ui-field">
            <span>{{ editing.kind === 'registration' ? '注册生效日期（必填）' : '开始日期（必填）' }}</span>
            <DateField id="self-valid-from" v-model="form.validFrom" placeholder="如 2020-09-01 或 2020-09" />
          </label>
          <label class="ui-field">
            <span>{{ editing.kind === 'registration' ? '注册截止日期' : '结束日期（在职可留空）' }}</span>
            <DateField id="self-valid-to" v-model="form.validTo" placeholder="如 2024-07-01" />
          </label>
        </div>

        <div class="ui-form-grid">
          <label v-for="field in editableFieldsOf(editing.kind)" :key="field" class="ui-field">
            <span>{{ field === '资格记录号' ? '关联资格证' : field }}</span>
            <select v-if="editing.kind === 'registration' && field === '资格记录号'" v-model="form.values[field]" class="ui-select">
              <option value="">请选择资格证</option>
              <option v-for="c in credRecs" :key="c.recordUid" :value="c.recordUid">
                {{ c.values.学段 || '' }}{{ c.values.学科 || '' }}（{{ c.values.证书号码 || '' }}）
              </option>
            </select>
            <select v-else-if="optionsOf(editing.kind, field)" v-model="form.values[field]" class="ui-select">
              <option value="">请选择</option>
              <option v-for="opt in optionsOf(editing.kind, field)" :key="opt" :value="opt">{{ opt }}</option>
            </select>
            <DateField v-else-if="isDate(editing.kind, field)" :id="'self-date-' + field" v-model="form.values[field]" placeholder="如 2020-09-01 或 2020-09" />
            <ElInput v-else v-model="form.values[field]" />
          </label>
        </div>

        <div class="ui-actions">
          <ElButton type="primary" native-type="submit" :loading="busy">提交修改（待人事确认）</ElButton>
          <ElButton @click="editing = null">取消</ElButton>
        </div>
      </form>
    </SidePanel>
  </main>
</template>

<style scoped>
.self-page {
  min-height: 100vh;
  background: #f4f6f9;
  color: #1f2937;
  font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
}
.self-auth-wrap {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
}
.self-auth-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 12px;
  padding: 2rem;
  width: 100%;
  max-width: 28rem;
  box-shadow: 0 10px 25px rgba(15, 23, 42, 0.06);
}
.self-school-badge {
  display: inline-block;
  padding: 0.25rem 0.65rem;
  border-radius: 999px;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 0.82rem;
  font-weight: 600;
  margin-bottom: 0.75rem;
}
.self-auth-title {
  margin: 0 0 0.5rem;
  font-size: 1.35rem;
  color: #111827;
}
.self-auth-sub {
  margin: 0 0 1.25rem;
  font-size: 0.88rem;
  color: #6b7280;
  line-height: 1.5;
}
.self-auth-form {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}

.self-profile-wrap {
  max-width: 72rem;
  margin: 0 auto;
  padding: 1.25rem;
}
.self-topbar {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 1rem 1.25rem;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem;
}
.self-topbar-left {
  display: flex;
  align-items: center;
  gap: 0.85rem;
}
.self-avatar {
  width: 2.75rem;
  height: 2.75rem;
  border-radius: 50%;
  background: #2563eb;
  color: #fff;
  font-weight: 700;
  font-size: 1.15rem;
  display: flex;
  align-items: center;
  justify-content: center;
}
.self-person-title {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  font-size: 1.1rem;
}
.self-school-tag,
.self-status-tag {
  font-size: 0.78rem;
  padding: 0.15rem 0.5rem;
  border-radius: 4px;
  background: #eff6ff;
  color: #1d4ed8;
}
.self-status-tag {
  background: #ecfdf5;
  color: #047857;
}
.self-person-sub {
  font-size: 0.84rem;
  color: #6b7280;
  margin-top: 0.2rem;
}
.self-topbar-right {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.self-notice-banner {
  margin-top: 0.75rem;
  padding: 0.65rem 1rem;
  border-radius: 8px;
  background: #fffbeb;
  border: 1px solid #fde68a;
  color: #92400e;
  font-size: 0.85rem;
  line-height: 1.5;
}
.self-tabs {
  display: flex;
  gap: 0.35rem;
  margin-top: 0.85rem;
  border-bottom: 1px solid #e5e7eb;
  overflow-x: auto;
}
.self-tabs button {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0.65rem 1rem;
  font-size: 0.92rem;
  font-weight: 500;
  color: #4b5563;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  white-space: nowrap;
}
.self-tabs button.active {
  color: #2563eb;
  border-bottom-color: #2563eb;
  font-weight: 600;
}
.self-badge {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 0.05rem 0.45rem;
  border-radius: 999px;
  background: #ef4444;
  color: #fff;
  font-size: 0.75rem;
}
.self-tab-body {
  margin-top: 1rem;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.self-section-card {
  background: #fff;
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  padding: 1.15rem 1.25rem;
}
.self-section-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.75rem;
  padding-bottom: 0.75rem;
  margin-bottom: 0.85rem;
  border-bottom: 1px solid #f3f4f6;
}
.self-section-head h3 {
  margin: 0;
  font-size: 1rem;
  color: #111827;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.self-section-hint {
  font-size: 0.8rem;
  color: #6b7280;
}
.self-readonly-pill {
  font-size: 0.75rem;
  font-weight: 500;
  padding: 0.1rem 0.5rem;
  border-radius: 4px;
  background: #f3f4f6;
  color: #4b5563;
}
.self-kv-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr));
  gap: 0.65rem 1rem;
}
.self-kv-item {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
  padding: 0.4rem 0.6rem;
  border-radius: 6px;
  background: #f9fafb;
}
.self-kv-k {
  font-size: 0.76rem;
  color: #6b7280;
}
.self-kv-v {
  font-size: 0.9rem;
  color: #111827;
  font-weight: 500;
  word-break: break-all;
}
.self-item-list {
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
}
.self-item-box {
  border: 1px solid #e5e7eb;
  border-radius: 8px;
  padding: 0.85rem 1rem;
}
.self-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 0.65rem;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.self-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}
.self-table th,
.self-table td {
  border: 1px solid #e5e7eb;
  padding: 0.5rem 0.65rem;
  text-align: left;
}
.self-table th {
  background: #f9fafb;
  font-weight: 600;
  color: #374151;
}
.self-empty {
  margin: 0;
  color: #6b7280;
  font-size: 0.88rem;
}
.self-req-head {
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.self-req-status {
  font-size: 0.76rem;
  padding: 0.12rem 0.5rem;
  border-radius: 999px;
  font-weight: 600;
}
.self-req-status.is-pending {
  background: #fef3c7;
  color: #b45309;
}
.self-req-status.is-approved {
  background: #d1fae5;
  color: #047857;
}
.self-req-status.is-rejected {
  background: #fee2e2;
  color: #b91c1c;
}
.self-req-time {
  font-size: 0.78rem;
  color: #6b7280;
}
.self-diff-list {
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  font-size: 0.86rem;
  background: #f9fafb;
  padding: 0.55rem 0.75rem;
  border-radius: 6px;
}
.self-diff-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.self-diff-k {
  color: #4b5563;
  font-weight: 500;
}
.self-diff-before {
  color: #9ca3af;
  text-decoration: line-through;
}
.self-diff-arrow {
  color: #6b7280;
}
.self-diff-after {
  color: #047857;
  font-weight: 600;
}
.self-req-review {
  margin-top: 0.5rem;
  font-size: 0.8rem;
  color: #4b5563;
}
.self-badge.is-ok {
  background: #10b981;
}
.self-readonly-pill.is-saved {
  background: #d1fae5;
  color: #047857;
}
.self-readonly-pill.is-open {
  background: #dbeafe;
  color: #1d4ed8;
}
.self-teaching-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  margin-bottom: 0.65rem;
}
.self-quick-multi-box {
  background: #f8fafc;
  border: 1px solid #cbd5e1;
  border-radius: 8px;
  padding: 0.85rem 1rem;
  display: grid;
  gap: 0.75rem;
  margin-bottom: 0.75rem;
}
.self-quick-multi-row {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  align-items: flex-end;
}
.self-quick-classes {
  display: grid;
  gap: 0.35rem;
}
.self-class-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
}
.self-class-chip {
  appearance: none;
  border: 1px solid #cbd5e1;
  background: #fff;
  color: #334155;
  border-radius: 6px;
  padding: 0.25rem 0.6rem;
  font-size: 0.82rem;
  cursor: pointer;
}
.self-class-chip.active {
  background: #2563eb;
  border-color: #2563eb;
  color: #fff;
  font-weight: 600;
}
.self-cell-input {
  width: 100%;
  min-height: 32px;
  padding: 0.25rem 0.5rem;
  border: 1px solid #d1d5db;
  border-radius: 4px;
  font: inherit;
  font-size: 0.88rem;
}
.self-teaching-footer {
  margin-top: 0.9rem;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.self-teaching-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 1rem;
  font-size: 0.9rem;
  color: #1e293b;
  background: #f1f5f9;
  padding: 0.5rem 0.85rem;
  border-radius: 6px;
  margin-bottom: 0.5rem;
}
.self-missing-card {
  background: #fffbeb;
  border: 1px solid #fcd34d;
  border-radius: 10px;
  padding: 0.75rem 1rem;
  display: grid;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}
.self-missing-head {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: baseline;
  color: #92400e;
  font-size: 0.9rem;
}
.self-missing-head span {
  font-size: 0.8rem;
  color: #b45309;
}
.self-missing-group {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  align-items: center;
}
.self-missing-label {
  font-size: 0.8rem;
  color: #78350f;
  font-weight: 500;
}
.self-missing-chip {
  appearance: none;
  border: 1px solid #f59e0b;
  background: #fff;
  color: #b45309;
  border-radius: 999px;
  padding: 0.22rem 0.7rem;
  font: inherit;
  font-size: 0.82rem;
  font-weight: 500;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 0.35rem;
}
.self-missing-chip:hover {
  background: #fef3c7;
}
.self-missing-chip.is-pending {
  border-color: #93c5fd;
  color: #1d4ed8;
  background: #eff6ff;
}
.self-missing-chip em {
  font-style: normal;
  font-size: 0.72rem;
  background: #dbeafe;
  padding: 0 5px;
  border-radius: 999px;
}
.self-missing-readonly {
  font-size: 0.8rem;
  color: #6b7280;
  background: #f3f4f6;
  border: 1px solid #e5e7eb;
  border-radius: 999px;
  padding: 0.18rem 0.6rem;
}
.self-complete-banner {
  background: #ecfdf5;
  border: 1px solid #a7f3d0;
  color: #047857;
  border-radius: 8px;
  padding: 0.55rem 0.9rem;
  font-size: 0.86rem;
  font-weight: 500;
  margin-bottom: 0.75rem;
}
.ui-stack {
  display: grid;
  gap: 0.9rem;
}
.ui-form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(13rem, 1fr));
  gap: 0.75rem 1rem;
}
.ui-select {
  width: 100%;
  min-height: 40px;
  padding: 0.4rem 0.6rem;
  font: inherit;
  color: var(--ui-text, #111827);
  background: var(--ui-surface, #fff);
  border: 1px solid var(--ui-border-strong, #cbd5e1);
  border-radius: var(--ui-control-radius, 6px);
}
.ui-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
  align-items: center;
  padding-top: 0.25rem;
}
.ui-actions .el-button {
  margin-left: 0;
}
.self-adj-card {
  border: 1px solid #bfdbfe;
  border-radius: 10px;
  padding: 0.95rem 1rem;
  background: linear-gradient(180deg, #f8fbff 0%, #ffffff 36%);
  display: grid;
  gap: 0.75rem;
}
.self-adj-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.self-adj-title {
  font-size: 0.98rem;
  color: #1e3a8a;
  display: block;
}
.self-adj-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  margin-top: 0.35rem;
}
.self-adj-desc {
  margin: 0;
  font-size: 0.84rem;
  color: #475569;
  background: #f1f5f9;
  padding: 0.45rem 0.65rem;
  border-radius: 6px;
  line-height: 1.5;
}
.self-adj-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 0.6rem;
}
.self-adj-kpi {
  background: #f8fafc;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  padding: 0.55rem 0.75rem;
  display: flex;
  flex-direction: column;
  gap: 0.2rem;
}
.self-adj-kpi.is-total {
  background: #eff6ff;
  border-color: #93c5fd;
}
.self-adj-kpi span {
  font-size: 0.78rem;
  color: #64748b;
}
.self-adj-kpi strong {
  font-size: 1.05rem;
  font-variant-numeric: tabular-nums;
}
.self-adj-table-wrap {
  overflow-x: auto;
}
.self-adj-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.86rem;
  white-space: nowrap;
}
.self-adj-table th,
.self-adj-table td {
  border: 1px solid #e2e8f0;
  padding: 0.42rem 0.55rem;
  text-align: left;
}
.self-adj-table th {
  background: #f8fafc;
  color: #475569;
  font-weight: 600;
}
.self-adj-table th.num,
.self-adj-table td.num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.self-adj-card .is-pos {
  color: #047857;
  font-weight: 700;
}
.self-adj-card .is-neg {
  color: #b91c1c;
  font-weight: 700;
}
.self-adj-extras {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 0.45rem 0.75rem;
  font-size: 0.86rem;
}
.self-adj-extra-item {
  display: flex;
  justify-content: space-between;
  gap: 0.5rem;
  padding: 0.28rem 0.48rem;
  background: #f8fafc;
  border-radius: 4px;
}
.self-adj-extra-item span {
  color: #475569;
}
.self-adj-remark {
  margin: 0;
  font-size: 0.85rem;
  color: #334155;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 6px;
  padding: 0.45rem 0.65rem;
  line-height: 1.5;
}
.self-archive-list {
  display: grid;
  gap: 0.75rem;
}
.self-archive-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
  padding: 0.75rem 0.9rem;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  background: #f8fafc;
}
.self-archive-meta {
  display: grid;
  gap: 0.3rem;
}
.self-archive-modal {
  position: fixed;
  inset: 0;
  z-index: 900;
  background: rgba(15, 23, 42, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.self-archive-dialog {
  background: #ffffff;
  border-radius: 10px;
  max-width: 960px;
  width: 100%;
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 1rem;
  box-shadow: 0 20px 45px rgba(15, 23, 42, 0.25);
}
.self-archive-dialog-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.self-archive-tip {
  margin: 0;
  font-size: 0.82rem;
  color: #475569;
  background: #f1f5f9;
  padding: 0.4rem 0.65rem;
  border-radius: 6px;
}
.self-archive-img-wrap {
  overflow: auto;
  flex: 1;
  border: 1px solid #e2e8f0;
  border-radius: 6px;
  background: #f8fafc;
  text-align: center;
}
.self-archive-img {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0 auto;
}
.self-bank-summary {
  display: grid;
  gap: 0.55rem;
  padding: 0.85rem 1rem;
  border: 1px solid #dbeafe;
  border-radius: 8px;
  background: #f8fafc;
  margin-bottom: 1rem;
}
.self-bank-row {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
}
.self-bank-label { color: #475569; font-size: 0.9rem; }
.self-bank-cardno { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 1.08rem; letter-spacing: 0.03em; color: #0f172a; }
.self-bank-missing { color: #b45309; font-weight: 500; }
.self-bank-form { display: grid; gap: 0.5rem; }
.self-bank-form-label { font-weight: 600; font-size: 0.92rem; color: #1e293b; }
.self-bank-input-row { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
.self-bank-input-row .el-input { flex: 1 1 260px; }
.self-bank-warn { margin: 0.35rem 0 0; color: #b45309; font-size: 0.88rem; }
.self-bank-ok { margin: 0.35rem 0 0; color: #15803d; font-size: 0.88rem; font-weight: 500; }
</style>
