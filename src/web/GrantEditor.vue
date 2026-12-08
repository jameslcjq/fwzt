<script setup lang="ts">
import { ElButton } from 'element-plus'

import { roleLabels, type GrantRow } from './roles'

// Edits the list of posts of one account. School posts name a school; 片区浏览员 names a district; the bureau and platform
// posts stand alone. Only the platform administrator may give bureau, district or platform posts (the server enforces it).
const grants = defineModel<GrantRow[]>({ required: true })
const props = defineProps<{ schools: { schoolUid: string; name: string }[]; districts: { districtUid: string; name: string }[]; allowWide: boolean; disabled?: boolean }>()

const choices = [
  { scope: 'school', label: '学校岗位', roles: ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_cashier', 'school_ledger'] },
  { scope: 'region', label: '教育局岗位', roles: ['bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer'] },
  { scope: 'district', label: '片区岗位', roles: ['district_viewer'] },
  { scope: 'platform', label: '平台岗位', roles: ['platform_admin'] },
] as const
const available = () => choices.filter(choice => choice.scope === 'school' || props.allowWide)
function add() {
  grants.value = [...grants.value, { scope: 'school', role: 'school_hr', schoolUid: props.schools[0]?.schoolUid ?? null }]
}
function remove(index: number) { grants.value = grants.value.filter((_row, at) => at !== index) }
function setScope(index: number, scope: GrantRow['scope']) {
  const role = choices.find(choice => choice.scope === scope)?.roles[0] ?? ''
  grants.value = grants.value.map((row, at) => at === index ? { scope, role,
    schoolUid: scope === 'school' ? props.schools[0]?.schoolUid ?? null : null, districtUid: scope === 'district' ? props.districts[0]?.districtUid ?? null : null } : row)
}
function patch(index: number, change: Partial<GrantRow>) { grants.value = grants.value.map((row, at) => at === index ? { ...row, ...change } : row) }
const rolesOf = (scope: GrantRow['scope']) => choices.find(choice => choice.scope === scope)?.roles ?? []
const editable = (row: GrantRow) => row.scope === 'school' || props.allowWide
</script>

<template>
  <div class="grant-editor">
    <div v-for="(row, index) in grants" :key="index" class="grant-row">
      <template v-if="editable(row)">
        <select :aria-label="'第 ' + (index + 1) + ' 个岗位的类别'" :value="row.scope" :disabled="disabled" @change="setScope(index, ($event.target as HTMLSelectElement).value as GrantRow['scope'])">
          <option v-for="choice in available()" :key="choice.scope" :value="choice.scope">{{ choice.label }}</option>
        </select>
        <select v-if="row.scope === 'school'" :aria-label="'第 ' + (index + 1) + ' 个岗位的学校'" :value="row.schoolUid ?? ''" :disabled="disabled" @change="patch(index, { schoolUid: ($event.target as HTMLSelectElement).value })">
          <option v-for="school in schools" :key="school.schoolUid" :value="school.schoolUid">{{ school.name }}</option>
        </select>
        <select v-if="row.scope === 'district'" :aria-label="'第 ' + (index + 1) + ' 个岗位的片区'" :value="row.districtUid ?? ''" :disabled="disabled" @change="patch(index, { districtUid: ($event.target as HTMLSelectElement).value })">
          <option v-if="!districts.length" value="" disabled>请先在“片区”里新建片区</option>
          <option v-for="district in districts" :key="district.districtUid" :value="district.districtUid">{{ district.name }}</option>
        </select>
        <select :aria-label="'第 ' + (index + 1) + ' 个岗位'" :value="row.role" :disabled="disabled" @change="patch(index, { role: ($event.target as HTMLSelectElement).value })">
          <option v-for="role in rolesOf(row.scope)" :key="role" :value="role">{{ roleLabels[role] ?? role }}</option>
        </select>
        <ElButton size="small" text :disabled="disabled" :aria-label="'删除第 ' + (index + 1) + ' 个岗位'" @click="remove(index)">删除</ElButton>
      </template>
      <span v-else class="locked">{{ roleLabels[row.role] ?? row.role }}（只有平台管理员能修改）</span>
    </div>
    <p v-if="!grants.length" class="hint">还没有岗位。</p>
    <ElButton size="small" :disabled="disabled || !schools.length" @click="add">添加岗位</ElButton>
  </div>
</template>

<style scoped>
.grant-editor { display: grid; gap: 8px; }
.grant-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.grant-row select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong, #d1d5db); border-radius: var(--ui-control-radius, 6px); max-width: 16rem; }
.grant-editor > .el-button { justify-self: start; margin-left: 0; }
.locked, .hint { color: var(--ui-text-3, #6b7280); font-size: 0.875rem; margin: 0; }
</style>
