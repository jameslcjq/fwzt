<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, reactive, watch } from 'vue'
import DateField from './DateField.vue'
import { calculateTravelPolicy, collectTravelAuditReminders, travelPolicyAt, type ScopeCode, type TravelPolicy } from './travel-policy'

// The travel registration form, shared by the school staff page and the public QR page.
// The public and staff forms use the county policy effective on the travel date.
export interface TravelPayload {
  applicant_name: string; department: string; transport: string; traveler_count: number; remark: string
  lines: Record<string, string | number>[]
}

const props = defineProps<{ busy: boolean; submitLabel: string; initial?: Partial<TravelPayload>; defaultTransport?: string; policies: readonly TravelPolicy[]; auditMode?: boolean }>()
const emit = defineEmits<{ submit: [payload: TravelPayload]; cancel: [] }>()

const feeFields = [
  ['transport_fee', '交通费'], ['hotel_fee', '住宿费'], ['meal_allowance', '伙食补助'], ['city_transport_fee', '市内交通'],
  ['insurance_fee', '保险费'], ['ticket_fee', '票务费'], ['meeting_fee', '会议费'],
] as const

const blankLine = () => ({ travel_date: '', start_place: '', end_place: '', purpose: '', days: '1', hotel_nights: '', ...Object.fromEntries(feeFields.map(([key]) => [key, ''])) } as Record<string, string>)
const asText = (value: unknown) => value === null || value === undefined ? '' : String(value)

interface LineTouched { meal_allowance: boolean; city_transport_fee: boolean; hotel_nights: boolean }
const makeTouched = (initial?: Record<string, string | number>): LineTouched => ({
  meal_allowance: Boolean(initial && initial.meal_allowance !== undefined && initial.meal_allowance !== ''),
  city_transport_fee: Boolean(initial && initial.city_transport_fee !== undefined && initial.city_transport_fee !== ''),
  hotel_nights: Boolean(initial && initial.hotel_nights !== undefined && initial.hotel_nights !== ''),
})

const form = reactive({
  applicant_name: props.initial?.applicant_name ?? '', department: props.initial?.department ?? '', transport: props.initial?.transport ?? props.defaultTransport ?? '',
  traveler_count: asText(props.initial?.traveler_count ?? 1), remark: props.initial?.remark ?? '',
  lines: (props.initial?.lines?.length ? props.initial.lines.map(line => Object.fromEntries(Object.entries({ ...blankLine(), ...line }).map(([key, value]) => [key, asText(value)]))) : [blankLine()]) as Record<string, string>[],
})
const touched = reactive<LineTouched[]>(
  props.initial?.lines?.length ? props.initial.lines.map(line => makeTouched(line)) : [makeTouched()],
)
type ManualScope = Exclude<ScopeCode, 'UNKNOWN'>
const scopes = reactive<Array<ManualScope | ''>>(form.lines.map(() => ''))
const choices: Array<[ManualScope, string]> = [
  ['LOCAL_STATION', '常驻地范围内'], ['COUNTY_OUTSIDE', '县内、常驻地外'], ['CITY_OUTSIDE', '市内、县外'],
  ['PROVINCE_OUTSIDE', '省内、市外'], ['OUTSIDE_PROVINCE', '省外'],
]
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
const currentPolicy = computed(() => travelPolicyAt(props.policies, today))

const money = (value: unknown) => Math.round((Number(value) || 0) * 100) / 100
const fmtMoney = (value: number) => money(value).toFixed(2)

function policyOf(index: number) {
  const line = form.lines[index]
  const rawNights = line.hotel_nights.trim()
  const travelDate = line.travel_date || today
  return calculateTravelPolicy({
    travelDate,
    startPlace: line.start_place,
    endPlace: line.end_place,
    days: Number(line.days) || 0,
    hotelNights: rawNights === '' ? null : Number(rawNights),
    hotelActual: Number(line.hotel_fee) || 0,
    travelerCount: Number(form.traveler_count) || 1,
  }, travelPolicyAt(props.policies, travelDate), scopes[index] || undefined)
}

function applyAutoLine(index: number, force = false) {
  const line = form.lines[index]
  const flags = touched[index]
  if (!line || !flags) return
  if (force) {
    flags.meal_allowance = false
    flags.city_transport_fee = false
    flags.hotel_nights = false
  }
  const result = policyOf(index)
  if (!flags.hotel_nights && result.days > 0) line.hotel_nights = String(Math.max(0, Math.floor(result.days) - 1))
  if (result.scope.code === 'UNKNOWN') {
    if (!flags.meal_allowance) line.meal_allowance = ''
    if (!flags.city_transport_fee) line.city_transport_fee = ''
    return
  }
  if (!flags.meal_allowance) line.meal_allowance = fmtMoney(result.mealTotal)
  if (!flags.city_transport_fee) line.city_transport_fee = fmtMoney(result.cityTransportTotal)
}

function onFeeInput(index: number, key: string) {
  const flags = touched[index]
  if (!flags) return
  if (key === 'meal_allowance') flags.meal_allowance = true
  else if (key === 'city_transport_fee') flags.city_transport_fee = true
}

function onNightsInput(index: number) {
  if (touched[index]) touched[index].hotel_nights = true
}

function applyTrainingTransit(index: number) {
  const line = form.lines[index]
  const flags = touched[index]
  if (!line || !flags) return
  const result = policyOf(index)
  if (result.scope.code === 'UNKNOWN') return
  const transitDays = Math.min(result.days, 2)
  flags.meal_allowance = true
  flags.city_transport_fee = true
  line.meal_allowance = fmtMoney(result.mealDaily * transitDays * result.travelerCount)
  line.city_transport_fee = fmtMoney(result.cityTransportDaily * transitDays * result.travelerCount)
}

function clearMeal(index: number) {
  const line = form.lines[index]
  const flags = touched[index]
  if (!line || !flags) return
  flags.meal_allowance = true
  line.meal_allowance = '0.00'
}

function clearCityTransport(index: number) {
  const line = form.lines[index]
  const flags = touched[index]
  if (!line || !flags) return
  flags.city_transport_fee = true
  line.city_transport_fee = '0.00'
}

function lineReminders(index: number): string[] {
  if (!props.auditMode) return []
  const line = form.lines[index]
  if (!line) return []
  return collectTravelAuditReminders({
    travelDate: line.travel_date || today,
    today,
    transport: form.transport,
    purpose: line.purpose,
    days: Number(line.days) || 0,
    hotelFee: money(line.hotel_fee),
    transportFee: money(line.transport_fee),
    mealAllowance: money(line.meal_allowance),
    result: policyOf(index),
  })
}

function addLine() {
  form.lines.push(blankLine())
  touched.push(makeTouched())
  scopes.push('')
}

function removeLine(index: number) {
  form.lines.splice(index, 1)
  touched.splice(index, 1)
  scopes.splice(index, 1)
}

function lineWarnings(index: number): string[] {
  const line = form.lines[index]
  if (!line) return []
  const result = policyOf(index)
  if (result.scope.code === 'UNKNOWN') return []
  const warnings: string[] = []
  if (result.hotelOverLimit && result.hotelExcess !== null && result.hotelLimit !== null) {
    const basis = result.hotelDailyLimit !== null ? `，按 ${result.hotelDailyLimit} 元/人/晚 × ${result.hotelNights} 晚 × ${result.travelerCount} 人` : ''
    warnings.push(`住宿费超标 ${fmtMoney(result.hotelExcess)} 元（限额 ${fmtMoney(result.hotelLimit)} 元${basis}）`)
  }
  if (money(line.meal_allowance) > result.mealTotal + 0.005) {
    warnings.push(`伙食补助超标 ${fmtMoney(money(line.meal_allowance) - result.mealTotal)} 元（标准 ${fmtMoney(result.mealTotal)} 元）`)
  }
  if (money(line.city_transport_fee) > result.cityTransportFullCap + 0.005) {
    warnings.push(`市内交通费超标 ${fmtMoney(money(line.city_transport_fee) - result.cityTransportFullCap)} 元（标准 ${fmtMoney(result.cityTransportFullCap)} 元）`)
  }
  return warnings
}

const allWarnings = computed(() =>
  form.lines.flatMap((_, index) => lineWarnings(index).map(msg => `第 ${index + 1} 条：${msg}`)),
)

watch(
  () => [props.policies, form.traveler_count, form.lines.map(l => `${l.start_place}|${l.end_place}|${l.days}|${l.travel_date}`), scopes.slice()],
  () => {
    for (let i = 0; i < form.lines.length; i += 1) applyAutoLine(i, false)
  },
)

const total = computed(() => money(form.lines.reduce((sum, line) => sum + feeFields.reduce((inner, [key]) => inner + money(line[key]), 0), 0)))
const days = computed(() => money(form.lines.reduce((sum, line) => sum + (Number(line.days) || 0), 0)))
const ready = computed(() => form.applicant_name.trim() !== '' && form.lines.length > 0 && form.lines.every((line, index) =>
  line.start_place.trim() && line.end_place.trim() && line.purpose.trim() && Number(line.days) > 0 &&
  (!travelPolicyAt(props.policies, line.travel_date || today) || policyOf(index).scope.code !== 'UNKNOWN')))

function submit() {
  if (!ready.value || allWarnings.value.length > 0) return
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
      <div class="ui-field"><label :for="'tl-start-' + index">起点<small>（必填）</small></label><ElInput :id="'tl-start-' + index" v-model="line.start_place" :placeholder="currentPolicy?.county || '填写出发地点'" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-end-' + index">讫点<small>（必填）</small></label><ElInput :id="'tl-end-' + index" v-model="line.end_place" :placeholder="currentPolicy?.city || '填写到达地点'" :disabled="busy" /></div>
      <div v-if="line.end_place && travelPolicyAt(policies, line.travel_date || today) && (scopes[index] || policyOf(index).scope.code === 'UNKNOWN')" class="ui-field">
        <label :for="'tl-scope-' + index">出差范围</label>
        <select :id="'tl-scope-' + index" v-model="scopes[index]" :disabled="busy">
          <option value="">无法识别地点，请选择范围</option>
          <option v-for="[value, label] in choices" :key="value" :value="value">{{ label }}</option>
        </select>
      </div>
      <div class="ui-field"><label :for="'tl-purpose-' + index">事由<small>（必填）</small></label><ElInput :id="'tl-purpose-' + index" v-model="line.purpose" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-days-' + index">天数</label><ElInput :id="'tl-days-' + index" v-model="line.days" type="number" min="0" step="0.5" :disabled="busy" /></div>
      <div class="ui-field"><label :for="'tl-nights-' + index">住宿晚数<small>（默认天数减一）</small></label><ElInput :id="'tl-nights-' + index" v-model="line.hotel_nights" type="number" min="0" :disabled="busy" @input="onNightsInput(index)" /></div>
      <div v-for="[key, label] in feeFields" :key="key" class="ui-field"><label :for="'tl-' + key + '-' + index">{{ label }}（元）</label>
        <ElInput :id="'tl-' + key + '-' + index" v-model="line[key]" type="number" min="0" step="0.01" :disabled="busy" @input="onFeeInput(index, key)" /></div>
      <p v-if="lineWarnings(index).length" class="line-warn" role="alert">{{ lineWarnings(index).join('；') }}</p>
      <div v-if="auditMode && lineReminders(index).length" class="line-remind" role="note">
        <strong>审核提醒：</strong>
        <ul>
          <li v-for="(tip, tipIdx) in lineReminders(index)" :key="tipIdx">{{ tip }}</li>
        </ul>
      </div>
      <div class="line-actions">
        <ElButton size="small" :disabled="busy || policyOf(index).scope.code === 'UNKNOWN'" @click="applyAutoLine(index, true)">按标准重填补助</ElButton>
        <template v-if="auditMode">
          <ElButton size="small" plain :disabled="busy || policyOf(index).scope.code === 'UNKNOWN'" @click="applyTrainingTransit(index)">培训包食宿（仅算在途）</ElButton>
          <ElButton size="small" plain :disabled="busy" @click="clearMeal(index)">公务接待（伙食清零）</ElButton>
          <ElButton size="small" plain :disabled="busy" @click="clearCityTransport(index)">单位派车（交通清零）</ElButton>
        </template>
        <ElButton v-if="form.lines.length > 1" size="small" :disabled="busy" @click="removeLine(index)">删除这一条</ElButton>
      </div>
    </fieldset>
    <ElButton :disabled="busy || form.lines.length >= 50" @click="addLine">增加一条明细</ElButton>
    <div class="ui-field"><label for="tf-remark">备注</label><ElInput id="tf-remark" v-model="form.remark" type="textarea" :rows="2" maxlength="500" :disabled="busy" /></div>
    <p v-if="auditMode" class="audit-checklist"><strong>必齐附件核对：</strong>① 通知/文件　② 事前已审批《出差审批表》　③《差旅费报销单》　④ 交通/住宿原始票据　⑤ 付款结算凭证（纯定额包干无消费票据的留存转账回单）。</p>
    <p class="travel-total">合计 {{ days }} 天，{{ total }} 元（伙食补助与市内交通费按地点、天数与人数自动填入，可手改或改为 0）</p>
    <p v-if="allWarnings.length" class="line-warn" role="alert">存在超标费用（共 {{ allWarnings.length }} 项），请修改至标准以内后再提交。</p>
    <div class="travel-actions">
      <ElButton type="primary" native-type="submit" :disabled="busy || !ready || allWarnings.length > 0">{{ submitLabel }}</ElButton>
      <ElButton :disabled="busy" @click="emit('cancel')">取消</ElButton>
    </div>
  </form>
</template>

<style scoped>
.travel-form { display: grid; gap: 0.75rem; max-width: 46rem; }
.travel-line { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 0.5rem 0.75rem; padding: 0.75rem; border: 1px solid var(--ui-border-strong); border-radius: var(--ui-control-radius); }
.line-warn { grid-column: 1 / -1; margin: 0; padding: 0.45rem 0.65rem; border-radius: 6px; background: #fef2f2; border: 1px solid #fecaca; color: #b91c1c; font-size: 0.875rem; }
.line-remind { grid-column: 1 / -1; margin: 0; padding: 0.45rem 0.65rem; border-radius: 6px; background: #fffbeb; border: 1px solid #fde68a; color: #92400e; font-size: 0.85rem; }
.line-remind ul { margin: 0.25rem 0 0; padding-left: 1.15rem; display: grid; gap: 0.15rem; }
.audit-checklist { margin: 0; padding: 0.5rem 0.7rem; border-radius: 6px; background: #f8fafc; border: 1px solid #e2e8f0; color: #334155; font-size: 0.84rem; line-height: 1.5; }
.line-actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 0.5rem; }
.travel-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.travel-actions .el-button, .line-actions .el-button { margin-left: 0; justify-self: start; }
.travel-line legend { padding: 0 0.4rem; }
.travel-total { margin: 0; font-weight: 600; }
</style>
