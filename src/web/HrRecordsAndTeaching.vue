<script setup lang="ts">
import { computed } from 'vue'
import HrRecords from './HrRecords.vue'
import HrTeaching from './HrTeaching.vue'
import { navigate, route } from './router'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

const canViewRecords = computed(() =>
  props.roles.includes('school_hr') || props.roles.includes('school_admin'),
)
const canViewTeaching = computed(() =>
  props.roles.includes('school_hr') || props.roles.includes('school_admin') || props.roles.includes('school_academic'),
)

const activeTab = computed<'records' | 'teaching'>(() => {
  if (!canViewRecords.value) return 'teaching'
  const r = route.value
  if (r.name === 'school' && r.page === 'records' && r.sub === 'teaching') return 'teaching'
  return 'records'
})

function switchTab(tab: 'records' | 'teaching') {
  navigate({
    name: 'school',
    schoolUid: props.schoolUid,
    page: 'records',
    sub: tab === 'teaching' ? 'teaching' : null,
  })
}
</script>

<template>
  <div class="hr-merged-shell">
    <nav v-if="canViewRecords && canViewTeaching" class="hr-merged-tabs" role="tablist" aria-label="人事档案与任课情况切换">
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'records'"
        :class="['hr-merged-tab', { active: activeTab === 'records' }]"
        @click="switchTab('records')"
      >
        人事档案
      </button>
      <button
        type="button"
        role="tab"
        :aria-selected="activeTab === 'teaching'"
        :class="['hr-merged-tab', { active: activeTab === 'teaching' }]"
        @click="switchTab('teaching')"
      >
        任课情况
      </button>
    </nav>

    <HrRecords
      v-if="activeTab === 'records'"
      :school-uid="schoolUid"
      :roles="roles"
      :read-only="readOnly"
      @expired="emit('expired')"
    />
    <HrTeaching
      v-else
      :school-uid="schoolUid"
      :roles="roles"
      :read-only="readOnly"
      @expired="emit('expired')"
    />
  </div>
</template>

<style scoped>
.hr-merged-shell {
  display: grid;
  gap: 0.75rem;
}
.hr-merged-tabs {
  display: flex;
  gap: 0.25rem;
  border-bottom: 1px solid var(--ui-border, #e5e7eb);
}
.hr-merged-tab {
  appearance: none;
  border: none;
  border-bottom: 2px solid transparent;
  background: transparent;
  padding: 0.55rem 1.1rem;
  font-size: 0.95rem;
  font-weight: 500;
  color: var(--ui-text-2, #4b5563);
  cursor: pointer;
  margin-bottom: -1px;
}
.hr-merged-tab:hover {
  color: var(--ui-primary, #1d4ed8);
}
.hr-merged-tab.active {
  color: var(--ui-primary, #1d4ed8);
  border-bottom-color: var(--ui-primary, #1d4ed8);
  font-weight: 600;
}
</style>
