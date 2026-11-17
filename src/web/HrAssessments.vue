<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { askReason, confirmAction } from './dialog'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest, SchoolApiError } from './school-api'

// Annual assessment (年度考核): one grade per person per year. Everyone in the school is assessed except retired staff.
// Rows start on the school's default grade （新进等未保存者都按此显示）; the operator ticks a batch and sets a grade; only changed rows are sent.
// The excellent count is capped and the year can be finalized; the register （附件 4) is exported from the settled grades.
const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()

interface Row { personUid: string; name: string; assessmentUid: string | null; grade: string; remark: string | null; revision: number; updatedAt: string | null; updatedBy: string | null; gradeSaved: boolean; retired: boolean }
interface Summary { total: number; graded: number; ungraded: number; excellent: number; byGrade: Record<string, number> }
interface Settings { requiredGrade: string; excellentCap: number; finalized: boolean; finalizedBy: string | null; finalizedAt: string | null }
const canWrite = computed(() => props.roles.includes('school_hr') || props.roles.includes('school_admin'))
const year = ref(new Date().getFullYear() - 1)
const grades = ref<string[]>([])
const rows = ref<Row[]>([])
const summary = ref<Summary | null>(null)
const settings = ref<Settings>({ requiredGrade: '合格', excellentCap: 100, finalized: false, finalizedBy: null, finalizedAt: null })
const edits = reactive<Record<string, { grade: string; remark: string }>>({})
const picked = reactive<Record<string, boolean>>({})
const pickedGrade = ref('优秀')
const newCap = ref(100)
const newDefault = ref('合格')
const history = ref<{ title: string; items: { revision: number; text: string; actorName: string; recordedAt: string }[] } | null>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')

const dirty = computed(() => rows.value.filter(row => changed(row)))
const filled = computed(() => rows.value.filter(row => edits[row.personUid]?.grade !== '').length)
const overCap = computed(() => summary.value !== null && summary.value.excellent >= settings.value.excellentCap)
const changedCount = computed(() => dirty.value.length)
const valid = computed(() => !settings.value.finalized && !overCap.value)

function value(row: Row) { return edits[row.personUid] ?? { grade: row.grade, remark: row.remark ?? '' } }
function changed(row: Row) {
  const edit = edits[row.personUid]
  if (!edit) return false
  // An untouched row already shows the default grade, so a new person is not reported as changed until they are picked.
  const saved = row.gradeSaved ? row.grade : settings.value.requiredGrade
  return edit.grade !== saved || edit.remark.trim() !== (row.remark ?? '')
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
  if (!isRecord(data) || !Array.isArray(data.rows) || !Array.isArray(data.grades) || !isRecord(data.summary) || !isRecord(data.settings)) throw new Error('Unexpected assessments response')
  grades.value = data.grades as string[]
  rows.value = data.rows as Row[]
  summary.value = data.summary as unknown as Summary
  settings.value = data.settings as unknown as Settings
  newCap.value = settings.value.excellentCap
  newDefault.value = settings.value.requiredGrade
  pickedGrade.value = grades.value[0] ?? '优秀'
  for (const key of Object.keys(edits)) delete edits[key]
  for (const rows1 of rows.value) edits[rows1.personUid] = { grade: rows1.grade, remark: rows1.remark ?? '' }
}

function pick(personUid: string, on: boolean) {
  if (on) picked[personUid] = true; else delete picked[personUid]
}
const shown = computed(() => rows.value.filter(row => picked[row.personUid]))

function applyPicked() {
  void run(async () => {
    if (shown.value.length === 0) { error.value = '请先勾选人员'; return }
    for (const row of shown.value) edits[row.personUid] = { ...value(row), grade: pickedGrade.value }
    notice.value = `已把 ${shown.value.length} 人设为${pickedGrade.value}，点“保存修改”生效。`
    for (const key of Object.keys(picked)) delete picked[key]
  })
}

function save() {
  void run(async () => {
    const items = dirty.value.map(row => ({ personUid: row.personUid, grade: edits[row.personUid].grade, remark: edits[row.personUid].remark.trim() || null, baseRevision: row.revision }))
    if (items.length === 0) { error.value = '没有改动'; return }
    const result = await schoolRequest(props.schoolUid, 'assessments', { method: 'POST', body: { year: year.value, items } })
    if (!isRecord(result)) throw new Error('Unexpected save response')
    notice.value = `已保存 ${result.changed} 人。`
    await load()
  })
}

function saveSettings() {
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments/settings', { method: 'PUT', body: { year: year.value, requiredGrade: newDefault.value, excellentCap: Number(newCap.value) } })
    notice.value = '设置已保存。'
    await load()
  })
}

async function finalize() {
  if (!await confirmAction({ title: year.value + ' 年度考核定稿？', message: '定稿后本年度的等次和设置都不能再改；确需修改要先取消定稿并说明原因。', confirm: '定稿' })) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments/finalize', { method: 'PUT', body: { year: year.value, finalized: true } })
    notice.value = '已定稿。'
    await load()
  })
}

async function unfinalize() {
  const reason = await askReason({ title: '取消 ' + year.value + ' 年度考核的定稿？', message: '取消后可以继续修改，原因会记入修改历史。', confirm: '取消定稿', label: '取消原因', placeholder: '例如：教育局要求更正一人的等次' })
  if (reason === null) return
  void run(async () => {
    await schoolRequest(props.schoolUid, 'assessments/finalize', { method: 'PUT', body: { year: year.value, finalized: false, reason } })
    notice.value = '已取消定稿。'
    await load()
  })
}

async function download() {
  await run(async () => {
    const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/assessments/register?year=' + encodeURIComponent(String(year.value)), {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    })
    if (!response.ok) {
      const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json().catch(() => undefined) : undefined
      if (response.status === 401) { emit('expired'); return }
      throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '登记表导出未完成，请稍后再试。')
    }
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = '考核登记表-' + year.value + '.xlsx'
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = '登记表已开始下载。'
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

// D-52: read a filled-in 附件 4 (.xlsx). Matched rows go into the unsaved edits, so they are reviewed on screen and saved with
// the normal "保存修改" (which keeps the cap, finalized years and history). Shared names are chosen here; the rest are listed.
interface ImportRow { rowNumber: number; name: string; grade: string | null; remark: string | null; status: string; personUid: string | null; candidates: { personUid: string; name: string; hint?: string }[] }
const importRows = ref<ImportRow[] | null>(null)
const importChoice = reactive<Record<number, string>>({})
const importInput = ref<HTMLInputElement>()
const importStatusNames: Record<string, string> = { matched: '已对上', ambiguous: '同名，请选择', unknown_person: '本校应考核人员里没有此人', bad_grade: '等次不认识', no_grade: '没有填等次', duplicate: '表里重复出现' }
const importProblems = computed(() => importRows.value?.filter(row => row.status !== 'matched' && row.status !== 'ambiguous') ?? [])
const importAmbiguous = computed(() => importRows.value?.filter(row => row.status === 'ambiguous') ?? [])
function readImport() {
  const file = importInput.value?.files?.[0]
  if (!file) return
  void run(async () => {
    const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/assessments/import-preview?year=' + encodeURIComponent(String(year.value)), {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { 'Content-Type': 'application/octet-stream' }, body: file })
    const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new SchoolApiError(response.status, isRecord(data) && typeof data.error === 'string' ? data.error : 'request_failed', isRecord(data) && typeof data.message === 'string' ? data.message : undefined)
    if (!isRecord(data) || !Array.isArray(data.rows)) throw new Error('Unexpected import response')
    importRows.value = data.rows as ImportRow[]
    for (const key of Object.keys(importChoice)) delete importChoice[Number(key)]
    let applied = 0
    for (const row of importRows.value) {
      if (row.status !== 'matched' || !row.personUid || !row.grade) continue
      edits[row.personUid] = { grade: row.grade, remark: row.remark ?? edits[row.personUid]?.remark ?? '' }
      applied += 1
    }
    notice.value = '已按登记表填入 ' + applied + ' 人的等次（尚未保存）。请核对后点“保存修改”。'
    if (importInput.value) importInput.value.value = ''
  })
}
function chooseImport(row: ImportRow) {
  const personUid = importChoice[row.rowNumber]
  if (!personUid || !row.grade) return
  edits[personUid] = { grade: row.grade, remark: row.remark ?? edits[personUid]?.remark ?? '' }
  notice.value = row.name + '（第 ' + row.rowNumber + ' 行）已填入，尚未保存。'
}

onMounted(() => { void run(load) })
</script>

<template>
  <section class="assessment-page" aria-labelledby="assessment-title">
    <h2 id="assessment-title" class="page-subtitle">年度考核
      <small v-if="settings.finalized">（已定稿{{ settings.finalizedAt ? ' · ' + settings.finalizedAt.slice(0, 16) : '' }}）</small>
    </h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />
    <p v-if="settings.finalized" class="ui-error" role="alert">本年度已定稿，只读。取消定稿后可继续修改。</p>

    <form class="filter-bar" @submit.prevent="run(load)">
      <div class="ui-field"><label for="assessment-year">考核年度</label><ElInput id="assessment-year" v-model.number="year" type="number" min="2000" max="2200" :disabled="busy" /></div>
      <ElButton native-type="submit" :disabled="busy">查看</ElButton>
      <ElButton v-if="canWrite && !settings.finalized" type="primary" :disabled="busy || dirty.length === 0 || !valid" @click="save">保存修改（{{ changedCount }} 人）</ElButton>
      <ElButton :disabled="busy" @click="download">导出登记表</ElButton>
    </form>
    <p v-if="summary" class="hint">应考核 {{ summary.total }} 人（不含退休），已保存等次 {{ summary.graded }} 人，未保存 {{ summary.ungraded }} 人，优秀 {{ summary.excellent }} 人；各等次：{{ Object.entries(summary.byGrade).map(([g, n]) => g + ' ' + n).join('、') }}。未保存的人按默认等次“{{ settings.requiredGrade }}”显示。</p>
    <p v-if="overCap" class="ui-error" role="alert">优秀人数已达上限（{{ settings.excellentCap }} 人），请把多余人员改成其他等次。</p>

    <div v-if="canWrite && !settings.finalized" class="ui-panel batch" aria-labelledby="import-title">
      <div class="ui-panel-head"><h3 id="import-title">从登记表导入</h3></div>
      <p class="hint">选择已填好的“考核结果登记表”（.xlsx；旧的 .xls 请先另存为 .xlsx）。系统按姓名对人，只填入页面、不直接保存。</p>
      <div class="batch-actions">
        <input ref="importInput" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" aria-label="考核结果登记表文件" :disabled="busy" />
        <ElButton :disabled="busy" @click="readImport">读取</ElButton>
      </div>
      <div v-if="importAmbiguous.length" class="import-list">
        <p>同名人员，请逐个选择：</p>
        <div v-for="row in importAmbiguous" :key="row.rowNumber" class="batch-actions">
          <span>第 {{ row.rowNumber }} 行 {{ row.name }} → {{ row.grade }}</span>
          <select v-model="importChoice[row.rowNumber]" :aria-label="'第 ' + row.rowNumber + ' 行对应的人员'" :disabled="busy">
            <option value="">请选择</option>
            <option v-for="(candidate, index) in row.candidates" :key="candidate.personUid" :value="candidate.personUid">{{ candidate.name }}（{{ candidate.hint || '第 ' + (index + 1) + ' 位，无出生日期' }}）</option>
          </select>
          <ElButton size="small" :disabled="busy || !importChoice[row.rowNumber]" @click="chooseImport(row)">填入</ElButton>
        </div>
      </div>
      <ul v-if="importProblems.length" class="import-list">
        <li v-for="row in importProblems" :key="row.rowNumber">第 {{ row.rowNumber }} 行 {{ row.name }}{{ row.grade ? '（' + row.grade + '）' : '' }}：{{ importStatusNames[row.status] ?? row.status }}</li>
      </ul>
    </div>

    <div v-if="canWrite" class="ui-panel batch" aria-labelledby="batch-title">
      <div class="ui-panel-head"><h3 id="batch-title">批量改等次</h3></div>
      <p class="hint">先在下面勾选人员（已勾 {{ shown.length }} 人），再选等次点“设为所选等次”，最后统一“保存修改”。</p>
      <div class="batch-actions">
        <select v-model="pickedGrade" aria-label="要设置的等次" :disabled="busy"><option v-for="grade in grades" :key="grade" :value="grade">{{ grade }}</option></select>
        <ElButton :disabled="busy || shown.length === 0" @click="applyPicked">设为所选等次</ElButton>
        <span>优秀上限：
          <ElInput v-model.number="newCap" type="number" min="0" max="100" :disabled="busy || settings.finalized" aria-label="优秀上限（百分数）" />
          %
        </span>
        <span>默认等次：
          <select v-model="newDefault" aria-label="默认等次" :disabled="busy || settings.finalized"><option v-for="grade in grades" :key="grade" :value="grade">{{ grade }}</option></select>
        </span>
        <ElButton :disabled="busy || settings.finalized" @click="saveSettings">保存设置</ElButton>
      </div>
      <div class="finalize">
        <ElButton v-if="!settings.finalized" type="primary" :disabled="busy" @click="finalize">定稿</ElButton>
        <ElButton v-else :disabled="busy" @click="unfinalize">取消定稿</ElButton>
      </div>
    </div>

    <div class="ui-table-wrap">
      <table>
        <thead><tr><th v-if="canWrite && !settings.finalized" scope="col">选</th><th scope="col">姓名</th><th scope="col">考核等次</th><th scope="col">备注</th><th scope="col">最后修改</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.personUid" :class="{ 'is-selected': changed(row) }">
            <td v-if="canWrite && !settings.finalized"><input type="checkbox" :checked="Boolean(picked[row.personUid])" :aria-label="'勾选 ' + row.name" @change="pick(row.personUid, ($event.target as HTMLInputElement).checked)" /></td>
            <th scope="row">{{ row.name }}<small v-if="!row.gradeSaved">（按默认）</small></th>
            <td>
              <select v-if="canWrite && !settings.finalized" :aria-label="row.name + ' 考核等次'" :value="value(row).grade" :disabled="busy" @change="edits[row.personUid] = { ...value(row), grade: ($event.target as HTMLSelectElement).value }">
                <option v-for="grade in grades" :key="grade" :value="grade">{{ grade }}</option>
              </select>
              <span v-else>{{ row.grade }}</span>
            </td>
            <td>
              <ElInput v-if="canWrite && !settings.finalized" :model-value="value(row).remark" :aria-label="row.name + ' 备注'" maxlength="200" :disabled="busy" @update:model-value="edits[row.personUid] = { ...value(row), remark: String($event) }" />
              <span v-else>{{ row.remark ?? '—' }}</span>
            </td>
            <td>{{ row.updatedAt ? row.updatedAt.slice(0, 16) + ' · ' + row.updatedBy : '—' }}</td>
            <td><ElButton v-if="row.assessmentUid" size="small" :disabled="busy" @click="showHistory(row)">历史</ElButton></td>
          </tr>
          <tr v-if="!rows.length"><td colspan="6">本校还没有应考核的人员。人员来自人事档案，退休人员不参加考核。</td></tr>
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
.batch { padding: 1rem; display: grid; gap: 0.6rem; }
.batch h3 { margin: 0; font-size: 0.95rem; }
.batch-actions, .finalize { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.batch-actions .el-button, .finalize .el-button { margin-left: 0; }
.batch-actions .el-input { width: 6rem; }
.assessment-page select { min-height: 36px; padding: 0.3rem 0.5rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
.history { padding: 1rem; display: grid; gap: 0.75rem; max-width: 40rem; }
.history h3 { margin: 0; font-size: 0.95rem; }
.history ol { margin: 0; padding-left: 1.2rem; display: grid; gap: 0.4rem; }
.history .el-button { margin-left: 0; justify-self: start; }
</style>
