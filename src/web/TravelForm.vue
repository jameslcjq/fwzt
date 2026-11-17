<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, reactive } from 'vue'
import DateField from './DateField.vue'

// The travel registration form, shared by the school staff page and the public QR page. It only collects values and shows a
// running total; the server recomputes every amount and applies the rules.
export interface TravelPayload {
  applicant_name: string; department: string; transport: string; traveler_count: number; remark: string
  lines: Record<string, string | number>[]
}

const props = defineProps<{ busy: boolean; submitLabel: string; initial?: Partial<TravelPayload>; defaultTransport?: string }>()
const emit = defineEmits<{ submit: [payload: TravelPayload]; cancel: [] }>()

const feeFields = [
  ['transport_fee', '交通费'], ['hotel_fee', '住宿费'], ['meal_allowance', '伙食补助'], ['city_transport_fee', '市内交通'],
  ['insurance_fee', '保险费'], ['ticket_fee', '票务费'], ['meeting_fee', '会议费'],
] as const

const blankLine = () => ({ travel_date: '', start_place: '', end_place: '', purpose: '', days: '1', hotel_nights: '', ...Object.fromEntries(feeFields.map(([key]) => [key, ''])) } as Record<string, string>)
const asText = (value: unknown) => value === null || value === undefined ? '' : String(value)

const form = reactive({
  applicant_name: props.initial?.applicant_name ?? '', department: props.initial?.department ?? '', transport: props.initial?.transport ?? props.defaultTransport ?? '',
  traveler_count: asText(props.initial?.traveler_count ?? 1), remark: props.initial?.remark ?? '',
  lines: (props.initial?.lines?.length ? props.initial.lines.map(line => Object.fromEntries(Object.entries({ ...blankLine(), ...line }).map(([key, value]) => [key, asText(value)]))) : [blankLine()]) as Record<string, string>[],
})

const money = (value: unknown) => Math.round((Number(value) || 0) * 100) / 100
const total = computed(() => money(form.lines.reduce((sum, line) => sum + feeFields.reduce((inner, [key]) => inner + money(line[key]), 0), 0)))
const days = computed(() => money(form.lines.reduce((sum, line) => sum + (Number(line.days) || 0), 0)))
const ready = computed(() => form.applicant_name.trim() !== '' && form.lines.length > 0 && form.lines.every(line => line.start_place.trim() && line.end_place.trim() && line.purpose.trim() && Number(line.days) > 0))

function submit() {
  emit('submit', { applicant_name: form.applicant_name, department: form.department, transport: form.transport, traveler_count: Number(form.traveler_count) || 1, remark: form.remark,
    lines: form.lines.map(line => Object.fromEntries(Object.entries(line).filter(([, value]) => value !== '').map(([key, value]) => [key, key === 'travel_date' || key.endsWith('_place') || key === 'purpose' ? value : Number(value)]))) })
}
</script>

<template>
  <form class="travel-form" @submit.prevent="submit">
    <div class="ui-field"><label for="tf-applicant">出差人<small>（必填）</small></label><ElInput id="tf-applicant" v-model="form.applicant_name" maxlength="50" :disabled="busy" /></div>
    <div class="ui-field"><label for="tf-department">部门</label><ElInput id="tf-department" v-model="form.department" maxlength="50" :disabled="busy" /></div>
    <div class="ui-field"><label for="tf-transport">交通工具</label><ElInput id="tf-transport" v-model="form.transport" maxlength="30" :disabled="busy" /></div>
    <div class="ui-field"><label for="tf-count">出差人数</label><ElInput id="tf-count" v-model="form.traveler_count" type="number" min="1" :disabled="busy" /></div>
    <fieldset v-for="(line, index) in form.lines" :key="index" class="travel-line">
      <legend>第 {{ index + 1 }} 条明细</legend>
      <div class="ui-field"><label :for="'tl-date-' + index">日期</label><DateField :id="'tl-date-' + index" v-model="line.travel_date" placeholder="留空为今天" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-start-' + index">起点<small>（必填）</small></label><ElInput :id="'tl-start-' + index" v-model="line.start_place" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-end-' + index">讫点<small>（必填）</small></label><ElInput :id="'tl-end-' + index" v-model="line.end_place" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-purpose-' + index">事由<small>（必填）</small></label><ElInput :id="'tl-purpose-' + index" v-model="line.purpose" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-days-' + index">天数</label><ElInput :id="'tl-days-' + index" v-model="line.days" type="number" min="0" step="0.5" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-nights-' + index">住宿晚数<small>（留空按天数减一）</small></label><ElInput :id="'tl-nights-' + index" v-model="line.hotel_nights" type="number" min="0" :disabled="busy" /></div>
      <div v-for="[key, label] in feeFields" :key="key" class="ui-field"><label :for="'tl-' + key + '-' + index">{{ label }}（元）</label>
        <ElInput :id="'tl-' + key + '-' + index" v-model="line[key]" type="number" min="0" step="0.01" :disabled="busy" /></div>
      <ElButton v-if="form.lines.length > 1" size="small" :disabled="busy" @click="form.lines.splice(index, 1)">删除这一条</ElButton>
    </fieldset>
    <ElButton :disabled="busy || form.lines.length >= 50" @click="form.lines.push(blankLine())">增加一条明细</ElButton>
    <div class="ui-field"><label for="tf-remark">备注</label><ElInput id="tf-remark" v-model="form.remark" type="textarea" :rows="2" maxlength="500" :disabled="busy" /></div>
    <p class="travel-total">合计 {{ days }} 天，{{ total }} 元（不含按天数计算的补助，以提交后系统计算为准）</p>
    <div class="travel-actions">
      <ElButton type="primary" native-type="submit" :disabled="busy || !ready">{{ submitLabel }}</ElButton>
      <ElButton :disabled="busy" @click="emit('cancel')">取消</ElButton>
    </div>
  </form>
</template>

<style scoped>
.travel-form { display: grid; gap: 0.75rem; max-width: 46rem; }
.travel-line { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 0.5rem 0.75rem; padding: 0.75rem; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.travel-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.travel-actions .el-button, .travel-line .el-button { margin-left: 0; justify-self: start; }
.travel-line legend { padding: 0 0.4rem; }
.travel-total { margin: 0; font-weight: 600; }
</style>
