<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, nextTick, onMounted, reactive, ref } from 'vue'
import GenericTable, { type Column } from './GenericTable.vue'
import { isRecord } from './api'
import { dateFields, definitions, fieldOptions, kindLabels, recordKinds, type RecordKind } from '../shared/profile-fields'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()

interface Person { personUid: string; name: string; identity: string | null }
interface Rec {
  recordUid: string; personUid: string; kind: RecordKind; revision: number; status: string; datePrecision: string
  validFrom: string | null; validTo: string | null; values: Record<string, unknown>; basis: string
}
interface Version { revision: number; before: Record<string, unknown> | null; after: Record<string, unknown>; actorName: string; recordedAt: string }

const statusNames: Record<string, string> = { draft: '草稿', confirmed: '已确认', voided: '已作废' }
const precisionNames: Record<string, string> = { day: '精确到日', month: '精确到月', year: '精确到年', unknown: '日期未知' }
// Teaching arrangements need the academic terms module, which is not enabled yet; the server refuses them too.
const writableKinds = recordKinds
const canWrite = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin') || props.roles.includes('school_academic'))
const academicTerms = ref<{ termUid: string; termName: string; schoolYear: string; startDate: string | null; endDate: string | null; active: boolean }[]>([])

const people = ref<Person[]>([])
const personUid = ref('')
const records = ref<Rec[]>([])
const versions = ref<Version[] | null>(null)
const versionTitle = ref('')
const editing = ref<{ recordUid?: string; baseRevision: number; kind: RecordKind } | null>(null)
const correcting = ref(false)
const busy = ref(false)
const error = ref('')
const formPanel = ref<HTMLElement>()
const correction = reactive({ name: '', identity: '', reason: '', warning: '' })
const notice = ref('')
const form = reactive({ values: {} as Record<string, string>, status: 'confirmed', datePrecision: 'day', validFrom: '', validTo: '', basis: '' })

const person = computed(() => people.value.find(item => item.personUid === personUid.value))
const columns: Column[] = [
  { key: 'kind', label: '类别', format: value => kindLabels[value as RecordKind] ?? String(value) },
  { key: 'summary', label: '内容' },
  { key: 'status', label: '状态', format: value => statusNames[String(value)] ?? String(value) },
  { key: 'period', label: '有效期间' },
  { key: 'revision', label: '版本' },
]
const rows = computed(() => records.value.map(record => ({
  ...record,
  summary: Object.entries(record.values).filter(([key]) => key !== '身份证号码').slice(0, 4).map(([key, value]) => key + '：' + value).join('；'),
  period: record.validFrom ? record.validFrom + ' 至 ' + (record.validTo ?? '至今') : '—',
})))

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

async function loadRecords() {
  if (!personUid.value) { records.value = []; return }
  const data = await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value) + '/records')
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected records response')
  records.value = data as unknown as Rec[]
}

function selectPerson(event: Event) {
  if (!(event.currentTarget instanceof HTMLSelectElement)) return
  personUid.value = event.currentTarget.value
  editing.value = null
  versions.value = null
  void run(loadRecords)
}

function startEdit(kind: RecordKind, record?: Rec) {
  // A new record gets its id here, so a retried submit is recognised by the server instead of creating a second record.
  editing.value = { recordUid: record?.recordUid ?? crypto.randomUUID(), baseRevision: record?.revision ?? 0, kind }
  versions.value = null
  error.value = ''
  const values: Record<string, string> = {}
  for (const field of definitions[kind].fields) values[field] = record?.values[field] == null ? '' : String(record.values[field])
  if (kind === 'basic' && !record && person.value) { values.姓名 = person.value.name; values.身份证号码 = person.value.identity ?? '' }
  Object.assign(form, { values, status: record?.status ?? 'confirmed', datePrecision: record?.datePrecision ?? 'day', validFrom: record?.validFrom ?? '', validTo: record?.validTo ?? '', basis: record?.basis ?? '' })
  // The form opens below the list; bring it into view so the person does not have to hunt for it.
  void nextTick(() => formPanel.value?.scrollIntoView({ block: 'start', behavior: 'smooth' }))
}

function save() {
  const target = editing.value
  if (!target) return
  void run(async () => {
    const values: Record<string, string | number> = {}
    for (const [key, value] of Object.entries(form.values)) if (value.trim() !== '') values[key] = key === '周课时' ? Number(value) : value.trim()
    const saved = await schoolRequest(props.schoolUid, 'records', { method: 'POST', requestId: crypto.randomUUID(), body: {
      kind: target.kind, personUid: personUid.value, recordUid: target.recordUid, baseRevision: target.baseRevision, values, status: form.status,
      datePrecision: form.datePrecision, validFrom: form.validFrom.trim() || null, validTo: form.validTo.trim() || null, basis: form.basis,
    } })
    if (!isRecord(saved)) throw new Error('Unexpected save response')
    notice.value = kindLabels[target.kind] + (target.baseRevision > 0 ? '已更新。' : '已新增。')
    editing.value = null
    await loadRecords()
  })
}

function startCorrection() {
  if (!person.value) return
  Object.assign(correction, { name: person.value.name, identity: person.value.identity ?? '', reason: '', warning: '' })
  correcting.value = true
  editing.value = null
}

function saveCorrection() {
  void run(async () => {
    const saved = await schoolRequest(props.schoolUid, 'people/' + encodeURIComponent(personUid.value) + '/identity-correction', {
      method: 'POST', requestId: crypto.randomUUID(), body: { personUid: personUid.value, name: correction.name.trim(), identity: correction.identity.trim(), reason: correction.reason.trim() },
    })
    if (!isRecord(saved)) throw new Error('Unexpected correction response')
    notice.value = '姓名/证件更正已保存。'
    correcting.value = false
    await loadRecords()
  })
}

function verifyRecord(record: Rec) {
  void run(async () => {
    const basis = window.prompt('核对依据（必填）：')
    if (basis === null) return
    const target = String(record.values.核实状态 ?? '')
    const next = target === '已核实' ? '待核实' : '已核实'
    await schoolRequest(props.schoolUid, 'records/' + encodeURIComponent(record.recordUid) + '/verify', { method: 'POST', body: { status: next, basis } })
    notice.value = '核对状态已更新。'
    await loadRecords()
  })
}

function showHistory(record: Rec) {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'records/' + encodeURIComponent(record.recordUid) + '/versions')
    if (!Array.isArray(data)) throw new Error('Unexpected versions response')
    versions.value = data as unknown as Version[]
    versionTitle.value = kindLabels[record.kind]
    editing.value = null
  })
}

function changes(version: Version) {
  const before = (version.before?.values ?? {}) as Record<string, unknown>
  const after = (version.after.values ?? {}) as Record<string, unknown>
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => String(before[key] ?? '') !== String(after[key] ?? ''))
  const meta = ['status', 'validFrom', 'validTo', 'datePrecision', 'basis'].filter(key => String(version.before?.[key] ?? '') !== String(version.after[key] ?? ''))
  return version.before === null ? '新增' : [...fields, ...meta.map(key => ({ status: '状态', validFrom: '开始日期', validTo: '结束日期', datePrecision: '日期精度', basis: '依据' })[key as 'status'])].join('、') || '无字段变化'
}

async function loadTerms() {
  const data = await schoolRequest(props.schoolUid, 'academic-terms')
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected academic terms response')
  academicTerms.value = data as unknown as typeof academicTerms.value
}

onMounted(() => {
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'people')
    if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected people response')
    people.value = data as unknown as Person[]
    await loadTerms()
  })
})
</script>

<template>
  <section class="records-page" aria-labelledby="records-title">
    <h2 id="records-title" class="page-subtitle">人事档案</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error && !editing" class="ui-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>

    <div class="ui-field person-pick">
      <label for="records-person">选择人员</label>
      <select id="records-person" :value="personUid" :disabled="busy" @change="selectPerson">
        <option value="">请选择</option>
        <option v-for="item in people" :key="item.personUid" :value="item.personUid">{{ item.name }}</option>
      </select>
    </div>

    <template v-if="personUid">
      <div v-if="canWrite" class="add-bar" role="group" aria-label="新增档案">
        <ElButton v-for="kind in writableKinds" :key="kind" size="small" :disabled="busy" @click="startEdit(kind)">新增{{ kindLabels[kind] }}</ElButton>
        <ElButton size="small" :disabled="busy" @click="startCorrection">更正姓名/身份证</ElButton>
      </div>
      <GenericTable :columns="columns" :rows="rows" empty="这个人还没有档案记录。" />
      <ul class="row-actions" v-if="records.length">
        <li v-for="record in records" :key="record.recordUid">
          <span>{{ kindLabels[record.kind] }} · 第 {{ record.revision }} 版 · 核实：{{ String(record.values.核实状态 ?? '—') }}</span>
          <ElButton v-if="canWrite" size="small" :disabled="busy" @click="startEdit(record.kind, record)">编辑</ElButton>
          <ElButton size="small" :disabled="busy" @click="showHistory(record)">修改历史</ElButton>
          <ElButton v-if="canWrite && records.length > 0" size="small" :disabled="busy" @click="verifyRecord(record)">核实</ElButton>
        </li>
      </ul>
    </template>

    <form v-if="editing" ref="formPanel" class="ui-panel edit-form" @submit.prevent="save">
      <div class="ui-panel-head"><h3>{{ editing.baseRevision > 0 ? '编辑' : '新增' }}{{ kindLabels[editing.kind] }}</h3></div>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <div v-for="field in definitions[editing.kind].fields" :key="field" class="ui-field">
        <label :for="'f-' + field">{{ field }}<small v-if="definitions[editing.kind].required.includes(field)">（必填）</small></label>
        <select v-if="field === '学期编号'" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
          <option value="">—</option>
          <option v-for="term in academicTerms" :key="term.termUid" :value="term.termUid">{{ term.schoolYear }} · {{ term.termName }}</option>
        </select>
        <select v-else-if="fieldOptions[field]" :id="'f-' + field" v-model="form.values[field]" :disabled="busy">
          <option value="">—</option>
          <option v-for="option in fieldOptions[field]" :key="option" :value="option">{{ option }}</option>
        </select>
        <ElInput v-else :id="'f-' + field" v-model="form.values[field]" :disabled="busy || (editing.kind === 'basic' && (field === '姓名' || field === '身份证号码') && editing.baseRevision > 0)"
          :placeholder="dateFields.includes(field) ? '例如 2024-09-01，可只填年月或年' : ''" />
      </div>
      <div class="ui-field"><label for="f-status">记录状态</label>
        <select id="f-status" v-model="form.status" :disabled="busy"><option v-for="(name, key) in statusNames" :key="key" :value="key">{{ name }}</option></select></div>
      <div class="ui-field"><label for="f-precision">日期精度</label>
        <select id="f-precision" v-model="form.datePrecision" :disabled="busy"><option v-for="(name, key) in precisionNames" :key="key" :value="key">{{ name }}</option></select></div>
      <div class="ui-field"><label for="f-from">开始日期</label><ElInput id="f-from" v-model="form.validFrom" :disabled="busy" placeholder="按所选精度填写" /></div>
      <div class="ui-field"><label for="f-to">结束日期（不含当日，可空）</label><ElInput id="f-to" v-model="form.validTo" :disabled="busy" /></div>
      <div class="ui-field"><label for="f-basis">依据 / 修改原因<small>（必填）</small></label><ElInput id="f-basis" v-model="form.basis" type="textarea" :rows="2" :disabled="busy" /></div>
      <div class="form-actions">
        <ElButton type="primary" native-type="submit" :disabled="busy || !form.basis.trim()">保存</ElButton>
        <ElButton :disabled="busy" @click="editing = null">取消</ElButton>
      </div>
    </form>

    <section v-if="correcting" class="ui-panel edit-form" aria-labelledby="correction-title">
      <div class="ui-panel-head"><h3 id="correction-title">更正姓名/身份证</h3></div>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <p v-if="correction.warning" class="ui-error" role="alert">{{ correction.warning }}</p>
      <div class="ui-field"><label for="corr-name">新姓名<small>（必填）</small></label><ElInput id="corr-name" v-model="correction.name" maxlength="100" :disabled="busy" /></div>
      <div class="ui-field"><label for="corr-identity">新身份证号码<small>（必填，18 位，末位大写）</small></label><ElInput id="corr-identity" v-model="correction.identity" maxlength="18" :disabled="busy" /></div>
      <div class="ui-field"><label for="corr-reason">更正原因<small>（必填）</small></label><ElInput id="corr-reason" v-model="correction.reason" type="textarea" :rows="3" :disabled="busy" /></div>
      <div class="form-actions">
        <ElButton type="primary" :disabled="busy || !correction.name.trim() || !correction.identity.trim() || !correction.reason.trim()" @click="saveCorrection">提交更正</ElButton>
        <ElButton :disabled="busy" @click="correcting = false">取消</ElButton>
      </div>
    </section>

    <section v-if="versions" class="ui-panel edit-form" aria-labelledby="history-title">
      <div class="ui-panel-head"><h3 id="history-title">{{ versionTitle }} · 修改历史</h3></div>
      <ol class="history">
        <li v-for="version in versions" :key="version.revision">
          <strong>第 {{ version.revision }} 版</strong> · {{ new Date(version.recordedAt).toLocaleString('zh-CN') }} · {{ version.actorName }}
          <div>{{ changes(version) }}</div>
        </li>
      </ol>
      <ElButton @click="versions = null">关闭</ElButton>
    </section>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.records-page { display: grid; gap: 0.75rem; max-width: 60rem; }
.person-pick { max-width: 20rem; }
.records-page select { min-height: 40px; padding: 0.4rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.add-bar, .form-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.add-bar .el-button, .form-actions .el-button, .row-actions .el-button { margin-left: 0; }
.row-actions, .history { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.4rem; }
.row-actions li { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.edit-form { padding: 1rem; display: grid; gap: 0.75rem; max-width: 36rem; }
.edit-form h3 { margin: 0; font-size: 0.95rem; }
</style>
