import type { AccountGrant } from '../auth/accounts.js'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'

interface WorkspaceSchool {
  uid: string
  name: string
  codes: string[]
}

export function readWorkspace(db: PlatformDatabase, grants: readonly AccountGrant[]) {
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
  return { region: { uid: region.uid, name: region.name }, schools: [...schools.values()] }
}
