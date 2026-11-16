import type { PlatformDatabase } from './database.js'
import type { SchoolIdentifierScheme } from './schools.js'

export interface RegionProfile {
  uid: string
  name: string
  administrativeCode: string
  preferredSchoolScheme: SchoolIdentifierScheme
}

export function readRegion(db: PlatformDatabase): RegionProfile | undefined {
  return db.prepare<[], RegionProfile>(`
    SELECT p.region_uid AS uid, p.name, p.administrative_code AS administrativeCode,
           s.preferred_school_scheme AS preferredSchoolScheme
    FROM region_profile AS p
    JOIN region_settings AS s ON s.region_uid = p.region_uid
    WHERE p.singleton = 1
  `).get()
}

export function initializeRegion(db: PlatformDatabase, region: RegionProfile): void {
  if (typeof region.administrativeCode !== 'string' || region.administrativeCode.trim() === '') {
    throw new Error('Region administrative code must be nonempty text')
  }
  db.transaction(() => {
    const current = readRegion(db)
    if (current) {
      if (current.uid !== region.uid || current.name !== region.name ||
          current.administrativeCode !== region.administrativeCode ||
          current.preferredSchoolScheme !== region.preferredSchoolScheme) {
        throw new Error('Database already belongs to an initialized region with different settings')
      }
      return
    }
    db.prepare('INSERT INTO region_profile (singleton, region_uid, name, administrative_code) VALUES (1, ?, ?, ?)')
      .run(region.uid, region.name, region.administrativeCode)
    db.prepare('INSERT INTO region_settings (region_uid, preferred_school_scheme) VALUES (?, ?)')
      .run(region.uid, region.preferredSchoolScheme)
  }).immediate()
}

export function setPreferredSchoolScheme(db: PlatformDatabase, scheme: SchoolIdentifierScheme): void {
  const updated = db.prepare('UPDATE region_settings SET preferred_school_scheme = ?').run(scheme)
  if (updated.changes !== 1) throw new Error('A region must be initialized first')
}
