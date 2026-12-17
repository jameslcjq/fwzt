<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import AttachmentPanel from './AttachmentPanel.vue'
import DateField from './DateField.vue'
import HrCompleteness from './HrCompleteness.vue'
import PersonnelSheetView, { type SheetColumn, type SheetRow } from './PersonnelSheetView.vue'
import QrCodeBox from './QrCodeBox.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { askReason, confirmAction } from './dialog'
import { navigate, route } from './router'
import { dateFields, definitions, fieldOptions, hiddenBasicFields, kindLabels, type RecordKind } from '../shared/profile-fields'
import { describeSchoolError, SchoolApiError, schoolRequest } from './school-api'

// 人事档案: displayed in the exact style of E:\工资报账 WorksheetView.vue:
// - Left: full spreadsheet row records of the school's HR archive (registers/master/view) with # index, single-line cells,
//   status tabs (全部 / 在岗 / 不在岗), search, 批量更新字段, and 导出 Excel.
// - Right: clicking any row opens the 50%-width pd-shell personnel card with Hero card + 5 tabs (基本信息, 学历职称,
//   教师资格, 工作履历, 字段详情) and inline 新增 / 编辑 / 历史 / 核实 / 附件 actions.
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

interface Person { personUid: string; name: string; identity: string | null; status: string | null }
interface Rec {
  recordUid: string; personUid: string; kind: RecordKind; revision: number; status: string; datePrecision: string
  validFrom: string | null; validTo: string | null; values: Record<string, unknown>; basis: string
}
interface PersonAssessment {
  assessmentUid: string; year: number; grade: string; remark: string | null; finalized: boolean; updatedAt: string; updatedBy: string
}
interface Version { revision: number; before: Record<string, unknown> | null; after: Record<string, unknown>; actorName: string; recordedAt: string }

const statusNames: Record<string, string> = { draft: '草稿', confirmed: '已确认', voided: '已作废' }
const periodKinds: Partial<Record<RecordKind, [string, string]>> = {
  employment: ['在岗开始日期', '在岗结束日期'],
  appointment: ['聘任开始日期', '聘任结束日期'],
  registration: ['注册生效日期', '注册截止日期'],
  teaching: ['任教开始日期', '任教结束日期'],
  experience: ['开始日期', '结束日期'],
}
const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin') || props.roles.includes('school_academic')))
const canAttach = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin')))
const canExportMaster = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin'))
const academicTerms = ref<{ termUid: string; termName: string; schoolYear: string; active?: boolean; startDate?: string | null; endDate?: string | null; isCurrent?: boolean }[]>([])

interface CustomField { kind: RecordKind; name: string; type: 'text' | 'number' | 'date' | 'select'; options: string[] }
const customFields = ref<CustomField[]>([])
const hiddenBasicSet = new Set(hiddenBasicFields)
const fieldsOf = (kind: RecordKind) => [
  ...definitions[kind].fields.filter(field => kind !== 'basic' || !hiddenBasicSet.has(field)),
  ...customFields.value.filter(field => field.kind === kind).map(field => field.name),
]
const customOf = (kind: RecordKind, name: string) => customFields.value.find(field => field.kind === kind && field.name === name)
const optionsOf = (kind: RecordKind, name: string) => fieldOptions[name] ?? (customOf(kind, name)?.type === 'select' ? customOf(kind, name)?.options : undefined)
const isDate = (kind: RecordKind, name: string) => dateFields.includes(name) || customOf(kind, name)?.type === 'date'

const people = ref<Person[]>([])
const showInactive = ref(false)
const sheetTitle = ref('人事档案')
const sheetColumns = ref<SheetColumn[]>([])
const sheetRows = ref<SheetRow[]>([])
const statusOfPerson = computed(() => new Map(people.value.map(p => [p.personUid, (p.status ?? '').trim()])))
const isInactiveStatus = (s: string) => Boolean(s) && s !== '在职'
const inactiveCount = computed(() => sheetRows.value.filter(r => isInactiveStatus(statusOfPerson.value.get(r.personUid) ?? '')).length)
const visibleSheetRows = computed(() =>
  showInactive.value
    ? sheetRows.value
    : sheetRows.value.filter(r => !isInactiveStatus(statusOfPerson.value.get(r.personUid) ?? '')),
)
const records = ref<Rec[]>([])
const personAssessments = ref<PersonAssessment[]>([])
const viewMode = ref<'sheet' | 'completeness' | 'reminders'>('sheet')
interface PromotionItem {
  personUid: string; name: string; fromLevel: string; toLevel: string; category: string
  appointedSince: string; yearsRequired: number; unqualifiedYears: number; dueMonth: string
  status: 'due_this_year' | 'reached' | 'overdue'
}
interface PromotionMissing { personUid: string; name: string; fromLevel: string; toLevel: string; category: string }
interface HrReconcileSummary {
  period: string | null
  pendingCashout: { personUid: string; name: string; hrPostLevel: string; appointedSince: string; payrollPostLevel: string }[]
  payrollAhead: { personUid: string; name: string; hrPostLevel: string; payrollPostLevel: string | null; hrSalaryGrade: string; payrollSalaryGrade: string | null }[]
  highRiskRetiredPaid: { personUid: string; name: string; hrStatus: string }[]
  activeNotPaid: { personUid: string; name: string; hrStatus: string; postLevel: string }[]
  paidNoHrRecord: { rowUid: string; name: string; categoryName: string }[]
}
const promotionYear = ref(new Date().getFullYear())
const promotionItems = ref<PromotionItem[]>([])
const promotionMissing = ref<PromotionMissing[]>([])
const hrReconcile = ref<HrReconcileSummary | null>(null)
const reminderTotalCount = computed(() =>
  promotionItems.value.length + (hrReconcile.value?.pendingCashout.length ?? 0) + (hrReconcile.value?.highRiskRetiredPaid.length ?? 0),
)
async function loadReminders() {
  const [promo, rec] = await Promise.all([
    schoolRequest(props.schoolUid, `payroll-ledger/grade-promotions?year=${promotionYear.value}`).catch(() => null),
    schoolRequest(props.schoolUid, 'payroll-ledger/reconcile').catch(() => null),
  ])
  if (isRecord(promo)) {
    promotionItems.value = Array.isArray(promo.items) ? (promo.items as PromotionItem[]) : []
    promotionMissing.value = Array.isArray(promo.missingDates) ? (promo.missingDates as PromotionMissing[]) : []
  }
  if (isRecord(rec)) hrReconcile.value = rec as unknown as HrReconcileSummary
}
const incompleteCount = ref<number | null>(null)
const completenessTick = ref(0)
const focusField = ref<string | null>(null)
const pendingOpenEdit = ref<{ personUid: string; kind: RecordKind; field?: string } | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

// ---- Which person is selected in the right-hand detail card ----
const personUid = computed(() => { const r = route.value; return r.name === 'school' && r.page === 'records' && r.sub !== 'teaching' ? r.sub : null })
const person = computed(() => people.value.find(item => item.personUid === personUid.value))
const openPerson = (uid: string | null) => navigate({ name: 'school', schoolUid: props.schoolUid, page: 'records', sub: uid })

const detailTab = ref<'basic' | 'edu' | 'cert' | 'career' | 'all'>('basic')
const detailTabs = [
  { id: 'basic' as const, label: '基本信息' },
  { id: 'edu' as const, label: '学历职称' },
  { id: 'cert' as const, label: '教师资格' },
  { id: 'career' as const, label: '工作履历' },
  { id: 'all' as const, label: '字段详情' },
]

const liveOf = (kind: RecordKind) => records.value.filter(r => r.kind === kind && r.status !== 'voided')
const currentOf = (kind: RecordKind) =>
  [...liveOf(kind)].sort((a, b) =>
    (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)
    || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0)
    || String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? ''))
    || b.revision - a.revision,
  )[0]
const basicRec = computed(() => liveOf('basic')[0])
const empRec = computed(() => currentOf('employment'))
const appRec = computed(() => currentOf('appointment'))
const eduRecs = computed(() => liveOf('education'))
const titleRecs = computed(() => liveOf('title'))
const credRecs = computed(() => liveOf('credential'))
const regRecs = computed(() => liveOf('registration'))
const expRecs = computed(() => liveOf('experience'))
const teachingRecs = computed(() => liveOf('teaching'))
const termLabelOf = (uid: unknown) => academicTerms.value.find(t => t.termUid === uid)?.termName || String(uid || '—')

interface TeachingEditRow {
  recordUid?: string
  年级: string
  班级: string
  学科: string
  周课时: number
  是否班主任: '是' | '否'
}
const teachingEdit = reactive({
  open: false,
  termUid: '',
  rows: [] as TeachingEditRow[],
})

function loadTeachingEditRowsForTerm(termUid: string) {
  const existing = teachingRecs.value.filter(r => r.values.学期编号 === termUid)
  teachingEdit.rows = existing.map(r => ({
    recordUid: r.recordUid,
    年级: String(r.values.年级 ?? '一年级'),
    班级: String(r.values.班级 ?? '1班'),
    学科: String(r.values.学科 ?? '语文'),
    周课时: Number(r.values.周课时) || 4,
    是否班主任: r.values.是否班主任 === '是' ? '是' : '否',
  }))
}

function openTeachingEdit() {
  if (!person.value) return
  const activeTerms = academicTerms.value.filter(t => t.active !== false)
  const todayIso = new Date().toISOString().slice(0, 10)
  const defaultTerm = (
    activeTerms.find(t => t.isCurrent)
    ?? activeTerms.find(t => t.startDate && t.endDate && t.startDate <= todayIso && todayIso <= t.endDate)
    ?? activeTerms.find(t => !t.termUid.startsWith('preset-'))
    ?? activeTerms[0]
    ?? academicTerms.value[0]
  )?.termUid ?? ''
  teachingEdit.termUid = defaultTerm
  loadTeachingEditRowsForTerm(defaultTerm)
  teachingEdit.open = true
  error.value = ''
}

function addTeachingEditRow() {
  const last = teachingEdit.rows.at(-1)
  teachingEdit.rows.push({
    年级: last?.年级 || '一年级',
    班级: '1班',
    学科: last?.学科 || '语文',
    周课时: last?.周课时 || 4,
    是否班主任: '否',
  })
}

function saveTeachingEdit() {
  if (!personUid.value) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `people/${encodeURIComponent(personUid.value!)}/teaching`, {
      method: 'PUT',
      body: { termUid: teachingEdit.termUid, items: teachingEdit.rows },
    })
    teachingEdit.open = false
    notice.value = teachingEdit.rows.length
      ? '任课信息已更新入库。'
      : '已清空该学期任课记录，教师可重新在自助端填报。'
    completenessTick.value += 1
    await Promise.all([loadRecords(), loadSheetAndPeople(), refreshIncompleteBadge()])
  })
}

async function refreshIncompleteBadge() {
  const data = await schoolRequest(props.schoolUid, 'completeness').catch(() => null)
  if (isRecord(data) && isRecord(data.summary) && typeof data.summary.incompletePeople === 'number') {
    incompleteCount.value = data.summary.incompletePeople
  }
}

function triggerPendingEdit() {
  const pending = pendingOpenEdit.value
  if (!pending || pending.personUid !== personUid.value) return
  pendingOpenEdit.value = null
  if (!canWrite.value) return
  if (pending.kind === 'teaching') {
    openTeachingEdit()
    return
  }
  if (pending.kind === 'basic') {
    detailTab.value = 'basic'
    startEdit('basic', basicRec.value, pending.field)
  } else if (pending.kind === 'employment') {
    detailTab.value = 'basic'
    startEdit('employment', empRec.value, pending.field)
  } else if (pending.kind === 'appointment') {
    detailTab.value = 'basic'
    startEdit('appointment', appRec.value, pending.field)
  } else if (pending.kind === 'education') {
    detailTab.value = 'edu'
    const ft = eduRecs.value.find(r => r.values.学习形式 === '全日制')
    startEdit('education', pending.field === '专业' && ft ? ft : undefined, pending.field)
  } else if (pending.kind === 'title') {
    detailTab.value = 'edu'
    const existing = titleRecs.value[0]
    startEdit('title', pending.field === '获得日期' && existing ? existing : undefined, pending.field)
  } else if (pending.kind === 'credential') {
    detailTab.value = 'cert'
    startEdit('credential', credRecs.value[0], pending.field)
  } else if (pending.kind === 'registration') {
    detailTab.value = 'cert'
    startEdit('registration', regRecs.value[0], pending.field)
  } else if (pending.kind === 'experience') {
    detailTab.value = 'career'
    startEdit('experience', undefined, pending.field)
  }
}

function openFromCompleteness(payload: { personUid: string; kind?: RecordKind; field?: string }) {
  viewMode.value = 'sheet'
  if (payload.kind) {
    pendingOpenEdit.value = { personUid: payload.personUid, kind: payload.kind, field: payload.field }
  } else {
    pendingOpenEdit.value = null
  }
  if (personUid.value === payload.personUid) {
    triggerPendingEdit()
  } else {
    openPerson(payload.personUid)
  }
}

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

async function loadSheetAndPeople() {
  const [pData, vData] = await Promise.all([
    schoolRequest(props.schoolUid, 'people'),
    schoolRequest(props.schoolUid, 'registers/master/view'),
  ])
  if (Array.isArray(pData) && pData.every(isRecord)) people.value = pData as unknown as Person[]
  if (isRecord(vData)) {
    sheetTitle.value = String(vData.title ?? '人事档案')
    sheetColumns.value = Array.isArray(vData.columns) ? vData.columns as SheetColumn[] : []
    sheetRows.value = Array.isArray(vData.rows) ? vData.rows as SheetRow[] : []
  }
}

let recordLoadSeq = 0
async function loadRecords(targetUid = personUid.value) {
  const seq = ++recordLoadSeq
  if (!targetUid) { records.value = []; personAssessments.value = []; return }
  const [data, assessData] = await Promise.all([
    schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(targetUid) + '/records'),
    schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(targetUid) + '/assessments').catch(() => null),
  ])
  if (seq !== recordLoadSeq || personUid.value !== targetUid) return
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected records response')
  records.value = data as unknown as Rec[]
  personAssessments.value = isRecord(assessData) && Array.isArray(assessData.assessments)
    ? assessData.assessments as unknown as PersonAssessment[]
    : []
  triggerPendingEdit()
}
watch(personUid, nextUid => {
  editing.value = null
  history.value = null
  attachmentsOf.value = null
  detailTab.value = 'basic'
  records.value = []
  personAssessments.value = []
  error.value = ''
  void loadRecords(nextUid).catch(failure => {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  })
})

// ---- Add / edit in a side panel ----
const editing = ref<{ recordUid: string; baseRevision: number; kind: RecordKind; record: Rec | null } | null>(null)
const form = reactive({ values: {} as Record<string, string>, status: 'confirmed', validFrom: '', validTo: '', basis: '' })
const isPeriod = computed(() => Boolean(editing.value && periodKinds[editing.value.kind]))

function readDate(text: string): { value: string | null; precision: 'day' | 'month' | 'year' | 'unknown' } | null {
  const raw = text.trim()
  if (!raw) return { value: null, precision: 'unknown' }
  const match = /^(\d{4})(?:\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?\s*月?)?$/.exec(raw)
  if (!match) return null
  const [, year, month, day] = match
  if (day) return { value: `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, precision: 'day' }
  if (month) return { value: `${year}-${month.padStart(2, '0')}`, precision: 'month' }
  return { value: year, precision: 'year' }
}

function startEdit(kind: RecordKind, record?: Rec, highlightField?: string) {
  editing.value = { recordUid: record?.recordUid ?? crypto.randomUUID(), baseRevision: record?.revision ?? 0, kind, record: record ?? null }
  focusField.value = highlightField ?? null
  const values: Record<string, string> = {}
  for (const field of fieldsOf(kind)) values[field] = record?.values[field] == null ? '' : String(record.values[field])
  if (!record && definitions[kind].fields.includes('核实状态')) values.核实状态 = '待核实'
  if (kind === 'basic' && !record && person.value) { values.姓名 = person.value.name; values.身份证号码 = person.value.identity ?? '' }
  Object.assign(form, { values, status: record?.status ?? 'confirmed', validFrom: record?.validFrom ?? '', validTo: record?.validTo ?? '', basis: '' })
  error.value = ''
}

function save() {
  const target = editing.value
  if (!target) return
  void run(async () => {
    const values: Record<string, string | number> = {}
    for (const [key, value] of Object.entries(form.values)) {
      if (value.trim() === '') continue
      if (isDate(target.kind, key)) {
        const date = readDate(value)
        if (!date?.value) { error.value = key + '请写成 2024-09-01、2024-09 或 2024 的形式'; return }
        values[key] = date.value
      } else values[key] = key === '周课时' || customOf(target.kind, key)?.type === 'number' ? Number(value) : value.trim()
    }
    let validFrom = target.record?.validFrom ?? null
    let validTo = target.record?.validTo ?? null
    let precision = target.record?.datePrecision ?? 'unknown'
    if (isPeriod.value) {
      const from = readDate(form.validFrom)
      const to = readDate(form.validTo)
      if (!from || !to) { error.value = '日期请写成 2024-09-01、2024-09 或 2024 的形式'; return }
      if (to.value && from.precision !== to.precision) { error.value = '开始和结束日期请写到同样的精度（都到日，或都到月）'; return }
      validFrom = from.value
      validTo = to.value
      precision = from.precision
    }
    const reason = form.basis.trim()
    if (target.baseRevision > 0 && !reason) { error.value = '修改已有记录要写明修改原因'; return }
    await schoolRequest(props.schoolUid, 'records', { method: 'POST', requestId: crypto.randomUUID(), body: {
      kind: target.kind, personUid: personUid.value, recordUid: target.recordUid, baseRevision: target.baseRevision, values, status: form.status,
      datePrecision: precision, validFrom, validTo, basis: reason || String(values.依据 ?? '') || '新增' + kindLabels[target.kind],
    } })
    notice.value = kindLabels[target.kind] + (target.baseRevision > 0 ? '已更新。' : '已新增。')
    editing.value = null
    focusField.value = null
    completenessTick.value += 1
    await Promise.all([loadRecords(), loadSheetAndPeople(), refreshIncompleteBadge()])
  })
}

async function verifyRecord(record: Rec) {
  const next = String(record.values.核实状态 ?? '') === '已核实' ? '待核实' : '已核实'
  const basis = await askReason({ title: '把这条' + kindLabels[record.kind] + '标为“' + next + '”？', confirm: '标为' + next, label: '核对依据',
    placeholder: next === '已核实' ? '例如：已与毕业证原件核对' : '例如：证书信息有疑问，待本人提供' })
  if (basis === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'records/' + encodeURIComponent(record.recordUid) + '/verify', { method: 'POST', body: { status: next, basis } })
    notice.value = '核对状态已更新。'
    await Promise.all([loadRecords(), loadSheetAndPeople()])
  })
}

// ---- History, attachments and identity correction ----
const history = ref<{ title: string; versions: Version[] } | null>(null)
const attachmentsOf = ref<Rec | null>(null)
const identityEdit = reactive({ open: false, name: '', identity: '', reason: '' })
function openIdentityEdit() {
  if (!person.value) return
  Object.assign(identityEdit, { open: true, name: person.value.name, identity: person.value.identity ?? '', reason: '' })
  error.value = ''
}
function saveIdentityEdit() {
  if (!personUid.value) return
  const reason = identityEdit.reason.trim()
  if (!reason) { error.value = '请填写更正原因'; return }
  void run(async () => {
    await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value!) + '/identity', {
      method: 'POST',
      body: { name: identityEdit.name.trim(), identity: identityEdit.identity.trim(), reason },
    })
    identityEdit.open = false
    notice.value = '姓名或证件号码已更正，并记入修改历史。'
    await Promise.all([loadSheetAndPeople(), loadRecords()])
  })
}
async function transferOutPerson() {
  if (!person.value || !personUid.value) return
  const targetName = person.value.name
  const reason = await askReason({
    title: `将 ${targetName} 调出本校？`,
    message: '确认后，该人员的编制与在岗状态将更新为“调出”，并结束在本校的在册归属；调入的新学校即可导入或接收该身份证号码。本校历史档案与版本仍完整保留。',
    confirm: '确认调出本校',
    label: '调出原因或调往单位',
    placeholder: '例如：2026年秋季学期经教育局批准调往实验小学',
  })
  if (reason === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value!) + '/transfer-out', {
      method: 'POST',
      body: { reason },
    })
    openPerson(null)
    completenessTick.value += 1
    notice.value = `已将 ${targetName} 办理调出本校，新学校现可导入其档案。`
    await Promise.all([loadSheetAndPeople(), refreshIncompleteBadge()])
  })
}
async function removePerson() {
  if (!person.value || !personUid.value) return
  const targetName = person.value.name
  const reason = await askReason({
    title: `删除 ${targetName}？`,
    message: '删除后该人员将从本校名单、统计、考核和排课中移除，本校档案置为作废并释放其身份证号（历史版本仍留痕）。',
    confirm: '确认删除',
    label: '删除原因',
    placeholder: '例如：误录人员、离职或对方学校未使用本系统',
  })
  if (reason === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value!) + '/remove', {
      method: 'POST',
      body: { reason },
    })
    openPerson(null)
    completenessTick.value += 1
    notice.value = `已删除 ${targetName}。`
    await Promise.all([loadSheetAndPeople(), refreshIncompleteBadge()])
  })
}
async function deleteRecord(record: Rec) {
  if (!personUid.value) return
  const ok = await confirmAction({
    title: `删除这条${kindLabels[record.kind]}记录？`,
    message: '删除后该记录不再显示，也不再计入统计与导出（历史版本留痕保留）。',
    confirm: '删除',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'records', {
      method: 'POST',
      body: {
        kind: record.kind,
        personUid: personUid.value,
        recordUid: record.recordUid,
        baseRevision: record.revision,
        values: record.values,
        status: 'voided',
        datePrecision: record.datePrecision,
        validFrom: record.validFrom,
        validTo: record.validTo,
        basis: '删除记录',
      },
    })
    completenessTick.value += 1
    notice.value = `已删除该条${kindLabels[record.kind]}记录。`
    await Promise.all([loadRecords(), loadSheetAndPeople(), refreshIncompleteBadge()])
  })
}
function showHistory(record: Rec) {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'records/' + encodeURIComponent(record.recordUid) + '/versions')
    if (!Array.isArray(data)) throw new Error('Unexpected versions response')
    history.value = { title: kindLabels[record.kind] + ' · 修改历史', versions: data as unknown as Version[] }
  })
}
function changes(version: Version) {
  const before = (version.before?.values ?? {}) as Record<string, unknown>
  const after = (version.after.values ?? {}) as Record<string, unknown>
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => String(before[key] ?? '') !== String(after[key] ?? ''))
  const meta = ['status', 'validFrom', 'validTo'].filter(key => String(version.before?.[key] ?? '') !== String(version.after[key] ?? ''))
  return version.before === null ? '新增' : [...fields, ...meta.map(key => ({ status: '状态', validFrom: '开始日期', validTo: '结束日期' })[key as 'status'])].join('、') || '无字段变化'
}

// ---- Batch update fields from an Excel workbook (inside 人事档案) ----
interface UpdateField { field: string; before: string; after: string }
interface UpdateChange { kind: string; label: string; action: 'new' | 'update'; fields: UpdateField[]; draft: boolean }
interface UpdateRow {
  rowNumber: number; name: string; action: 'create' | 'update' | 'skip' | 'error' | 'choose'
  reason?: string; candidates?: { personUid: string; name: string; hint: string }[]
  changes: UpdateChange[]; issues: { column: string; message: string }[]
}
interface UpdatePlan { rows: UpdateRow[]; summary: Record<UpdateRow['action'], number> }

const batchFileInput = ref<HTMLInputElement>()
const batchUpdate = reactive({
  open: false,
  file: null as File | null,
  form: '',
  label: '',
  hasIdentity: false,
  rowCount: 0,
  columns: [] as { id: string; title: string }[],
  chosen: [] as string[],
  plan: null as UpdatePlan | null,
  resolutions: {} as Record<number, string>,
})

function openBatchUpdate() {
  Object.assign(batchUpdate, { open: true, file: null, form: '', label: '', hasIdentity: false, rowCount: 0, columns: [], chosen: [], plan: null, resolutions: {} })
  error.value = ''
}

async function uploadUpdateRequest(path: string) {
  if (!batchUpdate.file) return null
  const response = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/registers/${path}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(batchUpdate.file.name) },
    body: await batchUpdate.file.arrayBuffer(),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok) {
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : 'request_failed'
    const message = isRecord(body) && typeof body.message === 'string' ? body.message : undefined
    throw new SchoolApiError(response.status, code, message)
  }
  return body
}

function pickBatchFile(event: Event) {
  const picked = (event.target as HTMLInputElement).files?.[0] ?? null
  if (batchFileInput.value) batchFileInput.value.value = ''
  if (!picked) return
  batchUpdate.file = picked
  batchUpdate.plan = null
  batchUpdate.resolutions = {}
  void run(async () => {
    const detected = await uploadUpdateRequest('detect-columns')
    if (isRecord(detected) && Array.isArray(detected.columns)) {
      batchUpdate.form = String(detected.form ?? '')
      batchUpdate.label = String(detected.label ?? '')
      batchUpdate.hasIdentity = Boolean(detected.hasIdentity)
      batchUpdate.rowCount = Number(detected.rowCount ?? 0)
      batchUpdate.columns = detected.columns as { id: string; title: string }[]
      batchUpdate.chosen = []
    }
  })
}

watch(() => batchUpdate.chosen.slice(), () => { batchUpdate.plan = null })

function previewBatchUpdate() {
  if (!batchUpdate.file || !batchUpdate.form) return
  if (!batchUpdate.chosen.length) { error.value = '请先勾选至少一个要更新的字段列'; return }
  void run(async () => {
    const q = `?mode=update&columns=${encodeURIComponent(batchUpdate.chosen.join(','))}&resolutions=${encodeURIComponent(JSON.stringify(batchUpdate.resolutions))}`
    const data = await uploadUpdateRequest(`${batchUpdate.form}/import-preview${q}`)
    if (isRecord(data) && Array.isArray(data.rows)) batchUpdate.plan = data as unknown as UpdatePlan
  })
}

const unresolvedChoose = computed(() => batchUpdate.plan?.rows.filter(r => r.action === 'choose' && !batchUpdate.resolutions[r.rowNumber]) ?? [])
const canConfirmBatchUpdate = computed(() => Boolean(batchUpdate.plan && batchUpdate.plan.summary.error === 0 && !unresolvedChoose.value.length && (batchUpdate.plan.summary.update > 0 || Object.keys(batchUpdate.resolutions).length > 0)))

function applyBatchUpdate() {
  if (!batchUpdate.file || !batchUpdate.form) return
  void run(async () => {
    const q = `?mode=update&columns=${encodeURIComponent(batchUpdate.chosen.join(','))}&resolutions=${encodeURIComponent(JSON.stringify(batchUpdate.resolutions))}`
    const data = await uploadUpdateRequest(`${batchUpdate.form}/import-apply${q}`)
    if (!isRecord(data) || typeof data.applied !== 'number') return
    batchUpdate.open = false
    notice.value = `已批量更新 ${data.applied} 人的档案字段。`
    await Promise.all([loadSheetAndPeople(), loadRecords()])
  })
}

interface MasterExportColumn { id: string; group: string; title: string; leaf: string; required: boolean }
const masterExport = reactive({
  open: false,
  columns: [] as MasterExportColumn[],
  chosen: [] as string[],
})
const masterExportGroups = computed(() => {
  const map = new Map<string, MasterExportColumn[]>()
  for (const col of masterExport.columns) {
    const list = map.get(col.group) ?? []
    list.push(col)
    map.set(col.group, list)
  }
  return [...map.entries()].map(([group, items]) => ({ group, items }))
})

function openMasterExport() {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'registers/master/columns')
    if (!isRecord(data) || !Array.isArray(data.exportColumns)) {
      downloadMasterTemplate()
      return
    }
    masterExport.columns = data.exportColumns as MasterExportColumn[]
    if (!masterExport.chosen.length) {
      masterExport.chosen = masterExport.columns.map(c => c.id)
    } else {
      const validIds = new Set(masterExport.columns.map(c => c.id))
      const requiredIds = masterExport.columns.filter(c => c.required).map(c => c.id)
      masterExport.chosen = [...new Set([...requiredIds, ...masterExport.chosen.filter(id => validIds.has(id))])]
    }
    masterExport.open = true
  })
}

function selectAllMasterExport(all: boolean) {
  masterExport.chosen = all
    ? masterExport.columns.map(c => c.id)
    : masterExport.columns.filter(c => c.required).map(c => c.id)
}

function toggleMasterExportGroup(items: MasterExportColumn[]) {
  const optional = items.filter(c => !c.required).map(c => c.id)
  if (!optional.length) return
  const allChecked = optional.every(id => masterExport.chosen.includes(id))
  if (allChecked) {
    masterExport.chosen = masterExport.chosen.filter(id => !optional.includes(id))
  } else {
    masterExport.chosen = [...new Set([...masterExport.chosen, ...optional])]
  }
}

function downloadMasterTemplate(selectedColumns?: string[]) {
  void run(async () => {
    const query = selectedColumns?.length ? '?columns=' + encodeURIComponent(selectedColumns.join(',')) : ''
    const response = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/registers/master/export${query}`, { credentials: 'same-origin' })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) { error.value = '暂时无法导出人事档案总表'; return }
    const name = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get('Content-Disposition') ?? '')
    const blob = await response.blob()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name ? decodeURIComponent(name[1]) : '人事档案总表.xlsx'
    link.click()
    URL.revokeObjectURL(link.href)
    masterExport.open = false
  })
}
const shownDiff = (f: UpdateField) => f.before ? f.before + ' → ' + (f.after || '（空）') : f.after

// ---- Teacher Self-Service Link & Pending Change Requests ----
interface SelfChangeRequest {
  requestUid: string
  personUid: string
  personName: string
  kind: RecordKind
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

const selfService = reactive({
  linkOpen: false,
  requestsOpen: false,
  slug: '',
  enabled: true,
  filterStatus: 'pending' as 'pending' | 'all',
  requests: [] as SelfChangeRequest[],
})

const pendingRequestsCount = computed(() => selfService.requests.filter(r => r.status === 'pending').length)
const filteredSelfRequests = computed(() =>
  selfService.filterStatus === 'pending'
    ? selfService.requests.filter(r => r.status === 'pending')
    : selfService.requests,
)
const selfServiceUrl = computed(() =>
  selfService.slug ? `${window.location.origin}/hr/self?s=${encodeURIComponent(selfService.slug)}` : '',
)

async function loadSelfService() {
  if (!canAttach.value) return
  const [settings, reqData] = await Promise.all([
    schoolRequest(props.schoolUid, 'self-service/settings').catch(() => null),
    schoolRequest(props.schoolUid, 'self-service/requests').catch(() => null),
  ])
  if (isRecord(settings)) {
    selfService.slug = String(settings.slug ?? '')
    selfService.enabled = Boolean(settings.enabled)
  }
  if (isRecord(reqData) && Array.isArray(reqData.requests)) {
    selfService.requests = reqData.requests as unknown as SelfChangeRequest[]
  }
}

function openSelfServiceLink() {
  selfService.linkOpen = true
  error.value = ''
  void run(loadSelfService)
}

function openSelfServiceRequests() {
  selfService.requestsOpen = true
  error.value = ''
  void run(loadSelfService)
}

async function copySelfServiceUrl() {
  if (!selfServiceUrl.value) return
  try {
    await navigator.clipboard.writeText(selfServiceUrl.value)
    notice.value = '已复制教师自助查询链接，可发至本校教师群。'
  } catch {
    notice.value = '请选中链接框中的地址复制。'
  }
}

function toggleSelfServiceEnabled() {
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'self-service/settings', {
      method: 'PUT',
      body: { enabled: !selfService.enabled },
    })
    if (isRecord(res)) {
      selfService.enabled = Boolean(res.enabled)
      selfService.slug = String(res.slug ?? selfService.slug)
      notice.value = selfService.enabled ? '已开启教师自助查询与提交。' : '已暂停教师自助查询与提交。'
    }
  })
}

async function resetSelfServiceSlug() {
  if (!await confirmAction({
    title: '重置全校教师自助查询链接？',
    message: '重置后，已经发到教师群或印成二维码的旧链接立即失效，教师需使用新链接。',
    confirm: '确认重置',
    danger: true,
  })) return
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'self-service/settings', {
      method: 'PUT',
      body: { resetSlug: true },
    })
    if (isRecord(res)) {
      selfService.slug = String(res.slug ?? '')
      notice.value = '自助查询链接已重置，旧链接已失效。'
    }
  })
}

function requestDiffs(req: SelfChangeRequest): { field: string; before: string; after: string }[] {
  const ignore = new Set(['核实状态', '依据', '姓名', '身份证号码'])
  const before = req.before ?? {}
  const after = req.after ?? {}
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(k => !ignore.has(k))
  return keys
    .filter(k => req.before === null ? String(after[k] ?? '') !== '' : String(before[k] ?? '') !== String(after[k] ?? ''))
    .map(k => ({
      field: k,
      before: String(before[k] ?? '—'),
      after: String(after[k] ?? '—'),
    }))
}

function approveSelfRequest(req: SelfChangeRequest) {
  void run(async () => {
    await schoolRequest(props.schoolUid, `self-service/requests/${encodeURIComponent(req.requestUid)}/approve`, {
      method: 'POST',
      body: {},
    })
    notice.value = `已确认采纳 ${req.personName} 的${kindLabels[req.kind]}修改。`
    completenessTick.value += 1
    await Promise.all([loadSelfService(), loadSheetAndPeople(), loadRecords(), refreshIncompleteBadge()])
  })
}

async function approveAllSelfRequests() {
  if (!await confirmAction({
    title: `一键采纳全部 ${pendingRequestsCount.value} 条教师修改申请？`,
    message: '采纳后将直接写入对应教师的人事档案；如个别申请与现有记录冲突将被跳过并提示。',
    confirm: '全部采纳',
  })) return
  void run(async () => {
    const res = await schoolRequest(props.schoolUid, 'self-service/requests/approve-all', {
      method: 'POST',
    })
    const count = isRecord(res) && typeof res.approvedCount === 'number' ? res.approvedCount : 0
    const failedCount = isRecord(res) && typeof res.failedCount === 'number' ? res.failedCount : 0
    const failures = isRecord(res) && Array.isArray(res.failures) ? res.failures.filter(isRecord) : []
    if (failedCount > 0) {
      const reasons = failures.map(f => `${String(f.personName ?? '')}（${String(f.message ?? '采纳失败')}）`).join('；')
      error.value = `有 ${failedCount} 条未能采纳：${reasons}`
      if (count > 0) notice.value = `已采纳 ${count} 条教师修改，其余 ${failedCount} 条请查看错误提示。`
    } else {
      notice.value = `已一键确认采纳 ${count} 条教师提交的修改。`
    }
    completenessTick.value += 1
    await Promise.all([loadSelfService(), loadSheetAndPeople(), loadRecords(), refreshIncompleteBadge()])
  })
}

async function rejectSelfRequest(req: SelfChangeRequest) {
  const reason = await askReason({
    title: `驳回 ${req.personName} 的${kindLabels[req.kind]}修改申请？`,
    confirm: '确认驳回',
    label: '驳回说明',
    placeholder: '例如：毕业日期与毕业证原件不符，请核对后重新提交',
  })
  if (reason === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, `self-service/requests/${encodeURIComponent(req.requestUid)}/reject`, {
      method: 'POST',
      body: { note: reason },
    })
    notice.value = `已驳回 ${req.personName} 的修改申请。`
    await loadSelfService()
  })
}

onMounted(() => {
  void run(async () => {
    await loadSheetAndPeople()
    const terms = await schoolRequest(props.schoolUid, 'academic-terms').catch(() => [])
    if (Array.isArray(terms)) academicTerms.value = terms.filter(isRecord) as unknown as typeof academicTerms.value
    const custom = await schoolRequest(props.schoolUid, 'custom-fields').catch(() => null)
    if (isRecord(custom) && Array.isArray(custom.fields)) customFields.value = custom.fields.filter(isRecord) as unknown as CustomField[]
    await Promise.all([loadRecords(), loadSelfService(), refreshIncompleteBadge(), loadReminders()])
  })
})
</script>

<template>
  <section class="records-page" aria-label="人事档案">
    <p v-if="error && !editing && !batchUpdate.open && !identityEdit.open && !teachingEdit.open && !selfService.linkOpen && !selfService.requestsOpen" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="records-mode-bar" role="tablist" aria-label="人事档案视图">
      <button
        type="button"
        role="tab"
        :aria-selected="viewMode === 'sheet'"
        :class="['mode-tab', viewMode === 'sheet' ? 'is-active' : '']"
        @click="viewMode = 'sheet'"
      >
        档案总表
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="viewMode === 'completeness'"
        :class="['mode-tab', viewMode === 'completeness' ? 'is-active' : '']"
        @click="viewMode = 'completeness'"
      >
        缺漏核查
        <span
          v-if="incompleteCount !== null"
          :class="['mode-badge', incompleteCount === 0 ? 'is-ok' : 'is-warn']"
        >
          {{ incompleteCount === 0 ? '齐备' : `${incompleteCount} 人有缺项` }}
        </span>
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="viewMode === 'reminders'"
        :class="['mode-tab', viewMode === 'reminders' ? 'is-active' : '']"
        @click="viewMode = 'reminders'; void loadReminders()"
      >
        晋小档与人薪提醒
        <span v-if="reminderTotalCount > 0" class="mode-badge is-warn">{{ reminderTotalCount }} 项提醒</span>
      </button>
    </div>

    <div v-if="viewMode === 'reminders'" class="hr-reminders-panel">
      <div class="ui-panel-head" style="margin-bottom:0.75rem;">
        <div>
          <h2 style="margin:0;font-size:1rem;">{{ promotionYear }} 年专业技术岗晋小档提醒</h2>
          <p class="ui-muted" style="margin:0.25rem 0 0;font-size:0.85rem;">仅统计在职专业技术岗层级内晋档（初级满2年、中级满3年、高级满4年；跨大类与管理/工勤岗不提醒；考核不合格顺延1年，无记录默认合格）。</p>
        </div>
        <div class="ui-actions">
          <ElButton size="small" @click="promotionYear -= 1; void loadReminders()">{{ promotionYear - 1 }}年</ElButton>
          <ElButton size="small" @click="promotionYear = new Date().getFullYear(); void loadReminders()">今年</ElButton>
          <ElButton size="small" @click="promotionYear += 1; void loadReminders()">{{ promotionYear + 1 }}年</ElButton>
        </div>
      </div>

      <table v-if="promotionItems.length" class="ui-table">
        <thead>
          <tr><th>姓名</th><th>大类</th><th>当前级别</th><th>拟进级别</th><th>聘用时间</th><th>满期月份</th><th>状态</th><th>操作</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in promotionItems" :key="item.personUid">
            <td>{{ item.name }}</td>
            <td>{{ item.category }}</td>
            <td>{{ item.fromLevel }}</td>
            <td><strong>{{ item.toLevel }}</strong></td>
            <td>{{ item.appointedSince }}</td>
            <td>{{ item.dueMonth }}<span v-if="item.unqualifiedYears > 0" class="ui-muted">（含{{ item.unqualifiedYears }}年不合格顺延）</span></td>
            <td>{{ item.status === 'overdue' ? '往年超期未进' : item.status === 'reached' ? '已满年限' : '年内将满' }}</td>
            <td><ElButton size="small" link type="primary" @click="openFromCompleteness({ personUid: item.personUid })">查看档案</ElButton></td>
          </tr>
        </tbody>
      </table>
      <p v-else class="ui-muted">{{ promotionYear }} 年暂无达到层级内晋小档年限的专业技术岗人员。</p>

      <div v-if="promotionMissing.length" style="margin-top:0.75rem;">
        <p class="ui-muted" style="font-size:0.88rem;">
          以下 {{ promotionMissing.length }} 人缺少“岗位等级聘用时间”，暂无法核算进档年限：
          <span v-for="(m, idx) in promotionMissing" :key="m.personUid">
            {{ idx ? '、' : '' }}<a href="#" @click.prevent="openFromCompleteness({ personUid: m.personUid })">{{ m.name }}（{{ m.fromLevel }}）</a>
          </span>
        </p>
      </div>

      <div v-if="hrReconcile && hrReconcile.period" style="margin-top:1.25rem;padding-top:1rem;border-top:1px solid var(--ui-border,#e5e7eb);">
        <h2 style="margin:0 0 0.5rem;font-size:1rem;">人薪核对提醒（对比 {{ hrReconcile.period }} 月工资，不含工资金额）</h2>
        <p v-if="!hrReconcile.pendingCashout.length && !hrReconcile.payrollAhead.length && !hrReconcile.highRiskRetiredPaid.length && !hrReconcile.activeNotPaid.length && !hrReconcile.paidNoHrRecord.length" class="ui-muted">
          当前月份人事档案与工资名单及执行档次一致。
        </p>
        <div v-if="hrReconcile.highRiskRetiredPaid.length" style="margin-bottom:0.75rem;">
          <strong style="color:#b91c1c;">高风险：已退休/调出仍在发工资（{{ hrReconcile.highRiskRetiredPaid.length }} 人）</strong>
          <ul style="margin:0.25rem 0 0 1.25rem;">
            <li v-for="r in hrReconcile.highRiskRetiredPaid" :key="r.personUid">
              <a href="#" @click.prevent="openFromCompleteness({ personUid: r.personUid })">{{ r.name }}</a>（人事状态：{{ r.hrStatus }}）
            </li>
          </ul>
        </div>
        <div v-if="hrReconcile.pendingCashout.length" style="margin-bottom:0.75rem;">
          <strong>已聘未兑资 / 待兑现（{{ hrReconcile.pendingCashout.length }} 人）</strong>
          <ul style="margin:0.25rem 0 0 1.25rem;">
            <li v-for="r in hrReconcile.pendingCashout" :key="r.personUid">
              <a href="#" @click.prevent="openFromCompleteness({ personUid: r.personUid })">{{ r.name }}</a>：人事现聘 {{ r.hrPostLevel }}（{{ r.appointedSince || '未填时间' }}），工资仍按 {{ r.payrollPostLevel }} 执行
            </li>
          </ul>
        </div>
        <div v-if="hrReconcile.payrollAhead.length" style="margin-bottom:0.75rem;">
          <strong>工资已调档、人事档案待更新（{{ hrReconcile.payrollAhead.length }} 人）</strong>
          <ul style="margin:0.25rem 0 0 1.25rem;">
            <li v-for="r in hrReconcile.payrollAhead" :key="r.personUid">
              <a href="#" @click.prevent="openFromCompleteness({ personUid: r.personUid })">{{ r.name }}</a>：人事（{{ r.hrPostLevel || '未填' }} / {{ r.hrSalaryGrade || '未填' }}）→ 工资执行（{{ r.payrollPostLevel || '未匹配' }} / {{ r.payrollSalaryGrade || '未匹配' }}）
            </li>
          </ul>
        </div>
        <div v-if="hrReconcile.paidNoHrRecord.length" style="margin-bottom:0.75rem;">
          <strong>工资表有、人事未建档（{{ hrReconcile.paidNoHrRecord.length }} 人）</strong>：{{ hrReconcile.paidNoHrRecord.map(r => r.name).join('、') }}
        </div>
      </div>
    </div>

    <HrCompleteness
      v-else-if="viewMode === 'completeness'"
      :school-uid="schoolUid"
      :can-write="canAttach"
      :refresh-tick="completenessTick"
      @expired="emit('expired')"
      @open-person="openFromCompleteness"
      @open-requests="openSelfServiceRequests"
      @updated="count => { incompleteCount = count; void loadSheetAndPeople() }"
    />

    <!-- Spreadsheet rows + Right-side pd-shell personnel card (matching E:\工资报账 WorksheetView.vue) -->
    <PersonnelSheetView
      v-else
      :title="sheetTitle"
      :columns="sheetColumns"
      :rows="visibleSheetRows"
      :loading="busy"
      :selected-uid="personUid"
      :show-export="canExportMaster"
      @select="row => openPerson(row ? row.personUid : null)"
      @export="openMasterExport"
      @refresh="run(loadSheetAndPeople)"
    >
      <template #header-actions>
        <ElButton v-if="inactiveCount > 0 || showInactive" plain :type="showInactive ? 'primary' : 'default'" :disabled="busy" @click="showInactive = !showInactive">
          {{ showInactive ? '仅看在职' : `显示非在职（${inactiveCount}）` }}
        </ElButton>
        <ElButton v-if="canAttach" plain :disabled="busy" @click="openSelfServiceLink">教师自助查询链接</ElButton>
        <ElButton
          v-if="canAttach"
          :type="pendingRequestsCount > 0 ? 'warning' : 'default'"
          :plain="pendingRequestsCount === 0"
          :disabled="busy"
          @click="openSelfServiceRequests"
        >
          待确认教师修改（{{ pendingRequestsCount }}）
        </ElButton>
        <ElButton v-if="canAttach" type="primary" plain :disabled="busy" @click="openBatchUpdate">批量更新字段</ElButton>
      </template>

      <template #detail-toolbar>
        <ElButton v-if="canWrite" size="small" type="primary" plain :disabled="busy" @click="startEdit('basic', basicRec)">编辑基本资料</ElButton>
        <ElButton v-if="canWrite" size="small" plain :disabled="busy" @click="startEdit('employment', empRec)">编辑在岗</ElButton>
        <ElButton v-if="canWrite" size="small" plain :disabled="busy" @click="startEdit('appointment', appRec)">编辑岗位聘任</ElButton>
        <ElButton v-if="canAttach" size="small" plain :disabled="busy" @click="openIdentityEdit">更正姓名/证件号</ElButton>
        <ElButton v-if="canAttach" size="small" type="warning" plain :disabled="busy" @click="transferOutPerson">调出本校</ElButton>
        <ElButton v-if="canAttach" size="small" type="danger" plain :disabled="busy" @click="removePerson">删除</ElButton>
      </template>

      <template #detail-body="{ row }">
        <!-- Tab bar matching 工资报账 pd-tab-bar -->
        <div class="pd-tab-bar" role="tablist">
          <div
            v-for="(tab, i) in detailTabs"
            :key="tab.id"
            role="tab"
            :aria-selected="detailTab === tab.id"
            :class="['pd-tab', detailTab === tab.id ? 'pd-tab-active' : '']"
            @click="detailTab = tab.id"
          >
            {{ tab.label }}<span class="pd-tab-num">{{ i + 1 }}</span>
          </div>
        </div>

        <!-- Tab 1: 基本信息 (基本资料 + 编制与在岗 + 岗位聘任) -->
        <div v-if="detailTab === 'basic'" class="pd-pane">
          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">基本资料</h3>
              <div class="pd-sec-actions">
                <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('basic', basicRec)">{{ basicRec ? '编辑' : '新增' }}</ElButton>
                <ElButton v-if="basicRec" size="small" text @click="showHistory(basicRec)">历史</ElButton>
                <ElButton v-if="basicRec" size="small" text @click="attachmentsOf = basicRec">附件</ElButton>
              </div>
            </div>
            <div class="pd-kv-grid">
              <div v-for="f in fieldsOf('basic').filter(k => k !== '姓名')" :key="f" class="pd-kv">
                <span class="pd-k">{{ f }}</span>
                <span :class="['pd-v', !basicRec?.values[f] ? 'pd-muted' : '']">{{ basicRec?.values[f] || '—' }}</span>
              </div>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">编制与在岗</h3>
              <div class="pd-sec-actions">
                <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('employment', empRec)">{{ empRec ? '编辑' : '新增' }}</ElButton>
                <ElButton v-if="empRec && canWrite" size="small" text @click="verifyRecord(empRec)">核实</ElButton>
                <ElButton v-if="empRec" size="small" text @click="showHistory(empRec)">历史</ElButton>
                <ElButton v-if="empRec" size="small" text @click="attachmentsOf = empRec">附件</ElButton>
                <ElButton v-if="empRec && canWrite" size="small" text type="danger" @click="deleteRecord(empRec)">删除</ElButton>
              </div>
            </div>
            <div class="pd-kv-grid">
              <div v-for="f in fieldsOf('employment')" :key="f" class="pd-kv">
                <span class="pd-k">{{ f }}</span>
                <span :class="['pd-v', !empRec?.values[f] ? 'pd-muted' : '']">{{ empRec?.values[f] || '—' }}</span>
              </div>
              <div class="pd-kv">
                <span class="pd-k">在岗开始日期</span>
                <span :class="['pd-v', !empRec?.validFrom ? 'pd-muted' : '']">{{ empRec?.validFrom || '—' }}</span>
              </div>
              <div class="pd-kv">
                <span class="pd-k">在岗结束日期</span>
                <span :class="['pd-v', !empRec?.validTo ? 'pd-muted' : '']">{{ empRec?.validTo || '—' }}</span>
              </div>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">岗位聘任</h3>
              <div class="pd-sec-actions">
                <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('appointment', appRec)">{{ appRec ? '编辑' : '新增' }}</ElButton>
                <ElButton v-if="appRec" size="small" text @click="showHistory(appRec)">历史</ElButton>
                <ElButton v-if="appRec" size="small" text @click="attachmentsOf = appRec">附件</ElButton>
                <ElButton v-if="appRec && canWrite" size="small" text type="danger" @click="deleteRecord(appRec)">删除</ElButton>
              </div>
            </div>
            <div class="pd-kv-grid">
              <div v-for="f in fieldsOf('appointment')" :key="f" class="pd-kv">
                <span class="pd-k">{{ f }}</span>
                <span :class="['pd-v', !appRec?.values[f] ? 'pd-muted' : '']">{{ appRec?.values[f] || '—' }}</span>
              </div>
              <div class="pd-kv">
                <span class="pd-k">聘任开始日期</span>
                <span :class="['pd-v', !appRec?.validFrom ? 'pd-muted' : '']">{{ appRec?.validFrom || '—' }}</span>
              </div>
              <div class="pd-kv">
                <span class="pd-k">聘任结束日期</span>
                <span :class="['pd-v', !appRec?.validTo ? 'pd-muted' : '']">{{ appRec?.validTo || '—' }}</span>
              </div>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">任课情况（一人多条任课记录）</h3>
              <div class="pd-sec-actions">
                <ElButton v-if="canWrite" size="small" text type="primary" @click="openTeachingEdit">维护任课</ElButton>
                <ElButton size="small" text type="primary" @click="navigate({ name: 'school', schoolUid, page: 'records', sub: 'teaching' })">前往任课情况</ElButton>
              </div>
            </div>
            <div v-if="!teachingRecs.length" class="pd-muted pd-empty-tip">暂无任课记录（可由教师在自助端填报直接入库，或点右上角“维护任课”录入）</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>学期</th><th>年级</th><th>班级</th><th>学科</th><th>周课时</th><th>班主任</th><th>历史</th></tr>
                </thead>
                <tbody>
                  <tr v-for="t in teachingRecs" :key="t.recordUid">
                    <td>{{ termLabelOf(t.values.学期编号) }}</td>
                    <td>{{ t.values.年级 || '—' }}</td>
                    <td>{{ t.values.班级 || '—' }}</td>
                    <td>{{ t.values.学科 || '—' }}</td>
                    <td>{{ t.values.周课时 ?? '—' }} 节</td>
                    <td>{{ t.values.是否班主任 || '否' }}</td>
                    <td><ElButton size="small" text @click="showHistory(t)">历史</ElButton></td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">历年年度考核结果</h3>
              <div class="pd-sec-actions">
                <ElButton size="small" text type="primary" @click="navigate({ name: 'school', schoolUid, page: 'assessment', sub: null })">前往年度考核</ElButton>
              </div>
            </div>
            <div v-if="!personAssessments.length" class="pd-muted pd-empty-tip">暂无已保存的年度考核记录</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>考核年度</th><th>考核等次</th><th>状态</th><th>备注</th><th>更新时间</th></tr>
                </thead>
                <tbody>
                  <tr v-for="a in personAssessments" :key="a.year">
                    <td><b>{{ a.year }} 年度</b></td>
                    <td>{{ a.grade }}</td>
                    <td>{{ a.finalized ? '已定稿' : '未定稿' }}</td>
                    <td>{{ a.remark || '—' }}</td>
                    <td>{{ a.updatedAt.slice(0, 10) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- Tab 2: 学历职称 -->
        <div v-else-if="detailTab === 'edu'" class="pd-pane">
          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">学历记录</h3>
              <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('education')">+ 新增学历</ElButton>
            </div>
            <div v-if="!eduRecs.length" class="pd-muted pd-empty-tip">暂无学历记录</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>学习形式</th><th>学历</th><th>毕业日期</th><th>毕业院校</th><th>专业</th><th>核实</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in eduRecs" :key="r.recordUid">
                    <td>{{ r.values.学习形式 || '—' }}</td>
                    <td>{{ r.values.学历 || '—' }}</td>
                    <td>{{ r.values.毕业日期 || '—' }}</td>
                    <td>{{ r.values.毕业院校 || '—' }}</td>
                    <td>{{ r.values.专业 || '—' }}</td>
                    <td>{{ r.values.核实状态 || '—' }}</td>
                    <td class="pd-td-actions">
                      <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('education', r)">编辑</ElButton>
                      <ElButton v-if="canWrite" size="small" text @click="verifyRecord(r)">核实</ElButton>
                      <ElButton size="small" text @click="showHistory(r)">历史</ElButton>
                      <ElButton size="small" text @click="attachmentsOf = r">附件</ElButton>
                      <ElButton v-if="canWrite" size="small" text type="danger" @click="deleteRecord(r)">删除</ElButton>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">职称信息</h3>
              <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('title')">+ 新增职称</ElButton>
            </div>
            <div v-if="!titleRecs.length" class="pd-muted pd-empty-tip">暂无职称记录</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>职称</th><th>学科</th><th>获得日期</th><th>评审单位</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in titleRecs" :key="r.recordUid">
                    <td>{{ r.values.职称 || '—' }}</td>
                    <td>{{ r.values.学科 || '—' }}</td>
                    <td>{{ r.values.获得日期 || '—' }}</td>
                    <td>{{ r.values.评审单位 || '—' }}</td>
                    <td class="pd-td-actions">
                      <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('title', r)">编辑</ElButton>
                      <ElButton size="small" text @click="showHistory(r)">历史</ElButton>
                      <ElButton size="small" text @click="attachmentsOf = r">附件</ElButton>
                      <ElButton v-if="canWrite" size="small" text type="danger" @click="deleteRecord(r)">删除</ElButton>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- Tab 3: 教师资格 -->
        <div v-else-if="detailTab === 'cert'" class="pd-pane">
          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">教师资格证</h3>
              <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('credential')">+ 新增教师资格</ElButton>
            </div>
            <div v-if="!credRecs.length" class="pd-muted pd-empty-tip">无教师资格记录</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>学段</th><th>学科</th><th>证书号码</th><th>证书状态</th><th>核实</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in credRecs" :key="r.recordUid">
                    <td>{{ r.values.学段 || '—' }}</td>
                    <td>{{ r.values.学科 || '—' }}</td>
                    <td>{{ r.values.证书号码 || '—' }}</td>
                    <td>{{ r.values.证书状态 || '—' }}</td>
                    <td>{{ r.values.核实状态 || '—' }}</td>
                    <td class="pd-td-actions">
                      <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('credential', r)">编辑</ElButton>
                      <ElButton v-if="canWrite" size="small" text @click="verifyRecord(r)">核实</ElButton>
                      <ElButton size="small" text @click="showHistory(r)">历史</ElButton>
                      <ElButton size="small" text @click="attachmentsOf = r">附件</ElButton>
                      <ElButton v-if="canWrite" size="small" text type="danger" @click="deleteRecord(r)">删除</ElButton>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">定期注册</h3>
              <ElButton v-if="canWrite && credRecs.length" size="small" text type="primary" @click="startEdit('registration')">+ 新增注册记录</ElButton>
            </div>
            <div v-if="!regRecs.length" class="pd-muted pd-empty-tip">无定期注册记录</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>注册结论</th><th>注册生效日期</th><th>注册截止日期</th><th>办理日期</th><th>依据</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in regRecs" :key="r.recordUid">
                    <td>{{ r.values.注册结论 || '—' }}</td>
                    <td>{{ r.validFrom || '—' }}</td>
                    <td>{{ r.validTo || '—' }}</td>
                    <td>{{ r.values.办理日期 || '—' }}</td>
                    <td>{{ r.values.依据 || '—' }}</td>
                    <td class="pd-td-actions">
                      <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('registration', r)">编辑</ElButton>
                      <ElButton size="small" text @click="showHistory(r)">历史</ElButton>
                      <ElButton v-if="canWrite" size="small" text type="danger" @click="deleteRecord(r)">删除</ElButton>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- Tab 4: 工作履历 (独立分列展示，不拼接) -->
        <div v-else-if="detailTab === 'career'" class="pd-pane">
          <div class="pd-section">
            <div class="pd-sec-head">
              <h3 class="pd-section-title">工作履历</h3>
              <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('experience')">+ 新增工作履历</ElButton>
            </div>
            <div v-if="!expRecs.length" class="pd-muted pd-empty-tip">暂无工作履历</div>
            <div v-else class="pd-table-wrap">
              <table class="pd-table">
                <thead>
                  <tr><th>开始日期</th><th>结束日期</th><th>工作单位</th><th>职务岗位</th><th>经历类型</th><th>说明</th><th>核实状态</th><th>操作</th></tr>
                </thead>
                <tbody>
                  <tr v-for="r in expRecs" :key="r.recordUid">
                    <td>{{ r.validFrom || '—' }}</td>
                    <td>{{ r.validTo || '—' }}</td>
                    <td>{{ r.values.工作单位 || '—' }}</td>
                    <td>{{ r.values.职务岗位 || '—' }}</td>
                    <td>{{ r.values.经历类型 || '—' }}</td>
                    <td>{{ r.values.说明 || '—' }}</td>
                    <td>{{ r.values.核实状态 || '—' }}</td>
                    <td class="pd-td-actions">
                      <ElButton v-if="canWrite" size="small" text type="primary" @click="startEdit('experience', r)">编辑</ElButton>
                      <ElButton v-if="canWrite" size="small" text @click="verifyRecord(r)">核实</ElButton>
                      <ElButton size="small" text @click="showHistory(r)">历史</ElButton>
                      <ElButton v-if="canWrite" size="small" text type="danger" @click="deleteRecord(r)">删除</ElButton>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- Tab 5: 字段详情 (All columns KV grid matching 工资报账 pd-kv-grid-wide) -->
        <div v-else class="pd-pane">
          <div class="pd-section">
            <h3 class="pd-section-title">完整字段</h3>
            <div class="pd-kv-grid pd-kv-grid-wide">
              <div v-for="col in sheetColumns.filter(c => c.id !== 'seq')" :key="col.id" class="pd-kv">
                <span class="pd-k">{{ col.header.at(-1) || col.label }}</span>
                <span :class="['pd-v', !(row.cells[col.id] ?? '').trim() ? 'pd-muted' : '']">{{ (row.cells[col.id] ?? '').trim() || '—' }}</span>
              </div>
            </div>
          </div>
        </div>
      </template>
    </PersonnelSheetView>

    <!-- Add / edit record drawer -->
    <SidePanel v-if="editing" :title="(editing.baseRevision > 0 ? '编辑' : '新增') + kindLabels[editing.kind] + (person ? ' · ' + person.name : '')" wide @close="editing = null; focusField = null">
      <form id="record-form" class="record-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="form-grid">
          <div v-for="field in fieldsOf(editing.kind)" :key="field" :class="['ui-field', focusField === field ? 'is-focus-missing' : '']">
            <label :for="'f-' + field">{{ field }}<small v-if="definitions[editing.kind].required.includes(field)" class="required">必填</small><small v-if="focusField === field" class="missing-hint">待补填</small></label>
            <select v-if="field === '学期编号'" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
              <option value="">请选择</option>
              <option v-for="term in academicTerms" :key="term.termUid" :value="term.termUid">{{ term.termName.includes(term.schoolYear) ? term.termName : term.schoolYear + ' · ' + term.termName }}</option>
            </select>
            <select v-else-if="field === '资格记录号'" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
              <option value="">请选择对应教师资格证</option>
              <option v-for="c in credRecs" :key="c.recordUid" :value="c.recordUid">{{ c.values.学段 }} · {{ c.values.学科 }}（{{ c.values.证书号码 }}）</option>
            </select>
            <select v-else-if="optionsOf(editing.kind, field)" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
              <option value="">请选择</option>
              <option v-for="option in optionsOf(editing.kind, field)" :key="option" :value="option">{{ option }}</option>
            </select>
            <DateField v-else-if="isDate(editing.kind, field)" :id="'f-' + field" v-model="form.values[field]" :disabled="busy" placeholder="如 2024-09-01，也可只写年月" />
            <ElInput v-else :id="'f-' + field" v-model="form.values[field]" :disabled="busy || (editing.kind === 'basic' && (field === '姓名' || field === '身份证号码') && editing.baseRevision > 0)" />
          </div>
          <template v-if="isPeriod">
            <div class="ui-field"><label for="f-from">{{ periodKinds[editing.kind]?.[0] }}</label><DateField id="f-from" v-model="form.validFrom" :disabled="busy" /></div>
            <div class="ui-field"><label for="f-to">{{ periodKinds[editing.kind]?.[1] }}（至今可不填）</label><DateField id="f-to" v-model="form.validTo" :disabled="busy" placeholder="如 2026-08-31" /></div>
          </template>
        </div>
        <div v-if="editing.baseRevision > 0 || !definitions[editing.kind].fields.includes('依据')" class="ui-field reason">
          <label for="f-basis">{{ editing.baseRevision > 0 ? '修改原因' : '依据' }}<small v-if="editing.baseRevision > 0" class="required">必填</small></label>
          <ElInput id="f-basis" v-model="form.basis" type="textarea" :rows="2" :disabled="busy" :placeholder="editing.baseRevision > 0 ? '例如：按毕业证更正专业名称' : '可不填，例如：依据聘任文件'" />
        </div>
        <details class="more">
          <summary>更多设置</summary>
          <div class="ui-field"><label for="f-status">记录状态</label>
            <select id="f-status" v-model="form.status" :disabled="busy"><option v-for="(name, key) in statusNames" :key="key" :value="key">{{ name }}</option></select>
            <p class="hint">一般保持“已确认”。拿不准时存为“草稿”；录错的记录改为“已作废”（不会删除）。期间类记录确认时，开始日期须写到日。</p></div>
        </details>
      </form>
      <template #footer>
        <ElButton type="primary" native-type="submit" form="record-form" :disabled="busy">保存</ElButton>
        <ElButton :disabled="busy" @click="editing = null">取消</ElButton>
      </template>
    </SidePanel>

    <SidePanel v-if="history" :title="history.title" @close="history = null">
      <ol class="history">
        <li v-for="version in history.versions" :key="version.revision">
          <strong>第 {{ version.revision }} 次</strong> · {{ new Date(version.recordedAt).toLocaleString('zh-CN') }} · {{ version.actorName }}
          <div>{{ changes(version) }}</div>
        </li>
      </ol>
    </SidePanel>

    <SidePanel v-if="attachmentsOf" :title="kindLabels[attachmentsOf.kind] + '的附件'" @close="attachmentsOf = null">
      <AttachmentPanel :key="attachmentsOf.recordUid" :school-uid="schoolUid" :base-path="'records/' + encodeURIComponent(attachmentsOf.recordUid) + '/attachments'"
        :title="kindLabels[attachmentsOf.kind] + '的附件'" :can-write="canAttach" @close="attachmentsOf = null" @expired="emit('expired')" />
    </SidePanel>

    <SidePanel v-if="identityEdit.open" title="更正姓名或身份证号码" @close="identityEdit.open = false">
      <form id="identity-edit-form" class="record-form" @submit.prevent="saveIdentityEdit">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint">仅用于修正建档或导入时的错别字、号码录错。更正后同步更新基本资料并保留不可删除的修改记录。</p>
        <div class="ui-field"><label for="id-name">姓名<small class="required">必填</small></label><ElInput id="id-name" v-model="identityEdit.name" :disabled="busy" maxlength="100" /></div>
        <div class="ui-field"><label for="id-num">18 位身份证号码<small class="required">必填</small></label><ElInput id="id-num" v-model="identityEdit.identity" :disabled="busy" maxlength="18" /></div>
        <div class="ui-field"><label for="id-reason">更正原因<small class="required">必填</small></label><ElInput id="id-reason" v-model="identityEdit.reason" type="textarea" :rows="2" :disabled="busy" placeholder="例如：初次导入姓名同音字录错，按身份证原件更正" /></div>
      </form>
      <template #footer>
        <ElButton type="primary" native-type="submit" form="identity-edit-form" :disabled="busy || !identityEdit.name.trim() || !identityEdit.reason.trim()">确认更正</ElButton>
        <ElButton :disabled="busy" @click="identityEdit.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <SidePanel v-if="batchUpdate.open" title="批量更新档案字段" wide @close="batchUpdate.open = false">
      <div class="record-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint">
          上传任意包含表头的业务表格（在编教职工基本信息登记表、年度考核结果登记表、在职人员工资花名册或人事档案总表，支持 .xlsx / .xls），勾选本次需要更新的字段列即可成批更新现有人员档案。
        </p>
        <div class="batch-bar">
          <ElButton :disabled="busy" @click="batchFileInput?.click()">选择表格文件（.xlsx / .xls）…</ElButton>
          <input ref="batchFileInput" type="file" accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel" hidden @change="pickBatchFile">
          <ElButton v-if="people.length" size="small" plain :disabled="busy" @click="openMasterExport">自选字段导出人事档案总表</ElButton>
        </div>

        <div v-if="batchUpdate.file && batchUpdate.label" class="detected-card">
          <strong>已自动识别：{{ batchUpdate.label }}</strong>
          <span>（{{ batchUpdate.file.name }} · 共 {{ batchUpdate.rowCount }} 行 · {{ batchUpdate.hasIdentity ? '按 18 位身份证号码匹配人员' : '按姓名匹配人员' }}）</span>
        </div>

        <fieldset v-if="batchUpdate.columns.length" class="batch-cols">
          <legend>
            勾选要更新的字段列（已选 {{ batchUpdate.chosen.length }} 项）
            <button type="button" class="link-btn" @click="batchUpdate.chosen = batchUpdate.columns.map(c => c.id)">全选</button>
            <button type="button" class="link-btn" @click="batchUpdate.chosen = []">清空</button>
          </legend>
          <div class="col-grid">
            <label v-for="col in batchUpdate.columns" :key="col.id" class="col-check">
              <input v-model="batchUpdate.chosen" type="checkbox" :value="col.id">
              <span>{{ col.title }}</span>
            </label>
          </div>
          <p class="hint">未勾选的列保持原档案不变；姓名与身份证号码仅用于找人，如需更正请进入个人档案点击“更正姓名/证件号”。</p>
        </fieldset>

        <div v-if="batchUpdate.columns.length">
          <ElButton type="primary" plain :disabled="busy || !batchUpdate.chosen.length" @click="previewBatchUpdate">预览将更新的内容</ElButton>
        </div>

        <div v-if="batchUpdate.plan" class="batch-plan">
          <p role="status">
            <strong>预览结果：</strong>将更新 {{ batchUpdate.plan.summary.update }} 人，无变化跳过 {{ batchUpdate.plan.summary.skip }} 人，
            同名待选择 {{ batchUpdate.plan.summary.choose }} 人，异常 {{ batchUpdate.plan.summary.error }} 行。
          </p>
          <p v-if="batchUpdate.plan.summary.error > 0" class="ui-error" role="alert">
            表格存在 {{ batchUpdate.plan.summary.error }} 行校验错误，已阻拦整表导入，请修正表格后重新上传。
          </p>
          <ul class="batch-rows">
            <li v-for="row in batchUpdate.plan.rows.filter(r => r.action !== 'skip')" :key="row.rowNumber" :class="'b-act-' + row.action">
              <div class="b-head">
                <span class="b-tag">{{ { create: '新建', update: '更新', skip: '跳过', error: '异常', choose: '待选同名' }[row.action] }}</span>
                <strong>第 {{ row.rowNumber }} 行 · {{ row.name }}</strong>
                <span v-if="row.reason" class="b-reason">{{ row.reason }}</span>
              </div>
              <div v-if="row.action === 'choose' && row.candidates" class="b-choose">
                <label>选择对应人员：
                  <select v-model="batchUpdate.resolutions[row.rowNumber]">
                    <option value="">— 请选择 —</option>
                    <option v-for="cand in row.candidates" :key="cand.personUid" :value="cand.personUid">{{ cand.name }}（{{ cand.hint || cand.personUid.slice(0, 8) }}）</option>
                  </select>
                </label>
              </div>
              <ul v-if="row.changes.length" class="b-changes">
                <li v-for="(ch, ci) in row.changes" :key="ci">
                  <strong>{{ ch.label }}</strong>：<span v-for="(f, fi) in ch.fields" :key="fi">{{ fi ? '；' : '' }}{{ f.field }}={{ shownDiff(f) }}</span>
                </li>
              </ul>
            </li>
          </ul>
        </div>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy || !canConfirmBatchUpdate" @click="applyBatchUpdate">确认更新字段</ElButton>
        <ElButton :disabled="busy" @click="batchUpdate.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <SidePanel v-if="masterExport.open" title="导出人事档案总表（自选字段）" wide @close="masterExport.open = false">
      <div class="record-form">
        <p class="hint">
          自由勾选要导出的栏目；<strong>姓名、身份证号码为必选</strong>（用于唯一识别人员，导出的表格修改后可直接通过“批量更新档案字段”导回）。教育局新增的自定义字段会自动列入下方选项。
        </p>
        <div class="batch-bar">
          <ElButton size="small" plain @click="selectAllMasterExport(true)">全选（{{ masterExport.columns.length }} 项）</ElButton>
          <ElButton size="small" plain @click="selectAllMasterExport(false)">仅保留必选</ElButton>
          <span class="hint">已选 {{ masterExport.chosen.length }} 项</span>
        </div>
        <fieldset v-for="grp in masterExportGroups" :key="grp.group" class="batch-cols">
          <legend>
            {{ grp.group }}
            <button v-if="grp.items.some(c => !c.required)" type="button" class="link-btn" @click="toggleMasterExportGroup(grp.items)">全选/取消本组</button>
          </legend>
          <div class="col-grid">
            <label v-for="col in grp.items" :key="col.id" class="col-check">
              <input v-model="masterExport.chosen" type="checkbox" :value="col.id" :disabled="col.required">
              <span>{{ col.leaf }}<strong v-if="col.required">（必选）</strong></span>
            </label>
          </div>
        </fieldset>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy || !masterExport.chosen.length" @click="downloadMasterTemplate(masterExport.chosen)">
          导出所选字段 Excel（{{ masterExport.chosen.length }} 列）
        </ElButton>
        <ElButton :disabled="busy" @click="masterExport.open = false">取消</ElButton>
      </template>
    </SidePanel>

    <!-- Teacher Self-Service Link Panel -->
    <SidePanel v-if="selfService.linkOpen" title="教师人事档案自助查询与完善链接" @close="selfService.linkOpen = false">
      <div class="record-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint">
          将下方链接发送到学校教师群，教师无需注册账号，仅需输入<strong>本人 18 位身份证号码</strong>即可核对本人人事档案、填报本学期任课（直接入库）或提交个人资料修改（待人事确认采纳）。
        </p>
        <div class="self-link-box">
          <div class="self-link-status">
            <span>当前状态：</span>
            <strong :class="selfService.enabled ? 'is-on' : 'is-off'">{{ selfService.enabled ? '已开启自助查询与提交' : '已暂停自助查询' }}</strong>
          </div>
          <QrCodeBox
            :url="selfServiceUrl"
            caption="教师扫码即可自助查询档案、填报任课或提交修改"
            download-name="教师自助查询与填报二维码"
          />
          <label class="ui-field">
            <span>学校专属自助查询地址</span>
            <ElInput :model-value="selfServiceUrl" readonly />
          </label>
          <div class="batch-bar">
            <ElButton type="primary" :disabled="!selfServiceUrl" @click="copySelfServiceUrl">复制链接</ElButton>
            <ElButton :disabled="busy" @click="toggleSelfServiceEnabled">
              {{ selfService.enabled ? '暂停自助查询' : '开启自助查询' }}
            </ElButton>
            <ElButton :disabled="busy" @click="resetSelfServiceSlug">重置链接（旧链接失效）</ElButton>
          </div>
        </div>
      </div>
      <template #footer>
        <ElButton @click="selfService.linkOpen = false">关闭</ElButton>
      </template>
    </SidePanel>

    <!-- Pending Teacher Change Requests Review Panel -->
    <SidePanel v-if="selfService.requestsOpen" title="教师自助提交 · 待人事确认" wide @close="selfService.requestsOpen = false">
      <div class="record-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="self-req-toolbar">
          <div class="batch-bar">
            <ElButton
              size="small"
              :type="selfService.filterStatus === 'pending' ? 'primary' : 'default'"
              @click="selfService.filterStatus = 'pending'"
            >
              待确认（{{ pendingRequestsCount }}）
            </ElButton>
            <ElButton
              size="small"
              :type="selfService.filterStatus === 'all' ? 'primary' : 'default'"
              @click="selfService.filterStatus = 'all'"
            >
              全部提交记录（{{ selfService.requests.length }}）
            </ElButton>
          </div>
          <ElButton
            v-if="pendingRequestsCount > 1"
            size="small"
            type="success"
            :disabled="busy"
            @click="approveAllSelfRequests"
          >
            一键全部采纳（{{ pendingRequestsCount }} 条）
          </ElButton>
        </div>

        <p v-if="!filteredSelfRequests.length" class="hint">
          {{ selfService.filterStatus === 'pending' ? '当前没有待确认的教师修改申请。' : '暂无教师自助提交记录。' }}
        </p>
        <ul v-else class="self-req-list">
          <li v-for="req in filteredSelfRequests" :key="req.requestUid" class="self-req-card">
            <div class="self-req-card-head">
              <div class="b-head">
                <button type="button" class="link-btn" style="margin-left: 0; font-weight: 600; font-size: 0.95rem" @click="openPerson(req.personUid); selfService.requestsOpen = false">
                  {{ req.personName }}
                </button>
                <span class="b-tag">{{ kindLabels[req.kind] }} · {{ req.targetRecordUid ? '修改' : '新增' }}</span>
                <span class="self-req-pill" :class="`is-${req.status}`">
                  {{ req.status === 'pending' ? '待人事确认' : req.status === 'approved' ? '已采纳' : '已驳回' }}
                </span>
              </div>
              <span class="hint">{{ req.submittedAt.slice(0, 19).replace('T', ' ') }}</span>
            </div>

            <div class="self-req-diffs">
              <div v-if="req.validFrom || req.validTo" class="self-req-diff-item">
                <span class="self-req-k">起止日期：</span>
                <span class="self-req-after">{{ req.validFrom || '—' }} 至 {{ req.validTo || '至今' }}</span>
              </div>
              <div v-for="d in requestDiffs(req)" :key="d.field" class="self-req-diff-item">
                <span class="self-req-k">{{ d.field }}：</span>
                <template v-if="req.before !== null">
                  <span class="self-req-before">{{ d.before }}</span>
                  <span>→</span>
                </template>
                <span class="self-req-after">{{ d.after }}</span>
              </div>
            </div>

            <div v-if="req.status === 'pending'" class="self-req-actions">
              <ElButton size="small" type="primary" :disabled="busy" @click="approveSelfRequest(req)">确认采纳</ElButton>
              <ElButton size="small" type="danger" plain :disabled="busy" @click="rejectSelfRequest(req)">驳回</ElButton>
            </div>
            <div v-else-if="req.reviewedAt" class="hint" style="font-size: 0.8rem">
              {{ req.reviewedByName || '人事' }} 于 {{ req.reviewedAt.slice(0, 19).replace('T', ' ') }} 处理
              <span v-if="req.reviewNote"> · 说明：{{ req.reviewNote }}</span>
            </div>
          </li>
        </ul>
      </div>
      <template #footer>
        <ElButton @click="selfService.requestsOpen = false">关闭</ElButton>
      </template>
    </SidePanel>

    <!-- HR Teaching Multi-Row Maintenance Panel -->
    <SidePanel v-if="teachingEdit.open" :title="(person?.name ?? '') + ' · 任课情况维护'" wide @close="teachingEdit.open = false">
      <div class="record-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p class="hint">
          可在此直接增删或修改该教师的任课明细；若点击“清空本学期任课”并保存，该教师即可在自助端重新填报本学期任课。
        </p>
        <label class="ui-field">
          <span>选择教务学期</span>
          <select v-model="teachingEdit.termUid" @change="loadTeachingEditRowsForTerm(teachingEdit.termUid)">
            <option v-for="t in academicTerms" :key="t.termUid" :value="t.termUid">{{ t.termName }}（{{ t.schoolYear }}）</option>
          </select>
        </label>
        <div class="batch-bar">
          <ElButton size="small" type="primary" plain @click="addTeachingEditRow">+ 添加一条任课</ElButton>
          <ElButton v-if="teachingEdit.rows.length" size="small" type="warning" plain @click="teachingEdit.rows = []">
            清空本学期任课（解锁重填）
          </ElButton>
        </div>
        <table v-if="teachingEdit.rows.length" class="pd-table">
          <thead>
            <tr>
              <th>年级</th>
              <th>班级</th>
              <th>学科</th>
              <th style="width: 5.5rem">周课时</th>
              <th style="width: 6.5rem">是否班主任</th>
              <th style="width: 4rem">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, idx) in teachingEdit.rows" :key="idx">
              <td><ElInput v-model="r.年级" size="small" placeholder="如：三年级" /></td>
              <td><ElInput v-model="r.班级" size="small" placeholder="如：2班" /></td>
              <td><ElInput v-model="r.学科" size="small" placeholder="如：数学" /></td>
              <td><ElInput v-model.number="r.周课时" type="number" size="small" /></td>
              <td>
                <select v-model="r.是否班主任">
                  <option value="否">否</option>
                  <option value="是">是</option>
                </select>
              </td>
              <td>
                <ElButton size="small" type="danger" text @click="teachingEdit.rows.splice(idx, 1)">删除</ElButton>
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="hint">当前学期无任课记录（保存后该教师可在自助端重新填报）。</p>
      </div>
      <template #footer>
        <ElButton type="primary" :disabled="busy" @click="saveTeachingEdit">保存任课信息</ElButton>
        <ElButton :disabled="busy" @click="teachingEdit.open = false">取消</ElButton>
      </template>
    </SidePanel>
  </section>
</template>

<style scoped>
.records-page { display: grid; gap: 0.75rem; }
.records-mode-bar { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: center; border-bottom: 1px solid var(--ui-border, #e5e7eb); padding-bottom: 0.45rem; }
.mode-tab { border: 1px solid transparent; background: transparent; color: #4b5563; border-radius: 6px; padding: 0.38rem 0.85rem; font: inherit; font-size: 0.9rem; font-weight: 500; cursor: pointer; display: inline-flex; align-items: center; gap: 0.45rem; }
.mode-tab:hover { background: #f3f4f6; color: #111827; }
.mode-tab.is-active { background: #eff6ff; border-color: #bfdbfe; color: #1d4ed8; font-weight: 600; }
.mode-badge { font-size: 0.75rem; padding: 1px 7px; border-radius: 999px; font-weight: 600; }
.mode-badge.is-warn { background: #fee2e2; color: #b91c1c; }
.mode-badge.is-ok { background: #d1fae5; color: #047857; }
.is-focus-missing { background: #fffbeb; border: 1px solid #f59e0b; border-radius: 6px; padding: 0.45rem 0.55rem; }
.missing-hint { margin-left: 0.4rem; padding: 0 5px; border-radius: 4px; background: #fef3c7; color: #b45309; font-weight: 600; }
.records-page select { min-height: 36px; padding: 0.35rem 0.55rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: 4px; width: 100%; }
.hint { margin: 0; color: var(--ui-text-3, #6b7280); font-size: 0.875rem; }

/* Inner pd-* styles for the custom detail-body slot inside PersonnelSheetView */
.pd-tab-bar {
  display: flex;
  border-bottom: 1px solid #e5e7eb;
  background: #fff;
  padding: 0 12px;
  flex-wrap: wrap;
}
.pd-tab {
  padding: 9px 12px 10px;
  font-size: 12.5px;
  color: #374151;
  cursor: pointer;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  user-select: none;
}
.pd-tab:hover { color: #1f2937; }
.pd-tab-active {
  color: #2f54eb;
  border-bottom-color: #2f54eb;
  font-weight: 600;
}
.pd-tab-num {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 10px;
  color: #9ca3af;
  background: #f3f4f6;
  border-radius: 3px;
  padding: 1px 4px;
}
.pd-tab-active .pd-tab-num { background: #e7eefe; color: #2f54eb; }

.pd-pane { padding: 0 0 8px; }
.pd-section { padding: 12px 16px 10px; border-bottom: 1px solid #e5e7eb; }
.pd-section:last-child { border-bottom: none; }
.pd-sec-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; gap: 8px; }
.pd-section-title { margin: 0; font-size: 12.5px; font-weight: 600; color: #374151; }
.pd-sec-actions { display: flex; gap: 2px; align-items: center; }

.pd-kv-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(195px, 1fr)); gap: 0; }
.pd-kv-grid-wide { grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); }
.pd-kv { display: grid; grid-template-columns: auto 1fr; align-items: baseline; gap: 0 8px; padding: 5px 6px; border-bottom: 1px solid #e5e7eb; }
.pd-k { font-size: 11.5px; color: #6b7280; font-weight: 500; white-space: nowrap; }
.pd-v { font-size: 12.5px; color: #1f2937; word-break: break-all; min-width: 0; white-space: pre-line; }
.pd-muted { color: #9ca3af !important; }
.pd-empty-tip { font-size: 12px; padding: 6px 0; }

.pd-table-wrap { overflow-x: auto; }
.pd-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.pd-table th, .pd-table td { padding: 5px 8px; text-align: left; border-bottom: 1px solid #e5e7eb; white-space: nowrap; }
.pd-table th { font-size: 11px; font-weight: 500; color: #6b7280; background: #f3f4f6; }
.pd-table td { color: #1f2937; }
.pd-td-actions { display: flex; gap: 2px; }

.pd-timeline { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; }
.pd-tl-item { display: flex; align-items: center; gap: 12px; padding: 8px 0; border-bottom: 1px solid #e5e7eb; }
.pd-tl-item:last-child { border-bottom: none; }
.pd-tl-when { font-size: 11px; font-family: ui-monospace, Consolas, monospace; color: #6b7280; white-space: nowrap; min-width: 110px; }
.pd-tl-body { flex: 1; min-width: 0; font-size: 12.5px; }
.pd-tl-where { color: #1f2937; font-weight: 500; }
.pd-tl-role { color: #374151; }
.pd-tl-note { margin-top: 2px; font-size: 11.5px; color: #6b7280; }
.pd-tl-actions { display: flex; gap: 2px; }

.record-form { display: grid; gap: 0.75rem; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.75rem 1rem; }
.required { margin-left: 0.35rem; color: var(--ui-danger, #b91c1c); font-weight: normal; }
.more summary { cursor: pointer; color: var(--ui-text-3, #6b7280); }
.more .ui-field { margin-top: 0.5rem; }
.history { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }

.batch-bar { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.detected-card { padding: 0.55rem 0.75rem; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; font-size: 0.875rem; }
.batch-cols { border: 1px solid var(--ui-border, #e5e7eb); border-radius: 6px; padding: 0.65rem 0.8rem; display: grid; gap: 0.5rem; }
.link-btn { margin-left: 0.5rem; border: 0; background: none; color: var(--ui-brand, #1d4ed8); cursor: pointer; font: inherit; font-size: 0.82rem; padding: 0; }
.col-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(11rem, 1fr)); gap: 0.35rem 0.65rem; }
.col-check { display: flex; gap: 0.35rem; align-items: center; font-size: 0.875rem; }
.batch-plan { display: grid; gap: 0.5rem; }
.batch-rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; max-height: 40vh; overflow: auto; }
.batch-rows > li { padding: 0.45rem 0.6rem; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 6px; font-size: 0.85rem; }
.b-head { display: flex; flex-wrap: wrap; gap: 0.45rem; align-items: center; }
.b-tag { padding: 1px 6px; border-radius: 4px; font-size: 0.78rem; background: #e5e7eb; }
.b-act-update .b-tag { background: var(--ui-brand-soft, #dbeafe); color: var(--ui-brand, #1d4ed8); }
.b-act-error .b-tag { background: #fee2e2; color: #b91c1c; }
.b-act-choose .b-tag { background: #fef3c7; color: #92400e; }
.b-reason { color: #b45309; }
.b-choose { margin-top: 0.35rem; }
.b-changes { margin: 0.25rem 0 0; padding-left: 1.1rem; }

.self-link-box { display: grid; gap: 0.75rem; padding: 0.85rem; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; background: #f9fafb; }
.self-link-status .is-on { color: #047857; }
.self-link-status .is-off { color: #b91c1c; }
.self-req-toolbar { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
.self-req-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.65rem; }
.self-req-card { border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; padding: 0.75rem 0.9rem; display: grid; gap: 0.55rem; background: #fff; }
.self-req-card-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.4rem; }
.self-req-pill { padding: 1px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
.self-req-pill.is-pending { background: #fef3c7; color: #b45309; }
.self-req-pill.is-approved { background: #d1fae5; color: #047857; }
.self-req-pill.is-rejected { background: #fee2e2; color: #b91c1c; }
.self-req-diffs { background: #f9fafb; padding: 0.5rem 0.65rem; border-radius: 6px; display: grid; gap: 0.25rem; font-size: 0.85rem; }
.self-req-diff-item { display: flex; flex-wrap: wrap; gap: 0.35rem; align-items: center; }
.self-req-k { color: #4b5563; font-weight: 500; }
.self-req-before { color: #9ca3af; text-decoration: line-through; }
.self-req-after { color: #047857; font-weight: 600; }
.self-req-actions { display: flex; gap: 0.5rem; }

@media (max-width: 760px) {
  .form-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
