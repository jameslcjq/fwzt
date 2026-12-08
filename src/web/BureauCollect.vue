<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'
import ToastNotice from './ToastNotice.vue'
import { ApiError, isRecord } from './api'

const emit = defineEmits<{ close: []; expired: [] }>()
const heading = ref<HTMLElement>()
const schools = ref<{ school_code: string; school_name: string }[]>([])
const schoolCode = ref('')
const today = new Date()
const month = ref(today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0'))
const busy = ref(false)
const editable = ref(false)
const error = ref('')
const notice = ref('')
const fields = [
  ['total_income', '总收入'], ['personnel_expense', '人员支出'], ['operating_expense', '非人员经费支出'],
] as const
const values = reactive({ total_income: '', personnel_expense: '', operating_expense: '' })
const parsed = computed(() => {
  if (fields.some(([field]) => !values[field].trim())) return null
  const summary = { total_income: Number(values.total_income), personnel_expense: Number(values.personnel_expense),
    operating_expense: Number(values.operating_expense) }
  const [income, personnel, operating] = fields.map(([field]) => Math.round(summary[field] * 100))
  if (fields.some(([field], index) => summary[field] < 0 || !Number.isSafeInteger([income, personnel, operating][index])) ||
      !Number.isSafeInteger(personnel + operating)) return null
  return { summary, expense: (personnel + operating) / 100, surplus: (income - personnel - operating) / 100 }
})
const money = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const errors: Record<string, string> = {
  collect_access_denied: '当前岗位无权代填。', password_change_required: '请先修改密码。',
  invalid_month: '请输入有效的月份。', invalid_body: '请核对填报金额。', form_school_not_found: '该学校未启用单独填报。',
  software_school: '该学校使用软件上报。', software_report_conflict: '该月已有软件上报报表。',
  historical_report_conflict: '该月已有旧版详细报表，请在原始归档中查看。',
}

async function request(path: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch('/api/collect' + path, { ...options, credentials: 'same-origin', cache: 'no-store', redirect: 'error' })
  const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
  if (!response.ok) throw new ApiError(response.status, isRecord(data) && typeof data.error === 'string' ? data.error : 'request_failed')
  return data
}

async function run(action: () => Promise<void>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    await action()
  } catch (failure) {
    if (failure instanceof ApiError && failure.status === 401) emit('expired')
    else error.value = (failure instanceof ApiError ? errors[failure.code] : undefined) ?? '暂时无法处理代填。'
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  heading.value?.focus()
  void run(async () => {
    const data = await request('/form-schools/list')
    if (!Array.isArray(data) || !data.every(row => isRecord(row) && typeof row.school_code === 'string' &&
        typeof row.school_name === 'string' && row.report_mode === 'form')) throw new Error('Invalid form school list')
    schools.value = data
  })
})

watch([schoolCode, month], () => { editable.value = false; error.value = ''; notice.value = '' })
const reportPath = () => '/' + encodeURIComponent(schoolCode.value) + '/' + encodeURIComponent(month.value)

function loadReport() {
  void run(async () => {
    editable.value = false
    const result = await request(reportPath())
    if (!isRecord(result) || typeof result.exists !== 'boolean') throw new Error('Invalid form response')
    if (!result.exists) {
      for (const [field] of fields) values[field] = ''
    } else {
      const report = isRecord(result.data) ? result.data.income_expense : undefined
      const current = isRecord(report) && isRecord(report.current) ? report.current : report
      const stored = isRecord(current) ? current.simplified_report ?? current.private_school : undefined
      if (!isRecord(stored) || !fields.every(([field]) => typeof stored[field] === 'number' && Number.isFinite(stored[field]))) {
        error.value = errors.historical_report_conflict
        return
      }
      for (const [field] of fields) values[field] = String(stored[field])
    }
    editable.value = true
  })
}

function save() {
  const input = parsed.value
  if (!editable.value || !input) return
  void run(async () => {
    const result = await request(reportPath(), { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ simplified_report: input.summary }) })
    if (!isRecord(result) || result.success !== true || !isRecord(result.report)) throw new Error('Invalid save response')
    notice.value = month.value + ' 的代填已保存。'
  })
}
</script>

<template>
  <section class="ui-panel" aria-labelledby="collect-title">
    <header class="ui-panel-head ui-archive-head">
      <h1 id="collect-title" ref="heading" tabindex="-1">监管代填</h1>
      <ElButton @click="emit('close')">返回首页</ElButton>
    </header>
    <div class="collect-body">
      <form v-if="schools.length" class="ui-auth-form" @submit.prevent="loadReport">
        <div class="ui-field"><label for="collect-school">单独填报学校</label>
          <select id="collect-school" v-model="schoolCode" required :disabled="busy">
            <option disabled value="">选择学校</option>
            <option v-for="school in schools" :key="school.school_code" :value="school.school_code">{{ school.school_name }} · {{ school.school_code }}</option>
          </select></div>
        <div class="ui-field"><label for="collect-month">报表月份</label>
          <input id="collect-month" v-model="month" type="month" required :disabled="busy"></div>
        <ElButton native-type="submit" :disabled="busy || !schoolCode || !month">读取当月填报</ElButton>
      </form>
      <p v-else-if="!busy && !error">没有可代填的学校。只有在“学校与备份管理”里设为“单独填报”的学校才能代填。</p>
      <form v-if="editable" class="ui-auth-form" @submit.prevent="save">
        <div v-for="[field, label] in fields" :key="field" class="ui-field">
          <label :for="'collect-' + field">{{ label }}（元）</label>
          <ElInput :id="'collect-' + field" v-model="values[field]" type="number" min="0" step="0.01" required :disabled="busy" />
        </div>
        <p v-if="parsed">总支出 {{ money.format(parsed.expense) }} 元 · 本期结余 {{ money.format(parsed.surplus) }} 元</p>
        <ElButton type="primary" native-type="submit" :disabled="busy || !parsed">保存代填</ElButton>
      </form>
      <p v-if="busy" role="status">正在处理…</p>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <ToastNotice v-model="notice" />
    </div>
  </section>
</template>

<style scoped>
.collect-body { max-width: 32rem; display: grid; gap: 1rem; padding: 1rem; }
.collect-body .ui-auth-form { margin: 0; }
.collect-body select, .collect-body input[type='month'] { height: 36px; min-height: 36px; padding: 0.3rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
</style>
