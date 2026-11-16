import type { PlatformDatabase } from './database.js'
import { readRegion } from './regions.js'

const schoolIdentifierSchemes = [
  'finance_code', 'school_id_code', 'license_customer', 'license_school_uid', 'bureau_code',
  'fpgl_tenant', 'fund_fill_code',
] as const

export type SchoolIdentifierScheme = typeof schoolIdentifierSchemes[number]

export function isSchoolIdentifierScheme(value: unknown): value is SchoolIdentifierScheme {
  return schoolIdentifierSchemes.some(scheme => scheme === value)
}

export interface SchoolIdentifier {
  scheme: SchoolIdentifierScheme
  value: string
}

export interface SchoolSource {
  system: string
  table: string
  id: string
}

export interface SchoolRegistration {
  uid: string
  name: string
  identifiers: SchoolIdentifier[]
  sources: SchoolSource[]
}

export function registerSchool(db: PlatformDatabase, school: SchoolRegistration): void {
  db.transaction(() => {
    if (!readRegion(db)) throw new Error('A region must be initialized before registering schools')
    db.prepare('INSERT INTO org_schools (school_uid, name) VALUES (?, ?)').run(school.uid, school.name)

    const insertIdentifier = db.prepare('INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, ?, ?)')
    for (const { scheme, value } of school.identifiers) {
      if (typeof value !== 'string' || value.trim() === '') throw new Error('School identifier must be nonempty text')
      insertIdentifier.run(school.uid, scheme, value)
    }

    const insertSource = db.prepare(`
      INSERT INTO migration_school_id_map (source_system, source_table, source_id, target_uid) VALUES (?, ?, ?, ?)
    `)
    for (const { system, table, id } of school.sources) {
      if (typeof id !== 'string' || id.trim() === '') throw new Error('School source ID must be nonempty text')
      insertSource.run(system, table, id, school.uid)
    }
  }).immediate()
}
