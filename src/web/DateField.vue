<script setup lang="ts">
import { ElInput } from 'element-plus'
import { ref } from 'vue'

// A date box that still accepts typing (so "2024-09", "2024" or "2024/9/1" work when only part of a date is known) and
// adds a calendar button for picking a full date (UX round 2, 2026-11-18).
const model = defineModel<string>({ required: true })
const props = defineProps<{ id: string; disabled?: boolean; placeholder?: string }>()
const picker = ref<HTMLInputElement>()
function openPicker() {
  const input = picker.value
  if (!input) return
  input.value = /^\d{4}-\d{2}-\d{2}$/.test(model.value) ? model.value : ''
  if (typeof input.showPicker === 'function') input.showPicker()
  else input.click()
}
// On leaving the box, a typed 2024/9/1, 2024.9.1 or 2024年9月1日 becomes 2024-09-01 (2024/9 becomes 2024-09), so what is
// stored always has one form. Anything else is left as typed for the form's own check to report.
function tidy() {
  const match = /^\s*(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?\s*月?\s*$/.exec(model.value)
  if (!match) return
  const [, year, month, day] = match
  model.value = year + '-' + month.padStart(2, '0') + (day ? '-' + day.padStart(2, '0') : '')
}
function picked(event: Event) {
  const value = (event.target as HTMLInputElement).value
  if (value) model.value = value
}
</script>

<template>
  <div class="date-field">
    <ElInput :id="props.id" v-model="model" :disabled="disabled" :placeholder="placeholder ?? '如 2024-09-01'" @blur="tidy" @change="tidy" />
    <button type="button" class="date-button" :disabled="disabled" :aria-label="'从日历选择日期'" @click="openPicker">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
        <rect x="3.5" y="5" width="17" height="15" rx="2" /><path d="M3.5 10h17M8 3v4M16 3v4" />
      </svg>
    </button>
    <input ref="picker" class="date-native" type="date" tabindex="-1" aria-hidden="true" @change="picked">
  </div>
</template>

<style scoped>
.date-field { position: relative; display: flex; gap: 4px; align-items: center; }
.date-field :deep(.el-input) { flex: 1; }
.date-button { flex: none; width: 36px; height: 36px; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); background: var(--ui-surface, #fff); color: var(--ui-text-2, #374151); cursor: pointer; display: grid; place-items: center; }
.date-button:hover:not(:disabled) { border-color: var(--ui-brand); color: var(--ui-brand); }
.date-native { position: absolute; right: 0; bottom: 0; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
</style>
