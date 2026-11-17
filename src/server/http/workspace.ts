import type { AccountGrant } from '../auth/accounts.js'
import type { PlatformDatabase } from '../database.js'
import { activeModules, expiredModules, licenseGraceMs } from '../licensing/claims.js'
import { readRegion } from '../regions.js'

interface WorkspaceSchool {
  uid: string
  name: string
  codes: string[]
  modules?: string[]
  expiredModules?: string[]
}

export function readWorkspace(db: PlatformDatabase, grants: readonly AccountGrant[], now?: number) {
  const region = readRegion(db)
  if (!region) throw new Error('The platform region is not initialized')

  const grantedSchools = [...new Set(grants.flatMap(grant => grant.schoolUid ? [grant.schoolUid] : []))]
  const rows = db.prepare<[string, string], { uid: string; name: string; code: string | null }>(`
    SELECT s.school_uid AS uid, s.name, i.value AS code
    FROM org_schools s
    LEFT JOIN org_school_identifiers i ON i.school_uid = s.school_uid AND i.scheme = ?
    WHERE s.school_uid IN (SELECT value FROM json_each(?)) AND s.status <> 'inactive'
    ORDER BY s.name, s.school_uid, i.value
  `).all(region.preferredSchoolScheme, JSON.stringify(grantedSchools))
  const schools = new Map<string, WorkspaceSchool>()
  for (const { uid, name, code } of rows) {
    let school = schools.get(uid)
    if (!school) {
      school = { uid, name, codes: [] }
      schools.set(uid, school)
    }
    if (code !== null) school.codes.push(code)
  }
  // Licensed modules are shown only for schools the licence service has opened; schools without a claim show none.
  const licensed = now !== undefined && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get()
  if (licensed) {
    const hasClaim = db.prepare<[string], { one: number }>('SELECT 1 AS one FROM school_modules WHERE school_uid = ? LIMIT 1')
    for (const school of schools.values()) {
      if (!hasClaim.get(school.uid)) continue
      school.modules = activeModules(db, school.uid, now, licenseGraceMs)
      const expired = expiredModules(db, school.uid, now, licenseGraceMs)
      if (expired.length) school.expiredModules = expired
    }
  }
  return { region: { uid: region.uid, name: region.name }, schools: [...schools.values()] }
}
