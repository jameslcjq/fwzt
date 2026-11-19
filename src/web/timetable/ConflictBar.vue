<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, ref } from 'vue'
import type { PlanConflictItem } from '../../shared/timetable-types'

const props = withDefaults(defineProps<{
  conflicts: PlanConflictItem[]
  hasPlan: boolean
  canWrite: boolean
  busy?: boolean
}>(), {
  busy: false,
})

const emit = defineEmits<{
  'focus-conflict': [item: PlanConflictItem]
  reschedule: []
  'manual-adjust': []
}>()

const expanded = ref(false)

const errorCount = computed(() => props.conflicts.filter(c => c.level === 'ERROR').length)
const warnCount = computed(() => props.conflicts.filter(c => c.level === 'WARN').length)

const kindLabel: Record<PlanConflictItem['kind'], string> = {
  TEACHER_COLLISION: '撞课',
  PERIOD_REMOVED: '节次取消',
  HOURS_MISSING: '少排课',
  HOURS_EXTRA: '多排课',
  SIMULTANEOUS_MISALIGNED: '合班未对齐',
  RULE_HARD: '硬规则冲突',
  RULE_SOFT: '偏好提醒',
}
</script>

<template>
  <div v-if="hasPlan" class="conflict-bar" :class="{ 'is-clean': conflicts.length === 0, 'is-error': errorCount > 0, 'is-warn': errorCount === 0 && warnCount > 0 }">
    <div class="conflict-head">
      <div class="conflict-summary">
        <template v-if="conflicts.length === 0">
          <span class="dot dot-ok" />
          <strong>当前课表无冲突</strong>
          <span class="muted">课表与最新任课、作息及规则设置一致</span>
        </template>
        <template v-else>
          <span class="dot" :class="errorCount > 0 ? 'dot-err' : 'dot-warn'" />
          <strong>
            <template v-if="errorCount > 0">冲突 {{ errorCount }} 处</template>
            <template v-if="errorCount > 0 && warnCount > 0"> · </template>
            <template v-if="warnCount > 0">提醒 {{ warnCount }} 处</template>
          </strong>
          <button type="button" class="toggle-btn" @click="expanded = !expanded">
            {{ expanded ? '收起明细' : '查看明细' }}
          </button>
        </template>
      </div>

      <div v-if="conflicts.length > 0 && canWrite" class="conflict-actions">
        <ElButton size="small" type="primary" :loading="busy" @click="emit('reschedule')">
          按新设置重排
        </ElButton>
        <ElButton size="small" plain @click="emit('manual-adjust')">
          我来手动调
        </ElButton>
      </div>
    </div>

    <ul v-if="expanded && conflicts.length > 0" class="conflict-list">
      <li
        v-for="(item, idx) in conflicts"
        :key="idx"
        class="conflict-item"
        :class="item.level === 'ERROR' ? 'item-err' : 'item-warn'"
        @click="emit('focus-conflict', item)"
      >
        <span class="kind-pill">{{ kindLabel[item.kind] }}</span>
        <span class="msg">{{ item.message }}</span>
        <span class="jump-hint">去调课 →</span>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.conflict-bar {
  border-radius: 10px;
  padding: 10px 14px;
  margin-bottom: 14px;
  border: 1px solid #e2e8f0;
  background: #f8fafc;
}

.conflict-bar.is-clean {
  background: #f0fdf4;
  border-color: #bbf7d0;
  color: #166534;
}

.conflict-bar.is-error {
  background: #fef2f2;
  border-color: #fecaca;
  color: #991b1b;
}

.conflict-bar.is-warn {
  background: #fffbeb;
  border-color: #fde68a;
  color: #92400e;
}

.conflict-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.conflict-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
}

.muted {
  font-size: 13px;
  opacity: 0.85;
}

.dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  display: inline-block;
}

.dot-ok {
  background: #16a34a;
}

.dot-err {
  background: #dc2626;
}

.dot-warn {
  background: #d97706;
}

.toggle-btn {
  background: none;
  border: none;
  color: inherit;
  text-decoration: underline;
  cursor: pointer;
  font-size: 13px;
  padding: 0 4px;
}

.conflict-actions {
  display: flex;
  gap: 8px;
}

.conflict-list {
  margin: 10px 0 0;
  padding: 8px 0 0;
  border-top: 1px solid rgba(0, 0, 0, 0.08);
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 240px;
  overflow-y: auto;
}

.conflict-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(255, 255, 255, 0.8);
  cursor: pointer;
  font-size: 13px;
}

.conflict-item:hover {
  background: #fff;
}

.kind-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 4px;
  white-space: nowrap;
}

.item-err .kind-pill {
  background: #fee2e2;
  color: #b91c1c;
}

.item-warn .kind-pill {
  background: #fef3c7;
  color: #92400e;
}

.msg {
  flex: 1;
  color: #1e293b;
}

.jump-hint {
  font-size: 12px;
  color: #2563eb;
  white-space: nowrap;
}
</style>
