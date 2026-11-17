<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

// Annual assessment (年度考核): one grade per person per year. The page lists everyone in the school for the chosen year;
// only rows that were changed are sent, in one batch (nothing is saved if any row is refused).
const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()

interface Row { personUid: string; name: string; assessmentUid: string | null; grade: string | null; remark: string | null; revision: number; updatedAt: string | null; updatedBy: string | null }
const canWrite = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin'))
const year = ref(new Date().getFullYear() - 1)
const grades = ref<string[]>([])
const rows = ref<Row[]>([])
const edits = reactive<Record<string, { grade: string; remark: string }>>({})
const history = ref<{ title: string; items: { revision: number; text: string; actorName: string; recordedAt: string }[] } | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const dirty = computed(() => rows.value.filter(row => changed(row)))
const filled = computed(() => rows.value.filter(row => (edits[row.personUid]?.grade ?? '') !== '').length)

function value(row: Row) { return edits[row.personUid] ?? { grade: row.grade ?? '', remark: row.remark ?? '' } }
function changed(row: Row) {
  const edit = edits[row.personUid]
  return Boolean(edit) && edit.grade !== '' && (edit.grade !== (row.grade ?? '') || edit.remark.trim() !== (row.remark ?? ''))
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try { await action() } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { busy.value = false }
}

async function load() {
  const data = await schoolRequest(props.schoolUid, 'assessments?year=' + encodeURIComponent(String(year.value)))
  if (!isRecord(data) || !Array.isArray(data.rows) || !Array.isArray(data.grades)) throw new Error('Unexpected assessments response')
  grades.value = data.grades as string[]
  rows.value = data.rows as Row[]
  for (const key of Object.keys(edits)) delete edits[key]
  for (const row of rows.value) edits[row.personUid] = { grade: row.grade ?? '', remark: row.remark ?? '' }
}

function save() {
  void run(async () => {
    const items = dirty.value.map(row => ({ personUid: row.personUid, grade: edits[row.personUid].grade, remark: edits[row.personUid].remark.trim() || null, baseRevision: row.revision }))
    const result = await schoolRequest(props.schoolUid, 'assessments', { method: 'POST', body: { year: year.value, items } })
    if (!isRecord(result)) throw new Error('Unexpected save response')
    notice.value = `已保存 ${result.changed} 人。`
    await load()
  })
}

function showHistory(row: Row) {
  if (!row.assessmentUid) return
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'assessments/' + encodeURIComponent(row.assessmentUid as string) + '/events')
    if (!Array.isArray(data)) throw new Error('Unexpected history response')
    history.value = { title: row.name + ' · ' + year.value + ' 年度', items: data.filter(isRecord).map(item => {
      const before = isRecord(item.before) ? String(item.before.grade) : '（无）'
      const after = isRecord(item.after) ? String(item.after.grade) : ''
      return { revision: Number(item.revision), text: before + ' → ' + after, actorName: String(item.actorName), recordedAt: new Date(String(item.recordedAt).replace(' ', 'T')).toLocaleString('zh-CN') }
    }) }
  })
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="assessment-page" aria-labelledby="assessment-title">
    <h2 id="assessment-title" class="page-subtitle">年度考核</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>

    <form class="filter-bar" @submit.prevent="run(load)">
      <div class="ui-field"><label for="assessment-year">考核年度</label><ElInput id="assessment-year" v-model.number="year" type="number" min="2000" max="2200" :disabled="busy" /></div>
      <ElButton native-type="submit" :disabled="busy">查看</ElButton>
      <ElButton v-if="canWrite" type="primary" :disabled="busy || dirty.length === 0" @click="save">保存修改（{{ dirty.length }} 人）</ElButton>
    </form>
    <p class="hint">共 {{ rows.length }} 人，已填考核等次 {{ filled }} 人。选择等次后点“保存修改”；已保存的修改可在“历史”里查看。</p>

    <div class="ui-table-wrap">
      <table>
        <thead><tr><th scope="col">姓名</th><th scope="col">考核等次</th><th scope="col">备注</th><th scope="col">最后修改</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.personUid" :class="{ 'is-selected': changed(row) }">
            <th scope="row">{{ row.name }}</th>
            <td>
              <select v-if="canWrite" :aria-label="row.name + ' 考核等次'" :value="value(row).grade" :disabled="busy" @change="edits[row.personUid] = { ...value(row), grade: ($event.target as HTMLSelectElement).value }">
                <option value="">未填</option>
                <option v-for="grade in grades" :key="grade" :value="grade">{{ grade }}</option>
              </select>
              <span v-else>{{ row.grade ?? '未填' }}</span>
            </td>
            <td>
              <ElInput v-if="canWrite" :model-value="value(row).remark" :aria-label="row.name + ' 备注'" maxlength="200" :disabled="busy" @update:model-value="edits[row.personUid] = { ...value(row), remark: String($event) }" />
              <span v-else>{{ row.remark ?? '—' }}</span>
            </td>
            <td>{{ row.updatedAt ? row.updatedAt.slice(0, 16) + ' · ' + row.updatedBy : '—' }}</td>
            <td><ElButton v-if="row.assessmentUid" size="small" :disabled="busy" @click="showHistory(row)">历史</ElButton></td>
          </tr>
          <tr v-if="!rows.length"><td colspan="5">本校还没有人员。</td></tr>
        </tbody>
      </table>
    </div>

    <section v-if="history" class="ui-panel history" aria-labelledby="assessment-history-title">
      <div class="ui-panel-head"><h3 id="assessment-history-title">{{ history.title }} · 修改历史</h3></div>
      <ol>
        <li v-for="item in history.items" :key="item.revision"><strong>第 {{ item.revision }} 版</strong> · {{ item.recordedAt }} · {{ item.actorName }}：{{ item.text }}</li>
      </ol>
      <ElButton @click="history = null">关闭</ElButton>
    </section>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.assessment-page { display: grid; gap: 0.75rem; max-width: 64rem; }
.filter-bar { display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: end; }
.filter-bar .el-button { margin-left: 0; }
.assessment-page select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
.history { padding: 1rem; display: grid; gap: 0.75rem; max-width: 40rem; }
.history h3 { margin: 0; font-size: 0.95rem; }
.history ol { margin: 0; padding-left: 1.2rem; display: grid; gap: 0.4rem; }
.history .el-button { margin-left: 0; justify-self: start; }
</style>
