<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { defaultSubjectSummary } from '../../shared/reimbursement'
import { isRecord } from '../api'
import { confirmAction } from '../dialog'
import SidePanel from '../SidePanel.vue'
import ToastNotice from '../ToastNotice.vue'
import {
  handleReimburseError,
  reimburseDownload,
  reimburseRequest,
  reimburseUpload,
  type SubjectItem,
} from './reimburse-api'

const props = defineProps<{
  schoolUid: string
  roles?: string[]
  readOnly?: boolean
}>()

const emit = defineEmits<{ expired: [] }>()

const canWrite = computed(
  () =>
    !props.readOnly &&
    (!props.roles ||
      props.roles.includes('school_cashier') ||
      props.roles.includes('school_ledger') ||
      props.roles.includes('school_invoice') ||
      props.roles.includes('school_travel')),
)
const items = ref<SubjectItem[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')
const fileInputRef = ref<HTMLInputElement | null>(null)

const editing = reactive({
  open: false,
  uid: '',
  name: '',
  dept_eco_class: '',
  default_summary: '',
  sort_order: 1,
  is_common: 0,
})

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (failure) {
    error.value = handleReimburseError(failure, () => emit('expired'))
  } finally {
    busy.value = false
  }
}

async function load() {
  const data = await reimburseRequest(props.schoolUid, 'subjects')
  if (!isRecord(data) || !Array.isArray(data.items)) throw new Error('读取记账科目失败')
  items.value = data.items as SubjectItem[]
}

function openCreate() {
  const nextOrder = items.value.length ? Math.max(...items.value.map(i => i.sort_order || 0)) + 1 : 1
  Object.assign(editing, {
    open: true,
    uid: '',
    name: '',
    dept_eco_class: '',
    default_summary: '',
    sort_order: nextOrder,
    is_common: 0,
  })
  error.value = ''
}

function openEdit(row: SubjectItem) {
  Object.assign(editing, {
    open: true,
    uid: row.uid,
    name: row.name,
    dept_eco_class: row.dept_eco_class,
    default_summary: row.default_summary,
    sort_order: row.sort_order,
    is_common: row.is_common,
  })
  error.value = ''
}

function save() {
  if (!editing.name.trim()) {
    error.value = '请填写科目名称。'
    return
  }
  void run(async () => {
    const body = {
      name: editing.name.trim(),
      dept_eco_class: editing.dept_eco_class.trim(),
      default_summary: editing.default_summary.trim() || defaultSubjectSummary(editing.name),
      sort_order: Number(editing.sort_order) || 1,
      is_common: editing.is_common ? 1 : 0,
    }
    if (editing.uid) {
      await reimburseRequest(props.schoolUid, `subjects/${encodeURIComponent(editing.uid)}`, { method: 'PUT', body })
      notice.value = '记账科目已更新。'
    } else {
      await reimburseRequest(props.schoolUid, 'subjects', { method: 'POST', body })
      notice.value = '记账科目已新增。'
    }
    editing.open = false
    await load()
  })
}

function toggleCommon(row: SubjectItem, checked: boolean) {
  void run(async () => {
    await reimburseRequest(props.schoolUid, `subjects/${encodeURIComponent(row.uid)}`, {
      method: 'PUT',
      body: { is_common: checked ? 1 : 0 },
    })
    await load()
  })
}

async function remove(row: SubjectItem) {
  const ok = await confirmAction({
    title: `删除记账科目「${row.name}」？`,
    message: '删除后新增发票或报账时将不再列出此科目，已报账历史记录不受影响。',
    confirm: '删除科目',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, `subjects/${encodeURIComponent(row.uid)}`, { method: 'DELETE' })
    notice.value = `已删除记账科目「${row.name}」。`
    await load()
  })
}

function triggerImport() {
  fileInputRef.value?.click()
}

function onImportFileChange(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  void run(async () => {
    const res = (await reimburseUpload(props.schoolUid, 'subjects/import', [file])) as {
      created: number
      updated: number
      total: number
    }
    notice.value = `已成功导入 ${res.total} 条记账科目（新增 ${res.created} 条，更新 ${res.updated} 条）。`
    await load()
  })
}

function exportExcel() {
  void run(async () => {
    await reimburseDownload(props.schoolUid, 'subjects/export', '记账科目.xlsx')
  })
}

onMounted(() => {
  void run(load)
})
</script>

<template>
  <section class="rb-dict-page" aria-label="记账科目">
    <p v-if="error && !editing.open" class="ui-error" role="alert" style="white-space: pre-wrap">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="rb-filter-bar">
      <p class="rb-hint">
        勾选「常用」的科目会在发票登记和报账下拉框顶部优先展示；导出 13 列财政导入表时按此处的「部门经济分类编码」带出。
      </p>
      <div class="rb-actions">
        <input
          ref="fileInputRef"
          type="file"
          accept=".xlsx,.xls,.csv"
          hidden
          @change="onImportFileChange"
        >
        <ElButton v-if="canWrite" :disabled="busy" @click="triggerImport">导入 Excel</ElButton>
        <ElButton :disabled="busy || !items.length" @click="exportExcel">导出 Excel</ElButton>
        <ElButton v-if="canWrite" type="primary" :disabled="busy" @click="openCreate">新增科目</ElButton>
      </div>
    </div>

    <div class="ui-table-wrap">
      <table class="rb-table">
        <thead>
          <tr>
            <th style="width: 72px">序号</th>
            <th>科目名称</th>
            <th style="width: 90px">常用置顶</th>
            <th style="width: 170px">部门经济分类编码</th>
            <th>默认摘要</th>
            <th v-if="canWrite" style="width: 130px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.uid">
            <td>{{ row.sort_order }}</td>
            <td class="strong">{{ row.name }}</td>
            <td>
              <input
                type="checkbox"
                :checked="Boolean(row.is_common)"
                :disabled="!canWrite || busy"
                :aria-label="`将${row.name}设为常用科目`"
                @change="toggleCommon(row, ($event.target as HTMLInputElement).checked)"
              >
            </td>
            <td class="mono">{{ row.dept_eco_class || '—' }}</td>
            <td>{{ row.default_summary || defaultSubjectSummary(row.name) }}</td>
            <td v-if="canWrite" class="row-actions">
              <ElButton size="small" link type="primary" @click="openEdit(row)">编辑</ElButton>
              <ElButton size="small" link type="danger" @click="remove(row)">删除</ElButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <SidePanel
      v-if="editing.open"
      :title="editing.uid ? '编辑记账科目' : '新增记账科目'"
      @close="editing.open = false"
    >
      <form class="rb-side-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field">
          <label for="rb-subj-name">科目名称 *</label>
          <ElInput id="rb-subj-name" v-model="editing.name" placeholder="如：办公费、维修（护）费" />
        </div>
        <div class="ui-field">
          <label for="rb-subj-code">部门经济分类编码 *</label>
          <ElInput id="rb-subj-code" v-model="editing.dept_eco_class" placeholder="如：30201" />
        </div>
        <div class="ui-field">
          <label for="rb-subj-sum">默认摘要（留空默认填“支付+科目名称”）</label>
          <ElInput id="rb-subj-sum" v-model="editing.default_summary" :placeholder="defaultSubjectSummary(editing.name)" />
        </div>
        <div class="ui-field">
          <label for="rb-subj-order">排序号</label>
          <input id="rb-subj-order" v-model.number="editing.sort_order" type="number" min="1" step="1" class="rb-num-input">
        </div>
        <label class="rb-check-line">
          <input v-model="editing.is_common" type="checkbox" :true-value="1" :false-value="0">
          <span>设为常用科目（在发票登记时置顶展示）</span>
        </label>
        <div class="rb-form-actions">
          <ElButton @click="editing.open = false">取消</ElButton>
          <ElButton type="primary" native-type="submit" :loading="busy">保存</ElButton>
        </div>
      </form>
    </SidePanel>
  </section>
</template>

<style scoped>
.rb-dict-page { display: grid; gap: 0.9rem; }
.rb-filter-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; }
.rb-hint { margin: 0; font-size: 0.88rem; color: var(--ui-text-muted, #64748b); }
.rb-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.rb-actions :deep(.el-button) { margin-left: 0; }
.rb-table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
.rb-table th, .rb-table td { padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--ui-border, #e2e8f0); text-align: left; }
.rb-table th { background: #f8fafc; font-weight: 600; color: #334155; }
.rb-table td.strong { font-weight: 600; }
.rb-table td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.row-actions { display: flex; gap: 0.5rem; }
.rb-side-form { display: grid; gap: 1rem; }
.rb-num-input { padding: 0.45rem 0.6rem; border: 1px solid #cbd5e1; border-radius: 6px; font: inherit; width: 120px; }
.rb-check-line { display: inline-flex; align-items: center; gap: 0.5rem; cursor: pointer; font-size: 0.92rem; }
.rb-form-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.5rem; }
</style>
