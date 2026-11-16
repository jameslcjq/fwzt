import { createHash, randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { canonicalReportJson } from './report-json.js'

export interface DesktopReportBinding {
  schoolUid: string
  schoolCode: string
  keyDigest: string
  reportMode: 'api' | 'form'
}

export interface DesktopReportPayload {
  school_code: string
  school_name: string
  month: string
  period_status: string
  submitted_at: string
  expense_detail: object
  income_expense: object
  meal_fee: object
  balance_sheet: object
}

export function desktopReportDigest(text: string) {
  return createHash('sha256').update(text).digest('hex')
}

type WriteResult = { status: 'accepted'; receivedAt: string } |
  { status: 'invalid_key' | 'web_only' | 'form_conflict' }

export function createDesktopReportWriter(db: PlatformDatabase, now: () => number) {
  const school = db.prepare<[string], { uid: string; name: string }>(`
    SELECT s.school_uid AS uid, s.name
    FROM org_school_identifiers i JOIN org_schools s ON s.school_uid = i.school_uid
    WHERE i.scheme = 'bureau_code' AND i.value = ? AND s.status = 'active'
  `)
  const archive = db.prepare<[string, string], { source: 'api' | 'form'; payload: string; receivedAt: string }>(`
    SELECT report_source AS source, json_remove(original_payload, '$.received_at') AS payload,
           json_extract(original_payload, '$.received_at') AS receivedAt
    FROM bureau_report_imports WHERE school_uid = ? AND month = ?
  `)
  const latest = db.prepare<[string, string], { revision: number; hash: string; receivedAt: string }>(`
    SELECT revision, payload_hash AS hash, received_at AS receivedAt
    FROM bureau_desktop_report_versions WHERE school_uid = ? AND month = ?
    ORDER BY revision DESC LIMIT 1
  `)
  const publicForm = hasPlatformMigration(db, 5) ? db.prepare<[string, string]>(`
    SELECT 1 FROM bureau_form_report_versions WHERE school_uid = ? AND month = ? LIMIT 1
  `) : undefined
  const insert = db.prepare(`
    INSERT INTO bureau_desktop_report_versions (version_uid, school_uid, month, revision, payload, payload_hash, received_at, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const write = db.transaction((binding: DesktopReportBinding, payload: DesktopReportPayload): WriteResult => {
    const currentSchool = school.get(binding.schoolCode)
    if (currentSchool?.uid !== binding.schoolUid) return { status: 'invalid_key' }
    if (binding.reportMode === 'form') return { status: 'web_only' }
    const previousArchive = archive.get(currentSchool.uid, payload.month)
    if (previousArchive?.source === 'form' || publicForm?.get(currentSchool.uid, payload.month)) return { status: 'form_conflict' }

    const serialized = canonicalReportJson({ ...payload, school_name: currentSchool.name, report_source: 'api' }, 128)
    const hash = desktopReportDigest(serialized)
    const previous = latest.get(currentSchool.uid, payload.month)
    if (previous?.hash === hash) return { status: 'accepted', receivedAt: previous.receivedAt }
    const archivedReceipt = previousArchive ? new Date(previousArchive.receivedAt).toISOString() : undefined
    if (!previous && previousArchive?.payload === serialized && archivedReceipt !== undefined) {
      return { status: 'accepted', receivedAt: archivedReceipt }
    }

    const recordedAt = new Date(now()).toISOString()
    const receivedAt = previous?.receivedAt ?? archivedReceipt ?? recordedAt
    insert.run(randomUUID(), currentSchool.uid, payload.month, (previous?.revision ?? 0) + 1, serialized, hash, receivedAt, recordedAt)
    return { status: 'accepted', receivedAt }
  })
  return { hasSchool: (binding: DesktopReportBinding) => school.get(binding.schoolCode)?.uid === binding.schoolUid, write: write.immediate }
}
