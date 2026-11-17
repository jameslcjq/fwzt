<script setup lang="ts">
// A plain data table driven by a column list. Pages describe columns (key, label, optional formatter); nothing here knows
// about any business object, so a field can be added, renamed or removed by editing the page's column list.
// A page that needs per-row buttons fills the optional "actions" slot; the column appears only when the slot is used.
import { useSlots } from 'vue'

export interface Column { key: string; label: string; format?: (value: unknown, row: Record<string, unknown>) => string }

defineProps<{ columns: Column[]; rows: Record<string, unknown>[]; empty?: string; caption?: string; actionsLabel?: string }>()
const hasActions = Boolean(useSlots().actions)

function cell(column: Column, row: Record<string, unknown>) {
  const value = row[column.key]
  if (column.format) return column.format(value, row)
  return value === null || value === undefined || value === '' ? '—' : String(value)
}
</script>

<template>
  <div class="ui-table-wrap">
    <table>
      <caption v-if="caption" class="generic-caption">{{ caption }}</caption>
      <thead><tr><th v-for="column in columns" :key="column.key" scope="col">{{ column.label }}</th><th v-if="hasActions" scope="col">{{ actionsLabel ?? '操作' }}</th></tr></thead>
      <tbody>
        <tr v-if="!rows.length"><td :colspan="columns.length + (hasActions ? 1 : 0)">{{ empty ?? '暂无数据。' }}</td></tr>
        <tr v-for="(row, index) in rows" :key="index">
          <td v-for="column in columns" :key="column.key">{{ cell(column, row) }}</td>
          <td v-if="hasActions" class="generic-actions"><slot name="actions" :row="row" :index="index" /></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.generic-caption { text-align: left; padding: 0.5rem 0; font-weight: 600; }
.generic-actions { white-space: nowrap; }
.generic-actions :deep(.el-button + .el-button) { margin-left: 0.25rem; }
</style>
