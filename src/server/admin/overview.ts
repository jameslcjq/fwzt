import type { AccountGrant } from '../auth/accounts.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createCompletenessService, type SchoolOverviewCompleteness } from '../people/completeness.js'

// Read-only views across schools (2026-11-18): 教育局浏览员 sees every school of the region, 片区浏览员 sees the schools of
// their district, and the platform and bureau administrators see everything too. Nothing here changes data.
export const viewerRoles = ['platform_admin', 'bureau_admin', 'bureau_viewer', 'district_viewer'] as const
export const canViewSchools = (grants: readonly AccountGrant[]) => grants.some(grant => (viewerRoles as readonly string[]).includes(grant.role))

// The schools the account may look at, or null for "all schools of the region".
export function viewableSchools(db: PlatformDatabase, grants: readonly AccountGrant[]): Set<string> | null {
  if (grants.some(grant => grant.role === 'platform_admin' || grant.role === 'bureau_admin' || grant.role === 'bureau_viewer')) return null
  const districts = grants.filter(grant => grant.scope === 'district' && grant.role === 'district_viewer' && grant.districtUid).map(grant => grant.districtUid as string)
  if (!districts.length || !hasPlatformMigration(db, 27)) return new Set()
  const rows = db.prepare<[string], string>('SELECT school_uid FROM org_district_schools WHERE district_uid IN (SELECT value FROM json_each(?))').pluck().all(JSON.stringify(districts))
  return new Set(rows)
}

export interface SchoolOverview {
  schoolUid: string
  name: string
  status: string
  districtUid: string | null
  districtName: string | null
  codes: Record<string, string>
  people: number
  // The newest employment record's 人员状态 per person (在职, 退休, …), counted; people without one are under 未登记.
  byStatus: Record<string, number>
  // 是否在编 from the same record.
  established: { yes: number; no: number; unknown: number }
  accounts: number
  hrRows: number
  completeness: SchoolOverviewCompleteness
}

export interface ViewableSchoolRef {
  schoolUid: string
  name: string
  status: string
  districtUid: string | null
  districtName: string | null
}

// Lightweight list of active, verified schools within the viewer's scope (no per-person or completeness scans).
export function activeViewableSchools(db: PlatformDatabase, allowed: Set<string> | null, districtUid?: string | null): ViewableSchoolRef[] {
  const districts = hasPlatformMigration(db, 27)
  const provisioning = hasPlatformMigration(db, 14)
  return db.prepare<[], ViewableSchoolRef>(`
    SELECT s.school_uid AS schoolUid, s.name, s.status,
      ${districts ? '(SELECT district_uid FROM org_district_schools x WHERE x.school_uid = s.school_uid)' : 'NULL'} AS districtUid,
      ${districts ? '(SELECT d.name FROM org_district_schools x JOIN org_districts d USING (district_uid) WHERE x.school_uid = s.school_uid)' : 'NULL'} AS districtName
    FROM org_schools s
    WHERE s.status = 'active'
      ${provisioning ? "AND NOT EXISTS (SELECT 1 FROM school_provisioning p WHERE p.school_uid = s.school_uid AND p.verification = 'unverified')" : ''}
    ORDER BY s.name`).all()
    .filter(school => (allowed === null || allowed.has(school.schoolUid)) && (!districtUid || school.districtUid === districtUid))
}

export function schoolOverview(db: PlatformDatabase, allowed: Set<string> | null, districtUid?: string | null, now: () => number = Date.now): SchoolOverview[] {
  const schools = activeViewableSchools(db, allowed, districtUid)
  const codes = db.prepare<[string], { scheme: string; value: string }>('SELECT scheme, value FROM org_school_identifiers WHERE school_uid = ? ORDER BY scheme')
  const people = db.prepare<[string], string>('SELECT person_uid FROM people_school_affiliations WHERE school_uid = ? AND valid_until IS NULL').pluck()
  const employment = db.prepare<[string, string], string>(`SELECT values_json FROM hr_records WHERE school_uid = ? AND person_uid = ? AND kind = 'employment' AND status <> 'voided'
    ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END, CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END, coalesce(valid_from, '') DESC, revision DESC LIMIT 1`).pluck()
  const accounts = db.prepare<[string], number>("SELECT count(DISTINCT account_uid) FROM auth_memberships WHERE scope = 'school' AND school_uid = ?").pluck()
  const hrRows = db.prepare<[string], number>("SELECT count(*) FROM hr_worksheet_rows WHERE school_uid = ? AND table_name = '人事信息'").pluck()
  const completenessMap = hasPlatformMigration(db, 9)
    ? createCompletenessService(db, { now }).overviewSummaryBySchool(schools)
    : new Map<string, SchoolOverviewCompleteness>()
  return schools.map(school => {
    const members = people.all(school.schoolUid)
    const byStatus: Record<string, number> = {}
    const established = { yes: 0, no: 0, unknown: 0 }
    for (const personUid of members) {
      const values = JSON.parse(employment.get(school.schoolUid, personUid) ?? '{}') as Record<string, unknown>
      const state = typeof values.人员状态 === 'string' && values.人员状态 ? values.人员状态 : '未登记'
      byStatus[state] = (byStatus[state] ?? 0) + 1
      if (values.是否在编 === '是') established.yes += 1
      else if (values.是否在编 === '否') established.no += 1
      else established.unknown += 1
    }
    const completeness = completenessMap.get(school.schoolUid) ?? { checked: 0, complete: 0, incomplete: 0, rate: 100 }
    return { ...school, codes: Object.fromEntries(codes.all(school.schoolUid).map(row => [row.scheme, row.value])), people: members.length, byStatus, established,
      accounts: accounts.get(school.schoolUid) ?? 0, hrRows: hrRows.get(school.schoolUid) ?? 0, completeness }
  })
}
