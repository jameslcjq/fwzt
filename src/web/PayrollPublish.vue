<script setup lang="ts">
import { ElButton } from 'element-plus'
import { onMounted, ref } from 'vue'
import ToastNotice from './ToastNotice.vue'
import GenericTable, { type Column } from './GenericTable.vue'
import { isRecord } from './api'
import { describeSchoolError, downloadJson, schoolRequest } from './school-api'

const props = defineProps<{ schoolUid: string; readOnly?: boolean }>()
const emit = defineEmits<{ expired: [] }>()

interface Preview { period: string; count: number; source: string; sourceHash: string; baseHash: string | null; repeated: boolean }

const sourceNames: Record<string, string> = { current: '当前三表', 'sealed-history': '已封存历史' }
const columns: Column[] = [
  { key: 'period', label: '工资期间' },
  { key: 'source', label: '来源', format: value => sourceNames[String(value)] ?? String(value) },
  { key: 'count', label: '人数' },
  { key: 'generatedAt', label: '文件生成时间' },
  { key: 'publishedAt', label: '发布时间' },
]

const published = ref<Record<string, unknown>[]>([])
const pending = ref<{ file: unknown; preview: Preview } | null>(null)
const month = ref('')
const busy = ref(false)
const error = ref('')
const notice = ref('')

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure && typeof failure === 'object' && 'status' in failure && failure.status === 401) emit('expired')
    else error.value = describeSchoolError(failure)
  } finally {
    busy.value = false
  }
}

async function loadPublished() {
  const data = await schoolRequest(props.schoolUid, 'payroll/publications')
  if (!Array.isArray(data) || !data.every(isRecord)) throw new Error('Unexpected publications response')
  published.value = data
}

function isPreview(value: unknown): value is Preview {
  return isRecord(value) && typeof value.period === 'string' && typeof value.count === 'number' && typeof value.sourceHash === 'string' &&
    typeof value.repeated === 'boolean' && (value.baseHash === null || typeof value.baseHash === 'string') && typeof value.source === 'string'
}

function choose(event: Event) {
  const input = event.currentTarget
  const file = input instanceof HTMLInputElement ? input.files?.[0] : undefined
  pending.value = null
  if (!file) return
  void run(async () => {
    if (file.size > 20 * 1024 * 1024) { error.value = '文件过大（上限 20 MB）。'; return }
    let parsed: unknown
    try { parsed = JSON.parse(await file.text()) } catch { error.value = '这不是有效的工资发布文件（应为工资软件导出的 JSON 文件）。'; return }
    const preview = await schoolRequest(props.schoolUid, 'payroll/preview', { method: 'POST', body: { package: parsed } })
    if (!isPreview(preview)) throw new Error('Unexpected preview response')
    pending.value = { file: parsed, preview }
  })
}

function publish() {
  if (props.readOnly) return
  const item = pending.value
  if (!item) return
  void run(async () => {
    const result = await schoolRequest(props.schoolUid, 'payroll/publish', { method: 'POST', body: { package: item.file, baseHash: item.preview.baseHash } })
    notice.value = isRecord(result) && result.repeated === true ? '该文件与线上已发布的版本相同，无需重复发布。' : item.preview.period + ' 的工资已发布。'
    pending.value = null
    await loadPublished()
  })
}

function snapshot() {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month.value)) { error.value = '请选择工资办理月份。'; return }
  void run(async () => {
    const data = await schoolRequest(props.schoolUid, 'payroll/personnel-snapshot', { method: 'POST', body: { period: month.value } })
    if (!isRecord(data) || !Array.isArray(data.rows)) throw new Error('Unexpected snapshot response')
    downloadJson('payroll-personnel-snapshot-' + month.value + '.json', data)
    notice.value = month.value + ' 的人员快照已生成并下载，共 ' + data.rows.length + ' 人。'
  })
}

onMounted(() => { void run(loadPublished) })
</script>

<template>
  <section class="payroll-page" aria-labelledby="payroll-title">
    <h2 id="payroll-title" class="page-subtitle">工资发布与人员快照</h2>
    <p v-if="busy" role="status">正在处理…</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <ToastNotice v-model="notice" />

    <div v-if="!readOnly" class="ui-panel payroll-block">
      <div class="ui-panel-head"><h3>上传工资发布文件</h3></div>
      <div class="ui-field">
        <label for="payroll-file">工资报账软件导出的发布文件（.json）</label>
        <input id="payroll-file" type="file" accept=".json,application/json" :disabled="busy" @change="choose">
      </div>
      <dl v-if="pending" class="ui-overview">
        <div><dt>工资期间</dt><dd>{{ pending.preview.period }}</dd></div>
        <div><dt>来源</dt><dd>{{ sourceNames[pending.preview.source] ?? pending.preview.source }}</dd></div>
        <div><dt>人数</dt><dd>{{ pending.preview.count }}</dd></div>
        <div><dt>发布情况</dt><dd>{{ pending.preview.repeated ? '和已发布的内容一样，不用再发布' : pending.preview.baseHash ? '本月已发布过，这次会用新内容替换' : '本月第一次发布' }}</dd></div>
      </dl>
      <ElButton v-if="pending" type="primary" :disabled="busy || pending.preview.repeated" @click="publish">确认发布</ElButton>
    </div>

    <div class="ui-panel payroll-block">
      <div class="ui-panel-head"><h3>生成人员快照</h3></div>
      <p>按所选月份最后一天的在岗状态，生成交给工资软件的人员快照。有人员状态尚未核实时会中止并说明是谁。</p>
      <div class="ui-field"><label for="payroll-month">工资办理月份</label><input id="payroll-month" v-model="month" type="month" :disabled="busy"></div>
      <ElButton :disabled="busy || !month" @click="snapshot">生成并下载</ElButton>
    </div>

    <div class="ui-panel payroll-block">
      <div class="ui-panel-head"><h3>已发布</h3></div>
      <GenericTable :columns="columns" :rows="published" empty="还没有发布过工资。在工资报账软件里导出发布文件，再从上面上传。" />
    </div>
  </section>
</template>

<style scoped>
.page-subtitle { margin: 0 0 0.75rem; font-size: 1rem; }
.payroll-page { display: grid; gap: 1rem; max-width: 56rem; }
.payroll-block { padding: 1rem; display: grid; gap: 0.75rem; }
.payroll-block h3 { margin: 0; font-size: 0.95rem; }
.payroll-block input[type='month'] { height: 36px; min-height: 36px; padding: 0.3rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); max-width: 14rem; }
</style>
