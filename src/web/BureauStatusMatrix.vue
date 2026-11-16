<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import type { BureauReportView, BureauStatusMatrix } from './bureau-api'

const props = defineProps<{ data: BureauStatusMatrix; busy: boolean; view: BureauReportView }>()
const emit = defineEmits<{ open: [uid: string]; close: []; download: [] }>()
const heading = ref<HTMLElement>()
onMounted(() => { heading.value?.focus() })

const archive = computed(() => props.view === 'archive')
const absentText = computed(() => archive.value ? '未见归档' : '未上报')
const statusText = { submitted: '未结账', closed: '已结账' }
</script>

<template>
  <section aria-labelledby="bureau-matrix-heading">
    <div class="ui-panel-head ui-archive-head">
      <div class="ui-month-heading">
        <h2 id="bureau-matrix-heading" ref="heading" tabindex="-1">{{ archive ? '多月归档矩阵' : '多月上报矩阵' }}</h2>
        <p>统计范围为当前启用且已建立教育局编码映射的学校。</p>
      </div>
      <div>
        <ElButton :disabled="busy" @click="emit('download')">{{ archive ? '导出未归档名单' : '导出未上报名单' }}</ElButton>
        <ElButton :disabled="busy" @click="emit('close')">返回报表列表</ElButton>
      </div>
    </div>
    <div class="ui-table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">学校编码</th><th scope="col">学校</th>
            <th v-for="month in data.months" :key="month" scope="col">{{ month }}</th>
          </tr>
        </thead>
        <tbody>
          <tr><th colspan="2" scope="row">{{ archive ? '已归档' : '已上报' }} / 在册学校</th>
            <td v-for="row in data.stats" :key="row.month">{{ row.archivedSchools }} / {{ row.totalSchools }}</td></tr>
          <tr><th colspan="2" scope="row">{{ archive ? '归档率' : '上报率' }}</th>
            <td v-for="row in data.stats" :key="row.month">{{ row.archiveRate.toFixed(1) }}%</td></tr>
          <tr><th colspan="2" scope="row">结账率</th>
            <td v-for="row in data.stats" :key="row.month">{{ row.closeRate.toFixed(1) }}%</td></tr>
          <tr v-for="school in data.schools" :key="school.schoolUid">
            <td>{{ school.schoolCodes.join('、') }}</td><th scope="row">{{ school.schoolName }}</th>
            <td v-for="cell in school.statusHistory" :key="cell.month">
              <button v-if="cell.status !== 'none' && cell.reportUid" type="button" class="ui-table-link" :disabled="busy"
                :aria-label="school.schoolName + ' ' + cell.month + ' ' + statusText[cell.status] + '，查看明细'"
                @click="emit('open', cell.reportUid)">{{ statusText[cell.status] }}</button>
              <span v-else>{{ absentText }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p v-if="!data.schools.length" class="ui-archive-status">当前没有符合统计范围的学校。</p>
  </section>
</template>
