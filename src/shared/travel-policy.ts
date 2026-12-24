export const reimbursableTravelScopes = ['COUNTY_OUTSIDE', 'CITY_OUTSIDE', 'PROVINCE_OUTSIDE', 'OUTSIDE_PROVINCE'] as const
type ReimbursableScope = typeof reimbursableTravelScopes[number]
export type ScopeCode = 'UNKNOWN' | 'LOCAL_STATION' | ReimbursableScope

export interface TravelPolicy {
  effectiveDate: string
  county: string
  city: string
  province: string
  countyAliases: readonly string[]
  cityAliases: readonly string[]
  provinceAliases: readonly string[]
  towns: readonly string[]
  urbanZone?: readonly string[]
  allowances: Record<ReimbursableScope, readonly [meal: number, transport: number]>
  specialMealRates?: readonly { aliases: readonly string[]; mealDaily: number }[]
  transportDays: number | null
  hotelRates: readonly { aliases: readonly string[]; normal: number; peak?: number; months?: readonly number[] }[]
}

export function travelPolicyAt(policies: readonly TravelPolicy[], date: string): TravelPolicy | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  return policies.reduce<TravelPolicy | undefined>((best, policy) =>
    policy.effectiveDate <= date && (!best || policy.effectiveDate > best.effectiveDate) ? policy : best, undefined)
}

export interface TravelPolicyResult {
  days: number
  scope: { code: ScopeCode; label: string }
  hotelNights: number
  travelerCount: number
  mealDaily: number
  mealTotal: number
  cityTransportDaily: number
  cityTransportTotal: number
  cityTransportFullCap: number
  hotelDailyLimit: number | null
  hotelLimit: number | null
  hotelActual: number
  hotelExcess: number | null
  hotelOverLimit: boolean
}

const clean = (value: unknown) => String(value ?? '').replace(/\s+/g, '').trim()
const money = (value: number) => Math.round((Number.isFinite(value) ? value : 0) * 100) / 100

export function classifyTravelScope(startPlace: string, endPlace: string, policy?: TravelPolicy): { code: ScopeCode; label: string } {
  const start = clean(startPlace)
  const end = clean(endPlace)
  if (!end || !policy) return { code: 'UNKNOWN', label: '待判断' }
  const contains = (text: string, aliases: readonly string[]) => aliases.some(alias => text.includes(alias))
  const urbanZone = policy.urbanZone ?? []
  if (urbanZone.length > 0 && contains(end, urbanZone)) {
    if (contains(start, urbanZone)) return { code: 'LOCAL_STATION', label: '常驻地范围内' }
    return { code: 'COUNTY_OUTSIDE', label: policy.county + '内、常驻地外' }
  }
  const town = (text: string) => policy.towns.find(alias => text.includes(alias))
  const endTown = town(end)
  if (contains(end, [policy.county, ...policy.countyAliases]) || endTown) {
    if (endTown && endTown === town(start)) return { code: 'LOCAL_STATION', label: '常驻地范围内' }
    return { code: 'COUNTY_OUTSIDE', label: policy.county + '内、常驻地外' }
  }
  if (contains(end, [policy.city, ...policy.cityAliases])) return { code: 'CITY_OUTSIDE', label: policy.city + '内、' + policy.county + '外' }
  if (contains(end, [policy.province, ...policy.provinceAliases])) return { code: 'PROVINCE_OUTSIDE', label: policy.province + '内、' + policy.city + '外' }
  if (policy.hotelRates.some(rate => contains(end, rate.aliases))) return { code: 'OUTSIDE_PROVINCE', label: policy.province + '外' }
  return { code: 'UNKNOWN', label: '待人工确认' }
}

function hotelRate(place: string, date: string, policy: TravelPolicy | undefined, scope: ScopeCode): number | null {
  if (!policy || scope === 'LOCAL_STATION' || scope === 'COUNTY_OUTSIDE') return null
  const month = Number(date.slice(5, 7))
  const rate = policy.hotelRates.find(rate => rate.aliases.some(alias => clean(place).includes(alias)))
  if (!rate) return null
  return rate.peak !== undefined && rate.months?.includes(month) ? rate.peak : rate.normal
}

export function calculateTravelPolicy(input: {
  travelDate: string
  startPlace: string
  endPlace: string
  days: number
  hotelNights?: number | null
  hotelActual?: number
  travelerCount?: number
}, policy?: TravelPolicy, selectedScope?: ReimbursableScope | 'LOCAL_STATION'): TravelPolicyResult {
  const days = Math.max(0, Number.isFinite(input.days) ? input.days : 0)
  const inferred = classifyTravelScope(input.startPlace, input.endPlace, policy)
  const scope = policy && selectedScope ? { code: selectedScope, label: '人工选择' } : inferred
  const [baseMealDaily, cityTransportDaily] = policy && scope.code !== 'UNKNOWN' && scope.code !== 'LOCAL_STATION'
    ? policy.allowances[scope.code] : [0, 0]
  const specialMeal = policy && scope.code !== 'UNKNOWN' && scope.code !== 'LOCAL_STATION'
    ? policy.specialMealRates?.find(row => row.aliases.some(alias => clean(input.endPlace).includes(alias)))?.mealDaily
    : undefined
  const mealDaily = specialMeal ?? baseMealDaily
  const travelerCount = Math.max(1, Math.round(Number(input.travelerCount) || 1))
  const defaultNights = Math.max(0, Math.floor(days) - 1)
  const hotelNights = input.hotelNights !== undefined && input.hotelNights !== null && Number.isFinite(input.hotelNights)
    ? Math.max(0, input.hotelNights)
    : defaultNights
  const hotel = hotelRate(input.endPlace, input.travelDate, policy, scope.code)
  const hotelActual = Math.max(0, Number(input.hotelActual) || 0)
  const hotelLimit = hotel ? money(hotel * hotelNights * travelerCount) : null
  const hotelExcess = hotelLimit === null ? null : money(Math.max(0, hotelActual - hotelLimit))

  return {
    days,
    scope,
    hotelNights,
    travelerCount,
    mealDaily: mealDaily,
    mealTotal: money(mealDaily * days * travelerCount),
    cityTransportDaily: cityTransportDaily,
    // 学校填报默认仅补往返（同日 1 天、跨日 2 天）；公务出差可手填全程金额。
    cityTransportTotal: money(cityTransportDaily * Math.min(days, policy?.transportDays ?? days) * travelerCount),
    cityTransportFullCap: money(cityTransportDaily * days * travelerCount),
    hotelDailyLimit: hotel,
    hotelLimit,
    hotelActual,
    hotelExcess,
    hotelOverLimit: hotelExcess !== null && hotelExcess > 0,
  }
}

export function collectTravelAuditReminders(input: {
  travelDate: string
  today: string
  transport: string
  purpose: string
  days: number
  hotelFee: number
  transportFee: number
  mealAllowance: number
  result: TravelPolicyResult
}): string[] {
  const reminders: string[] = []
  const { days, result } = input
  if (days > 0 && Math.abs(days - Math.round(days)) > 1e-6) {
    reminders.push(`制度按自然日历整天计发（当天往返按 1 天），当前为 ${days} 天，请核对是否按半天核发`)
  }
  if (/(培训|会议|学习|研讨|研修|论坛)/.test(input.purpose) && days > 2 && result.mealDaily > 0) {
    const transitCap = money(result.mealDaily * Math.min(days, 2) * result.travelerCount)
    if (input.mealAllowance > transitCap + 0.005) {
      reminders.push('事由涉及培训/会议：如主办方统一安排食宿，期间不报食宿与市内交通，仅报往返在途（可点下方「培训包食宿」一键核减）')
    }
  }
  if (/(飞机|航班|机票|民航)/.test(`${input.transport} ${input.purpose}`)) {
    reminders.push('乘坐飞机须经单位主要领导批准（限经济舱）')
  }
  if (input.hotelFee > 0) {
    if (result.scope.code === 'COUNTY_OUTSIDE' || result.scope.code === 'LOCAL_STATION') {
      reminders.push('县内出差一般不报销住宿费，请确认是否确需住宿并核验正规住宿发票')
    } else {
      reminders.push('请核验正规住宿发票（抬头为学校全称、无票不报、超限额部分自理）')
    }
  }
  if (input.transportFee > 0) {
    reminders.push('城市间交通费凭票据实报销（不含出租车票与旅游车票）')
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(input.travelDate) && /^\d{4}-\d{2}-\d{2}$/.test(input.today)) {
    const startMs = Date.parse(input.travelDate + 'T00:00:00Z')
    const todayMs = Date.parse(input.today + 'T00:00:00Z')
    if (Number.isFinite(startMs) && Number.isFinite(todayMs)) {
      const endMs = startMs + Math.max(0, Math.ceil(days) - 1) * 86_400_000
      const overdueDays = Math.floor((todayMs - endMs) / 86_400_000)
      if (overdueDays > 7) {
        reminders.push(`出差结束已过 ${overdueDays} 天，制度要求出差结束后一周内办理报销`)
      }
    }
  }
  return reminders
}
