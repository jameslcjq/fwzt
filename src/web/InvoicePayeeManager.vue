<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, reactive, ref, watch } from 'vue'
import { isRecord } from './api'

export interface ManagedPayee {
  source_uid: string
  payee_name: string
  payee_bank: string
  payee_account: string
  state: string
  version: number
  merged_into?: string | null
}

const props = defineProps<{
  modelValue: boolean
  schoolUid: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  changed: []
  expired: []
}>()

const items = ref<ManagedPayee[]>([])
const search = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const fileInput = ref<HTMLInputElement>()
const formOpen = ref(false)
const form = reactive({
  source_uid: '',
  version: 0,
  payee_name: '',
  payee_bank: '',
  payee_account: '',
  reason: '',
})

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase()
  const active = items.value.filter(item => !item.merged_into)
  if (!q) return active
  return active.filter(item =>
    item.payee_name.toLowerCase().includes(q)
    || item.payee_bank.toLowerCase().includes(q)
    || item.payee_account.toLowerCase().includes(q),
  )
})

async function call(path: string, options: { method?: string; body?: unknown; form?: FormData } = {}) {
  const response = await fetch('/api/fpgl/web/' + path, {
    method: options.method ?? 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'X-School-Uid': props.schoolUid, ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: options.form ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
  })
  if (response.status === 401) { emit('expired'); throw new Error('登录已失效') }
  const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) {
    const message = isRecord(value) && typeof value.error === 'string' ? value.error : '操作失败，请稍后再试'
    throw new Error(message)
  }
  return value
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (cause) { error.value = cause instanceof Error ? cause.message : '操作失败' } finally { busy.value = false }
}

async function load() {
  const data = await call('payee-management')
  items.value = isRecord(data) && Array.isArray(data.items) ? (data.items as ManagedPayee[]) : []
}

watch(() => props.modelValue, visible => {
  if (!visible) return
  formOpen.value = false
  error.value = ''
  notice.value = ''
  void run(load)
})

function startCreate() {
  Object.assign(form, { source_uid: '', version: 0, payee_name: '', payee_bank: '', payee_account: '', reason: '手工新增收款账户' })
  formOpen.value = true
}

function startEdit(item: ManagedPayee) {
  Object.assign(form, {
    source_uid: item.source_uid,
    version: item.version,
    payee_name: item.payee_name,
    payee_bank: item.payee_bank,
    payee_account: item.payee_account,
    reason: '更新收款账户信息',
  })
  formOpen.value = true
}

function saveForm() {
  if (!form.payee_name.trim() || !form.payee_account.trim()) {
    error.value = '请填写收款人和银行账号。'
    return
  }
  const isNew = !form.source_uid
  void run(async () => {
    const result = await call('payee-management', {
      method: 'POST',
      body: {
        requestId: 'payee-' + crypto.randomUUID(),
        source_uid: isNew ? 'web:' + crypto.randomUUID() : form.source_uid,
        baseVersion: isNew ? 0 : form.version,
        operation: isNew ? 'create' : 'edit',
        reason: form.reason.trim() || (isNew ? '新增收款账户' : '修改收款账户'),
        values: {
          payee_name: form.payee_name.trim(),
          payee_bank: form.payee_bank.trim(),
          payee_account: form.payee_account.trim(),
        },
      },
    })
    if (isRecord(result) && result.conflictId) {
      throw new Error('该银行账号已存在于本校收款账户中（或存在并发修改），请核对后再试。')
    }
    formOpen.value = false
    notice.value = isNew ? '收款账户已新增。' : '收款账户已更新。'
    await load()
    emit('changed')
  })
}

function toggleState(item: ManagedPayee) {
  const enable = item.state !== 'active'
  void run(async () => {
    await call('payee-management', {
      method: 'POST',
      body: {
        requestId: 'payee-state-' + crypto.randomUUID(),
        source_uid: item.source_uid,
        baseVersion: item.version,
        operation: enable ? 'restore' : 'disable',
        reason: enable ? '恢复启用收款账户' : '停用收款账户',
      },
    })
    notice.value = enable ? '已恢复启用。' : '已停用。'
    await load()
    emit('changed')
  })
}

function triggerImport() {
  fileInput.value?.click()
}

function handleImportFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  void run(async () => {
    const data = new FormData()
    data.append('file', file, file.name)
    const result = await call('payee-management/import', { method: 'POST', form: data })
    const added = isRecord(result) ? Number(result.added ?? 0) : 0
    const skipped = isRecord(result) ? Number(result.skipped ?? 0) : 0
    notice.value = `导入完成：新增 ${added} 条，已有/重复跳过 ${skipped} 条。`
    await load()
    emit('changed')
  }).finally(() => { input.value = '' })
}
</script>

<template>
  <Teleport to="body">
    <div v-if="modelValue" class="pm-backdrop" role="dialog" aria-modal="true" aria-labelledby="pm-title" @click.self="emit('update:modelValue', false)">
      <div class="pm-dialog">
        <header class="pm-head">
          <h3 id="pm-title">本校收款账户管理</h3>
          <ElButton size="small" :disabled="busy" @click="emit('update:modelValue', false)">关闭</ElButton>
        </header>

        <div class="pm-body">
          <div class="pm-toolbar">
            <ElInput v-model="search" clearable placeholder="按收款人、开户行或账号模糊查找" class="pm-search" />
            <ElButton type="primary" :disabled="busy" @click="startCreate">新增账户</ElButton>
            <ElButton :disabled="busy" @click="triggerImport">导入 Excel / CSV</ElButton>
            <input ref="fileInput" type="file" accept=".xlsx,.csv" class="hidden-file" @change="handleImportFile">
          </div>
          <p class="pm-tip">支持直接导入工资报账软件导出的收款账户表格（需包含“收款人”、“开户行”、“账号”列，账号列请存为文本格式）。</p>

          <p v-if="error" class="ui-error pm-pre" role="alert">{{ error }}</p>
          <p v-if="notice" class="pm-success" role="status">{{ notice }}</p>

          <form v-if="formOpen" class="pm-form" @submit.prevent="saveForm">
            <h4>{{ form.source_uid ? '修改收款账户' : '新增收款账户' }}</h4>
            <div class="pm-form-grid">
              <div class="ui-field"><label>收款人（必填）</label><ElInput v-model="form.payee_name" :disabled="busy" placeholder="输入收款人名称" /></div>
              <div class="ui-field"><label>开户行</label><ElInput v-model="form.payee_bank" :disabled="busy" placeholder="输入开户行" /></div>
              <div class="ui-field"><label>银行账号（必填）</label><ElInput v-model="form.payee_account" :disabled="busy" placeholder="输入银行账号" /></div>
              <div class="ui-field"><label>修改说明</label><ElInput v-model="form.reason" :disabled="busy" /></div>
            </div>
            <div class="pm-form-actions">
              <ElButton type="primary" native-type="submit" size="small" :disabled="busy">保存</ElButton>
              <ElButton size="small" :disabled="busy" @click="formOpen = false">取消</ElButton>
            </div>
          </form>

          <div class="ui-table-wrap pm-table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">收款人</th>
                  <th scope="col">开户行</th>
                  <th scope="col">银行账号</th>
                  <th scope="col">状态</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!filtered.length">
                  <td colspan="5">{{ search.trim() ? '没有匹配的收款账户。' : '本校暂无历史收款账户，可点“新增账户”或“导入 Excel / CSV”。' }}</td>
                </tr>
                <tr v-for="item in filtered" :key="item.source_uid">
                  <td>{{ item.payee_name }}</td>
                  <td>{{ item.payee_bank || '—' }}</td>
                  <td>{{ item.payee_account }}</td>
                  <td>{{ item.state === 'active' ? '正常' : '已停用' }}</td>
                  <td class="pm-row-actions">
                    <ElButton v-if="item.state === 'active'" size="small" :disabled="busy" @click="startEdit(item)">修改</ElButton>
                    <ElButton size="small" :disabled="busy" @click="toggleState(item)">{{ item.state === 'active' ? '停用' : '恢复' }}</ElButton>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1900;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1rem;
}
.pm-dialog {
  width: min(860px, 96vw);
  max-height: 88vh;
  background: var(--ui-surface, #fff);
  border-radius: 10px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.pm-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0.85rem 1.25rem;
  border-bottom: 1px solid var(--ui-border, #e2e8f0);
}
.pm-head h3 { margin: 0; font-size: 1rem; }
.pm-body {
  padding: 1rem 1.25rem;
  overflow: auto;
  display: grid;
  gap: 0.75rem;
}
.pm-toolbar { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.pm-toolbar :deep(.el-button) { margin-left: 0; }
.pm-search { flex: 1; min-width: 220px; }
.hidden-file { display: none; }
.pm-tip { margin: 0; font-size: 0.85rem; color: var(--ui-text-muted, #5b6573); }
.pm-pre { white-space: pre-wrap; margin: 0; }
.pm-success { margin: 0; padding: 0.5rem 0.75rem; border-radius: 6px; background: #ecfdf5; color: #065f46; font-size: 0.9rem; }
.pm-form {
  padding: 0.85rem 1rem;
  border: 1px solid var(--ui-border, #e2e8f0);
  border-radius: 8px;
  background: var(--ui-bg-subtle, #f8fafc);
  display: grid;
  gap: 0.65rem;
}
.pm-form h4 { margin: 0; font-size: 0.92rem; }
.pm-form-grid { display: grid; gap: 0.65rem; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); }
.pm-form-actions { display: flex; gap: 0.5rem; }
.pm-form-actions :deep(.el-button) { margin-left: 0; }
.pm-table-wrap { max-height: 46vh; overflow: auto; }
.pm-row-actions { white-space: nowrap; }
.pm-row-actions :deep(.el-button + .el-button) { margin-left: 0.25rem; }
</style>
