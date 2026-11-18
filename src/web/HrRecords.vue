<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import DateField from './DateField.vue'
import ToastNotice from './ToastNotice.vue'
import { askReason } from './dialog'
import AttachmentPanel from './AttachmentPanel.vue'
import GenericTable, { type Column } from './GenericTable.vue'
import SidePanel from './SidePanel.vue'
import { isRecord } from './api'
import { navigate, route } from './router'
import { dateFields, definitions, fieldOptions, kindLabels, recordKinds, type RecordKind } from '../shared/profile-fields'
import { describeSchoolError, schoolRequest } from './school-api'

// 人事档案 (UX round 1, 2026-11-18): a searchable people list; clicking a person opens their file at its own address
// (/w/school/<school>/records/<person>), grouped by record kind with a table of contents. Adding or editing a record opens
// a side panel that asks only for the business fields: the record's validity period is asked only for kinds that are
// periods (编制与在岗, 岗位聘任, 资格注册, 任教安排, 工作履历), its date precision follows from how the date is typed,
// status defaults to 已确认 (draft and void sit under 更多设置), and a reason is required only when changing a record.
const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()

interface Person { personUid: string; name: string; identity: string | null; status: string | null }
interface Rec {
  recordUid: string; personUid: string; kind: RecordKind; revision: number; status: string; datePrecision: string
  validFrom: string | null; validTo: string | null; values: Record<string, unknown>; basis: string
}
interface Version { revision: number; before: Record<string, unknown> | null; after: Record<string, unknown>; actorName: string; recordedAt: string }

const statusNames: Record<string, string> = { draft: '草稿', confirmed: '已确认', voided: '已作废' }
const periodKinds: Partial<Record<RecordKind, [string, string]>> = {
  employment: ['在岗开始日期', '在岗结束日期'], appointment: ['聘任开始日期', '聘任结束日期'], registration: ['注册生效日期', '注册截止日期'],
  teaching: ['任教开始日期', '任教结束日期'], experience: ['开始日期', '结束日期'],
}
const canWrite = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin') || props.roles.includes('school_academic'))
const canAttach = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin'))
const academicTerms = ref<{ termUid: string; termName: string; schoolYear: string }[]>([])
// The region's own fields (人事设置, 2026-11-18) follow the standard ones of their kind.
interface CustomField { kind: RecordKind; name: string; type: 'text' | 'number' | 'date' | 'select'; options: string[] }
const customFields = ref<CustomField[]>([])
const fieldsOf = (kind: RecordKind) => [...definitions[kind].fields, ...customFields.value.filter(field => field.kind === kind).map(field => field.name)]
const customOf = (kind: RecordKind, name: string) => customFields.value.find(field => field.kind === kind && field.name === name)
const optionsOf = (kind: RecordKind, name: string) => fieldOptions[name] ?? (customOf(kind, name)?.type === 'select' ? customOf(kind, name)?.options : undefined)
const isDate = (kind: RecordKind, name: string) => dateFields.includes(name) || customOf(kind, name)?.type === 'date'

const people = ref<Person[]>([])
const records = ref<Rec[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')

// ---- Which person: from the address ----
const personUid = computed(() => { const r = route.value; return r.name === 'school' && r.page === 'records' ? r.sub : null })
const person = computed(() => people.value.find(item => item.personUid === personUid.value))
const openPerson = (uid: string | null) => navigate({ name: 'school', schoolUid: props.schoolUid, page: 'records', sub: uid })

// ---- People list ----
const search = ref('')
const statusFilter = ref('')
const statuses = computed(() => [...new Set(people.value.map(item => item.status).filter((value): value is string => Boolean(value)))])
const shownPeople = computed(() => people.value.filter(item => (!search.value.trim() || item.name.includes(search.value.trim()))
  && (!statusFilter.value || (statusFilter.value === '未登记' ? !item.status : item.status === statusFilter.value))))
const peopleColumns: Column[] = [{ key: 'name', label: '姓名' }, { key: 'identity', label: '证件号码' }, { key: 'status', label: '人员状态', format: value => value ? String(value) : '未登记' }]

// ---- One person's file ----
const sections = computed(() => recordKinds.map(kind => ({ kind, records: records.value.filter(record => record.kind === kind) })))
const recordColumns: Column[] = [
  { key: 'summary', label: '内容' },
  { key: 'period', label: '期间' },
  { key: 'status', label: '状态', format: value => statusNames[String(value)] ?? String(value) },
  { key: 'verifyState', label: '核实' },
]
const rowsOf = (list: Rec[]) => list.map(record => ({
  ...record,
  summary: Object.entries(record.values).filter(([key, value]) => key !== '身份证号码' && key !== '核实状态' && value !== '' && value !== null).slice(0, 4).map(([key, value]) => key + '：' + value).join('；') || '—',
  verifyState: String(record.values.核实状态 ?? '—'),
  period: record.validFrom ? record.validFrom + ' 至 ' + (record.validTo ?? '今') : '—',
}))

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
async function loadRecords() {
  if (!personUid.value) { records.value = []; return }
  const data = await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value) + '/records')
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected records response')
  records.value = data as unknown as Rec[]
}
watch(personUid, () => { editing.value = null; history.value = null; attachmentsOf.value = null; void run(loadRecords) })

// ---- Add / edit in a side panel ----
const editing = ref<{ recordUid: string; baseRevision: number; kind: RecordKind; record: Rec | null } | null>(null)
const form = reactive({ values: {} as Record<string, string>, status: 'confirmed', validFrom: '', validTo: '', basis: '' })
const isPeriod = computed(() => Boolean(editing.value && periodKinds[editing.value.kind]))

// Accepts 2024-09-01, 2024/9/1, 2024.9.1, 2024年9月1日, 2024-09 or 2024 and returns the stored form plus its precision.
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

function startEdit(kind: RecordKind, record?: Rec) {
  // A new record gets its id here, so a retried save is recognised by the server instead of creating a second record.
  editing.value = { recordUid: record?.recordUid ?? crypto.randomUUID(), baseRevision: record?.revision ?? 0, kind, record: record ?? null }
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
        // 2012/7/1, 2012.7.1 or 2012年7月1日 are stored as 2012-07-01 (or 2012-07 / 2012 when only that much is known).
        const date = readDate(value)
        if (!date?.value) { error.value = key + '请写成 2024-09-01、2024-09 或 2024 的形式'; return }
        values[key] = date.value
      } else values[key] = key === '周课时' || customOf(target.kind, key)?.type === 'number' ? Number(value) : value.trim()
    }
    // A kind that is not a period keeps whatever period it already had (imported records may carry one) or none.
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
      // A new record of a kind that has its own 依据 field uses that as the record's basis, so it is asked only once.
      datePrecision: precision, validFrom, validTo, basis: reason || String(values.依据 ?? '') || '新增' + kindLabels[target.kind],
    } })
    notice.value = kindLabels[target.kind] + (target.baseRevision > 0 ? '已更新。' : '已新增。')
    editing.value = null
    await loadRecords()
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
    await loadRecords()
  })
}

// ---- History and attachments, also in the side panel ----
const history = ref<{ title: string; versions: Version[] } | null>(null)
const attachmentsOf = ref<Rec | null>(null)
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
const scrollTo = (kind: RecordKind) => document.getElementById('kind-' + kind)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

onMounted(() => {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'people')
    if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected people response')
    people.value = data as unknown as Person[]
    const terms = await schoolRequest(props.schoolUid, 'academic-terms').catch(() => [])
    if (Array.isArray(terms)) academicTerms.value = terms.filter(isRecord) as unknown as typeof academicTerms.value
    const custom = await schoolRequest(props.schoolUid, 'custom-fields').catch(() => null)
    if (isRecord(custom) && Array.isArray(custom.fields)) customFields.value = custom.fields.filter(isRecord) as unknown as CustomField[]
    await loadRecords()
  })
})
</script>

<template>
  <section class="records-page" aria-label="人事档案">
    <p v-if="error && !editing" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <!-- People list -->
    <template v-if="!personUid">
      <div class="filter-bar">
        <div class="ui-field"><label for="people-search">按姓名查找</label><ElInput id="people-search" v-model="search" clearable placeholder="输入姓名" /></div>
        <div class="ui-field"><label for="people-status">人员状态</label>
          <select id="people-status" v-model="statusFilter"><option value="">全部</option><option v-for="item in statuses" :key="item" :value="item">{{ item }}</option><option value="未登记">未登记</option></select></div>
        <p class="hint">共 {{ shownPeople.length }} 人<template v-if="shownPeople.length !== people.length">（全校 {{ people.length }} 人）</template></p>
      </div>
      <p v-if="busy && !people.length" role="status">正在读取人员…</p>
      <GenericTable :columns="peopleColumns" :rows="shownPeople as unknown as Record<string, unknown>[]" :empty="people.length ? '没有符合条件的人员。' : '本校还没有人员。可以用“登记表导入导出”导入教育局的在编教职工基本信息登记表。'">
        <template #actions="{ index }">
          <ElButton size="small" type="primary" plain @click="openPerson(shownPeople[index].personUid)">查看档案</ElButton>
        </template>
      </GenericTable>
    </template>

    <!-- One person's file -->
    <template v-else>
      <div class="person-head">
        <ElButton size="small" @click="openPerson(null)">← 人员列表</ElButton>
        <h2>{{ person?.name ?? '人员' }}</h2>
        <span v-if="person?.status" class="status-tag">{{ person.status }}</span>
        <span v-if="person?.identity" class="hint">{{ person.identity }}</span>
      </div>
      <div class="person-body">
        <nav class="kind-toc" aria-label="档案目录">
          <button v-for="section in sections" :key="section.kind" type="button" @click="scrollTo(section.kind)">
            {{ kindLabels[section.kind] }}<span class="count">{{ section.records.length }}</span>
          </button>
        </nav>
        <div class="kind-sections">
          <section v-for="section in sections" :id="'kind-' + section.kind" :key="section.kind" class="ui-panel kind-section" :aria-labelledby="'kind-title-' + section.kind">
            <div class="ui-panel-head">
              <h3 :id="'kind-title-' + section.kind">{{ kindLabels[section.kind] }}</h3>
              <ElButton v-if="canWrite && !(section.kind === 'basic' && section.records.length)" size="small" :disabled="busy" @click="startEdit(section.kind)">新增</ElButton>
            </div>
            <GenericTable v-if="section.records.length" :columns="recordColumns" :rows="rowsOf(section.records)" empty="">
              <template #actions="{ index }">
                <ElButton v-if="canWrite" size="small" text type="primary" :disabled="busy" @click="startEdit(section.kind, section.records[index])">编辑</ElButton>
                <ElButton size="small" text :disabled="busy" @click="showHistory(section.records[index])">历史</ElButton>
                <ElButton v-if="canWrite && definitions[section.kind].fields.includes('核实状态')" size="small" text :disabled="busy" @click="verifyRecord(section.records[index])">核实</ElButton>
                <ElButton size="small" text :disabled="busy" @click="attachmentsOf = section.records[index]">附件</ElButton>
              </template>
            </GenericTable>
            <p v-else class="hint empty">还没有{{ kindLabels[section.kind] }}。<template v-if="canWrite">点右上角“新增”添加。</template></p>
          </section>
        </div>
      </div>
    </template>

    <!-- Add / edit -->
    <SidePanel v-if="editing" :title="(editing.baseRevision > 0 ? '编辑' : '新增') + kindLabels[editing.kind] + (person ? ' · ' + person.name : '')" wide @close="editing = null">
      <form id="record-form" class="record-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="form-grid">
          <div v-for="field in fieldsOf(editing.kind)" :key="field" class="ui-field">
            <label :for="'f-' + field">{{ field }}<small v-if="definitions[editing.kind].required.includes(field)" class="required">必填</small></label>
            <select v-if="field === '学期编号'" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
              <option value="">请选择</option>
              <option v-for="term in academicTerms" :key="term.termUid" :value="term.termUid">{{ term.schoolYear }} · {{ term.termName }}</option>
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
  </section>
</template>

<style scoped>
.records-page { display: grid; gap: 0.75rem; }
.records-page select { min-height: 40px; padding: 0.4rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); width: 100%; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar .ui-field { min-width: 12rem; }
.hint { margin: 0; color: var(--ui-text-3, #6b7280); font-size: 0.875rem; }
.person-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }
.person-head h2 { margin: 0; font-size: 1.1rem; }
.person-head .el-button { margin-left: 0; }
.status-tag { font-size: 12px; padding: 2px 8px; border-radius: 4px; background: var(--ui-brand-soft); color: var(--ui-brand); }
.person-body { display: grid; grid-template-columns: 9.5rem minmax(0, 1fr); gap: 1rem; align-items: start; }
.kind-toc { position: sticky; top: 8px; display: grid; gap: 2px; }
.kind-toc button { display: flex; justify-content: space-between; gap: 0.5rem; padding: 6px 8px; border: 0; background: none; text-align: left; cursor: pointer; border-radius: 6px; font: inherit; color: var(--ui-text); }
.kind-toc button:hover { background: var(--ui-brand-soft); }
.count { color: var(--ui-text-3, #6b7280); font-variant-numeric: tabular-nums; }
.kind-sections { display: grid; gap: 0.75rem; }
.kind-section { scroll-margin-top: 8px; }
.kind-section h3 { margin: 0; font-size: 0.95rem; }
.kind-section .empty { padding: 0.75rem 1rem; }
.record-form { display: grid; gap: 0.75rem; }
.form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.75rem 1rem; }
.required { margin-left: 0.35rem; color: var(--ui-danger, #b91c1c); font-weight: normal; }
.more summary { cursor: pointer; color: var(--ui-text-3, #6b7280); }
.more .ui-field { margin-top: 0.5rem; }
.history { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
@media (max-width: 760px) {
  .person-body { grid-template-columns: minmax(0, 1fr); }
  .kind-toc { position: static; display: flex; flex-wrap: wrap; }
  .form-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
