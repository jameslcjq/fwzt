<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, ref } from 'vue'
import type { ArchiveSection } from './bureau-api'
import { buildBureauReportTables } from './bureau-report-tables'

const props = defineProps<{ section: ArchiveSection; value: Record<string, unknown> | unknown[] }>()
const raw = ref(false)
const tables = computed(() => buildBureauReportTables(props.section, props.value))
const empty = computed(() => Object.keys(props.value).length === 0)
const serialized = computed(() => JSON.stringify(props.value, null, 2))
</script>

<template>
  <div class="ui-report-tables">
    <div v-if="tables.length || empty" class="ui-report-table-tools">
      <p v-if="tables.length && !raw">按已识别的归档字段展示。缺项显示「—」。</p>
      <ElButton size="small" :aria-pressed="raw" @click="raw = !raw">
        {{ raw ? (empty ? '隐藏原始 JSON' : '查看表格') : '查看原始 JSON' }}
      </ElButton>
    </div>
    <template v-if="raw || (!tables.length && !empty)">
      <p v-if="!tables.length && !empty" class="ui-archive-status">此格式用原始 JSON 展示。</p>
      <pre class="ui-archive-payload" tabindex="0" aria-label="归档原始明细内容">{{ serialized }}</pre>
    </template>
    <p v-else-if="empty" class="ui-archive-status">该表无归档明细。</p>
    <div v-for="table in raw ? [] : tables" :key="table.title" class="ui-table-wrap">
      <table>
        <caption>{{ table.title }}</caption>
        <thead>
          <tr>
            <th v-for="column in table.columns" :key="column.label" scope="col"
              :class="{ 'ui-report-number': column.numeric }">{{ column.label }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(line, index) in table.rows" :key="index">
            <td v-for="(value, column) in line" :key="column"
              :class="{ 'ui-report-number': table.columns[column].numeric }">{{ value ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
