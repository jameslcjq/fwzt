<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, ref, watch } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { confirmAction } from './dialog'
import { isRecord } from './api'
import { describeSchoolError, schoolRequest } from './school-api'

// 登记表导入导出 (2026-11-18, doc/人事档案对照表与导入导出方案 §4–§5): the bureau's two registers as views of the HR file.
// Export writes the register in the bureau's layout. Import reads a filled register, shows what would change (identity
// numbers masked), lets the user pick the person for shared names, and writes only after they confirm.
// - 初次导入: every column; people already in the school are skipped; only 附件1 (with identity numbers) adds people.
// - 按列更新: only the chosen columns, matched by identity number, or by name when the register has none.
const props = defineProps<{ schoolUid: string; roles: string[] }>()
const emit = defineEmits<{ expired: [] }>()
const canWrite = props.roles.includes('school_hr') || props.roles.includes('school_admin')
type Form = 'basicInfo' | 'assessment'
const forms: { id: Form; label: string; hint: string }[] = [
  { id: 'basicInfo', label: '在编教职工基本信息登记表（附件1）', hint: '有身份证号码，可以初次导入新建人员，也可以按身份证号码更新选定的列。' },
  { id: 'assessment', label: '年度考核结果登记表（附件4）', hint: '没有身份证号码，只能按姓名更新选定的列；同名的人要手工选择。考核等次不导入。' },
]
const form = ref<Form>('basicInfo')
const mode = ref<'initial' | 'update'>('initial')
const year = ref(String(new Date().getFullYear() - 1))
const columns = ref<{ id: string; title: string }[]>([])
const chosen = ref<string[]>([])
const file = ref<File | null>(null)
const fileInput = ref<HTMLInputElement>()
const busy = ref(false)
const error = ref('')
const notice = ref('')

interface Field { field: string; before: string; after: string }
interface Change { kind: string; label: string; action: 'new' | 'update'; fields: Field[]; draft: boolean; period?: { validFrom: string | null; validTo: string | null } }
interface Row { rowNumber: number; name: string; action: 'create' | 'update' | 'skip' | 'error' | 'choose'; reason?: string; candidates?: { personUid: string; name: string; hint: string }[]; changes: Change[]; issues: { column: string; message: string }[] }
interface Plan { rows: Row[]; found: string[]; missing: string[]; summary: Record<Row['action'], number> }
const plan = ref<Plan | null>(null)
const resolutions = ref<Record<string, string>>({})
const result = ref<{ applied: number; failures: { rowNumber: number; message: string }[] } | null>(null)
const actionNames: Record<Row['action'], string> = { create: '新建', update: '更新', skip: '跳过', error: '不能导入', choose: '请选择' }
const pending = computed(() => plan.value?.rows.filter(row => row.action === 'choose' && !resolutions.value[row.rowNumber]).length ?? 0)
const writable = computed(() => (plan.value?.summary.create ?? 0) + (plan.value?.summary.update ?? 0))

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = failure instanceof Error && !('status' in failure) ? failure.message : describeSchoolError(failure)
  } finally { busy.value = false }
}
function reset() { plan.value = null; result.value = null; resolutions.value = {} }
watch(form, value => {
  if (value === 'assessment') mode.value = 'update'
  reset()
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'registers/' + value + '/columns')
    columns.value = isRecord(data) && Array.isArray(data.columns) ? data.columns as { id: string; title: string }[] : []
    chosen.value = []
  })
}, { immediate: canWrite })
watch(mode, reset)

async function download() {
  await run(async () => {
    const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/registers/' + form.value + '/export?year=' + encodeURIComponent(year.value), { credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) throw new Error('登记表导出未完成，请稍后再试。')
    const url = URL.createObjectURL(await response.blob())
    const link = document.createElement('a')
    link.href = url
    link.download = (form.value === 'assessment' ? year.value + '年度考核结果登记表' : '在编教职工基本信息登记表') + '.xlsx'
    document.body.append(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
    notice.value = '登记表已开始下载。'
  })
}

function pick(event: Event) { file.value = (event.target as HTMLInputElement).files?.[0] ?? null; reset() }
async function upload(step: 'import-preview' | 'import-apply') {
  if (!file.value) throw new Error('请先选择要导入的表格文件')
  if (!/\.xlsx$/i.test(file.value.name)) throw new Error('请把表格另存为 .xlsx 后再导入（旧的 .xls 格式读不了）')
  const query = new URLSearchParams({ mode: mode.value, ...(mode.value === 'update' ? { columns: chosen.value.join(',') } : {}), resolutions: JSON.stringify(resolutions.value) })
  const response = await fetch('/api/schools/' + encodeURIComponent(props.schoolUid) + '/registers/' + form.value + '/' + step + '?' + query.toString(), {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.value.name) }, body: file.value })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (response.status === 401) { emit('expired'); throw new Error('登录已失效') }
  if (!response.ok) throw new Error(isRecord(data) && typeof data.message === 'string' ? data.message : '暂时无法办理，请稍后再试。')
  return data
}
function preview() {
  if (mode.value === 'update' && !chosen.value.length) { error.value = '请勾选要更新的列'; return }
  void run(async () => {
    const data = await upload('import-preview')
    plan.value = data as Plan
    result.value = null
  })
}
async function apply() {
  if (!plan.value) return
  if (pending.value) { error.value = '还有 ' + pending.value + ' 行同名人员没有选择'; return }
  if (!await confirmAction({ title: '导入 ' + writable.value + ' 人的资料？', message: '新建 ' + plan.value.summary.create + ' 人、更新 ' + plan.value.summary.update + ' 人。每项改动都留修改记录，依据记为“导入：' + file.value?.name + '”。跳过和不能导入的行不会写入。', confirm: '确认导入' })) return
  void run(async () => {
    const data = await upload('import-apply') as { applied: number; failures: { rowNumber: number; message: string }[] }
    result.value = data
    notice.value = '已导入 ' + data.applied + ' 人' + (data.failures.length ? '，' + data.failures.length + ' 行没有写入' : '') + '。'
    plan.value = null
  })
}
const shown = (field: Field) => field.before ? field.before + ' → ' + (field.after || '（空）') : field.after
</script>

<template>
  <div class="register-page">
    <ToastNotice v-model="notice" />
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <fieldset class="choose-form">
      <legend>哪张表</legend>
      <label v-for="item in forms" :key="item.id" class="radio"><input v-model="form" type="radio" :value="item.id"> {{ item.label }}</label>
      <p class="hint">{{ forms.find(item => item.id === form)?.hint }}</p>
    </fieldset>

    <section class="block" aria-labelledby="export-title">
      <h2 id="export-title">导出</h2>
      <p class="hint">按教育局的格式写出本校人事档案里的资料，多行的格子（学历、教师资格、任教、工作履历）按原表的写法分行。</p>
      <div class="row">
        <div v-if="form === 'assessment'" class="ui-field"><label for="reg-year">考核年度</label><ElInput id="reg-year" v-model="year" maxlength="4" style="width: 7rem" /></div>
        <ElButton :disabled="busy" @click="download">导出 Excel</ElButton>
      </div>
    </section>

    <section v-if="canWrite" class="block" aria-labelledby="import-title">
      <h2 id="import-title">导入</h2>
      <fieldset class="choose-form">
        <legend>导入方式</legend>
        <label class="radio"><input v-model="mode" type="radio" value="initial" :disabled="form === 'assessment'"> 初次导入：导入全部列，本校已有的人跳过，只新增没有的人</label>
        <label class="radio"><input v-model="mode" type="radio" value="update"> 按列更新：只更新勾选的列{{ form === 'basicInfo' ? '，按身份证号码找人' : '，按姓名找人' }}</label>
      </fieldset>
      <fieldset v-if="mode === 'update'" class="columns">
        <legend>要更新的列</legend>
        <label v-for="column in columns" :key="column.id" class="check"><input v-model="chosen" type="checkbox" :value="column.id"> {{ column.title }}</label>
        <p class="hint">姓名和身份证号码只用来找人，不会被改动；要改姓名或证件号请走“身份更正”。</p>
      </fieldset>
      <div class="row">
        <ElButton @click="fileInput?.click()">选择表格…</ElButton>
        <input ref="fileInput" type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden @change="pick">
        <span>{{ file ? file.name : '还没有选择文件（.xlsx）' }}</span>
        <ElButton type="primary" :disabled="busy || !file" @click="preview">预览</ElButton>
      </div>

      <div v-if="plan" class="plan">
        <p role="status"><strong>预览结果：</strong>新建 {{ plan.summary.create }} 人，更新 {{ plan.summary.update }} 人，跳过 {{ plan.summary.skip }} 人，
          不能导入 {{ plan.summary.error }} 人<template v-if="plan.summary.choose">，{{ plan.summary.choose }} 人同名待选择</template>。还没有写入。</p>
        <p v-if="plan.missing.length" class="hint">表里没有找到这些列（不导入）：{{ plan.missing.join('、') }}</p>
        <div class="ui-table-wrap"><table>
          <thead><tr><th scope="col">行</th><th scope="col">姓名</th><th scope="col">处理</th><th scope="col">要写入的内容</th><th scope="col">提示</th></tr></thead>
          <tbody>
            <tr v-for="row in plan.rows" :key="row.rowNumber" :class="'action-' + row.action">
              <td>{{ row.rowNumber }}</td><th scope="row">{{ row.name }}</th>
              <td>{{ actionNames[row.action] }}<template v-if="row.reason"><br><small>{{ row.reason }}</small></template></td>
              <td>
                <select v-if="row.action === 'choose'" v-model="resolutions[row.rowNumber]" :aria-label="'第 ' + row.rowNumber + ' 行是哪一位'">
                  <option value="">请选择是哪一位</option>
                  <option v-for="(candidate, index) in row.candidates" :key="candidate.personUid" :value="candidate.personUid">{{ candidate.name }}（第 {{ index + 1 }} 位{{ candidate.hint ? '，' + candidate.hint : '' }}）</option>
                </select>
                <ul v-else class="changes">
                  <li v-for="(change, index) in row.changes" :key="index"><strong>{{ change.label }}</strong>{{ change.action === 'new' ? '（新增）' : '' }}{{ change.draft ? '（存为草稿）' : '' }}：
                    {{ change.fields.map(field => field.field + ' ' + shown(field)).join('；') || '日期' }}</li>
                </ul>
              </td>
              <td><ul class="issues"><li v-for="(issue, index) in row.issues" :key="index">{{ issue.message }}</li></ul></td>
            </tr>
          </tbody>
        </table></div>
        <p v-if="plan.summary.choose" class="hint">选好同名人员后，再点一次“预览”，就能看到这些人要更新的内容。</p>
        <div class="row">
          <ElButton type="primary" :disabled="busy || !writable || pending > 0" @click="apply">确认导入</ElButton>
          <ElButton :disabled="busy" @click="reset">放弃</ElButton>
        </div>
      </div>
      <div v-if="result" class="plan" role="status">
        <p>已导入 {{ result.applied }} 人。</p>
        <ul v-if="result.failures.length" class="issues"><li v-for="failure in result.failures" :key="failure.rowNumber">第 {{ failure.rowNumber }} 行没有写入：{{ failure.message }}</li></ul>
      </div>
    </section>
  </div>
</template>

<style scoped>
.register-page { display: grid; gap: 1rem; }
.block { display: grid; gap: 0.6rem; }
.block h2 { font-size: 1.05rem; margin: 0; }
.choose-form, .columns { border: 1px solid var(--ui-border); border-radius: 6px; padding: 0.6rem 0.9rem; display: grid; gap: 0.35rem; }
.columns { grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); }
.columns legend, .columns .hint { grid-column: 1 / -1; }
.radio, .check { display: flex; gap: 0.45rem; align-items: baseline; }
.row { display: flex; flex-wrap: wrap; gap: 0.6rem 1rem; align-items: end; }
.row .el-button { margin-left: 0; }
.plan { display: grid; gap: 0.6rem; }
.changes, .issues { margin: 0; padding-left: 1.1rem; }
.issues { color: var(--ui-warning-text, #92400e); }
.action-error th, .action-error td:nth-child(3) { color: var(--ui-danger, #b91c1c); }
.action-skip { color: var(--ui-text-3, #6b7280); }
select { min-height: 32px; font: inherit; }
</style>
