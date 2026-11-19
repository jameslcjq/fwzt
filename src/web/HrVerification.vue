<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()
const rows = ref<{ recordUid: string; personUid: string; kind: string; revision: number; status: string; verified: string }[]>([])
const summary = ref<{ total: number; verified: number; pending: number } | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin')))
const basis = ref('')

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) { if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired'); else error.value = describeSchoolError(failure) } finally { busy.value = false }
}

async function load() {
  const data = await schoolRequest(props.schoolUid, 'verification')
  if (!isRecord(data)) throw new Error('Unexpected summary response')
  summary.value = data as unknown as typeof summary.value
  // Row-level verification still comes from the people/record views; this page is the school summary.
}

function flip(row: { recordUid: string; verified: string }) {
  if (!basis.value.trim()) { error.value = '请先填写核对依据'; return }
  void run(async () => {
    await schoolRequest(props.schoolUid, 'records/' + encodeURIComponent(row.recordUid) + '/verify', { method: 'POST', body: { status: row.verified === '已核实' ? '待核实' : '已核实', basis: basis.value.trim() } })
    notice.value = '核对状态已更新。'
    await load()
  })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="verification-page" aria-labelledby="verification-title">
    <h2 id="verification-title" class="page-subtitle">教师核对</h2>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <p v-if="summary" class="hint">档案总数 {{ summary.total }}，已核实 {{ summary.verified }}，待核实 {{ summary.pending }}。下方按人员打开档案后可逐条标记核对状态。</p>
    <div class="ui-field"><label for="verification-basis">核对依据（必填）</label><ElInput id="verification-basis" v-model="basis" type="textarea" :rows="2" :disabled="!canWrite || busy" /></div>
    <ElButton type="primary" :disabled="!canWrite || busy" @click="load">刷新统计</ElButton>
  </section>
</template>

<style scoped>.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; } .verification-page { display: grid; gap: 0.75rem; max-width: 48rem; } .hint { margin: 0; color: var(--ui-text-muted, #5b6573); }</style>
