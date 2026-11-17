<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import type { BureauFinancialOverview, BureauReportView } from './bureau-api'

const props = defineProps<{ data: BureauFinancialOverview; busy: boolean; view: BureauReportView }>()
const emit = defineEmits<{ close: [] }>()
const heading = ref<HTMLElement>()
onMounted(() => { heading.value?.focus() })

const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const categories = [['student', '学生'], ['teacher', '教职工'], ['other', '其他']] as const
const totals = computed(() => [
  ['支出', [['支出合计', props.data.expenses.totalExpense], ['食材支出', props.data.expenses.foodExpense],
    ['非食材支出', props.data.expenses.nonFoodExpense]]],
  ['伙食费', [['期初余额', props.data.mealFees.openingBalance], ['本期收取', props.data.mealFees.collections],
    ['缴入学校', props.data.mealFees.paymentsSchool], ['本期退费', props.data.mealFees.refunds],
    ['期末余额', props.data.mealFees.closingBalance]]],
  ['往来与代管余额', [['应付账款', props.data.balances.payables], ['应收款项', props.data.balances.receivables],
    ['代管款项', props.data.balances.escrowBalance]]],
] as const)
</script>

<template>
  <section aria-labelledby="bureau-finance-heading">
    <div class="ui-panel-head ui-archive-head">
      <div class="ui-month-heading">
        <h2 id="bureau-finance-heading" ref="heading" tabindex="-1">{{ data.month }} 财务汇总</h2>
        <p>{{ view === 'current' ? '当前报表' : '原始归档' }} · 已映射的启用学校 · {{ data.reportCount }} 条报表</p>
      </div>
      <ElButton :disabled="busy" @click="emit('close')">返回报表列表</ElButton>
    </div>
    <template v-if="data.reportCount">
      <div v-for="[title, rows] in totals" :key="title" class="ui-table-wrap">
        <table>
          <thead><tr><th scope="col">{{ title }}</th><th scope="col" class="amount">金额（元）</th></tr></thead>
          <tbody>
            <tr v-for="[label, value] in rows" :key="label"><th scope="row">{{ label }}</th><td class="amount">{{ money.format(value) }}</td></tr>
            <tr v-if="title === '伙食费'"><th scope="row">退费占比</th><td class="amount">{{ data.mealFees.refundRate.toFixed(1) }}%</td></tr>
          </tbody>
        </table>
      </div>
      <div class="ui-table-wrap">
        <table>
          <thead><tr><th scope="col">收支分组</th><th scope="col" class="amount">收入（元）</th><th scope="col" class="amount">支出（元）</th><th scope="col" class="amount">期末结余（元）</th></tr></thead>
          <tbody>
            <tr v-for="[category, label] in categories" :key="category">
              <th scope="row">{{ label }}</th>
              <td class="amount">{{ money.format(data.surplus[category].income) }}</td><td class="amount">{{ money.format(data.surplus[category].expense) }}</td>
              <td class="amount">{{ money.format(data.surplus[category].closing) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-else class="ui-archive-status">所选月份暂无符合统计范围的报表。</p>
  </section>
</template>

<style scoped>
/* Every table in this view shares one grid so amounts line up from table to table. */
table { table-layout: fixed; }
.amount { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
</style>
