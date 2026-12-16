<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { isRecord } from './api'
import { formatTime } from './format-time'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'

// The signed-in person's own rows of the payroll the school has published, newest month first. Only rows matching the
// person the school tied to this account are returned by the server; nothing about colleagues reaches the page.
const props = defineProps<{ schoolUid: string }>()
const emit = defineEmits<{ expired: [] }>()
interface Item { period: string; publishedAt: string; category: string; batch: string; values: Record<string, string | number | null> }
interface AdjustmentItem {
  batchUid: string
  title: string
  effectivePeriod: string
  description: string
  publishedAt: string | null
  sheetName: string
  changeCategory: string
  monthlyDelta: number | null
  retroactiveAmount: number | null
  totalAmount: number | null
  remark: string
  columns: string[]
  values: Record<string, string | number | null>
}
const name = ref('')
const items = ref<Item[]>([])
const adjustments = ref<AdjustmentItem[]>([])
const error = ref('')
const loading = ref(true)

const money = (value: string | number | null) => typeof value === 'number' ? value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : value ?? '—'
const signedMoney = (value: number | null) => {
  if (value == null) return '—'
  const text = Math.abs(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return value > 0 ? `+${text}` : value < 0 ? `-${text}` : '0.00'
}

onMounted(async () => {
  try {
    const value = await schoolRequest(props.schoolUid, 'my/payroll')
    if (!isRecord(value) || typeof value.name !== 'string' || !Array.isArray(value.items)) throw new Error('Unexpected payroll response')
    name.value = value.name
    items.value = value.items as Item[]
    adjustments.value = Array.isArray(value.adjustments) ? (value.adjustments as AdjustmentItem[]) : []
  } catch (failure) {
    if (failure instanceof SchoolApiError && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { loading.value = false }
})
</script>

<template>
  <section class="my-payroll" aria-labelledby="my-payroll-title">
    <h2 id="my-payroll-title" class="page-subtitle">我的工资{{ name ? '（' + name + '）' : '' }}</h2>
    <p v-if="loading" role="status">正在读取…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <p v-else-if="!loading && !items.length && !adjustments.length">学校还没有发布含有你的工资记录。</p>
    <article v-for="(adj, idx) in adjustments" :key="adj.batchUid + '-' + idx" class="ui-panel month adj-card">
      <div class="ui-panel-head">
        <h3>{{ adj.title }}<template v-if="adj.changeCategory"> · {{ adj.changeCategory }}</template></h3>
        <span v-if="adj.publishedAt" class="hint">发布于 {{ formatTime(adj.publishedAt) }}</span>
      </div>
      <div class="adj-summary">
        <span v-if="adj.monthlyDelta !== null">当月月增减：<strong>{{ signedMoney(adj.monthlyDelta) }} 元/月</strong></span>
        <span v-if="adj.retroactiveAmount !== null">补发/补扣：<strong>{{ signedMoney(adj.retroactiveAmount) }} 元</strong></span>
        <span v-if="adj.totalAmount !== null">本次变动总金额：<strong>{{ signedMoney(adj.totalAmount) }} 元</strong></span>
      </div>
      <dl class="values">
        <div v-for="col in adj.columns" :key="col"><dt>{{ col }}</dt><dd>{{ money(adj.values[col] ?? null) }}</dd></div>
      </dl>
      <p v-if="adj.remark" class="hint" style="margin:0.4rem 0 0;">备注：{{ adj.remark }}</p>
    </article>
    <article v-for="item in items" :key="item.period + item.category + item.batch" class="ui-panel month">
      <div class="ui-panel-head"><h3>{{ item.period }} · {{ item.category }}<template v-if="item.batch"> · {{ item.batch }}</template></h3>
        <span class="hint">发布于 {{ formatTime(item.publishedAt) }}</span></div>
      <dl class="values">
        <div v-for="(value, key) in item.values" :key="key"><dt>{{ key }}</dt><dd>{{ money(value) }}</dd></div>
      </dl>
    </article>
  </section>
</template>

<style scoped>
.my-payroll { display: grid; gap: 0.75rem; max-width: 48rem; }
.page-subtitle { margin: 0; font-size: 1rem; }
.month { padding: 0.75rem 1rem; }
.month h3 { margin: 0; font-size: 0.95rem; }
.values { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: 0.25rem 1rem; margin: 0.5rem 0 0; }
.values div { display: flex; justify-content: space-between; gap: 0.5rem; border-bottom: 1px dashed var(--ui-border, #d0d7de); padding: 0.2rem 0; }
.values dt { color: var(--ui-text-muted, #5b6573); }
.values dd { margin: 0; font-variant-numeric: tabular-nums; }
.hint { color: var(--ui-text-muted, #5b6573); font-size: 0.875rem; }
.adj-card { border-color: #93c5fd; background: #f8fbff; }
.adj-summary { display: flex; flex-wrap: wrap; gap: 0.75rem 1.25rem; margin-top: 0.5rem; font-size: 0.9rem; color: #1e3a8a; }
</style>
