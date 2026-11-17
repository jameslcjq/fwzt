<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import GenericTable, { type Column } from './GenericTable.vue'
import { isRecord } from './api'

// Invoice registrations of this school. The invoice module has its own API (/api/fpgl/web/*) and takes the school from the
// X-School-Uid header; the platform session decides who may read. Registering new invoices is done in the mini-program or the
// desktop software for now; a browser form comes with the next round of adjustments.
const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()

const columns: Column[] = [
  { key: 'invoice_no', label: '发票号码' }, { key: 'seller_name', label: '销售方' }, { key: 'payee_name', label: '收款人' },
  { key: 'total_amount', label: '价税合计（元）' }, { key: 'pay_amount', label: '付款金额（元）' }, { key: 'status', label: '状态' }, { key: 'created_at', label: '登记时间' },
]
const items = ref<Record<string, unknown>[]>([])
const total = ref(0)
const keyword = ref('')
const busy = ref(false)
const error = ref('')
const rows = computed(() => items.value.map(item => ({ ...item })))

async function load() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    const query = keyword.value.trim() ? '?q=' + encodeURIComponent(keyword.value.trim()) : ''
    const response = await fetch('/api/fpgl/web/invoices' + query, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'X-School-Uid': props.schoolUid } })
    if (response.status === 401) { emit('expired'); return }
    const value: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
    if (!response.ok) {
      error.value = response.status === 403 ? '当前岗位或授权不能查看发票。' : isRecord(value) && typeof value.message === 'string' ? value.message : '暂时无法查询，请稍后再试。'
      return
    }
    if (!isRecord(value) || !Array.isArray(value.items) || !value.items.every(isRecord) || typeof value.total !== 'number') throw new Error('Unexpected invoices response')
    items.value = value.items
    total.value = value.total
  } catch {
    error.value = '暂时无法查询，请稍后再试。'
  } finally {
    busy.value = false
  }
}

onMounted(() => { void load() })
</script>

<template>
  <section class="invoice-page" aria-labelledby="invoice-title">
    <h2 id="invoice-title" class="page-subtitle">发票登记</h2>
    <p v-if="busy" role="status">正在查询…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <form class="filter-bar" @submit.prevent="load">
      <div class="ui-field"><label for="invoice-keyword">关键字</label><ElInput id="invoice-keyword" v-model="keyword" clearable :disabled="busy" placeholder="发票号码、销售方、收款人" /></div>
      <ElButton native-type="submit" :disabled="busy">查询</ElButton>
    </form>
    <GenericTable :columns="columns" :rows="rows" empty="没有找到发票登记。" />
    <p class="hint">共 {{ total }} 条，最多显示最近 100 条。发票的登记和报销流转暂在小程序和工资报账软件中办理。</p>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.invoice-page { display: grid; gap: 0.75rem; max-width: 64rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
</style>
