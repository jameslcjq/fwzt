<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()
interface Term { termUid: string; termName: string; schoolYear: string; startDate: string | null; endDate: string | null; active: boolean }
const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_academic') || props.roles.includes('school_admin') || props.roles.includes('school_hr')))
const terms = ref<Term[]>([])
const form = reactive({ termName: '', schoolYear: '', startDate: '', endDate: '' })
const busy = ref(false)
const error = ref('')
const notice = ref('')

async function run(action: () => Promise<void>) { if (busy.value) return; busy.value = true; error.value = ''; notice.value = ''; try { await action() } catch (failure) { if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired'); else error.value = describeSchoolError(failure) } finally { busy.value = false } }
async function load() { const data = await schoolRequest(props.schoolUid, 'academic-terms'); if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected academic terms response'); terms.value = data as unknown as Term[] }
function create() { void run(async () => { await schoolRequest(props.schoolUid, 'academic-terms', { method: 'POST', body: { termName: form.termName.trim(), schoolYear: form.schoolYear.trim(), startDate: form.startDate || null, endDate: form.endDate || null } }); notice.value = '学期已保存。'; Object.assign(form, { termName: '', schoolYear: '', startDate: '', endDate: '' }); await load() }) }
function toggle(term: Term) { void run(async () => { await schoolRequest(props.schoolUid, 'academic-terms/' + encodeURIComponent(term.termUid) + '/active', { method: 'PUT', body: { active: !term.active } }); notice.value = term.active ? '学期已停用。' : '学期已启用。'; await load() }) }
onMounted(() => { void run(load) })
</script>

<template>
  <section class="terms-page" aria-labelledby="terms-title">
    <h2 id="terms-title" class="page-subtitle">教务学期</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <form v-if="canWrite" class="ui-panel add-panel" @submit.prevent="create">
      <div class="ui-panel-head"><h3>新增学期</h3></div>
      <div class="ui-field"><label for="term-name">学期名称</label><ElInput id="term-name" v-model="form.termName" :disabled="busy" /></div>
      <div class="ui-field"><label for="term-year">学年</label><ElInput id="term-year" v-model="form.schoolYear" :disabled="busy" /></div>
      <div class="ui-field"><label for="term-start">开始日期</label><ElInput id="term-start" v-model="form.startDate" type="date" :disabled="busy" /></div>
      <div class="ui-field"><label for="term-end">结束日期</label><ElInput id="term-end" v-model="form.endDate" type="date" :disabled="busy" /></div>
      <ElButton type="primary" native-type="submit" :disabled="busy || !form.termName.trim() || !form.schoolYear.trim()">新增学期</ElButton>
    </form>
    <div class="ui-table-wrap"><table><thead><tr><th scope="col">学年</th><th scope="col">学期</th><th scope="col">日期</th><th scope="col">状态</th><th v-if="canWrite" scope="col">操作</th></tr></thead><tbody>
      <tr v-for="term in terms" :key="term.termUid"><td>{{ term.schoolYear }}</td><td>{{ term.termName }}</td><td>{{ term.startDate || '—' }} 至 {{ term.endDate || '—' }}</td><td>{{ term.active ? '启用' : '停用' }}</td><td v-if="canWrite"><ElButton size="small" :disabled="busy" @click="toggle(term)">{{ term.active ? '停用' : '启用' }}</ElButton></td></tr>
      <tr v-if="!terms.length"><td colspan="5">还没有学期。先新增本学年的学期，人事档案里的任教安排才能选择学期。</td></tr>
    </tbody></table></div>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.terms-page { display: grid; gap: 0.75rem; max-width: 64rem; }
.add-panel { padding: 1rem; display: grid; gap: 0.75rem; }
.add-panel h3 { margin: 0; font-size: 0.95rem; }
.terms-page .el-button { margin-left: 0; }
</style>
