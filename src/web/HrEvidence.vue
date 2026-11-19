<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()
interface Evidence { evidenceUid: string; docNumber: string; title: string | null; issuedBy: string | null; status: string; createdAt: string }
const rows = ref<Evidence[]>([])
const busy = ref(false)
const error = ref('')
const notice = ref('')
const form = reactive({ docNumber: '', title: '', issuedBy: '' })
const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin')))

async function run(action: () => Promise<void>) { if (busy.value) return; busy.value = true; error.value = ''; notice.value = ''; try { await action() } catch (failure) { if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired'); else error.value = describeSchoolError(failure) } finally { busy.value = false } }
async function load() { const data = await schoolRequest(props.schoolUid, 'evidence'); if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected evidence response'); rows.value = data as unknown as Evidence[] }
function create() { void run(async () => { await schoolRequest(props.schoolUid, 'evidence', { method: 'POST', body: { docNumber: form.docNumber.trim(), title: form.title.trim() || null, issuedBy: form.issuedBy.trim() || null } }); notice.value = '依据编号已登记。'; Object.assign(form, { docNumber: '', title: '', issuedBy: '' }); await load() }) }
function setStatus(row: Evidence, status: string) { void run(async () => { await schoolRequest(props.schoolUid, 'evidence/' + encodeURIComponent(row.docNumber) + '/status', { method: 'PUT', body: { status } }); notice.value = '审批状态已更新。'; await load() }) }
onMounted(() => { void run(load) })
</script>

<template>
  <section class="evidence-page" aria-labelledby="evidence-title">
    <h2 id="evidence-title" class="page-subtitle">岗位依据登记</h2>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <form v-if="canWrite" class="ui-panel add-panel" @submit.prevent="create">
      <div class="ui-panel-head"><h3>登记依据编号</h3></div>
      <div class="ui-field"><label for="evidence-number">编号</label><ElInput id="evidence-number" v-model="form.docNumber" :disabled="busy" /></div>
      <div class="ui-field"><label for="evidence-title">名称</label><ElInput id="evidence-title" v-model="form.title" :disabled="busy" /></div>
      <div class="ui-field"><label for="evidence-issued">签发单位</label><ElInput id="evidence-issued" v-model="form.issuedBy" :disabled="busy" /></div>
      <ElButton type="primary" native-type="submit" :disabled="busy || !form.docNumber.trim()">登记</ElButton>
    </form>
    <div class="ui-table-wrap"><table><thead><tr><th scope="col">编号</th><th scope="col">名称</th><th scope="col">签发单位</th><th scope="col">审批状态</th><th v-if="canWrite" scope="col">操作</th></tr></thead><tbody>
      <tr v-for="row in rows" :key="row.docNumber"><td>{{ row.docNumber }}</td><td>{{ row.title || '—' }}</td><td>{{ row.issuedBy || '—' }}</td><td>{{ row.status }}</td><td v-if="canWrite"><ElButton size="small" :disabled="busy" @click="setStatus(row, 'approved')">审批通过</ElButton><ElButton size="small" :disabled="busy" @click="setStatus(row, 'rejected')">驳回</ElButton><ElButton size="small" :disabled="busy" @click="setStatus(row, 'voided')">作废</ElButton></td></tr>
      <tr v-if="!rows.length"><td colspan="5">还没有岗位依据。<template v-if="canWrite">在上面填写依据编号后保存。</template></td></tr>
    </tbody></table></div>
  </section>
</template>

<style scoped>.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; } .evidence-page { display: grid; gap: 0.75rem; max-width: 64rem; } .add-panel { padding: 1rem; display: grid; gap: 0.75rem; } .add-panel h3 { margin: 0; font-size: 0.95rem; } .evidence-page .el-button { margin-left: 0; }</style>
