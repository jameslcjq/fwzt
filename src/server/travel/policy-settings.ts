import { legacyTravelPolicy } from '../../../ops/travel-policy-bootstrap.js'
import { reimbursableTravelScopes, type TravelPolicy } from '../../shared/travel-policy.js'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'

const key = 'travel_policy_versions'
const text = (value: unknown): value is string => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 100
const aliases = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 500 && value.every(text)
const rate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100_000
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function isPolicy(value: unknown): value is TravelPolicy {
  if (!object(value)) return false
  const { effectiveDate, county, city, province, countyAliases, cityAliases, provinceAliases, towns, urbanZone, allowances, specialMealRates, transportDays, hotelRates } = value
  if (typeof effectiveDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate)) return false
  const date = new Date(effectiveDate + 'T00:00:00Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== effectiveDate) return false
  if (![county, city, province].every(text) || ![countyAliases, cityAliases, provinceAliases, towns].every(aliases)) return false
  if (urbanZone !== undefined && !aliases(urbanZone)) return false
  if (!object(allowances) || !reimbursableTravelScopes.every(scope => {
    const pair = allowances[scope]
    return Array.isArray(pair) && pair.length === 2 && pair.every(rate)
  })) return false
  if (specialMealRates !== undefined && (!Array.isArray(specialMealRates) || specialMealRates.length > 200 || !specialMealRates.every(row =>
    object(row) && aliases(row.aliases) && row.aliases.length > 0 && rate(row.mealDaily)))) return false
  if (transportDays !== null && (typeof transportDays !== 'number' || !Number.isInteger(transportDays) || transportDays < 1 || transportDays > 365)) return false
  return Array.isArray(hotelRates) && hotelRates.length <= 500 && hotelRates.every(row => object(row) && aliases(row.aliases) && row.aliases.length > 0 && rate(row.normal) &&
    (row.peak === undefined && row.months === undefined || rate(row.peak) && Array.isArray(row.months) && row.months.length > 0 && row.months.length <= 12 &&
      row.months.every(month => Number.isInteger(month) && month >= 1 && month <= 12)))
}

export class TravelPolicyError extends Error {}

export function createTravelPolicySettings(db: PlatformDatabase, now: () => number) {
  const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'core_region_settings'").get())
  function list(): TravelPolicy[] {
    const stored = hasTable() ? db.prepare<[string], string>('SELECT value_json FROM core_region_settings WHERE setting_key = ?').pluck().get(key) : undefined
    if (stored !== undefined) return JSON.parse(stored) as TravelPolicy[]
    const region = readRegion(db)
    const aliases = [legacyTravelPolicy.county, ...legacyTravelPolicy.countyAliases]
    return region && aliases.some(alias => region.name.includes(alias)) ? [legacyTravelPolicy] : []
  }
  function add(input: unknown, actor: { uid: string | null; name: string }): TravelPolicy[] {
    if (!hasTable()) throw new TravelPolicyError('区县设置表尚未初始化')
    if (!isPolicy(input)) throw new TravelPolicyError('差旅政策格式、费用标准或生效日期有误')
    const policy: TravelPolicy = {
      effectiveDate: input.effectiveDate, county: input.county, city: input.city, province: input.province,
      countyAliases: input.countyAliases, cityAliases: input.cityAliases, provinceAliases: input.provinceAliases, towns: input.towns,
      ...(input.urbanZone?.length ? { urbanZone: input.urbanZone } : {}),
      allowances: {
        COUNTY_OUTSIDE: input.allowances.COUNTY_OUTSIDE, CITY_OUTSIDE: input.allowances.CITY_OUTSIDE,
        PROVINCE_OUTSIDE: input.allowances.PROVINCE_OUTSIDE, OUTSIDE_PROVINCE: input.allowances.OUTSIDE_PROVINCE,
      },
      ...(input.specialMealRates?.length ? { specialMealRates: input.specialMealRates.map(({ aliases, mealDaily }) => ({ aliases, mealDaily })) } : {}),
      transportDays: input.transportDays,
      hotelRates: input.hotelRates.map(({ aliases, normal, peak, months }) => ({ aliases, normal, peak, months })),
    }
    return db.transaction(() => {
      const versions = list()
      if (versions.some(version => version.effectiveDate === policy.effectiveDate)) throw new TravelPolicyError('该生效日期已有政策，请使用新的生效日期')
      const next = [...versions, policy].sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate))
      db.prepare(`INSERT INTO core_region_settings (setting_key, value_json, updated_by_account_uid, updated_by_name, updated_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT (setting_key) DO UPDATE SET value_json=excluded.value_json,
        updated_by_account_uid=excluded.updated_by_account_uid, updated_by_name=excluded.updated_by_name, updated_at=excluded.updated_at`)
        .run(key, JSON.stringify(next), actor.uid, actor.name, new Date(now()).toISOString())
      return next
    }).immediate()
  }
  return { list, add }
}
