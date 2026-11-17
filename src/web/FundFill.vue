<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, reactive, ref } from 'vue'
import { isRecord } from './api'

// Public page for the fund annual report key figures: /fund/fill. No sign-in (schools pick themselves from the list, as in the
// old service); the server checks the school is on this year's roster and switched on, validates every figure and limits attempts.
// The field list, sections and stage rules all come from the server, so this page never needs editing when a field changes.
interface Field { key: string; label: string; section: string; type: 'number' | 'toggle'; required?: boolean; integer?: boolean; hint?: string; stageParts?: string[]; amounts?: { key: string; label: string }[] }
interface Section { id: string; title: string; desc: string }
interface School { schoolId: string; unitName: string; stage: string | null; scope: string; lastVersion: number }

const state = ref<'loading' | 'ready' | 'done' | 'failed'>('loading')
const year = ref(0)
const sections = ref<Section[]>([])
const fields = ref<Field[]>([])
const stages = ref<Record<string, string[]>>({})
const schools = ref<School[]>([])
const schoolId = ref('')
const values = reactive<Record<string, string | boolean>>({})
const meta = reactive({ filler_name: '', filler_phone: '', note: '' })
const errors = ref<Record<string, string>>({})
const message = ref('')
const busy = ref(false)
const version = ref(0)
const keyword = ref('')

const school = computed(() => schools.value.find(item => item.schoolId === schoolId.value))
const matches = computed(() => schools.value.filter(item => item.unitName.includes(keyword.value.trim())).slice(0, 50))
const peopleOnly = computed(() => school.value?.scope === 'people')
const visible = (field: Field) => {
  if (peopleOnly.value && !['people', 'stageDetail'].includes(field.section)) return false
  if (!field.stageParts?.length) return true
  const parts = stages.value[school.value?.stage ?? ''] ?? []
  return field.stageParts.some(part => parts.includes(part))
}
const sectionFields = (id: string) => fields.value.filter(field => field.section === id && visible(field))

onMounted(async () => {
  try {
    const response = await fetch('/api/public/fund/form', { cache: 'no-store', credentials: 'omit' })
    const data: unknown = response.ok ? await response.json() : undefined
    if (!isRecord(data) || !Array.isArray(data.sections) || !Array.isArray(data.fields) || !Array.isArray(data.schools) || !isRecord(data.stages) || typeof data.year !== 'number') throw new Error('bad form')
    year.value = data.year
    sections.value = data.sections as Section[]
    fields.value = data.fields as Field[]
    stages.value = data.stages as Record<string, string[]>
    schools.value = data.schools as School[]
    state.value = 'ready'
  } catch { state.value = 'failed' }
})

function choose(id: string) {
  schoolId.value = id
  for (const key of Object.keys(values)) delete values[key]
  errors.value = {}
  message.value = ''
}

async function submit() {
  if (busy.value || !school.value) return
  busy.value = true
  message.value = ''
  errors.value = {}
  try {
    const response = await fetch('/api/public/fund/submissions', { method: 'POST', credentials: 'omit', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ school_id: schoolId.value, ...values, ...meta }) })
    const data: unknown = response.headers.get('Content-Type')?.startsWith('application/json') ? await response.json() : undefined
    if (response.ok && isRecord(data)) { version.value = Number(data.version); state.value = 'done'; return }
    if (isRecord(data) && isRecord(data.errors)) { errors.value = data.errors as Record<string, string>; message.value = '请按提示修改后再提交。' }
    else message.value = isRecord(data) && typeof data.message === 'string' ? data.message : '提交未完成，请稍后重试。'
  } catch { message.value = '暂时无法连接，请稍后重试。' } finally { busy.value = false }
}
</script>

<template>
  <main class="ui-auth-screen fund-fill">
    <section class="ui-auth-card" aria-labelledby="fund-title">
      <h1 id="fund-title">{{ year ? year + ' 年度经费年报关键数' : '经费年报关键数' }}</h1>
      <p v-if="state === 'loading'" role="status">正在打开…</p>
      <p v-else-if="state === 'failed'" class="ui-error" role="alert">页面暂时无法打开，请稍后重试。</p>
      <p v-else-if="state === 'done'" class="ui-success" role="status">{{ school?.unitName }} 已提交（第 {{ version }} 次）。同一年度可重复提交，以最后一次为准。可以关闭本页。</p>
      <template v-else>
        <div class="ui-field"><label for="fund-search">选择本校</label><ElInput id="fund-search" v-model="keyword" clearable placeholder="输入学校名称查找" /></div>
        <ul class="fund-schools" role="listbox" aria-label="学校列表">
          <li v-for="item in matches" :key="item.schoolId"><ElButton :type="item.schoolId === schoolId ? 'primary' : 'default'" @click="choose(item.schoolId)">{{ item.unitName }}<small v-if="item.lastVersion">（已报 {{ item.lastVersion }} 次）</small></ElButton></li>
        </ul>
        <p v-if="!schools.length" class="hint">当前没有开放填报的学校，请联系教育局。</p>
        <form v-if="school" class="fund-form" @submit.prevent="submit">
          <p v-if="message" class="ui-error" role="alert">{{ message }}</p>
          <p v-if="errors.schoolStage" class="ui-error" role="alert">{{ errors.schoolStage }}</p>
          <fieldset v-for="section in sections.filter(item => sectionFields(item.id).length)" :key="section.id">
            <legend>{{ section.title }}</legend>
            <p class="hint">{{ section.desc }}</p>
            <template v-for="field in sectionFields(section.id)" :key="field.key">
              <div v-if="field.type === 'number'" class="ui-field">
                <label :for="'f-' + field.key">{{ field.label }}{{ field.integer ? '' : '（元）' }}<small v-if="field.hint">　{{ field.hint }}</small></label>
                <ElInput :id="'f-' + field.key" v-model="values[field.key] as string" inputmode="decimal" :disabled="busy" />
                <p v-if="errors[field.key]" class="ui-error" role="alert">{{ errors[field.key] }}</p>
              </div>
              <div v-else class="ui-field">
                <label><input v-model="values[field.key]" type="checkbox" :disabled="busy"> {{ field.label }}</label>
                <template v-if="values[field.key]">
                  <div v-for="amount in field.amounts ?? []" :key="amount.key" class="ui-field">
                    <label :for="'f-' + amount.key">{{ amount.label }}（元）</label>
                    <ElInput :id="'f-' + amount.key" v-model="values[amount.key] as string" inputmode="decimal" :disabled="busy" />
                    <p v-if="errors[amount.key]" class="ui-error" role="alert">{{ errors[amount.key] }}</p>
                  </div>
                </template>
              </div>
            </template>
          </fieldset>
          <fieldset>
            <legend>填表人</legend>
            <div class="ui-field"><label for="f-name">姓名</label><ElInput id="f-name" v-model="meta.filler_name" maxlength="50" :disabled="busy" /><p v-if="errors.filler_name" class="ui-error" role="alert">{{ errors.filler_name }}</p></div>
            <div class="ui-field"><label for="f-phone">手机号</label><ElInput id="f-phone" v-model="meta.filler_phone" maxlength="11" inputmode="tel" :disabled="busy" /><p v-if="errors.filler_phone" class="ui-error" role="alert">{{ errors.filler_phone }}</p></div>
            <div class="ui-field"><label for="f-note">备注（可选）</label><ElInput id="f-note" v-model="meta.note" type="textarea" :rows="2" maxlength="500" :disabled="busy" /></div>
          </fieldset>
          <ElButton type="primary" native-type="submit" :disabled="busy">提交</ElButton>
        </form>
      </template>
    </section>
  </main>
</template>

<style scoped>
.fund-fill .ui-auth-card { max-width: 48rem; width: 100%; }
.fund-schools { list-style: none; margin: 0 0 0.75rem; padding: 0; display: flex; flex-wrap: wrap; gap: 0.4rem; }
.fund-schools .el-button { margin-left: 0; }
.fund-form { display: grid; gap: 0.75rem; }
.fund-form fieldset { display: grid; gap: 0.5rem; padding: 0.75rem; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.hint { margin: 0; color: var(--ui-text-muted, #5b6573); }
</style>
