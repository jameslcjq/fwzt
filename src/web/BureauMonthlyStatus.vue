<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import type { BureauMonthlyStatus, BureauReportView } from './bureau-api'

const props = defineProps<{ data: BureauMonthlyStatus; busy: boolean; view?: BureauReportView }>()
const emit = defineEmits<{ open: [uid: string]; close: [] }>()
const heading = ref<HTMLElement>()
onMounted(() => { heading.value?.focus() })

const statusLabels = computed(() => props.view === 'current' ? {
  none: '未见报表',
  submitted: '已有报表，未结账',
  closed: '已有报表，已结账',
} : {
  none: '未见归档',
  submitted: '已归档，未结账',
  closed: '已归档，已结账',
})
const viewLabel = computed(() => props.view === 'current' ? '报表' : '归档')
const reportedLabel = computed(() => props.view === 'current' ? '已有报表' : '已归档')
</script>

<template>
  <section aria-labelledby="bureau-month-status-heading">
    <div class="ui-panel-head ui-archive-head">
      <div class="ui-month-heading">
        <h2 id="bureau-month-status-heading" ref="heading" tabindex="-1">{{ data.month }} {{ viewLabel }}统计</h2>
        <p>统计范围为当前启用且已建立教育局编码映射的学校。</p>
      </div>
      <ElButton :disabled="busy" @click="emit('close')">返回报表列表</ElButton>
    </div>
    <dl class="ui-month-metrics">
      <div><dt>在册学校</dt><dd>{{ data.summary.totalSchools }}</dd></div>
      <div><dt>{{ reportedLabel }}</dt><dd>{{ data.summary.archivedSchools }} <small>{{ data.summary.archiveRate.toFixed(1) }}%</small></dd></div>
      <div><dt>{{ reportedLabel }}并结账</dt><dd>{{ data.summary.closedSchools }} <small>{{ data.summary.closeRate.toFixed(1) }}%</small></dd></div>
      <div><dt>{{ reportedLabel }}未结账</dt><dd>{{ data.summary.submittedSchools }}</dd></div>
      <div><dt>{{ statusLabels.none }}</dt><dd>{{ data.summary.missingArchiveSchools }}</dd></div>
    </dl>
    <div v-if="data.schools.length" class="ui-table-wrap">
      <table>
        <thead><tr>
          <th scope="col">学校编码</th><th scope="col">学校</th><th scope="col">当月{{ viewLabel }}状态</th><th scope="col">操作</th>
        </tr></thead>
        <tbody>
          <tr v-for="school in data.schools" :key="school.schoolUid">
            <td>{{ school.schoolCodes.join('、') }}</td><td>{{ school.schoolName }}</td>
            <td>{{ statusLabels[school.status] }}</td>
            <td><button v-if="school.reportUid" type="button" class="ui-table-link" :disabled="busy"
              :aria-label="'查看' + school.schoolName + data.month + '报表'"
              @click="emit('open', school.reportUid)">查看明细</button><span v-else>—</span></td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-else class="ui-archive-status">当前没有符合统计范围的学校。</p>
  </section>
</template>
