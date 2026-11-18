import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

// Plan 3.3: a school opened by a licence claim without matching the region's list is "unverified" and kept out of bureau
// statistics until the vendor (the platform administrator) confirms it. The school's own business is not affected.
export type SchoolVerification = 'verified' | 'unverified'

export interface PlatformSchool {
  schoolUid: string
  name: string
  status: string
  codes: { scheme: string; value: string }[]
  // null: the school was never opened by a licence claim, so there is nothing to confirm.
  verification: SchoolVerification | null
  // The 片区 the school belongs to (migration 027), or null.
  districtUid?: string | null
  districtName?: string | null
  // 公办 / 民办 (migration 028), or null.
  ownership?: string | null
}

export interface VerificationEvent {
  fromState: SchoolVerification
  toState: SchoolVerification
  actorName: string
  reason: string
  occurredAt: number
}

export type VerificationFailure = 'not_found' | 'not_provisioned' | 'unchanged' | 'invalid_reason'

export const schoolVerificationAvailable = (db: PlatformDatabase) => hasPlatformMigration(db, 25)

export function listPlatformSchools(db: PlatformDatabase): PlatformSchool[] {
  const provisioning = hasPlatformMigration(db, 14)
  const rows = db.prepare<[], { schoolUid: string; name: string; status: string; codes: string; verification: SchoolVerification | null; districtUid?: string | null; districtName?: string | null; ownership?: string | null }>(`
    SELECT s.school_uid AS schoolUid, s.name, s.status,
           (SELECT json_group_array(json_object('scheme', scheme, 'value', value)) FROM (
              SELECT scheme, value FROM org_school_identifiers WHERE school_uid = s.school_uid ORDER BY scheme, value)) AS codes,
           ${provisioning ? '(SELECT verification FROM school_provisioning WHERE school_uid = s.school_uid)' : 'NULL'} AS verification
           ${hasPlatformMigration(db, 27) ? `, (SELECT d.district_uid FROM org_district_schools x JOIN org_districts d USING (district_uid) WHERE x.school_uid = s.school_uid) AS districtUid,
             (SELECT d.name FROM org_district_schools x JOIN org_districts d USING (district_uid) WHERE x.school_uid = s.school_uid) AS districtName` : ''}
           ${hasPlatformMigration(db, 28) ? ', s.ownership' : ''}
    FROM org_schools AS s
    ORDER BY s.name, s.school_uid`).all()
  return rows.map(row => ({ ...row, codes: JSON.parse(row.codes) as PlatformSchool['codes'] }))
}

export function readVerificationEvents(db: PlatformDatabase, schoolUid: string): VerificationEvent[] {
  return db.prepare<[string], VerificationEvent>(`
    SELECT from_state AS fromState, to_state AS toState, actor_name AS actorName, reason, occurred_at AS occurredAt
    FROM audit_school_verification WHERE school_uid = ? ORDER BY event_id`).all(schoolUid)
}

export function setSchoolVerification(db: PlatformDatabase, input: {
  schoolUid: string; verification: SchoolVerification; reason: string; actorAccountUid: string; actorName: string; now: number
}): { ok: true } | { ok: false; failure: VerificationFailure } {
  const reason = input.reason.trim()
  if (!reason || reason.length > 200) return { ok: false, failure: 'invalid_reason' }
  return db.transaction(() => {
    if (!db.prepare('SELECT 1 FROM org_schools WHERE school_uid = ?').get(input.schoolUid)) return { ok: false, failure: 'not_found' } as const
    const current = db.prepare<[string], SchoolVerification>('SELECT verification FROM school_provisioning WHERE school_uid = ?').pluck().get(input.schoolUid)
    if (!current) return { ok: false, failure: 'not_provisioned' } as const
    if (current === input.verification) return { ok: false, failure: 'unchanged' } as const
    db.prepare('UPDATE school_provisioning SET verification = ? WHERE school_uid = ?').run(input.verification, input.schoolUid)
    db.prepare(`INSERT INTO audit_school_verification (school_uid, from_state, to_state, actor_account_uid, actor_name, reason, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(input.schoolUid, current, input.verification, input.actorAccountUid, input.actorName, reason, input.now)
    return { ok: true } as const
  }).immediate()
}
