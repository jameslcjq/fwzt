<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import HrAssessments from './HrAssessments.vue'
import HrSpecialties from './HrSpecialties.vue'
import HrTeaching from './HrTeaching.vue'
import HrTimetable from './HrTimetable.vue'
import TimetableGuide from './timetable/TimetableGuide.vue'
import SchoolAccounts from './SchoolAccounts.vue'
import StatsPage from './StatsPage.vue'
import HrPeople from './HrPeople.vue'
import HrRecordsAndTeaching from './HrRecordsAndTeaching.vue'
import HrVerification from './HrVerification.vue'
import HrImport from './HrImport.vue'
import HrEvidence from './HrEvidence.vue'
import PayrollLedger from './PayrollLedger.vue'
import TravelApplications from './TravelApplications.vue'
import ReimburseInvoicePage from './reimbursement/ReimburseInvoicePage.vue'
import ArchivedBatchPage from './reimbursement/ArchivedBatchPage.vue'
import BankAccountPage from './reimbursement/BankAccountPage.vue'
import AccountSubjectPage from './reimbursement/AccountSubjectPage.vue'
import ReimburseSettingsPage from './reimbursement/ReimburseSettingsPage.vue'
import IcbcPayrollPage from './IcbcPayrollPage.vue'
import { schoolPages, type SchoolPageKey } from './school-pages'

const props = defineProps<{ schoolUid: string; schoolName: string; pageKey: SchoolPageKey; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ close: []; expired: [] }>()
const heading = ref<HTMLElement>()
const guideOpen = ref(false)
const page = computed(() => schoolPages.find(item => item.key === props.pageKey))
const onGuideKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && guideOpen.value) guideOpen.value = false }
onMounted(() => {
  heading.value?.focus()
  document.addEventListener('keydown', onGuideKey)
})
onBeforeUnmount(() => document.removeEventListener('keydown', onGuideKey))
</script>

<template>
  <section class="ui-panel" aria-labelledby="school-page-title">
    <header class="ui-panel-head ui-archive-head" :class="{ 'has-center-action': pageKey === 'timetable' }">
      <h1 id="school-page-title" ref="heading" tabindex="-1">{{ schoolName }} · {{ page?.label }}</h1>
      <div v-if="pageKey === 'timetable'" class="head-center">
        <ElButton type="primary" plain size="small" @click="guideOpen = true">排课操作说明</ElButton>
      </div>
      <div class="head-right">
        <ElButton @click="emit('close')">返回首页</ElButton>
      </div>
    </header>
    <div v-if="guideOpen && pageKey === 'timetable'" class="guide-backdrop" @click.self="guideOpen = false">
      <section class="guide-dialog" role="dialog" aria-modal="true" aria-label="智能排课操作说明">
        <header class="guide-head">
          <h2>智能排课操作说明</h2>
          <button type="button" class="guide-close" aria-label="关闭" @click="guideOpen = false">×</button>
        </header>
        <div class="guide-body">
          <TimetableGuide />
        </div>
        <footer class="guide-foot">
          <ElButton type="primary" @click="guideOpen = false">知道了</ElButton>
        </footer>
      </section>
    </div>
    <div class="school-page-body">
      <p v-if="readOnly" class="ui-error" role="status">本模块的授权已到期，现在只能查看和导出；续期后可继续新增和修改，数据都保留着。</p>
      <HrRecordsAndTeaching v-if="pageKey === 'records'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrVerification v-else-if="pageKey === 'verification'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrImport v-else-if="pageKey === 'import' || pageKey === 'basicInfo' || pageKey === 'staffInfo'" :key="pageKey" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" :sheet-form="pageKey === 'basicInfo' || pageKey === 'staffInfo' ? pageKey : undefined" @expired="emit('expired')" />
      <HrEvidence v-else-if="pageKey === 'evidence'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrAssessments v-else-if="pageKey === 'assessment'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrTeaching v-else-if="pageKey === 'teaching'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrSpecialties v-else-if="pageKey === 'specialties'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrTimetable v-else-if="pageKey === 'timetable'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <TravelApplications v-else-if="pageKey === 'travel'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <ReimburseInvoicePage v-else-if="pageKey === 'invoice'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <ArchivedBatchPage v-else-if="pageKey === 'reimburseArchived'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <BankAccountPage v-else-if="pageKey === 'reimburseBank'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <AccountSubjectPage v-else-if="pageKey === 'reimburseSubject'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <ReimburseSettingsPage v-else-if="pageKey === 'reimburseSettings'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <IcbcPayrollPage v-else-if="pageKey === 'icbcPayroll'" :school-uid="schoolUid" :school-name="schoolName" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <PayrollLedger v-else-if="pageKey === 'payroll'" :school-uid="schoolUid" :read-only="readOnly" @expired="emit('expired')" />
      <SchoolAccounts v-else-if="pageKey === 'accounts'" :school-uid="schoolUid" @expired="emit('expired')" />
      <StatsPage v-else-if="pageKey === 'stats'" :base="'/api/schools/' + encodeURIComponent(schoolUid) + '/statistics'" :multi-school="false" @expired="emit('expired')" />
    </div>
  </section>
</template>

<style scoped>
.school-page-body { padding: 1rem; }
.has-center-action {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 0.75rem;
}
.head-center {
  justify-self: center;
}
.head-right {
  justify-self: end;
}
.guide-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 23, 42, 0.42);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 1.5rem;
}
.guide-dialog {
  width: min(94vw, 1180px);
  max-height: 88vh;
  background: var(--ui-surface, #fff);
  border-radius: 12px;
  box-shadow: 0 20px 50px rgba(15, 23, 42, 0.22);
  display: grid;
  grid-template-rows: auto 1fr auto;
  overflow: hidden;
}
.guide-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 22px;
  border-bottom: 1px solid var(--ui-border, #e5e7eb);
}
.guide-head h2 {
  margin: 0;
  font-size: 1.08rem;
}
.guide-close {
  border: 0;
  background: none;
  font-size: 24px;
  line-height: 1;
  cursor: pointer;
  color: var(--ui-text-3, #6b7280);
  min-width: 36px;
  min-height: 36px;
}
.guide-body {
  overflow-y: auto;
  padding: 18px 24px;
  background: #f8fafc;
}
.guide-foot {
  padding: 12px 22px;
  border-top: 1px solid var(--ui-border, #e5e7eb);
  display: flex;
  justify-content: flex-end;
  background: var(--ui-surface, #fff);
}
@media (max-width: 640px) {
  .has-center-action {
    grid-template-columns: 1fr auto;
  }
  .head-center {
    grid-column: 1 / -1;
    justify-self: start;
  }
}
</style>
