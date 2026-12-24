import type { TravelPolicy } from '../src/shared/travel-policy.js'

const urbanZone = ['沭城', '梦溪', '南湖', '十字', '七雄', '章集', '沭阳经开区', '经开区'] as const

const towns = [
  '沭城', '梦溪', '南湖', '十字', '章集', '七雄', '沭阳经开区', '经开区', '陇集', '高墟', '耿圩', '韩山', '胡集', '华冲',
  '李恒', '刘集', '龙庙', '马厂', '庙头', '钱集', '青伊湖', '桑墟', '塘沟', '潼阳', '吴集', '贤官',
  '新河', '颜集', '悦来', '扎下', '周集', '汤涧', '西圩', '张圩', '东小店',
] as const

const specialMealRates: readonly { aliases: readonly string[]; mealDaily: number }[] = [
  { aliases: ['西藏', '拉萨', '青海', '西宁', '新疆', '乌鲁木齐'], mealDaily: 120 },
]

const hotel380 = ['南京', '苏州', '无锡', '常州', '镇江'] as const
const hotel360 = ['徐州', '淮安', '盐城', '连云港', '宿迁', '扬州', '泰州', '南通'] as const

const provinceHotel: readonly [readonly string[], number][] = [
  [['北京'], 500], [['天津'], 380], [['河北', '石家庄'], 350], [['山西', '太原'], 350],
  [['内蒙古', '呼和浩特'], 350], [['辽宁', '沈阳'], 350], [['吉林', '长春'], 350],
  [['黑龙江', '哈尔滨'], 350], [['上海'], 500], [['浙江', '杭州'], 400], [['安徽', '合肥'], 350],
  [['福建', '福州'], 380], [['江西', '南昌'], 350], [['山东', '济南'], 380], [['河南', '郑州'], 380],
  [['湖北', '武汉'], 350], [['湖南', '长沙'], 350], [['广东', '广州'], 450], [['广西', '南宁'], 350],
  [['海南', '海口'], 350], [['重庆'], 370], [['四川', '成都'], 370], [['贵州', '贵阳'], 370],
  [['云南', '昆明'], 380], [['西藏', '拉萨'], 350], [['陕西', '西安'], 350], [['甘肃', '兰州'], 350],
  [['青海', '西宁'], 350], [['宁夏', '银川'], 350], [['新疆', '乌鲁木齐'], 350],
]

const cityHotel: readonly { aliases: readonly string[]; normal: number; peak?: number; months?: readonly number[] }[] = [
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

export const legacyTravelPolicy: TravelPolicy = {
  effectiveDate: '1900-01-01',
  county: '沭阳县', city: '宿迁市', province: '江苏省',
  countyAliases: ['沭阳'], cityAliases: ['宿迁', '宿城', '宿豫', '泗阳', '泗洪'],
  provinceAliases: ['江苏', ...hotel380, ...hotel360], towns, urbanZone,
  allowances: { COUNTY_OUTSIDE: [0, 40], CITY_OUTSIDE: [70, 80], PROVINCE_OUTSIDE: [100, 80], OUTSIDE_PROVINCE: [100, 80] },
  specialMealRates,
  transportDays: 2,
  hotelRates: [...cityHotel, { aliases: hotel380, normal: 380 }, { aliases: hotel360, normal: 360 },
    ...provinceHotel.map(([aliases, normal]) => ({ aliases, normal }))],
}
