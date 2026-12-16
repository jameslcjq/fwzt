<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import FormFields from './FormFields.vue'
import SidePanel from './SidePanel.vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'
import { definitions, type RecordKind } from '../shared/profile-fields'
import type { FinanceHrFieldOption, GradePromotionRule } from '../shared/payroll'

// 人事设置 (2026-11-18, doc/人事档案对照表与导入导出方案): for the platform and county administrators.
const emit = defineEmits<{ close: []; expired: [] }>()
type Tab = 'fields' | 'lookups' | 'forms' | 'payroll'
const tab = ref<Tab>('fields')
const busy = ref(false)
const error = ref('')
const notice = ref('')

interface Field {
  fieldUid: string; kind: RecordKind; name: string; type: string; options: string[]; active: boolean; notes: string | null; inUse: number
  lookupTableUid: string | null; lookupTableName: string | null; lookupKeyColumn: string | null; lookupExportColumns: string[]
}
interface Table { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string[]; description: string | null; rows: number; versionCount?: number }
interface LookupVersionItem {
  versionUid: string
  tableUid: string
  effectiveFrom: string
  effectiveTo: string | null
  policyDoc: string
  rows: Record<string, string>[]
  updatedByName: string
}
const fields = ref<Field[]>([])
const tables = ref<Table[]>([])
const financeFieldCatalog = ref<FinanceHrFieldOption[]>([])
const financeSelectedFields = ref<string[]>([])
const promotionRules = ref<GradePromotionRule[]>([])
const financeFieldGroups = computed(() => {
  const groups = new Map<string, FinanceHrFieldOption[]>()
  for (const item of financeFieldCatalog.value) {
    const list = groups.get(item.group) ?? []
    list.push(item)
    groups.set(item.group, list)
  }
  return Array.from(groups.entries())
})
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
  const [f, l, finFields, promo] = await Promise.all([
    call('custom-fields'),
    call('lookups'),
    call('finance-hr-fields').catch(() => null),
    call('grade-promotion-rules').catch(() => null),
  ])
  fields.value = f.fields as Field[]
  tables.value = l.tables as Table[]
  if (finFields) {
    financeFieldCatalog.value = (finFields.catalog as FinanceHrFieldOption[]) ?? []
    financeSelectedFields.value = (finFields.selected as string[]) ?? []
  }
  if (promo) {
    promotionRules.value = (promo.rules as GradePromotionRule[]) ?? []
  }
}
function toggleFinanceField(key: string) {
  if (key === 'basic.姓名') return
  const set = new Set(financeSelectedFields.value)
  if (set.has(key)) set.delete(key)
  else set.add(key)
  financeSelectedFields.value = Array.from(set)
}
function saveFinanceFields() {
  void run(async () => {
    const res = await call('finance-hr-fields', 'PUT', { fields: financeSelectedFields.value })
    financeSelectedFields.value = (res.selected as string[]) ?? financeSelectedFields.value
    notice.value = '已保存财务可见的人事字段配置。'
  })
}
function savePromotionRules() {
  void run(async () => {
    const res = await call('grade-promotion-rules', 'PUT', { rules: promotionRules.value })
    promotionRules.value = (res.rules as GradePromotionRule[]) ?? promotionRules.value
    notice.value = '已保存专业技术岗晋小档年限规则。'
  })
}
onMounted(() => { void run(load) })

// ---- 自定义字段 ----
const fieldForm = reactive({
  open: false, fieldUid: '', kind: 'basic' as RecordKind, name: '', type: 'text',
  optionSource: 'manual' as 'manual' | 'lookup',
  optionsText: '', lookupTableUid: '', lookupKeyColumn: '', lookupExportColumns: [] as string[],
  notes: '', active: true, inUse: 0,
})
const selectedLookupTable = computed(() => tables.value.find(t => t.tableUid === fieldForm.lookupTableUid) ?? null)
const lookupExportableColumns = computed(() =>
  (selectedLookupTable.value?.columns ?? []).filter(col => col !== fieldForm.lookupKeyColumn),
)
function onLookupTableChange() {
  const cols = selectedLookupTable.value?.columns ?? []
  fieldForm.lookupKeyColumn = cols[0] ?? ''
  fieldForm.lookupExportColumns = []
}
function onLookupKeyColumnChange() {
  fieldForm.lookupExportColumns = fieldForm.lookupExportColumns.filter(col => col !== fieldForm.lookupKeyColumn)
}
function openField(field?: Field) {
  const isLookup = Boolean(field?.lookupTableUid)
  Object.assign(fieldForm, {
    open: true, fieldUid: field?.fieldUid ?? '', kind: field?.kind ?? 'basic', name: field?.name ?? '', type: field?.type ?? 'text',
    optionSource: isLookup ? 'lookup' : 'manual',
    optionsText: isLookup ? '' : (field?.options.join('、') ?? ''),
    lookupTableUid: field?.lookupTableUid ?? '',
    lookupKeyColumn: field?.lookupKeyColumn ?? '',
    lookupExportColumns: [...(field?.lookupExportColumns ?? [])],
    notes: field?.notes ?? '', active: field?.active ?? true, inUse: field?.inUse ?? 0,
  })
}
const options = () => fieldForm.optionsText.split(/[,，、\n]/).map(item => item.trim()).filter(Boolean)
function saveField() {
  void run(async () => {
    const useLookup = fieldForm.type === 'select' && fieldForm.optionSource === 'lookup'
    const payload = {
      type: fieldForm.type,
      options: fieldForm.type === 'select' && !useLookup ? options() : [],
      lookupTableUid: useLookup ? (fieldForm.lookupTableUid || null) : null,
      lookupKeyColumn: useLookup ? (fieldForm.lookupKeyColumn || null) : null,
      lookupExportColumns: useLookup ? fieldForm.lookupExportColumns : [],
      notes: fieldForm.notes.trim() || null,
    }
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
const editor = reactive({
  open: false,
  table: null as Table | null,
  rows: [] as Record<string, string>[],
  versions: [] as LookupVersionItem[],
  mode: 'default' as 'default' | 'version',
  selectedVersionUid: '' as string,
  effectiveFrom: '',
  effectiveTo: '',
  policyDoc: '',
})
function openTable(table: Table) {
  void run(async () => {
    const [data, verData] = await Promise.all([
      call('lookups/' + encodeURIComponent(table.tableUid)),
      table.kind === 'reference'
        ? call('lookups/' + encodeURIComponent(table.tableUid) + '/versions').catch(() => ({ versions: [] }))
        : Promise.resolve({ versions: [] }),
    ])
    editor.table = table
    editor.versions = Array.isArray(verData.versions) ? (verData.versions as LookupVersionItem[]) : []
    editor.mode = 'default'
    editor.selectedVersionUid = ''
    editor.effectiveFrom = ''
    editor.effectiveTo = ''
    editor.policyDoc = ''
    editor.rows = (data.rows as { values: Record<string, string> }[]).map(row => ({ ...row.values }))
    editor.open = true
  })
}
function selectEditorVersion(versionUid: string) {
  if (!editor.table) return
  if (!versionUid) {
    void openTable(editor.table)
    return
  }
  const found = editor.versions.find(v => v.versionUid === versionUid)
  if (!found) return
  editor.mode = 'version'
  editor.selectedVersionUid = found.versionUid
  editor.effectiveFrom = found.effectiveFrom
  editor.effectiveTo = found.effectiveTo ?? ''
  editor.policyDoc = found.policyDoc
  editor.rows = found.rows.map(r => ({ ...r }))
}
function startNewVersionFromCurrent() {
  editor.mode = 'version'
  editor.selectedVersionUid = ''
  editor.effectiveFrom = new Date().toISOString().slice(0, 10)
  editor.effectiveTo = ''
  editor.policyDoc = ''
}
const addRow = () => { if (editor.table) editor.rows.push(Object.fromEntries(editor.table.columns.map(column => [column, '']))) }
function saveTable() {
  const table = editor.table
  if (!table) return
  void run(async () => {
    if (table.kind === 'reference' && editor.mode === 'version') {
      const res = await call('lookups/' + encodeURIComponent(table.tableUid) + '/versions', 'POST', {
        effectiveFrom: editor.effectiveFrom.trim(),
        effectiveTo: editor.effectiveTo.trim() || null,
        policyDoc: editor.policyDoc.trim(),
        rows: editor.rows,
      })
      const saved = res.version as LookupVersionItem
      notice.value = `已保存“${table.name}”自 ${saved.effectiveFrom} 生效的政策标准版本。`
      await load()
      const freshTable = tables.value.find(t => t.tableUid === table.tableUid) ?? table
      const verData = await call('lookups/' + encodeURIComponent(table.tableUid) + '/versions')
      editor.table = freshTable
      editor.versions = Array.isArray(verData.versions) ? (verData.versions as LookupVersionItem[]) : []
      selectEditorVersion(saved.versionUid)
      return
    }
    await call('lookups/' + encodeURIComponent(table.tableUid) + '/rows', 'PUT', { rows: editor.rows })
    notice.value = '对照表“' + table.name + '”已保存，导入和导出马上按新的对照。'
    editor.open = false
    await load()
  })
}
async function deleteCurrentVersion() {
  const table = editor.table
  if (!table || !editor.selectedVersionUid) return
  if (!await confirmAction({ title: `删除 ${editor.effectiveFrom} 生效版本？`, message: '删除后该生效日期的历史标准将被移除，其余版本保留。', confirm: '确认删除', danger: true })) return
  void run(async () => {
    await call('lookups/' + encodeURIComponent(table.tableUid) + '/versions/' + encodeURIComponent(editor.selectedVersionUid), 'DELETE')
    notice.value = '已删除该政策标准版本。'
    await load()
    const freshTable = tables.value.find(t => t.tableUid === table.tableUid) ?? table
    await openTable(freshTable)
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
</script>

<template>
  <section class="ui-panel" aria-labelledby="hr-settings-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="hr-settings-title">人事设置</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="settings-body">
      <p v-if="error && !fieldForm.open && !editor.open" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div class="tabs" role="tablist" aria-label="设置内容">
        <button v-for="[key, label] in ([['fields', '自定义字段（' + fields.length + '）'], ['lookups', '对照表（' + tables.length + '）'], ['forms', '表格列定义'], ['payroll', '财务与晋档设置']] as [Tab, string][])" :key="key"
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
              <td>
                {{ typeNames[field.type] }}
                <template v-if="field.type === 'select' && field.lookupTableUid">
                  ：关联对照表“{{ field.lookupTableName || '未知' }}”的「{{ field.lookupKeyColumn }}」列
                  <template v-if="field.lookupExportColumns.length">（导出带出：{{ field.lookupExportColumns.join('、') }}）</template>
                </template>
                <template v-else-if="field.type === 'select'">：{{ field.options.join('、') }}</template>
              </td>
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
          <thead><tr><th scope="col">名称</th><th scope="col">列</th><th scope="col">行数</th><th scope="col">政策版本</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="table in references" :key="table.tableUid"><th scope="row">{{ table.name }}</th><td>{{ table.columns.join('、') }}</td><td>{{ table.rows }}</td>
              <td>{{ table.versionCount ? table.versionCount + ' 个生效版本' : '默认单版' }}</td>
              <td class="actions"><ElButton size="small" :disabled="busy" @click="openTable(table)">编辑</ElButton><ElButton size="small" :disabled="busy" @click="removeTable(table)">删除</ElButton></td></tr>
            <tr v-if="!references.length"><td colspan="5" class="hint">还没有参考表。可以从工资报账复制，或新建。</td></tr>
          </tbody>
        </table></div>
      </section>

      <section v-else-if="tab === 'forms'" class="tab-body">
        <FormFields @close="emit('close')" @expired="emit('expired')" />
      </section>

      <section v-else class="tab-body">
        <h2 class="sub">财务可见的人事字段（只读）</h2>
        <p class="hint">勾选学校财务在“工资管理 → 人事信息”里可只读查看的人事字段，维护权限仍归学校人事。</p>
        <div v-for="[group, items] in financeFieldGroups" :key="group" style="margin-bottom:0.75rem;">
          <strong style="display:block;margin-bottom:0.35rem;">{{ group }}</strong>
          <div style="display:flex;flex-wrap:wrap;gap:0.5rem 1.25rem;">
            <label v-for="item in items" :key="item.key" style="display:inline-flex;align-items:center;gap:0.35rem;cursor:pointer;">
              <input type="checkbox" :checked="financeSelectedFields.includes(item.key)" :disabled="item.key === 'basic.姓名'" @change="toggleFinanceField(item.key)">
              <span>{{ item.label }}</span>
            </label>
          </div>
        </div>
        <div style="margin-bottom:1.5rem;">
          <ElButton type="primary" :disabled="busy" @click="saveFinanceFields">保存财务可见字段</ElButton>
        </div>

        <h2 class="sub">专业技术岗晋小档年限规则</h2>
        <p class="hint">仅针对在职专业技术岗层级内晋小档做当年提醒；初级到中级、中级到高级及管理/工勤岗不提醒；考核不合格顺延 1 年，无考核记录默认合格。</p>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">职称大类</th><th scope="col">起始级别</th><th scope="col">拟进级别</th><th scope="col">满年限（年）</th></tr></thead>
          <tbody>
            <tr v-for="rule in promotionRules" :key="rule.fromLevel">
              <td>{{ rule.category }}</td>
              <td>{{ rule.fromLevel }}</td>
              <td>{{ rule.toLevel }}</td>
              <td><input v-model.number="rule.yearsRequired" type="number" min="1" max="20" style="width:5rem;padding:0.25rem 0.4rem;"></td>
            </tr>
          </tbody>
        </table></div>
        <div style="margin-top:0.75rem;">
          <ElButton type="primary" :disabled="busy" @click="savePromotionRules">保存晋档年限规则</ElButton>
        </div>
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
        <template v-if="fieldForm.type === 'select'">
          <div class="ui-field">
            <label for="ff-opt-src">选项来源</label>
            <select id="ff-opt-src" v-model="fieldForm.optionSource">
              <option value="manual">手动填写选项</option>
              <option value="lookup">关联对照表（实时同步选项，导出可带出其他列）</option>
            </select>
          </div>
          <div v-if="fieldForm.optionSource === 'manual'" class="ui-field">
            <label for="ff-options">选项<small class="required">必填</small></label>
            <ElInput id="ff-options" v-model="fieldForm.optionsText" type="textarea" :rows="3" placeholder="用顿号或换行分开，例如：国干、职工" />
            <small class="hint">已经有人选的选项不能去掉。</small>
          </div>
          <template v-else>
            <div class="ui-field">
              <label for="ff-lookup-table">关联对照表<small class="required">必填</small></label>
              <select id="ff-lookup-table" v-model="fieldForm.lookupTableUid" @change="onLookupTableChange">
                <option value="">请选择对照表</option>
                <option v-for="t in tables" :key="t.tableUid" :value="t.tableUid">{{ t.name }}（{{ t.kind === 'reference' ? '参考表' : '值对照' }} · {{ t.rows }} 行）</option>
              </select>
            </div>
            <div v-if="selectedLookupTable" class="ui-field">
              <label for="ff-lookup-key">下拉选项列<small class="required">必填</small></label>
              <select id="ff-lookup-key" v-model="fieldForm.lookupKeyColumn" @change="onLookupKeyColumnChange">
                <option v-for="col in selectedLookupTable.columns" :key="col" :value="col">{{ col }}</option>
              </select>
              <small class="hint">学校填表时的下拉项将自动取自这一列，对照表更新后全县同步生效。</small>
            </div>
            <div v-if="selectedLookupTable && lookupExportableColumns.length" class="ui-field">
              <span>导出时顺带带出的同表其他列（可选）</span>
              <div class="export-col-checks">
                <label v-for="col in lookupExportableColumns" :key="col" class="check">
                  <input v-model="fieldForm.lookupExportColumns" type="checkbox" :value="col">
                  <span>{{ col }}</span>
                </label>
              </div>
              <small class="hint">导出人事档案总表时，按人员所选值自动从对照表带出勾选的列（只读动态取值）。</small>
            </div>
          </template>
        </template>
        <div class="ui-field"><label for="ff-notes">说明</label><ElInput id="ff-notes" v-model="fieldForm.notes" maxlength="200" /></div>
        <label v-if="fieldForm.fieldUid" class="check"><input v-model="fieldForm.active" type="checkbox"> 使用中（停用后表单里不再出现，已填的内容保留）</label>
      </form>
      <template #footer><ElButton type="primary" native-type="submit" form="field-form" :disabled="busy || !fieldForm.name.trim()">保存</ElButton><ElButton @click="fieldForm.open = false">取消</ElButton></template>
    </SidePanel>

    <SidePanel v-if="editor.open && editor.table" :title="'对照表：' + editor.table.name" @close="editor.open = false">
      <div class="side-form">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <p v-if="editor.table.kind === 'value_map'" class="hint">一个标准值可以有几种写法，每种写法一行；同一种写法只能对应一个标准值。导出时用第一行的写法。</p>
        <div v-if="editor.table.kind === 'reference'" class="version-box">
          <div class="version-bar">
            <label>
              <span>查看版本</span>
              <select :value="editor.mode === 'version' ? editor.selectedVersionUid : ''" @change="selectEditorVersion(($event.target as HTMLSelectElement).value)">
                <option value="">当前默认表（最新生效）</option>
                <option v-for="v in editor.versions" :key="v.versionUid" :value="v.versionUid">
                  {{ v.effectiveFrom }} 起{{ v.effectiveTo ? ' 至 ' + v.effectiveTo : '' }}{{ v.policyDoc ? ' · ' + v.policyDoc : '' }}
                </option>
              </select>
            </label>
            <ElButton size="small" @click="startNewVersionFromCurrent">基于当前行新增生效版本</ElButton>
            <ElButton v-if="editor.mode === 'version' && editor.selectedVersionUid" size="small" type="danger" plain :disabled="busy" @click="deleteCurrentVersion">删除此版本</ElButton>
          </div>
          <div v-if="editor.mode === 'version'" class="version-meta">
            <label class="ui-field"><span>生效起始日期（YYYY-MM-DD）</span><ElInput v-model="editor.effectiveFrom" placeholder="例如 2026-01-01" /></label>
            <label class="ui-field"><span>生效截止日期（选填）</span><ElInput v-model="editor.effectiveTo" placeholder="留空表示长期有效" /></label>
            <label class="ui-field"><span>政策文号/说明（选填）</span><ElInput v-model="editor.policyDoc" placeholder="例如 国办发〔2026〕号" maxlength="120" /></label>
          </div>
          <p v-if="editor.mode === 'version'" class="hint" style="margin:0;">保存后，若此版本为最新生效日期，将自动同步为当前默认对照标准，历史版本保留供往年核对及桌面客户端拉取。</p>
        </div>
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
      <template #footer>
        <ElButton type="primary" :disabled="busy" @click="saveTable">{{ editor.mode === 'version' ? '保存该生效版本' : '保存' }}</ElButton>
        <ElButton @click="editor.open = false">取消</ElButton>
      </template>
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
.export-col-checks { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; padding: 0.35rem 0; }
.edit-table input { width: 100%; min-width: 6rem; padding: 0.25rem 0.4rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: 4px; }
.link { border: 0; background: none; color: var(--ui-brand); cursor: pointer; font: inherit; }
.version-box { display: grid; gap: 0.65rem; padding: 0.75rem; background: #f8fafc; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 8px; }
.version-bar { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
.version-bar label { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.88rem; }
.version-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 0.6rem; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
