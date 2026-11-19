<script setup lang="ts">
import { ElButton } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import HrAssessments from './HrAssessments.vue'
import HrSpecialties from './HrSpecialties.vue'
import HrTeaching from './HrTeaching.vue'
import HrTimetable from './HrTimetable.vue'
import HrBindings from './HrBindings.vue'
import SchoolAccounts from './SchoolAccounts.vue'
import StatsPage from './StatsPage.vue'
import MyPayroll from './MyPayroll.vue'
import HrPeople from './HrPeople.vue'
import HrRecords from './HrRecords.vue'
import HrTerms from './HrTerms.vue'
import HrVerification from './HrVerification.vue'
import HrImport from './HrImport.vue'
import HrEvidence from './HrEvidence.vue'
import InvoiceList from './InvoiceList.vue'
import PayrollPublish from './PayrollPublish.vue'
import TravelApplications from './TravelApplications.vue'
import { schoolPages, type SchoolPageKey } from './school-pages'

const props = defineProps<{ schoolUid: string; schoolName: string; pageKey: SchoolPageKey; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ close: []; expired: [] }>()
const heading = ref<HTMLElement>()
const page = computed(() => schoolPages.find(item => item.key === props.pageKey))
onMounted(() => heading.value?.focus())
</script>

<template>
  <section class="ui-panel" aria-labelledby="school-page-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="school-page-title" ref="heading" tabindex="-1">{{ schoolName }} · {{ page?.label }}</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>
    <div class="school-page-body">
      <p v-if="readOnly" class="ui-error" role="status">本模块的授权已到期，现在只能查看和导出；续期后可继续新增和修改，数据都保留着。</p>
      <HrRecords v-if="pageKey === 'records'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrTerms v-else-if="pageKey === 'terms'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrVerification v-else-if="pageKey === 'verification'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrImport v-else-if="pageKey === 'import' || pageKey === 'basicInfo' || pageKey === 'staffInfo'" :key="pageKey" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" :sheet-form="pageKey === 'basicInfo' || pageKey === 'staffInfo' ? pageKey : undefined" @expired="emit('expired')" />
      <HrEvidence v-else-if="pageKey === 'evidence'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrAssessments v-else-if="pageKey === 'assessment'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrTeaching v-else-if="pageKey === 'teaching'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrSpecialties v-else-if="pageKey === 'specialties'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <HrTimetable v-else-if="pageKey === 'timetable'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <TravelApplications v-else-if="pageKey === 'travel'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <InvoiceList v-else-if="pageKey === 'invoice'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <PayrollPublish v-else-if="pageKey === 'payroll'" :school-uid="schoolUid" :read-only="readOnly" @expired="emit('expired')" />
      <HrBindings v-else-if="pageKey === 'bindings'" :school-uid="schoolUid" :roles="roles" :read-only="readOnly" @expired="emit('expired')" />
      <MyPayroll v-else-if="pageKey === 'mypay'" :school-uid="schoolUid" @expired="emit('expired')" />
      <SchoolAccounts v-else-if="pageKey === 'accounts'" :school-uid="schoolUid" @expired="emit('expired')" />
      <StatsPage v-else-if="pageKey === 'stats'" :base="'/api/schools/' + encodeURIComponent(schoolUid) + '/statistics'" :multi-school="false" @expired="emit('expired')" />
    </div>
  </section>
</template>

<style scoped>
.school-page-body { padding: 1rem; }
</style>
