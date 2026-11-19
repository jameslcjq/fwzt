import Database from 'better-sqlite3'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

export type BureauReportView = 'archive' | 'current'

// Plan 3.3: a school opened by a licence claim without matching the region's list stays out of bureau statistics
// until the vendor confirms it. The provisioning table exists only from migration 014.
export const notUnverifiedProvisioning = (db: PlatformDatabase) => hasPlatformMigration(db, 14) ? `NOT EXISTS (
  SELECT 1 FROM school_provisioning AS p WHERE p.school_uid = s.school_uid AND p.verification = 'unverified'
)` : '1'

export const activeBureauSchool = (db: PlatformDatabase) => `s.status = 'active' AND EXISTS (
  SELECT 1 FROM org_school_identifiers AS i WHERE i.school_uid = s.school_uid AND i.scheme = 'bureau_code'
) ${hasPlatformMigration(db, 6) ? "AND NOT EXISTS (SELECT 1 FROM bureau_school_registry AS bsr WHERE bsr.school_uid = s.school_uid AND bsr.status <> 'active')" : ''} AND ${notUnverifiedProvisioning(db)}`

export function withBureauReadConnection<T>(db: PlatformDatabase, read: (reader: PlatformDatabase) => T): T {
  if (db.memory || db.readonly) return read(db)
  const reader = new Database(db.name, { readonly: true, fileMustExist: true, timeout: 5000 })
  try {
    reader.pragma('foreign_keys = ON')
    return read(reader)
  } finally {
    reader.close()
  }
}

const archiveRows = `
  SELECT a.report_uid, a.school_uid, a.month, a.report_source, a.original_payload,
         NULL AS desktop_received_at, NULL AS revision
  FROM bureau_report_imports AS a
`

export function bureauReportRows(db: PlatformDatabase, view: BureauReportView) {
  if (view === 'archive') return archiveRows
  const forms = hasPlatformMigration(db, 5)
  const noForm = (row: 'a' | 'v') => forms ? `AND NOT EXISTS (
    SELECT 1 FROM bureau_form_report_versions AS f WHERE f.school_uid = ${row}.school_uid AND f.month = ${row}.month
  )` : ''
  const currentForms = forms ? `
    UNION ALL
    SELECT f.version_uid, f.school_uid, f.month, 'form', f.payload, NULL, f.revision
    FROM bureau_form_report_versions AS f
    WHERE f.revision = (
      SELECT max(latest.revision) FROM bureau_form_report_versions AS latest
      WHERE latest.school_uid = f.school_uid AND latest.month = f.month
    )
  ` : ''
  return `${archiveRows}
    WHERE (a.report_source = 'form' OR NOT EXISTS (
      SELECT 1 FROM bureau_desktop_report_versions AS v WHERE v.school_uid = a.school_uid AND v.month = a.month
    )) ${noForm('a')}
    UNION ALL
    SELECT v.version_uid, v.school_uid, v.month, 'api', v.payload, v.received_at, v.revision
    FROM bureau_desktop_report_versions AS v
    WHERE v.revision = (
      SELECT w.revision FROM bureau_desktop_report_versions AS w
      WHERE w.school_uid = v.school_uid AND w.month = v.month ORDER BY w.revision DESC LIMIT 1
    ) AND NOT EXISTS (
      SELECT 1 FROM bureau_report_imports AS a
      WHERE a.school_uid = v.school_uid AND a.month = v.month AND a.report_source = 'form'
    ) ${noForm('v')}
    ${currentForms}
  `
}
