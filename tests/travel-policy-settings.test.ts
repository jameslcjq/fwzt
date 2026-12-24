import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legacyTravelPolicy } from '../ops/travel-policy-bootstrap.js'
import { openPlatformDatabase, latestMigrationVersion } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { createTravelPolicySettings } from '../src/server/travel/policy-settings.js'
import { calculateTravelPolicy, collectTravelAuditReminders, travelPolicyAt } from '../src/shared/travel-policy.js'

test('county travel rates change on the travel date and unknown destinations need selection', t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: 'dummy', name: '虚构县', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const settings = createTravelPolicySettings(db, () => Date.parse('2026-12-11'))
  assert.deepEqual(settings.list(), [])
  const first = { ...legacyTravelPolicy, effectiveDate: '2026-01-01', county: '虚构县', city: '虚构市', province: '虚构省',
    countyAliases: ['虚构县'], cityAliases: ['邻县'], provinceAliases: ['邻市'], towns: ['第一镇', '第二镇'], urbanZone: ['城关', '经开区'] }
  const second = { ...first, effectiveDate: '2026-10-01', allowances: { ...first.allowances, COUNTY_OUTSIDE: [50, 60] as const } }
  const actor = { uid: null, name: '虚构管理员' }
  settings.add(first, actor)
  settings.add(second, actor)
  assert.throws(() => settings.add(second, actor), /已有政策/)
  const input = { travelDate: '2026-09-30', startPlace: '第一镇', endPlace: '第二镇', days: 3 }
  const result = calculateTravelPolicy(input, travelPolicyAt(settings.list(), input.travelDate))
  assert.deepEqual([result.mealTotal, result.cityTransportTotal], [0, 80])
  const later = { ...input, travelDate: '2026-10-01' }
  const active = travelPolicyAt(settings.list(), later.travelDate)
  assert.equal(calculateTravelPolicy(later, active).mealTotal, 150)
  const unknown = { ...later, endPlace: '无法识别的目的地' }
  assert.equal(calculateTravelPolicy(unknown, active).scope.code, 'UNKNOWN')
  assert.equal(calculateTravelPolicy(unknown, active, 'OUTSIDE_PROVINCE').mealTotal, 300)
})

test('urban resident zone, county 0+40 rule, special 120 meal areas, and audit reminders', () => {
  // 1. County outside: 0 meal + 40 transport
  const townTrip = calculateTravelPolicy(
    { travelDate: '2026-12-15', startPlace: '塘沟高中', endPlace: '沭阳经开区', days: 1 },
    legacyTravelPolicy,
  )
  assert.equal(townTrip.scope.code, 'COUNTY_OUTSIDE')
  assert.deepEqual([townTrip.mealDaily, townTrip.cityTransportDaily, townTrip.mealTotal, townTrip.cityTransportTotal], [0, 40, 0, 40])

  // 2. Urban zone to urban zone => LOCAL_STATION (0 + 0)
  const urbanTrip = calculateTravelPolicy(
    { travelDate: '2026-12-15', startPlace: '沭城街道', endPlace: '南湖街道', days: 1 },
    legacyTravelPolicy,
  )
  assert.equal(urbanTrip.scope.code, 'LOCAL_STATION')
  assert.deepEqual([urbanTrip.mealTotal, urbanTrip.cityTransportTotal], [0, 0])

  const urbanToZone = calculateTravelPolicy(
    { travelDate: '2026-12-15', startPlace: '梦溪', endPlace: '沭阳经开区', days: 1 },
    legacyTravelPolicy,
  )
  assert.equal(urbanToZone.scope.code, 'LOCAL_STATION')

  // 3. Tibet / Qinghai / Xinjiang => 120 meal allowance
  const tibetTrip = calculateTravelPolicy(
    { travelDate: '2026-07-10', startPlace: '塘沟', endPlace: '拉萨', days: 3, hotelNights: 2, hotelActual: 1000 },
    legacyTravelPolicy,
  )
  assert.equal(tibetTrip.scope.code, 'OUTSIDE_PROVINCE')
  assert.equal(tibetTrip.mealDaily, 120)
  assert.equal(tibetTrip.mealTotal, 360)
  assert.equal(tibetTrip.hotelDailyLimit, 530)
  assert.equal(tibetTrip.hotelOverLimit, false)

  // 4. Soft audit reminders (half-day, training, flight, hotel, transport, overdue > 7 days)
  const nanjingTraining = calculateTravelPolicy(
    { travelDate: '2026-12-01', startPlace: '塘沟', endPlace: '南京', days: 4.5, hotelNights: 3, hotelActual: 900 },
    legacyTravelPolicy,
  )
  const tips = collectTravelAuditReminders({
    travelDate: '2026-12-01',
    today: '2026-12-20',
    transport: '飞机',
    purpose: '参加省级骨干教师培训',
    days: 4.5,
    hotelFee: 900,
    transportFee: 600,
    mealAllowance: 450,
    result: nanjingTraining,
  })
  assert.ok(tips.some(t => t.includes('4.5 天')))
  assert.ok(tips.some(t => t.includes('培训/会议')))
  assert.ok(tips.some(t => t.includes('飞机')))
  assert.ok(tips.some(t => t.includes('正规住宿发票')))
  assert.ok(tips.some(t => t.includes('不含出租车票')))
  assert.ok(tips.some(t => t.includes('一周内')))
})
