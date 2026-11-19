<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'

// Region administrator's table-definition manager. New tables and fields are added here; exports and screens read this definition.
// Field ids are stable, so renaming a display name does not break saved data.
const emit = defineEmits<{ close: []; expired: [] }>()
const form = ref('assessment')
const forms = [
  { id: 'master', label: '人事档案总表' },
  { id: 'basicInfo', label: '在编教职工基本信息登记表' },
  { id: 'assessment', label: '年度考核结果登记表' },
]
type Edit = { id: string; title: string; from: string; type: string; required: boolean; itemsText: string; sortOrder: string; active: boolean; custom: boolean; overridden: boolean }
const columns = ref<Edit[]>([])
const heading = ref<HTMLElement>()
const busy = ref(false)
const error = ref('')
const notice = ref('')
const newField = reactive({ id: '', title: '', from: '', type: 'text', required: false, items: '' })

async function call(path: string, method = 'GET', body?: unknown) {
  const response = await fetch('/api/platform/forms/' + path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: body === undefined ? undefined : { 'Content-Type': 'application/json', Origin: window.location.origin }, body: body === undefined ? undefined : JSON.stringify(body) })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (response.status === 401) { emit('expired'); throw new Error('expired') }
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '暂时无法办理，请稍后再试。')
  return data
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) { if (!(failure instanceof Error && failure.message === 'expired')) error.value = failure instanceof Error ? failure.message : '暂时无法办理。' } finally { busy.value = false }
}

async function load() {
  const data = await call(form.value)
  if (!isRecord(data) || !Array.isArray(data.columns)) throw new Error('unexpected response')
  columns.value = data.columns.map((column: Record<string, unknown>, index: number) => ({
    id: String(column.id), title: String(column.title), from: String(column.from), type: String(column.type), required: Boolean(column.required),
    itemsText: Array.isArray(column.items) ? column.items.join('、') : '',
    sortOrder: typeof column.sortOrder === 'number' && Number.isFinite(column.sortOrder) ? String(column.sortOrder) : String(index * 10),
    active: column.active !== false, custom: Boolean(column.custom), overridden: Boolean(column.overridden),
  }))
}

async function remove(index: number) {
  const column = columns.value[index]
  if (await confirmAction({ title: `隐藏字段“${column.title}”？`, message: '隐藏后不再出现在页面和导出中，已保存的数据不会删除，随时可以重新启用。', confirm: '隐藏字段' })) column.active = false
}

function save() {
  void run(async () => {
    const entries = columns.value.map(column => {
      const parsedItems = column.itemsText.split(/[,，、]/).map(item => item.trim()).filter(Boolean)
      return {
        id: column.id, title: column.title, from: column.from, type: column.type, required: column.required,
        ...(parsedItems.length ? { items: parsedItems } : {}),
        sortOrder: column.sortOrder.trim() !== '' ? Number(column.sortOrder) : undefined, active: column.active,
      }
    })
    await call(form.value, 'PUT', { entries })
    notice.value = '表格定义已保存，页面和导出立即生效。'
    await load()
  })
}

function addField() {
  void run(async () => {
    if (!newField.id.trim() || !newField.title.trim() || !newField.from.trim()) { error.value = '字段编号、表头名称、数据来源都不能为空'; return }
    const candidate = { id: newField.id.trim(), title: newField.title.trim(), from: newField.from.trim(), type: newField.type, required: newField.required,
      items: newField.items.split(/[,，]/).map(item => item.trim()).filter(Boolean), sortOrder: (columns.value.length + 1) * 10, active: true }
    await call(form.value, 'PUT', { entries: [candidate] })
    Object.assign(newField, { id: '', title: '', from: '', type: 'text', required: false, items: '' })
    notice.value = '新增字段已保存。'
    await load()
  })
}

onMounted(() => { heading.value?.focus(); void run(load) })
</script>

<template>
  <section class="ui-panel" aria-labelledby="form-fields-title">
    <header class="ui-panel-head ui-archive-head"><h1 id="form-fields-title" ref="heading" tabindex="-1">表格与字段</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <div class="form-fields-body">
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
      <div class="ui-field"><label for="form-select">表格</label>
        <select id="form-select" v-model="form" :disabled="busy" @change="run(load)"><option v-for="item in forms" :key="item.id" :value="item.id">{{ item.label }}</option></select>
      </div>
      <p class="hint">改表头、字段来源、类型、选项、顺序和启用状态，保存后立即影响查看和导出。新增字段不会改变数据库结构。</p>
      <div class="ui-table-wrap">
        <table>
          <thead><tr><th scope="col">字段编号</th><th scope="col">表头</th><th scope="col">数据来源</th><th scope="col">类型</th><th scope="col">必填</th><th scope="col">选项</th><th scope="col">排序</th><th scope="col">启用</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="(column, index) in columns" :key="column.id">
              <td>{{ column.id }}</td>
              <td><ElInput v-model="column.title" :disabled="busy" aria-label="表头" /></td>
              <td><ElInput v-model="column.from" :disabled="busy" aria-label="数据来源" /></td>
              <td><select v-model="column.type" :disabled="busy" aria-label="类型"><option value="text">文本</option><option value="number">数字</option><option value="date">日期</option><option value="dateMonth">年月</option><option value="select">下拉</option><option value="image">照片</option></select></td>
              <td><input v-model="column.required" type="checkbox" :disabled="busy" :aria-label="column.title + ' 必填'" /></td>
              <td><ElInput v-model="column.itemsText" placeholder="选项，用逗号分隔" :disabled="busy" aria-label="选项" /></td>
              <td><ElInput v-model="column.sortOrder" type="number" :disabled="busy" aria-label="排序" /></td>
              <td><input v-model="column.active" type="checkbox" :disabled="busy" :aria-label="column.title + ' 启用'" /></td>
              <td><ElButton size="small" :disabled="busy" @click="remove(index)">隐藏</ElButton></td>
            </tr>
          </tbody>
        </table>
      </div>
      <ElButton type="primary" :disabled="busy" @click="save">保存表格定义</ElButton>
      <section class="add-panel" aria-labelledby="add-field-title">
        <div class="ui-panel-head"><h2 id="add-field-title">新增字段</h2></div>
        <div class="add-grid">
          <div class="ui-field"><label for="nf-id">字段编号</label><ElInput id="nf-id" v-model="newField.id" :disabled="busy" /></div>
          <div class="ui-field"><label for="nf-title">表头名称</label><ElInput id="nf-title" v-model="newField.title" :disabled="busy" /></div>
          <div class="ui-field"><label for="nf-from">数据来源</label><ElInput id="nf-from" v-model="newField.from" placeholder="例如 Basic.备注 或 备注" :disabled="busy" /></div>
          <div class="ui-field"><label for="nf-type">类型</label><select id="nf-type" v-model="newField.type" :disabled="busy"><option value="text">文本</option><option value="number">数字</option><option value="date">日期</option><option value="dateMonth">年月</option><option value="select">下拉</option><option value="image">照片</option></select></div>
          <div class="ui-field"><label for="nf-items">选项（逗号分隔）</label><ElInput id="nf-items" v-model="newField.items" :disabled="busy" /></div>
          <label><input v-model="newField.required" type="checkbox" :disabled="busy" /> 必填</label>
        </div>
        <ElButton type="primary" :disabled="busy" @click="addField">新增字段</ElButton>
      </section>
    </div>
  </section>
</template>

<style scoped>
.form-fields-body { padding: 1rem; display: grid; gap: 0.75rem; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
.add-panel { padding: 1rem; display: grid; gap: 0.75rem; max-width: 48rem; }
.add-panel h2 { margin: 0; font-size: 0.95rem; }
.add-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: 0.75rem; }
.form-fields-body select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.form-fields-body .el-button { margin-left: 0; }
</style>
