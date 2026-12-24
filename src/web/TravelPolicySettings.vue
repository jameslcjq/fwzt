<script setup lang="ts">
import { ElButton, ElInput } from 'element-plus'
import { computed, onMounted, ref } from 'vue'
import DateField from './DateField.vue'
import { reimbursableTravelScopes, type TravelPolicy } from '../shared/travel-policy'

const emit = defineEmits<{ close: []; expired: [] }>()
const policies = ref<TravelPolicy[]>([])
const busy = ref(false)
const error = ref('')
const saved = ref(false)
const latest = computed(() => policies.value.at(-1))
const draft = ref<{ date: string; county: string; city: string; province: string; countyAliases: string; cityAliases: string;
  provinceAliases: string; towns: string; urbanZone: string; days: string; amounts: string[][]; specialMeals: string; hotels: string }>()
const scopes = ['县内、常驻地外', '市内、县外', '省内、市外', '省外']
const split = (text: string) => text.split(/[,，、\n]/).map(value => value.trim()).filter(Boolean)

function edit() {
  saved.value = false
  const p = latest.value
  draft.value = { date: '', county: p?.county ?? '', city: p?.city ?? '', province: p?.province ?? '',
    countyAliases: p?.countyAliases.join('、') ?? '', cityAliases: p?.cityAliases.join('、') ?? '',
    provinceAliases: p?.provinceAliases.join('、') ?? '', towns: p?.towns.join('、') ?? '',
    urbanZone: p?.urbanZone?.join('、') ?? '',
    days: p?.transportDays != null ? String(p.transportDays) : '',
    amounts: reimbursableTravelScopes.map(scope => p ? p.allowances[scope].map(String) : ['', '']),
    specialMeals: p?.specialMealRates?.map(row => `${row.aliases.join('、')} | ${row.mealDaily}`).join('\n') ?? '',
    hotels: p?.hotelRates.map(row => [row.aliases.join('、'), row.normal, row.peak ?? '', row.months?.join('、') ?? ''].join(' | ')).join('\n') ?? '',
  }
}

async function run(payload?: unknown) {
  busy.value = true; error.value = ''
  try {
    const response = await fetch('/api/platform/hr-settings/travel-policies', { credentials: 'same-origin', cache: 'no-store',
      ...(payload ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}) })
    if (response.status === 401) { emit('expired'); return }
    const data = await response.json() as { policies?: TravelPolicy[]; message?: string }
    if (!response.ok || !Array.isArray(data.policies)) throw new Error(data.message || '读取或保存差旅政策失败')
    policies.value = data.policies
    if (payload) { draft.value = undefined; saved.value = true }
  } catch (failure) { error.value = failure instanceof Error ? failure.message : '读取或保存差旅政策失败' }
  finally { busy.value = false }
}

function save() {
  const p = draft.value
  if (!p) return
  const hotelRates = p.hotels.split('\n').filter(line => line.trim()).map(line => {
    const [names, normal, peak, months] = line.split('|').map(part => part.trim())
    return { aliases: split(names), normal: normal ? Number(normal) : null,
      ...(peak || months ? { peak: peak ? Number(peak) : null, months: split(months ?? '').map(Number) } : {}) }
  })
  const specialMealRates = p.specialMeals.split('\n').filter(line => line.trim()).map(line => {
    const [names, mealDaily] = line.split('|').map(part => part.trim())
    return { aliases: split(names), mealDaily: mealDaily ? Number(mealDaily) : null }
  })
  const urbanZone = split(p.urbanZone)
  void run({ effectiveDate: p.date, county: p.county.trim(), city: p.city.trim(), province: p.province.trim(),
    countyAliases: split(p.countyAliases), cityAliases: split(p.cityAliases), provinceAliases: split(p.provinceAliases), towns: split(p.towns),
    ...(urbanZone.length ? { urbanZone } : {}),
    ...(specialMealRates.length ? { specialMealRates } : {}),
    transportDays: p.days.trim() ? Number(p.days) : null, hotelRates,
    allowances: Object.fromEntries(reimbursableTravelScopes.map((scope, i) => [scope, p.amounts[i].map(value => value.trim() ? Number(value) : null)])),
  })
}
onMounted(() => { void run() })
</script>

<template>
  <section class="ui-panel policy-panel">
    <header class="ui-panel-head"><h1>区县差旅政策</h1><ElButton @click="emit('close')">返回首页</ElButton></header>
    <p v-if="policies.length">已配置 {{ policies.length }} 版政策，最近版本从 {{ latest?.effectiveDate }} 起生效。</p>
    <p v-else>本区县尚未配置差旅政策。</p>
    <p v-if="error" class="ui-error" role="alert">{{ error }}</p>
    <p v-if="saved" role="status">差旅政策已保存。</p>
    <ElButton v-if="!draft" type="primary" :disabled="busy" @click="edit">新增生效版本</ElButton>
    <form v-else class="policy-form" @submit.prevent="save">
      <label>生效日期 <DateField id="travel-policy-effective-date" v-model="draft.date" /></label>
      <label>区县名称 <ElInput v-model="draft.county" required /></label>
      <label>市名称 <ElInput v-model="draft.city" required /></label>
      <label>省名称 <ElInput v-model="draft.province" required /></label>
      <label>区县别称 <ElInput v-model="draft.countyAliases" placeholder="用顿号分隔" /></label>
      <label>市内区县或地名别称 <ElInput v-model="draft.cityAliases" placeholder="用顿号分隔" /></label>
      <label>省内城市或地名别称 <ElInput v-model="draft.provinceAliases" placeholder="用顿号分隔" /></label>
      <label>本区县乡镇 <ElInput v-model="draft.towns" placeholder="用顿号分隔" /></label>
      <label>城区常驻片区（片区内互去不报差旅） <ElInput v-model="draft.urbanZone" placeholder="用顿号分隔，如：城关街道、开发区" /></label>
      <fieldset v-for="(name, i) in scopes" :key="name">
        <legend>{{ name }}</legend>
        <label>伙食补助（元/人/天） <ElInput v-model="draft.amounts[i][0]" type="number" min="0" step="0.01" required /></label>
        <label>市内交通（元/人/天） <ElInput v-model="draft.amounts[i][1]" type="number" min="0" step="0.01" required /></label>
      </fieldset>
      <label>特殊地区伙食补助（元/人/天，选填） <ElInput v-model="draft.specialMeals" type="textarea" :rows="2" placeholder="每行：目的地别称 | 元/人/天，如：西藏、拉萨、青海、西宁、新疆、乌鲁木齐 | 120" /></label>
      <label>市内交通默认计费天数上限 <ElInput v-model="draft.days" type="number" min="1" placeholder="留空按全程天数" /></label>
      <label>住宿限额（元/人/晚） <ElInput v-model="draft.hotels" type="textarea" :rows="8" placeholder="每行：目的地别称 | 平时限额 | 旺季限额 | 旺季月份。无旺季可省略后两项。" /></label>
      <div><ElButton type="primary" native-type="submit" :disabled="busy">保存新版本</ElButton><ElButton :disabled="busy" @click="draft = undefined">取消</ElButton></div>
    </form>
  </section>
</template>

<style scoped>
.policy-form { display: grid; gap: .75rem; max-width: 40rem; }
.policy-form label { display: grid; gap: .25rem; }
.policy-form fieldset { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
</style>
