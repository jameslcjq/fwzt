<script setup lang="ts">
import { ElButton } from 'element-plus'
import { onMounted, ref } from 'vue'
import { formatTime } from './format-time'
import type { BureauReportView, BureauSupervision, BureauSupervisionAlert } from './bureau-api'

const props = defineProps<{ data: BureauSupervision; busy: boolean; view: BureauReportView }>()
const emit = defineEmits<{ open: [uid: string]; close: [] }>()
const heading = ref<HTMLElement>()
onMounted(() => { heading.value?.focus() })

const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const labels = {
  missing_report: '本月未上报', negative_meal_fee_balance: '伙食费余额为负', negative_student_balance: '学生结余为负',
  refund_ratio_high: '退费占比较高', collection_fluctuation: '伙食费实收波动', payable_persistence: '应付账款持续挂账',
  receivable_persistence: '其他应收款持续挂账', overdue_report: '逾期未上报', food_rate_low: '食材支出占比偏低',
}
const levelLabels = { critical: '严重', warning: '预警', attention: '关注' }
const riskLabels = { critical: '高风险', warning: '预警', attention: '关注', normal: '正常' }

function alertLabel(alert: BureauSupervisionAlert) {
  if (props.view === 'archive' && alert.type === 'missing_report') return '当期未见归档'
  if (props.view === 'archive' && alert.type === 'overdue_report') return '逾期未见归档'
  return labels[alert.type]
}

function alertValue(alert: BureauSupervisionAlert) {
  if (alert.value === null) return '—'
  if (alert.type === 'overdue_report') return alert.value + ' 天'
  return alert.type === 'refund_ratio_high' || alert.type === 'collection_fluctuation' || alert.type === 'food_rate_low'
    ? alert.value.toFixed(1) + '%' : money.format(alert.value) + ' 元'
}
</script>

<template>
  <section aria-labelledby="bureau-supervision-heading">
    <div class="ui-panel-head ui-archive-head">
      <div class="ui-month-heading">
        <h2 id="bureau-supervision-heading" ref="heading" tabindex="-1">{{ data.selectedMonth }} 监管概览</h2>
        <p>{{ view === 'current' ? '当前报表' : '原始归档' }} · {{ data.months.length }} 个月 · 已映射的启用学校</p>
      </div>
      <ElButton :disabled="busy" @click="emit('close')">返回报表列表</ElButton>
    </div>
    <dl class="supervision-summary">
      <div>
        <dt>食材支出占比</dt>
        <dd v-if="data.foodExpense.unknownModeSchools">{{ data.foodExpense.unknownModeSchools }} 所学校待核对登记方式</dd>
        <dd v-else-if="data.foodExpense.rate !== null">{{ data.foodExpense.rate.toFixed(1) }}% · {{ data.foodExpense.eligibleSchools }} 所学校</dd>
        <dd v-else>本期暂无适用报表</dd>
      </div>
      <div>
        <dt>应报月份与截止日</dt>
        <dd v-if="data.deadline">{{ data.deadline.requiredMonth }} · {{ data.deadline.deadlineDate }} 截止<span v-if="data.deadline.daysOverdue">
          · {{ data.deadline.overdueSchools }} 所学校{{ view === 'current' ? '逾期未报' : '逾期未见归档' }}</span></dd>
        <dd v-else>地区截止日待配置</dd>
      </div>
    </dl>
    <div class="ui-table-wrap">
      <table aria-label="月度统计趋势">
        <thead><tr><th scope="col">月份</th><th scope="col">{{ view === 'current' ? '已上报' : '已归档' }} / 在册学校</th>
          <th scope="col">结账</th><th scope="col" class="amount">伙食费实收（元）</th><th scope="col" class="amount">退费（元）</th><th scope="col" class="amount">期末余额（元）</th></tr></thead>
        <tbody>
          <tr v-for="row in data.trend" :key="row.month">
            <th scope="row">{{ row.month }}</th><td>{{ row.archivedSchools }} / {{ row.totalSchools }}</td><td>{{ row.closedSchools }}</td>
            <td class="amount">{{ money.format(row.collections) }}</td><td class="amount">{{ money.format(row.refunds) }}</td>
            <td class="amount">{{ money.format(row.closingBalance) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <h3>学校预警</h3>
    <div v-if="data.alerts.length" class="ui-table-wrap">
      <table aria-label="学校预警">
        <thead><tr><th scope="col">学校编码</th><th scope="col">学校</th><th scope="col">月份</th><th scope="col">级别</th><th scope="col">预警事项</th>
          <th scope="col" class="amount">指标值</th><th scope="col">报表明细</th></tr></thead>
        <tbody>
          <tr v-for="alert in data.alerts" :key="alert.schoolUid + ':' + alert.type">
            <td>{{ alert.schoolCodes.join('、') }}</td><th scope="row">{{ alert.schoolName }}</th><td>{{ alert.month }}</td><td>{{ levelLabels[alert.level] }}</td>
            <td>{{ alertLabel(alert) }}</td><td class="amount">{{ alertValue(alert) }}</td>
            <td><button v-if="alert.reportUid" type="button" class="ui-table-link" :disabled="busy"
              :aria-label="'查看' + alert.schoolName + '报表明细'" @click="emit('open', alert.reportUid)">查看明细</button><span v-else>—</span></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="ui-archive-status">暂无预警。</p>

    <h3>学校综合风险</h3>
    <template v-if="data.risk">
      <dl class="supervision-summary">
        <div v-for="(label, level) in riskLabels" :key="level">
          <dt>{{ label }}</dt><dd>{{ data.risk.distribution[level] }} 所</dd>
        </div>
      </dl>
      <div v-if="data.risk.schools.length" class="ui-table-wrap">
        <table aria-label="学校综合风险">
          <thead><tr><th scope="col">学校编码</th><th scope="col">学校</th><th scope="col">评级</th>
            <th scope="col" class="amount">评分</th><th scope="col" class="amount">所选期间缺报月数</th></tr></thead>
          <tbody>
            <tr v-for="school in data.risk.schools" :key="school.schoolUid">
              <td>{{ school.schoolCodes.join('、') }}</td><th scope="row">{{ school.schoolName }}</th><td>{{ riskLabels[school.level] }}</td>
              <td class="amount">{{ school.score }}</td><td class="amount">{{ school.missingMonths }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-else class="ui-archive-status">地区截止日和学校登记方式齐备后显示评级。</p>

    <div class="supervision-details">
      <section aria-labelledby="bureau-expense-heading">
        <h3 id="bureau-expense-heading">支出构成</h3>
        <div v-if="data.expenseComposition.length" class="ui-table-wrap">
          <table aria-labelledby="bureau-expense-heading">
            <thead><tr><th scope="col">项目</th><th scope="col" class="amount">当期金额（元）</th><th scope="col" class="amount">占比</th></tr></thead>
            <tbody>
              <tr v-for="(row, index) in data.expenseComposition" :key="row.key + ':' + index">
                <th scope="row">{{ row.label || '未命名项目' }}</th><td class="amount">{{ money.format(row.amount) }}</td>
                <td class="amount">{{ row.share.toFixed(1) }}%</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="ui-archive-status">本期暂无支出明细。</p>
      </section>
      <section aria-labelledby="bureau-balance-heading">
        <h3 id="bureau-balance-heading">科目余额排行</h3>
        <div v-if="data.balanceRanking.length" class="ui-table-wrap">
          <table aria-labelledby="bureau-balance-heading">
            <thead><tr><th scope="col">科目编码</th><th scope="col">科目</th><th scope="col" class="amount">期末余额（元）</th></tr></thead>
            <tbody>
              <tr v-for="row in data.balanceRanking" :key="JSON.stringify([row.accountCode, row.accountName])">
                <td>{{ row.accountCode }}</td><th scope="row">{{ row.accountName || '—' }}</th><td class="amount">{{ money.format(row.amount) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else class="ui-archive-status">本期暂无科目余额。</p>
      </section>
    </div>

    <h3>本期最近上报</h3>
    <div v-if="data.recentSubmissions.length" class="ui-table-wrap">
      <table aria-label="本期最近上报">
        <thead><tr><th scope="col">学校编码</th><th scope="col">学校</th><th scope="col">上报时间</th><th scope="col">报表明细</th></tr></thead>
        <tbody>
          <tr v-for="row in data.recentSubmissions" :key="row.reportUid">
            <td>{{ row.schoolCodes.join('、') }}</td><th scope="row">{{ row.schoolName }}</th><td>{{ formatTime(row.submittedAt) }}</td>
            <td><button type="button" class="ui-table-link" :disabled="busy" :aria-label="'查看' + row.schoolName + '报表明细'"
              @click="emit('open', row.reportUid)">查看明细</button></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="ui-archive-status">本期暂无上报记录。</p>
  </section>
</template>

<style scoped>
.amount { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
h3 { margin: 1.5rem 0 0.6rem; font-size: 1rem; }
.supervision-summary { display: flex; flex-wrap: wrap; gap: 0.75rem 2rem; margin: 0 0 1rem; padding: 0 16px; }
.supervision-summary dt { font-size: 0.85rem; }
.supervision-summary dd { margin: 0.25rem 0 0; font-weight: 600; }
.supervision-details { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr)); gap: 0 1rem; }
.supervision-details section { min-width: 0; }
</style>
