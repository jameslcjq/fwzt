<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import DateField from './DateField.vue'
import FormFields from './FormFields.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'
import { definitions, type RecordKind } from '../shared/profile-fields'

// 人事设置 (2026-11-18, doc/人事档案对照表与导入导出方案): for the platform and county administrators. Three tabs:
// - 自定义字段: fields the region adds to a kind of HR record (A9); schools fill them but cannot add them.
// - 对照表: value maps (标准值 ↔ the written forms in a register) and reference tables, including those copied from the
//   工资报账 desktop's lookup-seeds.json (Q7).
// - 学期: one 学年 + 学期 created for every school at once, so register imports can file 任教安排 (Q6).
const emit = defineEmits<{ close: []; expired: [] }>()
type Tab = 'fields' | 'lookups' | 'terms' | 'forms'
const tab = ref<Tab>('fields')
const busy = ref(false)
const error = ref('')
const notice = ref('')

interface Field { fieldUid: string; kind: RecordKind; name: string; type: string; options: string[]; active: boolean; notes: string | null; inUse: number }
interface Table { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string[]; description: string | null; rows: number }
interface Term { schoolYear: string; termName: string; schools: number; active: number }
const fields = ref<Field[]>([])
const tables = ref<Table[]>([])
const terms = ref<Term[]>([])
const schoolCount = ref(0)
const typeNames: Record<string, string> = { text: '文字', number: '数字', date: '日期', select: '从选项中选' }
const kinds = Object.entries(definitions).map(([kind, definition]) => ({ kind: kind as RecordKind, label: definition.label }))

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('/api/platform/hr-settings/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '暂时无法办理，请稍后再试。')
  return data as Record<string, unknown>
}
async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法办理。' } finally { busy.value = false }
}
async function load() {
  const [f, l, t] = await Promise.all([call('custom-fields'), call('lookups'), call('terms')])
  fields.value = f.fields as Field[]
  tables.value = l.tables as Table[]
  terms.value = t.terms as Term[]
  schoolCount.value = Number(t.schools ?? 0)
}
onMounted(() => { void run(load) })

// ---- 自定义字段 ----
const fieldForm = reactive({ open: false, fieldUid: '', kind: 'basic' as RecordKind, name: '', type: 'text', optionsText: '', notes: '', active: true, inUse: 0 })
function openField(field?: Field) {
  Object.assign(fieldForm, { open: true, fieldUid: field?.fieldUid ?? '', kind: field?.kind ?? 'basic', name: field?.name ?? '', type: field?.type ?? 'text',
    optionsText: field?.options.join('、') ?? '', notes: field?.notes ?? '', active: field?.active ?? true, inUse: field?.inUse ?? 0 })
}
const options = () => fieldForm.optionsText.split(/[,，、\n]/).map(item => item.trim()).filter(Boolean)
function saveField() {
  void run(async () => {
    const payload = { type: fieldForm.type, options: fieldForm.type === 'select' ? options() : [], notes: fieldForm.notes.trim() || null }
    if (fieldForm.fieldUid) await call('custom-fields/' + encodeURIComponent(fieldForm.fieldUid), 'PUT', { ...payload, active: fieldForm.active })
    else await call('custom-fields', 'POST', { ...payload, kind: fieldForm.kind, name: fieldForm.name.trim() })
    notice.value = fieldForm.fieldUid ? '字段已保存。' : '字段已新增，各校的档案表单里马上能填。'
    fieldForm.open = false
    await load()
  })
}
async function removeField(field: Field) {
  if (!await confirmAction({ title: '删除字段“' + field.name + '”？', message: '还没有任何资料填过这个字段，删除后表单里不再出现。', confirm: '删除字段' })) return
  void run(async () => { await call('custom-fields/' + encodeURIComponent(field.fieldUid), 'DELETE'); notice.value = '字段已删除。'; await load() })
}

// ---- 对照表 ----
const valueMaps = computed(() => tables.value.filter(table => table.kind === 'value_map'))
const references = computed(() => tables.value.filter(table => table.kind === 'reference'))
const editor = reactive({ open: false, table: null as Table | null, rows: [] as Record<string, string>[] })
function openTable(table: Table) {
  void run(async () => {
    const data = await call('lookups/' + encodeURIComponent(table.tableUid))
    editor.table = table
    editor.rows = (data.rows as { values: Record<string, string> }[]).map(row => ({ ...row.values }))
    editor.open = true
  })
}
const addRow = () => { if (editor.table) editor.rows.push(Object.fromEntries(editor.table.columns.map(column => [column, '']))) }
function saveTable() {
  const table = editor.table
  if (!table) return
  void run(async () => {
    await call('lookups/' + encodeURIComponent(table.tableUid) + '/rows', 'PUT', { rows: editor.rows })
    notice.value = '对照表“' + table.name + '”已保存，导入和导出马上按新的对照。'
    editor.open = false
    await load()
  })
}
async function removeTable(table: Table) {
  if (!await confirmAction({ title: '删除对照表“' + table.name + '”？', message: table.kind === 'value_map' ? '删除后导入时这些写法不再换成标准值，导出也按标准值原样写出。' : '删除后表里的 ' + table.rows + ' 行一并删除，修改记录保留。', confirm: '删除对照表' })) return
  void run(async () => { await call('lookups/' + encodeURIComponent(table.tableUid), 'DELETE'); notice.value = '对照表已删除。'; await load() })
}
const newTable = reactive({ open: false, name: '', kind: 'value_map' as 'value_map' | 'reference', columnsText: '', description: '' })
function createTable() {
  void run(async () => {
    const columns = newTable.kind === 'value_map' ? ['标准值', '写法'] : newTable.columnsText.split(/[,，、]/).map(item => item.trim()).filter(Boolean)
    await call('lookups', 'POST', { name: newTable.name.trim(), kind: newTable.kind, columns, description: newTable.description.trim() || null })
    notice.value = '对照表已新建，点“编辑”填写内容。'
    Object.assign(newTable, { open: false, name: '', columnsText: '', description: '' })
    await load()
  })
}
// The 工资报账 desktop keeps its tables in lookup-seeds.json; the administrator picks that file and every table is copied.
const seedInput = ref<HTMLInputElement>()
function importSeeds(event: Event) {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (!file) return
  void run(async () => {
    let parsed: unknown
    try { parsed = JSON.parse(await file.text()) } catch { throw new Error('这个文件不是工资报账的对照表文件（lookup-seeds.json）') }
    const data = await call('lookups-import-desktop', 'POST', parsed)
    const imported = data.imported as { name: string; rows: number; created: boolean }[]
    notice.value = '已复制 ' + imported.length + ' 张对照表：' + imported.map(item => item.name + '（' + item.rows + ' 行' + (item.created ? '' : '，覆盖原内容') + '）').join('、')
    await load()
  })
  if (seedInput.value) seedInput.value.value = ''
}

// ---- 学期 ----
const termForm = reactive({ schoolYear: '', termName: '第一学期', startDate: '', endDate: '' })
function createTerm() {
  void run(async () => {
    const data = await call('terms', 'POST', { schoolYear: termForm.schoolYear.trim(), termName: termForm.termName.trim(), startDate: termForm.startDate || null, endDate: termForm.endDate || null })
    notice.value = Number(data.created) ? '已为 ' + data.created + ' 所学校建立“' + termForm.schoolYear + ' ' + termForm.termName + '”。' : '各校都已经有这个学期，没有重复建立。'
    await load()
  })
}
</script>

<template>
  <section class="ui-panel" aria-labelledby="hr-settings-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="hr-settings-title">人事设置</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="settings-body">
      <p v-if="error && !fieldForm.open && !editor.open" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div class="tabs" role="tablist" aria-label="设置内容">
        <button v-for="[key, label] in ([['fields', '自定义字段（' + fields.length + '）'], ['lookups', '对照表（' + tables.length + '）'], ['forms', '表格列定义']] as [Tab, string][])" :key="key"
          type="button" role="tab" :aria-selected="tab === key" :class="{ active: tab === key }" @click="tab = key">{{ label }}</button>
      </div>

      <section v-if="tab === 'fields'" class="tab-body">
        <p class="hint">在人事档案的某一类资料里加统计用的字段。各校在档案里填写，学校不能自己加字段。已经有人填过的字段不能改类型、不能删，只能停用。</p>
        <div><ElButton type="primary" :disabled="busy" @click="openField()">新增字段</ElButton></div>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">资料类别</th><th scope="col">字段</th><th scope="col">填写方式</th><th scope="col">已填</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="field in fields" :key="field.fieldUid">
              <td>{{ definitions[field.kind]?.label ?? field.kind }}</td><th scope="row">{{ field.name }}</th>
              <td>{{ typeNames[field.type] }}<template v-if="field.type === 'select'">：{{ field.options.join('、') }}</template></td>
              <td>{{ field.inUse }} 条</td><td>{{ field.active ? '使用中' : '已停用' }}</td>
              <td class="actions"><ElButton size="small" :disabled="busy" @click="openField(field)">编辑</ElButton><ElButton v-if="!field.inUse" size="small" :disabled="busy" @click="removeField(field)">删除</ElButton></td>
            </tr>
            <tr v-if="!fields.length"><td colspan="6" class="hint">还没有自定义字段。需要统计档案里没有的内容（例如工作性质）时，在这里加。</td></tr>
          </tbody>
        </table></div>
      </section>

      <section v-else-if="tab === 'lookups'" class="tab-body">
        <p class="hint">人事档案只存标准值。各业务表格的不同写法（例如“汉”和“汉族”、“二甲”和“二级甲等”）记在值对照里：导入时把写法换成标准值，导出时按表格的写法写出。</p>
        <div class="filter-bar">
          <ElButton type="primary" :disabled="busy" @click="newTable.open = true">新建对照表</ElButton>
          <ElButton :disabled="busy" @click="seedInput?.click()">从工资报账复制对照表…</ElButton>
          <input ref="seedInput" type="file" accept=".json,application/json" hidden @change="importSeeds">
          <span class="hint">选工资报账安装目录 resources 里的 lookup-seeds.json，所有对照表一次复制过来；同名的表按文件内容覆盖。</span>
        </div>
        <h2 class="sub">值对照（导入导出换写法）</h2>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">名称</th><th scope="col">条数</th><th scope="col">说明</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="table in valueMaps" :key="table.tableUid"><th scope="row">{{ table.name }}</th><td>{{ table.rows }}</td><td>{{ table.description || '—' }}</td>
              <td class="actions"><ElButton size="small" :disabled="busy" @click="openTable(table)">编辑</ElButton><ElButton size="small" :disabled="busy" @click="removeTable(table)">删除</ElButton></td></tr>
            <tr v-if="!valueMaps.length"><td colspan="4" class="hint">还没有值对照。</td></tr>
          </tbody>
        </table></div>
        <h2 class="sub">参考表（工资标准、学校对照等）</h2>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">名称</th><th scope="col">列</th><th scope="col">行数</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="table in references" :key="table.tableUid"><th scope="row">{{ table.name }}</th><td>{{ table.columns.join('、') }}</td><td>{{ table.rows }}</td>
              <td class="actions"><ElButton size="small" :disabled="busy" @click="openTable(table)">编辑</ElButton><ElButton size="small" :disabled="busy" @click="removeTable(table)">删除</ElButton></td></tr>
            <tr v-if="!references.length"><td colspan="4" class="hint">还没有参考表。可以从工资报账复制，或新建。</td></tr>
          </tbody>
        </table></div>
      </section>

      <section v-else-if="tab === 'terms'" class="tab-body">
        <p class="hint">在这里设的学期会同时建到全县 {{ schoolCount }} 所学校。导入登记表里的任教班级和课时要先有学期，没有学期时任教这一列不导入。已经有同名学期的学校不重复建立。</p>
        <form class="term-form" @submit.prevent="createTerm">
          <div class="ui-field"><label for="term-year">学年<small class="required">必填</small></label><ElInput id="term-year" v-model="termForm.schoolYear" placeholder="2025-2026" maxlength="9" /></div>
          <div class="ui-field"><label for="term-name">学期<small class="required">必填</small></label>
            <select id="term-name" v-model="termForm.termName"><option>第一学期</option><option>第二学期</option></select></div>
          <div class="ui-field"><label for="term-start">开始日期</label><DateField id="term-start" v-model="termForm.startDate" /></div>
          <div class="ui-field"><label for="term-end">结束日期</label><DateField id="term-end" v-model="termForm.endDate" /></div>
          <ElButton type="primary" native-type="submit" :disabled="busy || !termForm.schoolYear.trim()">为全县学校建立</ElButton>
        </form>
        <p class="hint">填了开始日期的学期，导入的任教安排直接按这个日期记为已确认；没填的先存为草稿。</p>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">学年</th><th scope="col">学期</th><th scope="col">已建学校</th><th scope="col">其中启用</th></tr></thead>
          <tbody>
            <tr v-for="term in terms" :key="term.schoolYear + term.termName"><th scope="row">{{ term.schoolYear }}</th><td>{{ term.termName }}</td><td>{{ term.schools }}</td><td>{{ term.active }}</td></tr>
            <tr v-if="!terms.length"><td colspan="4" class="hint">还没有学期。</td></tr>
          </tbody>
        </table></div>
      </section>

      <section v-else class="tab-body">
        <FormFields @close="emit('close')" @expired="emit('expired')" />
      </section>
    </div>

    <SidePanel v-if="fieldForm.open" :title="fieldForm.fieldUid ? '编辑字段' : '新增字段'" @close="fieldForm.open = false">
      <form id="field-form" class="side-form" @submit.prevent="saveField">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field"><label for="ff-kind">加在哪类资料里</label>
          <select id="ff-kind" v-model="fieldForm.kind" :disabled="Boolean(fieldForm.fieldUid)"><option v-for="item in kinds" :key="item.kind" :value="item.kind">{{ item.label }}</option></select></div>
        <div class="ui-field"><label for="ff-name">字段名称<small class="required">必填</small></label><ElInput id="ff-name" v-model="fieldForm.name" maxlength="30" :disabled="Boolean(fieldForm.fieldUid)" /></div>
        <div class="ui-field"><label for="ff-type">填写方式</label>
          <select id="ff-type" v-model="fieldForm.type" :disabled="fieldForm.inUse > 0"><option v-for="(label, key) in typeNames" :key="key" :value="key">{{ label }}</option></select>
          <small v-if="fieldForm.inUse" class="hint">已有 {{ fieldForm.inUse }} 条资料填了这个字段，不能改填写方式。</small></div>
        <div v-if="fieldForm.type === 'select'" class="ui-field"><label for="ff-options">选项<small class="required">必填</small></label>
          <ElInput id="ff-options" v-model="fieldForm.optionsText" type="textarea" :rows="3" placeholder="用顿号或换行分开，例如：国干、职工" />
          <small class="hint">已经有人选的选项不能去掉。</small></div>
        <div class="ui-field"><label for="ff-notes">说明</label><ElInput id="ff-notes" v-model="fieldForm.notes" maxlength="200" /></div>
        <label v-if="fieldForm.fieldUid" class="check"><input v-model="fieldForm.active" type="checkbox"> 使用中（停用后表单里不再出现，已填的内容保留）</label>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="field-form" :disabled="busy || !fieldForm.name.trim()">保存</ElButton><ElButton @click="fieldForm.open = false">取消</ElButton></template>
    </SidePanel>

    <SidePanel v-if="editor.open && editor.table" :title="'对照表：' + editor.table.name" @close="editor.open = false">
      <div class="side-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p v-if="editor.table.kind === 'value_map'" class="hint">一个标准值可以有几种写法，每种写法一行；同一种写法只能对应一个标准值。导出时用第一行的写法。</p>
        <div class="ui-table-wrap"><table class="edit-table">
          <thead><tr><th v-for="column in editor.table.columns" :key="column" scope="col">{{ column }}</th><th scope="col"><span class="visually-hidden">操作</span></th></tr></thead>
          <tbody>
            <tr v-for="(row, index) in editor.rows" :key="index">
              <td v-for="column in editor.table.columns" :key="column"><input v-model="row[column]" :aria-label="column + ' 第 ' + (index + 1) + ' 行'"></td>
              <td><button type="button" class="link" @click="editor.rows.splice(index, 1)">删除</button></td>
            </tr>
          </tbody>
        </table></div>
        <div><ElButton size="small" @click="addRow">加一行</ElButton></div>
      </div>
      <template #footer><ElButton type="primary" :disabled="busy" @click="saveTable">保存</ElButton><ElButton @click="editor.open = false">取消</ElButton></template>
    </SidePanel>

    <SidePanel v-if="newTable.open" title="新建对照表" @close="newTable.open = false">
      <form id="table-form" class="side-form" @submit.prevent="createTable">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field"><label for="nt-name">名称<small class="required">必填</small></label><ElInput id="nt-name" v-model="newTable.name" maxlength="50" /></div>
        <div class="ui-field"><label for="nt-kind">用途</label>
          <select id="nt-kind" v-model="newTable.kind"><option value="value_map">值对照（标准值 ↔ 写法）</option><option value="reference">参考表（自定义列）</option></select></div>
        <div v-if="newTable.kind === 'reference'" class="ui-field"><label for="nt-columns">列名<small class="required">必填</small></label><ElInput id="nt-columns" v-model="newTable.columnsText" placeholder="用顿号分开，例如：级别、金额" /></div>
        <div class="ui-field"><label for="nt-desc">说明</label><ElInput id="nt-desc" v-model="newTable.description" maxlength="200" /></div>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="table-form" :disabled="busy || !newTable.name.trim() || (newTable.kind === 'reference' && !newTable.columnsText.trim())">新建</ElButton><ElButton @click="newTable.open = false">取消</ElButton></template>
    </SidePanel>
  </section>
</template>

<style scoped>
.settings-body { padding: 1rem; display: grid; gap: 1rem; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--ui-border); }
.tabs button { border: 0; background: none; padding: 8px 12px; font: inherit; cursor: pointer; border-bottom: 2px solid transparent; margin-bottom: -1px; color: var(--ui-text-2, #374151); }
.tabs button.active { color: var(--ui-brand); border-bottom-color: var(--ui-brand); font-weight: 600; }
.tab-body { display: grid; gap: 0.75rem; }
.sub { font-size: 1rem; margin: 0.5rem 0 0; }
.filter-bar, .term-form { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.actions { white-space: nowrap; }
select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); }
.side-form { display: grid; gap: 0.9rem; }
.check { display: flex; gap: 0.5rem; align-items: center; }
.edit-table input { width: 100%; min-width: 6rem; padding: 0.25rem 0.4rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: 4px; }
.link { border: 0; background: none; color: var(--ui-brand); cursor: pointer; font: inherit; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
