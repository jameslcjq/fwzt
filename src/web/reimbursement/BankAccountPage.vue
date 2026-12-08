<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { isRecord } from '../api'
import { confirmAction } from '../dialog'
import SidePanel from '../SidePanel.vue'
import ToastNotice from '../ToastNotice.vue'
import {
  handleReimburseError,
  reimburseDownload,
  reimburseRequest,
  reimburseUpload,
  type BankAccountItem,
} from './reimburse-api'

const props = defineProps<{
  schoolUid: string
  roles?: string[]
  readOnly?: boolean
}>()

const emit = defineEmits<{ expired: [] }>()

const canWrite = computed(() => !props.readOnly)
const items = ref<BankAccountItem[]>([])
const keyword = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')
const fileInputRef = ref<HTMLInputElement | null>(null)

const editing = reactive({
  open: false,
  uid: '',
  payee_name: '',
  payee_bank: '',
  payee_account: '',
})

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  if (!kw) return items.value
  return items.value.filter(
    r =>
      r.payee_name.toLowerCase().includes(kw) ||
      r.payee_bank.toLowerCase().includes(kw) ||
      r.payee_account.toLowerCase().includes(kw),
  )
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
  const data = await reimburseRequest(props.schoolUid, 'bank-accounts')
  if (!isRecord(data) || !Array.isArray(data.items)) throw new Error('读取银行账号失败')
  items.value = data.items as BankAccountItem[]
}

function openCreate() {
  Object.assign(editing, { open: true, uid: '', payee_name: '', payee_bank: '', payee_account: '' })
  error.value = ''
}

function openEdit(row: BankAccountItem) {
  Object.assign(editing, {
    open: true,
    uid: row.uid,
    payee_name: row.payee_name,
    payee_bank: row.payee_bank,
    payee_account: row.payee_account,
  })
  error.value = ''
}

function save() {
  if (!editing.payee_name.trim() || !editing.payee_account.trim()) {
    error.value = '请填写收款人名称和银行账号。'
    return
  }
  void run(async () => {
    const body = {
      payee_name: editing.payee_name.trim(),
      payee_bank: editing.payee_bank.trim(),
      payee_account: editing.payee_account.trim(),
    }
    if (editing.uid) {
      await reimburseRequest(props.schoolUid, `bank-accounts/${encodeURIComponent(editing.uid)}`, { method: 'PUT', body })
      notice.value = '银行账号已更新。'
    } else {
      await reimburseRequest(props.schoolUid, 'bank-accounts', { method: 'POST', body })
      notice.value = '银行账号已新增。'
    }
    editing.open = false
    await load()
  })
}

async function remove(row: BankAccountItem) {
  const ok = await confirmAction({
    title: `删除收款人「${row.payee_name}」的银行账号？`,
    message: `账号：${row.payee_account}。删除后不影响已报完归档的历史批次。`,
    confirm: '删除账号',
    danger: true,
  })
  if (!ok) return
  void run(async () => {
    await reimburseRequest(props.schoolUid, `bank-accounts/${encodeURIComponent(row.uid)}`, { method: 'DELETE' })
    notice.value = `已删除「${row.payee_name}」的银行账号。`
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
    const res = (await reimburseUpload(props.schoolUid, 'bank-accounts/import', [file])) as {
      created: number
      updated: number
      total: number
    }
    notice.value = `已成功导入 ${res.total} 条银行账号（新增 ${res.created} 条，更新 ${res.updated} 条）。`
    await load()
  })
}

function exportExcel() {
  void run(async () => {
    await reimburseDownload(props.schoolUid, 'bank-accounts/export', '银行账号.xlsx')
  })
}

onMounted(() => {
  void run(load)
})
</script>

<template>
  <section class="rb-dict-page" aria-label="银行账号">
    <p v-if="error && !editing.open" class="ui-error" role="alert" style="white-space: pre-wrap">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div class="rb-filter-bar">
      <div class="ui-field">
        <label for="rb-bank-search">搜索收款人 / 开户行 / 账号</label>
        <ElInput id="rb-bank-search" v-model="keyword" clearable placeholder="输入关键字筛选" style="width: 260px" />
      </div>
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
        <ElButton v-if="canWrite" type="primary" :disabled="busy" @click="openCreate">新增银行账号</ElButton>
      </div>
    </div>

    <p v-if="!filtered.length && !busy" class="ui-empty">
      {{ keyword.trim() ? '没有匹配的银行账号记录。' : '本校还没有维护收款人银行账号，可点击右上角「新增银行账号」或从桌面端导出的 Excel 一键导入。' }}
    </p>

    <div v-else class="ui-table-wrap">
      <table class="rb-table">
        <thead>
          <tr>
            <th>收款人</th>
            <th>开户行</th>
            <th>账号</th>
            <th v-if="canWrite" style="width: 140px">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in filtered" :key="row.uid">
            <td class="strong">{{ row.payee_name }}</td>
            <td>{{ row.payee_bank || '—' }}</td>
            <td class="mono">{{ row.payee_account }}</td>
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
      :title="editing.uid ? '编辑银行账号' : '新增银行账号'"
      @close="editing.open = false"
    >
      <form class="rb-side-form" @submit.prevent="save">
        <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
        <div class="ui-field">
          <label for="rb-payee-name">收款人（单位名称或个人姓名） *</label>
          <ElInput id="rb-payee-name" v-model="editing.payee_name" placeholder="如：某某文具店 或 张三" />
        </div>
        <div class="ui-field">
          <label for="rb-payee-bank">开户行（生成报账表时必填）</label>
          <ElInput id="rb-payee-bank" v-model="editing.payee_bank" placeholder="如：中国农业银行股份有限公司某某支行" />
        </div>
        <div class="ui-field">
          <label for="rb-payee-acct">银行账号 *</label>
          <ElInput id="rb-payee-acct" v-model="editing.payee_account" placeholder="请输入完整银行卡号或对公账号" />
        </div>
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
.rb-filter-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 0.75rem; }
.rb-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.rb-actions :deep(.el-button) { margin-left: 0; }
.rb-table { width: 100%; border-collapse: collapse; font-size: 0.92rem; }
.rb-table th, .rb-table td { padding: 0.55rem 0.75rem; border-bottom: 1px solid var(--ui-border, #e2e8f0); text-align: left; }
.rb-table th { background: #f8fafc; font-weight: 600; color: #334155; }
.rb-table td.strong { font-weight: 600; }
.rb-table td.mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.row-actions { display: flex; gap: 0.5rem; }
.rb-side-form { display: grid; gap: 1rem; }
.rb-form-actions { display: flex; justify-content: flex-end; gap: 0.5rem; margin-top: 0.5rem; }
</style>
