<script setup lang="ts">
import { ElButton, ElDialog } from 'element-plus'
import { computed, onMounted, ref, watch } from 'vue'
import PersonnelSheetView, { type SheetColumn, type SheetRow } from './PersonnelSheetView.vue'
import ToastNotice from './ToastNotice.vue'
import { isRecord } from './api'
import { navigate } from './router'
import { describeSchoolError, schoolRequest } from './school-api'

// Dual-purpose component:
// - sheetForm = undefined ("初始化"): one-shot multi-file batch onboarding (select 1–3 Excel files together, auto-identify by
//   header, merge by fixed field priority, discard retired/out-of-roster rows, and hide the 初始化 menu once applied).
// - sheetForm = 'basicInfo' | 'staffInfo': direct top-level menu page displaying the live spreadsheet view generated from
//   the HR archive and exporting Excel.
const props = defineProps<{ schoolUid: string; roles: string[]; readOnly?: boolean; sheetForm?: 'basicInfo' | 'staffInfo' }>()
const emit = defineEmits<{ expired: [] }>()

const canWrite = computed(() => !props.readOnly && (props.roles.includes('school_hr') || props.roles.includes('school_admin')))
const busy = ref(false)
const error = ref('')
const notice = ref('')

// ---- Live spreadsheet view ----
const sheetTitle = ref('')
const sheetColumns = ref<SheetColumn[]>([])
const sheetRows = ref<SheetRow[]>([])
const selectedUid = ref<string | null>(null)

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await action() } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally { busy.value = false }
}

async function loadSheetView() {
  if (!props.sheetForm) return
  await run(async () => {
    const data = await schoolRequest(props.schoolUid, `registers/${props.sheetForm}/view`)
    if (isRecord(data)) {
      sheetTitle.value = String(data.title ?? '')
      sheetColumns.value = Array.isArray(data.columns) ? data.columns as SheetColumn[] : []
      sheetRows.value = Array.isArray(data.rows) ? data.rows as SheetRow[] : []
    }
  })
}

async function download() {
  if (!props.sheetForm) return
  await run(async () => {
    const response = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/registers/${props.sheetForm}/export`, { credentials: 'same-origin' })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) { error.value = '暂时无法导出，请稍后再试'; return }
    const name = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get('Content-Disposition') ?? '')
    const blob = await response.blob()
    const link = document.createElement('a')
    link.href = URL.createObjectURL(blob)
    link.download = name ? decodeURIComponent(name[1]) : '业务表格.xlsx'
    link.click()
    URL.revokeObjectURL(link.href)
  })
}

// ---- Multi-file batch initialization ----
interface Field { field: string; before: string; after: string }
interface Change { kind: string; label: string; action: 'new' | 'update'; fields: Field[]; draft: boolean; period?: { validFrom: string | null; validTo: string | null } }
interface Row { rowNumber: number; name: string; action: 'create' | 'update' | 'skip' | 'error' | 'choose'; reason?: string; changes: Change[]; issues: { column: string; message: string }[] }
interface RecognizedFile { fileName: string; sheetName?: string; form: string; label: string; totalRows: number; matchedRows: number; discardedRows: number }
interface WorkbookSheetInfo { name: string; rowCount: number }
interface BatchPlan {
  files: RecognizedFile[]
  missingOptionalForms: { form: string; label: string }[]
  rows: Row[]
  summary: Record<Row['action'], number>
}

type InitSlotKey = 'basicInfo' | 'assessment' | 'payrollRoster'
const initSlots: { key: InitSlotKey; label: string; required: boolean }[] = [
  { key: 'basicInfo', label: '在编教职工基本信息登记表', required: true },
  { key: 'assessment', label: '年度考核结果登记表', required: false },
  { key: 'payrollRoster', label: '在职人员工资花名册', required: false },
]
const slotInputs = ref<Record<string, HTMLInputElement | null>>({})
const slotFiles = ref<Record<InitSlotKey, File | null>>({
  basicInfo: null,
  assessment: null,
  payrollRoster: null,
})
const slotSheets = ref<Record<InitSlotKey, WorkbookSheetInfo[]>>({
  basicInfo: [],
  assessment: [],
  payrollRoster: [],
})
const slotSelectedSheet = ref<Record<InitSlotKey, string>>({
  basicInfo: '',
  assessment: '',
  payrollRoster: '',
})
const pickedFiles = computed(() => initSlots.map(s => slotFiles.value[s.key]).filter((f): f is File => f !== null))
const sheetPicker = ref<{
  open: boolean
  slotKey: InitSlotKey | null
  fileName: string
  sheets: WorkbookSheetInfo[]
  selected: string
  isNewPick: boolean
}>({
  open: false,
  slotKey: null,
  fileName: '',
  sheets: [],
  selected: '',
  isNewPick: true,
})
const hasPendingSheetChoice = computed(() =>
  initSlots.some(s => slotFiles.value[s.key] && slotSheets.value[s.key].length > 1 && !slotSelectedSheet.value[s.key]),
)
const plan = ref<BatchPlan | null>(null)
const errorsOnly = ref(false)
const shownPlanRows = computed(() => !plan.value ? [] : errorsOnly.value ? plan.value.rows.filter(r => r.action === 'error' || r.action === 'choose') : plan.value.rows)

async function loadSlotSheets(slotKey: InitSlotKey, file: File) {
  slotSheets.value[slotKey] = []
  slotSelectedSheet.value[slotKey] = ''
  try {
    const response = await fetch(`/api/schools/${encodeURIComponent(props.schoolUid)}/registers/workbook-sheets`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: await file.arrayBuffer(),
    })
    if (response.status === 401) { emit('expired'); return }
    if (!response.ok) return
    const data = await response.json().catch(() => null)
    if (slotFiles.value[slotKey] !== file) return
    if (isRecord(data) && Array.isArray(data.sheets)) {
      const list = data.sheets.filter((item): item is WorkbookSheetInfo => isRecord(item) && typeof item.name === 'string')
      slotSheets.value[slotKey] = list
      if (list.length > 1) {
        sheetPicker.value = {
          open: true,
          slotKey,
          fileName: file.name,
          sheets: list,
          selected: '',
          isNewPick: true,
        }
      }
    }
  } catch {
    // Fallback to automatic sheet detection on preview
  }
}

function openSheetPicker(slotKey: InitSlotKey) {
  const file = slotFiles.value[slotKey]
  const list = slotSheets.value[slotKey]
  if (!file || list.length <= 1) return
  sheetPicker.value = {
    open: true,
    slotKey,
    fileName: file.name,
    sheets: list,
    selected: '',
    isNewPick: false,
  }
}

function confirmSheetPick(sheetName?: string) {
  const chosen = sheetName ?? sheetPicker.value.selected
  const key = sheetPicker.value.slotKey
  if (!key || !chosen) return
  slotSelectedSheet.value[key] = chosen
  sheetPicker.value.open = false
  plan.value = null
  error.value = ''
}

function cancelSheetPick() {
  const { slotKey, isNewPick } = sheetPicker.value
  sheetPicker.value.open = false
  if (isNewPick && slotKey && !slotSelectedSheet.value[slotKey]) {
    clearSlot(slotKey)
  }
}

function pickSlotFile(slotKey: InitSlotKey, event: Event) {
  const input = event.target as HTMLInputElement
  const f = input.files?.[0] ?? null
  if (f) {
    slotFiles.value[slotKey] = f
    plan.value = null
    error.value = ''
    void loadSlotSheets(slotKey, f)
  }
  input.value = ''
}

function clearSlot(slotKey: InitSlotKey) {
  slotFiles.value[slotKey] = null
  slotSheets.value[slotKey] = []
  slotSelectedSheet.value[slotKey] = ''
  plan.value = null
  error.value = ''
}

async function encodeFilesPayload() {
  const encoded: { fileName: string; dataBase64: string; sheetName?: string }[] = []
  for (const slot of initSlots) {
    const f = slotFiles.value[slot.key]
    if (!f) continue
    const bytes = new Uint8Array(await f.arrayBuffer())
    let binary = ''
    const chunkSize = 0x8000
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
    }
    const chosenSheet = slotSheets.value[slot.key].length > 1 ? slotSelectedSheet.value[slot.key] : ''
    encoded.push({ fileName: f.name, dataBase64: btoa(binary), ...(chosenSheet ? { sheetName: chosenSheet } : {}) })
  }
  return { files: encoded }
}

async function previewBatch() {
  if (!pickedFiles.value.length) return
  notice.value = ''
  await run(async () => {
    const body = await encodeFilesPayload()
    const data = await schoolRequest(props.schoolUid, 'registers/init-preview', { method: 'POST', body })
    if (isRecord(data) && Array.isArray(data.rows) && Array.isArray(data.files)) {
      plan.value = data as unknown as BatchPlan
    }
  })
}

const canApply = computed(() => Boolean(plan.value && plan.value.summary.error === 0 && plan.value.summary.choose === 0 && plan.value.summary.create + plan.value.summary.update > 0))

async function applyBatch() {
  if (!pickedFiles.value.length || !plan.value) return
  await run(async () => {
    const body = await encodeFilesPayload()
    const data = await schoolRequest(props.schoolUid, 'registers/init-apply', { method: 'POST', requestId: crypto.randomUUID(), body })
    if (!isRecord(data) || typeof data.applied !== 'number' || !Array.isArray(data.failures)) return
    window.dispatchEvent(new CustomEvent('hr-init-updated'))
    notice.value = `已根据所选表格建立人事档案（共生成 ${data.applied} 人），左侧“初始化”菜单已自动隐藏。`
    navigate({ name: 'school', schoolUid: props.schoolUid, page: 'basicInfo', sub: null })
  })
}

const shown = (field: Field) => field.before ? field.before + ' → ' + (field.after || '（空）') : field.after

watch(() => props.sheetForm, () => { selectedUid.value = null; if (props.sheetForm) void loadSheetView() })
onMounted(() => { if (props.sheetForm) void loadSheetView() })
</script>

<template>
  <div class="register-page">
    <ToastNotice v-model="notice" />
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>

    <!-- Mode A: 单张业务表格（工资报账式行记录表格 + 右侧标签页人员卡） -->
    <template v-if="sheetForm">
      <PersonnelSheetView
        :title="sheetTitle || (sheetForm === 'basicInfo' ? '在编教职工基本信息登记表' : '事业单位工作人员信息表')"
        :columns="sheetColumns"
        :rows="sheetRows"
        :loading="busy"
        :selected-uid="selectedUid"
        @select="row => { selectedUid = row?.personUid ?? null }"
        @export="download"
        @refresh="loadSheetView"
      >
        <template #detail-toolbar="{ row }">
          <ElButton
            size="small"
            type="primary"
            plain
            @click="navigate({ name: 'school', schoolUid, page: 'records', sub: row.personUid })"
          >
            在人事档案中编辑
          </ElButton>
        </template>
      </PersonnelSheetView>
    </template>

    <!-- Mode B: 初始化（多表一次批量导入，自动识别与取舍合并） -->
    <template v-else>
      <div class="guide">
        <strong>人事档案批量初始化（按表头内容自动识别，不限文件名）：</strong>
        <ul class="guide-list">
          <li><strong>必选主表：</strong>《在编教职工基本信息登记表》（以该表 18 位身份证名册为唯一建档基准，自动提取精确出生日期、学历、职称、教师资格、在岗与履历信息；<strong>任教信息自动弃用不导入</strong>）。</li>
          <li><strong>可选合入：</strong>《年度考核结果登记表》、《在职人员工资花名册》——一起选入后系统自动保留工作时间、工作年限、应计学龄、岗位等级、聘用时间、薪级、普通话等级、工作性质与编制学校；<strong>考核等次（考核结果）、重复/过时/工资额列自动弃用</strong>，不在册的已退休或调出人员自动跳过。</li>
          <li>生成人事档案后，左侧“初始化”菜单会自动隐藏；后续日常维护或成批修改字段请在“人事档案”中办理。</li>
        </ul>
      </div>

      <section v-if="canWrite" class="block" aria-labelledby="batch-init-title">
        <h2 id="batch-init-title">选择三张表格并生成人事档案</h2>
        <div class="slot-list">
          <div v-for="slot in initSlots" :key="slot.key" class="slot-row">
            <ElButton :disabled="busy" @click="slotInputs[slot.key]?.click()">选择文件…</ElButton>
            <input
              :ref="el => { slotInputs[slot.key] = el as HTMLInputElement | null }"
              type="file"
              accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
              hidden
              @change="pickSlotFile(slot.key, $event)"
            >
            <span class="slot-box" :class="{ filled: Boolean(slotFiles[slot.key]) }">
              {{ slotFiles[slot.key] ? slotFiles[slot.key]!.name : '未选择文件' }}
            </span>
            <template v-if="slotSheets[slot.key].length > 1">
              <span v-if="slotSelectedSheet[slot.key]" class="sheet-tag">
                工作表：{{ slotSelectedSheet[slot.key] }}
              </span>
              <ElButton size="small" :disabled="busy" @click="openSheetPicker(slot.key)">
                {{ slotSelectedSheet[slot.key] ? '切换工作表' : '选择工作表' }}
              </ElButton>
            </template>
            <ElButton v-if="slotFiles[slot.key]" size="small" text type="danger" :disabled="busy" @click="clearSlot(slot.key)">清除</ElButton>
            <strong class="slot-label">{{ slot.label }}</strong>
            <span :class="['step-badge', slot.required ? 'req' : 'opt']">{{ slot.required ? '必选' : '可选' }}</span>
          </div>
        </div>

        <div class="row">
          <ElButton type="primary" :disabled="busy || !slotFiles.basicInfo || hasPendingSheetChoice" @click="previewBatch">预览合并结果</ElButton>
        </div>

        <div v-if="plan" class="plan">
          <div class="recognized-box">
            <strong>表头自动识别与人员对齐结果：</strong>
            <ul class="recognized-list">
              <li v-for="rf in plan.files" :key="rf.form">
                <span class="step-badge done">{{ rf.label }}</span>
                <span>{{ rf.fileName }}<template v-if="rf.sheetName"> [工作表：{{ rf.sheetName }}]</template>：读取 {{ rf.totalRows }} 行</span>
                <template v-if="rf.form === 'basicInfo' || rf.form === 'master'">（建档基准名册）</template>
                <template v-else>（匹配合入 {{ rf.matchedRows }} 人<template v-if="rf.discardedRows">，自动舍弃不在册 {{ rf.discardedRows }} 人</template>）</template>
              </li>
            </ul>
            <p v-if="plan.missingOptionalForms.length" class="hint">
              提示：当前未选入《{{ plan.missingOptionalForms.map(m => m.label).join('》《') }}》，将按已选表格直接建立人事档案（后续也可在“人事档案 → 批量更新字段”中补充）。
            </p>
          </div>

          <p role="status">
            <strong>合并建档预览：</strong>将新建 {{ plan.summary.create }} 人，
            <template v-if="plan.summary.skip">跳过已有 {{ plan.summary.skip }} 人，</template>
            有错误 {{ plan.summary.error }} 行。
          </p>
          <p v-if="plan.summary.error > 0 || plan.summary.choose > 0" class="ui-error" role="alert">
            表格存在 {{ plan.summary.error + plan.summary.choose }} 行错误或待确认项，已阻拦整表导入，请先修正表格后重新上传。
          </p>
          <label v-if="plan.summary.error > 0 || plan.summary.choose > 0" class="hint">
            <input v-model="errorsOnly" type="checkbox" /> 只看错误行（{{ plan.summary.error + plan.summary.choose }} 行）
          </label>

          <ElButton type="primary" :disabled="busy || !canApply" @click="applyBatch">
            确认生成人事档案（{{ plan.summary.create + plan.summary.update }} 人）
          </ElButton>

          <ul class="rows">
            <li v-for="row in shownPlanRows" :key="row.rowNumber" :class="'act-' + row.action">
              <div class="head">
                <span class="tag">{{ { create: '新建档案', update: '更新', skip: '跳过', error: '有错误', choose: '待选择' }[row.action] }}</span>
                <strong>第 {{ row.rowNumber }} 行 · {{ row.name }}</strong>
                <span v-if="row.reason" class="reason">{{ row.reason }}</span>
              </div>
              <ul v-if="row.issues.length" class="issues">
                <li v-for="(issue, i) in row.issues" :key="i">{{ issue.message }}</li>
              </ul>
              <details v-if="row.changes.length">
                <summary>合并后写入 {{ row.changes.length }} 条档案记录（点击展开查看）</summary>
                <ul class="changes">
                  <li v-for="(change, i) in row.changes" :key="i">
                    <strong>{{ change.label }}</strong><span v-if="change.draft">（草稿）</span>：
                    <span v-for="(field, j) in change.fields" :key="j">{{ j ? '；' : '' }}{{ field.field }}={{ shown(field) }}</span>
                  </li>
                </ul>
              </details>
            </li>
          </ul>
        </div>
      </section>

      <ElDialog
        v-model="sheetPicker.open"
        title="选择要导入的工作表"
        width="460px"
        :close-on-click-modal="false"
        @close="cancelSheetPick"
      >
        <p class="sheet-modal-desc">
          《{{ sheetPicker.fileName }}》包含 {{ sheetPicker.sheets.length }} 个工作表，请点选本次要导入的一个：
        </p>
        <ul class="sheet-option-list" role="radiogroup" aria-label="工作表列表">
          <li
            v-for="s in sheetPicker.sheets"
            :key="s.name"
            :class="['sheet-option-item', { active: sheetPicker.selected === s.name }]"
            role="radio"
            :aria-checked="sheetPicker.selected === s.name"
            tabindex="0"
            @click="sheetPicker.selected = s.name"
            @dblclick="confirmSheetPick(s.name)"
            @keydown.enter.prevent="sheetPicker.selected = s.name"
          >
            <span class="sheet-radio" aria-hidden="true" />
            <span class="sheet-name">{{ s.name }}</span>
            <span class="sheet-rows">{{ s.rowCount }} 行</span>
          </li>
        </ul>
        <template #footer>
          <ElButton @click="cancelSheetPick">取消</ElButton>
          <ElButton type="primary" :disabled="!sheetPicker.selected" @click="confirmSheetPick()">确定</ElButton>
        </template>
      </ElDialog>
    </template>
  </div>
</template>

<style scoped>
.register-page { display: grid; gap: 1rem; }
.guide { padding: 0.75rem 0.9rem; background: var(--ui-brand-soft, #eff6ff); border: 1px solid var(--ui-border, #dbeafe); border-radius: 6px; font-size: 0.9rem; line-height: 1.55; }
.guide-list { margin: 0.4rem 0 0; padding-left: 1.2rem; display: grid; gap: 0.25rem; }
.view-toolbar { display: flex; flex-wrap: wrap; gap: 0.75rem 1rem; align-items: end; justify-content: space-between; }
.toolbar-actions { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: end; }
.sheet-wrap { overflow: auto; max-height: 68vh; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 6px; background: #fff; }
.sheet-table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 0.85rem; }
.sheet-table th { position: sticky; top: 0; z-index: 1; background: #f8fafc; border-bottom: 2px solid var(--ui-border, #d1d5db); border-right: 1px solid #e5e7eb; padding: 0.5rem 0.6rem; text-align: left; font-weight: 600; white-space: nowrap; }
.sheet-table td.sheet-cell { border-bottom: 1px solid #f1f5f9; border-right: 1px solid #f1f5f9; padding: 0.4rem 0.6rem; vertical-align: top; white-space: pre-line; line-height: 1.4; }
.sheet-table tbody tr:hover td { background: #f8fafc; }
.empty-cell { padding: 2rem 1rem; text-align: center; color: var(--ui-text-3, #6b7280); }
.step-badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 0.78rem; margin-right: 0.45rem; }
.step-badge.done { background: #dcfce7; color: #166534; font-weight: 600; }
.step-badge.req { background: #dbeafe; color: #1d4ed8; font-weight: 600; }
.step-badge.opt { background: #f3f4f6; color: #4b5563; }
.block { display: grid; gap: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--ui-border, #e5e7eb); }
.block h2 { margin: 0; font-size: 1rem; }
.slot-list { display: grid; gap: 0.65rem; }
.slot-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.55rem; }
.slot-box { min-width: 15rem; padding: 0.35rem 0.65rem; border: 1px solid var(--ui-border, #d1d5db); border-radius: 6px; background: #f9fafb; color: var(--ui-text-3, #6b7280); font-size: 0.875rem; }
.slot-box.filled { background: #fff; color: var(--ui-text, #111827); border-color: var(--ui-brand, #1d4ed8); }
.sheet-tag { display: inline-flex; align-items: center; padding: 0.2rem 0.6rem; border-radius: 6px; background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; font-size: 0.84rem; font-weight: 500; }
.sheet-modal-desc { margin: 0 0 0.75rem; font-size: 0.9rem; color: var(--ui-text-2, #374151); line-height: 1.5; }
.sheet-option-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 0.45rem; max-height: 50vh; overflow: auto; }
.sheet-option-item { display: flex; align-items: center; gap: 0.6rem; padding: 0.6rem 0.75rem; border: 1px solid var(--ui-border, #d1d5db); border-radius: 6px; cursor: pointer; transition: border-color 0.15s, background-color 0.15s; }
.sheet-option-item:hover { border-color: var(--ui-brand, #1d4ed8); background: #f8fafc; }
.sheet-option-item.active { border-color: var(--ui-brand, #1d4ed8); background: #eff6ff; }
.sheet-radio { width: 14px; height: 14px; border-radius: 50%; border: 2px solid #9ca3af; flex-shrink: 0; box-sizing: border-box; }
.sheet-option-item.active .sheet-radio { border-color: var(--ui-brand, #1d4ed8); border-width: 4px; }
.sheet-name { flex: 1; font-size: 0.92rem; color: var(--ui-text, #111827); word-break: break-all; }
.sheet-rows { font-size: 0.82rem; color: var(--ui-text-3, #6b7280); white-space: nowrap; }
.slot-label { font-size: 0.92rem; margin-left: 0.2rem; }
.row { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
.recognized-box { padding: 0.65rem 0.85rem; border: 1px solid #bbf7d0; background: #f0fdf4; border-radius: 6px; display: grid; gap: 0.35rem; font-size: 0.9rem; }
.recognized-list { list-style: none; margin: 0.25rem 0 0; padding: 0; display: grid; gap: 0.3rem; }
.hint { margin: 0.2rem 0 0; color: var(--ui-text-3, #6b7280); font-size: 0.875rem; }
.plan { display: grid; gap: 0.75rem; }
.rows { list-style: none; padding: 0; margin: 0; display: grid; gap: 0.4rem; }
.rows > li { padding: 0.5rem 0.65rem; border: 1px solid var(--ui-border, #e5e7eb); border-radius: 6px; }
.head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; }
.tag { padding: 1px 7px; border-radius: 4px; font-size: 0.8rem; background: #e5e7eb; }
.act-create .tag, .act-update .tag { background: var(--ui-brand-soft, #dbeafe); color: var(--ui-brand, #1d4ed8); }
.act-error .tag { background: #fee2e2; color: #b91c1c; }
.reason, .issues { color: #b45309; font-size: 0.875rem; }
.changes, .issues { margin: 0.3rem 0 0; padding-left: 1.2rem; font-size: 0.875rem; }
</style>
