import assert from 'node:assert/strict'
import { test } from 'node:test'
import { legacyTravelPolicy } from '../ops/travel-policy-bootstrap.js'
import { openPlatformDatabase, latestMigrationVersion } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { createTravelPolicySettings } from '../src/server/travel/policy-settings.js'
import { calculateTravelPolicy, travelPolicyAt } from '../src/shared/travel-policy.js'

test('county travel rates change on the travel date and unknown destinations need selection', t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: 'dummy', name: '虚构县', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const settings = createTravelPolicySettings(db, () => Date.parse('2026-12-11'))
  assert.deepEqual(settings.list(), [])
  const first = { ...legacyTravelPolicy, effectiveDate: '2026-01-01', county: '虚构县', city: '虚构市', province: '虚构省',
    countyAliases: ['虚构县'], cityAliases: ['邻县'], provinceAliases: ['邻市'], towns: ['第一镇', '第二镇'] }
  const second = { ...first, effectiveDate: '2026-10-01', allowances: { ...first.allowances, COUNTY_OUTSIDE: [50, 60] } }
  const actor = { uid: null, name: '虚构管理员' }
  settings.add(first, actor)
  settings.add(second, actor)
  assert.throws(() => settings.add(second, actor), /已有政策/)
  const input = { travelDate: '2026-09-30', startPlace: '第一镇', endPlace: '第二镇', days: 3 }
  const result = calculateTravelPolicy(input, travelPolicyAt(settings.list(), input.travelDate))
  assert.deepEqual([result.mealTotal, result.cityTransportTotal], [90, 80])
  const later = { ...input, travelDate: '2026-10-01' }
  const active = travelPolicyAt(settings.list(), later.travelDate)
  assert.equal(calculateTravelPolicy(later, active).mealTotal, 150)
  const unknown = { ...later, endPlace: '无法识别的目的地' }
  assert.equal(calculateTravelPolicy(unknown, active).scope.code, 'UNKNOWN')
  assert.equal(calculateTravelPolicy(unknown, active, 'OUTSIDE_PROVINCE').mealTotal, 300)
})
