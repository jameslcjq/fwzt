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

export function readWorkspace(db: PlatformDatabase, grants: readonly AccountGrant[], now?: number, licenseEnforcement = false) {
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
  // When licence enforcement is enabled, every school reports its exact active and expired modules (including [] for
  // schools without any claim, matching backend 403). When enforcement is off, modules are omitted so all pages stay open.
  const licensed = licenseEnforcement && now !== undefined && db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get()
  if (licensed) {
    for (const school of schools.values()) {
      school.modules = activeModules(db, school.uid, now, licenseGraceMs)
      const expired = expiredModules(db, school.uid, now, licenseGraceMs)
      if (expired.length) school.expiredModules = expired
    }
  }
  return { region: { uid: region.uid, name: region.name }, schools: [...schools.values()] }
}
