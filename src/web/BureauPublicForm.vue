<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref, watch } from 'vue'

const props = defineProps<{ schoolCode: string }>()
const base = '/api/public-form'
const code = encodeURIComponent(props.schoolCode)
const school = ref('')
const key = ref('')
const now = new Date()
const month = ref(now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0'))
const loading = ref(true)
const busy = ref(false)
const editable = ref(false)
const error = ref('')
const notice = ref('')
const fields = [
  ['total_income', '总收入'], ['personnel_expense', '人员支出'], ['operating_expense', '非人员经费支出'],
] as const
const values = reactive({ total_income: '', personnel_expense: '', operating_expense: '' })
const amounts = computed(() => {
  if (fields.some(([field]) => values[field].trim() === '')) return null
  const total_income = Number(values.total_income)
  const personnel_expense = Number(values.personnel_expense)
  const operating_expense = Number(values.operating_expense)
  const cents = (value: number) => Math.round(value * 100)
  const expense = cents(personnel_expense) + cents(operating_expense)
  if (![total_income, personnel_expense, operating_expense].every(value => value >= 0 && Number.isSafeInteger(cents(value))) ||
      !Number.isSafeInteger(expense)) return null
  return { total_income, personnel_expense, operating_expense, expense: expense / 100, surplus: (cents(total_income) - expense) / 100 }
})
const format = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

async function request(path: string, options?: RequestInit) {
  const response = await fetch(base + path, { ...options, credentials: 'omit', cache: 'no-store' })
  const data = await response.json()
  if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : '暂时无法处理填报。')
  return data
}

onMounted(async () => {
  try {
    const data = await request('/school/' + code)
    if (data.school_code !== props.schoolCode || typeof data.school_name !== 'string') throw new Error('未能核对学校信息。')
    school.value = data.school_name
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '暂时无法查到学校。'
  } finally {
    loading.value = false
  }
})

watch([key, month], () => {
  editable.value = false
  error.value = ''
  notice.value = ''
})

async function loadPeriod() {
  if (busy.value || !school.value || !month.value || !key.value.trim()) return
  busy.value = true
  editable.value = false
  error.value = ''
  notice.value = ''
  try {
    const found = await request('/' + code + '/' + month.value, { headers: { 'X-API-Key': key.value.trim() } })
    const income = found.data?.income_expense?.current ?? found.data?.income_expense
    const saved = income?.simplified_report ?? income?.private_school
    if (found.exists && !fields.every(([field]) => typeof saved?.[field] === 'number' && Number.isFinite(saved[field]) && saved[field] >= 0)) {
      error.value = '该月份已有旧版详细报表，请在原始归档中查看。'
      return
    }
    for (const [field] of fields) values[field] = found.exists ? String(saved[field]) : ''
    editable.value = true
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '暂时无法读取填报。'
  } finally {
    busy.value = false
  }
}

async function submit() {
  const parsed = amounts.value
  if (busy.value || !editable.value || !parsed) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const { total_income, personnel_expense, operating_expense } = parsed
    await request('/' + code + '/' + month.value, { method: 'PUT', headers: { 'X-API-Key': key.value.trim(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ simplified_report: { total_income, personnel_expense, operating_expense } }) })
    notice.value = month.value + ' 的填报数据已保存。'
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : '暂时无法保存填报。'
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <main class="ui-auth-screen">
    <section class="ui-auth-card public-form" aria-labelledby="public-form-title">
      <h1 id="public-form-title">学校食堂报表填报</h1>
      <p v-if="loading" role="status">正在查找学校…</p>
      <template v-if="school">
        <p class="ui-auth-description">{{ school }} · {{ schoolCode }}</p>
        <form class="ui-auth-form" @submit.prevent="loadPeriod">
          <div class="ui-field"><label for="bureau-form-month">报表月份</label>
            <input id="bureau-form-month" v-model="month" type="month" required :disabled="busy"></div>
          <div class="ui-field"><label for="bureau-form-key">学校填报密钥</label>
            <ElInput id="bureau-form-key" v-model="key" type="password" autocomplete="off" required :disabled="busy" /></div>
          <ElButton class="ui-auth-submit" native-type="submit" :disabled="busy || !month || !key.trim()">读取当月填报</ElButton>
        </form>
        <form v-if="editable" class="ui-auth-form" @submit.prevent="submit">
          <div v-for="[field, label] in fields" :key="field" class="ui-field">
            <label :for="'bureau-form-' + field">{{ label }}（元）</label>
            <ElInput :id="'bureau-form-' + field" v-model="values[field]" type="number" min="0" step="0.01"
              inputmode="decimal" required :disabled="busy" />
          </div>
          <dl v-if="amounts" class="totals">
            <div><dt>总支出</dt><dd>{{ format.format(amounts.expense) }} 元</dd></div>
            <div><dt>本期结余</dt><dd>{{ format.format(amounts.surplus) }} 元</dd></div>
          </dl>
          <ElButton class="ui-auth-submit" type="primary" native-type="submit" :disabled="busy || !amounts">提交填报</ElButton>
        </form>
      </template>
      <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="ui-success" role="status">{{ notice }}</p>
    </section>
  </main>
</template>

<style scoped>
.public-form { max-width: 32rem; }
input[type='month'] { min-height: 40px; padding: 0.4rem 0.6rem; font: inherit; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.totals { display: flex; flex-wrap: wrap; gap: 1rem 2rem; margin: 0; }
.totals dt { color: var(--ui-text-3); }
.totals dd { margin: 0.2rem 0 0; font-weight: 600; font-variant-numeric: tabular-nums; }
</style>
