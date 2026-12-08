// Ported from legacy travel-web/public/travel-policy.js (沭财字〔2016〕44号).
// Shared by both the public QR registration page and the school staff travel editor.

const SHUYANG_TOWNS = [
  '沭城', '梦溪', '南湖', '十字', '章集', '七雄', '陇集', '高墟', '耿圩', '韩山', '胡集', '华冲',
  '李恒', '刘集', '龙庙', '马厂', '庙头', '钱集', '青伊湖', '桑墟', '塘沟', '潼阳', '吴集', '贤官',
  '新河', '颜集', '悦来', '扎下', '周集', '汤涧', '西圩', '张圩', '东小店',
] as const

const JIANGSU_380 = ['南京', '苏州', '无锡', '常州', '镇江'] as const
const JIANGSU_360 = ['徐州', '淮安', '盐城', '连云港', '宿迁', '扬州', '泰州', '南通'] as const

const PROVINCE_HOTEL: readonly [readonly string[], number][] = [
  [['北京'], 500], [['天津'], 380], [['河北', '石家庄'], 350], [['山西', '太原'], 350],
  [['内蒙古', '呼和浩特'], 350], [['辽宁', '沈阳'], 350], [['吉林', '长春'], 350],
  [['黑龙江', '哈尔滨'], 350], [['上海'], 500], [['浙江', '杭州'], 400], [['安徽', '合肥'], 350],
  [['福建', '福州'], 380], [['江西', '南昌'], 350], [['山东', '济南'], 380], [['河南', '郑州'], 380],
  [['湖北', '武汉'], 350], [['湖南', '长沙'], 350], [['广东', '广州'], 450], [['广西', '南宁'], 350],
  [['海南', '海口'], 350], [['重庆'], 370], [['四川', '成都'], 370], [['贵州', '贵阳'], 370],
  [['云南', '昆明'], 380], [['西藏', '拉萨'], 350], [['陕西', '西安'], 350], [['甘肃', '兰州'], 350],
  [['青海', '西宁'], 350], [['宁夏', '银川'], 350], [['新疆', '乌鲁木齐'], 350],
]

const CITY_HOTEL: readonly { aliases: readonly string[]; normal: number; peak?: number; months?: readonly number[] }[] = [
  { aliases: ['大连'], normal: 350, peak: 420, months: [7, 8, 9] },
  { aliases: ['哈尔滨'], normal: 350, peak: 420, months: [7, 8, 9] },
  { aliases: ['青岛'], normal: 380, peak: 450, months: [7, 8, 9] },
  { aliases: ['宁波'], normal: 350 },
  { aliases: ['厦门'], normal: 400 },
  { aliases: ['深圳'], normal: 450 },
  { aliases: ['海口', '海南'], normal: 350, peak: 450, months: [11, 12, 1, 2] },
  { aliases: ['拉萨', '西藏'], normal: 350, peak: 530, months: [6, 7, 8, 9] },
  { aliases: ['西宁', '青海'], normal: 350, peak: 530, months: [6, 7, 8, 9] },
]

export type ScopeCode = 'UNKNOWN' | 'LOCAL_STATION' | 'COUNTY_OUTSIDE' | 'SUQIAN_OUTSIDE' | 'JIANGSU_OUTSIDE' | 'OUTSIDE_JIANGSU'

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

function townOf(place: string): string {
  const text = clean(place)
  return SHUYANG_TOWNS.find(name => text.includes(name)) ?? ''
}

function isShuyang(place: string): boolean {
  const text = clean(place)
  return text.includes('沭阳') || Boolean(townOf(text))
}

function isSuqian(place: string): boolean {
  const text = clean(place)
  return isShuyang(text) || ['宿迁', '宿城', '宿豫', '泗阳', '泗洪'].some(name => text.includes(name))
}

function isJiangsu(place: string): boolean {
  const text = clean(place)
  return isSuqian(text) || text.includes('江苏') || [...JIANGSU_380, ...JIANGSU_360].some(name => text.includes(name))
}

export function classifyTravelScope(startPlace: string, endPlace: string): { code: ScopeCode; label: string } {
  const start = clean(startPlace)
  const end = clean(endPlace)
  if (!end) return { code: 'UNKNOWN', label: '待判断' }
  if (isShuyang(end)) {
    const startTown = townOf(start)
    const endTown = townOf(end)
    if (startTown && endTown && startTown === endTown) return { code: 'LOCAL_STATION', label: '常驻地范围内' }
    return { code: 'COUNTY_OUTSIDE', label: '沭阳县内、常驻地外' }
  }
  if (isSuqian(end)) return { code: 'SUQIAN_OUTSIDE', label: '宿迁市内、沭阳县外' }
  if (isJiangsu(end)) return { code: 'JIANGSU_OUTSIDE', label: '江苏省内、宿迁市外' }
  return { code: 'OUTSIDE_JIANGSU', label: '江苏省外' }
}

function allowanceForScope(code: ScopeCode): { mealDaily: number; cityTransportDaily: number } {
  switch (code) {
    case 'COUNTY_OUTSIDE': return { mealDaily: 30, cityTransportDaily: 40 }
    case 'SUQIAN_OUTSIDE': return { mealDaily: 70, cityTransportDaily: 80 }
    case 'JIANGSU_OUTSIDE':
    case 'OUTSIDE_JIANGSU': return { mealDaily: 100, cityTransportDaily: 80 }
    default: return { mealDaily: 0, cityTransportDaily: 0 }
  }
}

function monthFromDate(dateText: string): number {
  const m = /^\d{4}-(\d{2})-\d{2}$/.exec(dateText.trim())
  return m ? Number(m[1]) : 0
}

function hotelRate(place: string, dateText: string): { daily: number } | null {
  const text = clean(place)
  const month = monthFromDate(dateText)
  if (!text || isShuyang(text)) return null
  for (const city of CITY_HOTEL) {
    if (city.aliases.some(name => text.includes(name))) {
      const peak = Boolean(city.peak && city.months?.includes(month))
      return { daily: peak && city.peak ? city.peak : city.normal }
    }
  }
  if (JIANGSU_380.some(name => text.includes(name))) return { daily: 380 }
  if (JIANGSU_360.some(name => text.includes(name))) return { daily: 360 }
  for (const [aliases, rate] of PROVINCE_HOTEL) {
    if (aliases.some(name => text.includes(name))) return { daily: rate }
  }
  return null
}

export function calculateTravelPolicy(input: {
  travelDate: string
  startPlace: string
  endPlace: string
  days: number
  hotelNights?: number | null
  hotelActual?: number
  travelerCount?: number
}): TravelPolicyResult {
  const days = Math.max(0, Number.isFinite(input.days) ? input.days : 0)
  const scope = classifyTravelScope(input.startPlace, input.endPlace)
  const allowance = allowanceForScope(scope.code)
  const travelerCount = Math.max(1, Math.round(Number(input.travelerCount) || 1))
  const defaultNights = Math.max(0, Math.floor(days) - 1)
  const hotelNights = input.hotelNights !== undefined && input.hotelNights !== null && Number.isFinite(input.hotelNights)
    ? Math.max(0, input.hotelNights)
    : defaultNights
  const hotel = hotelRate(input.endPlace, input.travelDate)
  const hotelActual = Math.max(0, Number(input.hotelActual) || 0)
  const hotelLimit = hotel ? money(hotel.daily * hotelNights * travelerCount) : null
  const hotelExcess = hotelLimit === null ? null : money(Math.max(0, hotelActual - hotelLimit))

  return {
    days,
    scope,
    hotelNights,
    travelerCount,
    mealDaily: allowance.mealDaily,
    mealTotal: money(allowance.mealDaily * days * travelerCount),
    cityTransportDaily: allowance.cityTransportDaily,
    // 学校填报默认仅补往返（同日 1 天、跨日 2 天）；公务出差可手填全程金额。
    cityTransportTotal: money(allowance.cityTransportDaily * Math.min(days, 2) * travelerCount),
    cityTransportFullCap: money(allowance.cityTransportDaily * days * travelerCount),
    hotelDailyLimit: hotel ? hotel.daily : null,
    hotelLimit,
    hotelActual,
    hotelExcess,
    hotelOverLimit: hotelExcess !== null && hotelExcess > 0,
  }
}
