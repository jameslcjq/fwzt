import type { AccountGrant } from '../auth/accounts.js'
import type { PlatformDatabase } from '../database.js'
import { bureauReportRows, notUnverifiedProvisioning, type BureauReportView } from './report-read-source.js'

export const archivePageSize = 50

export function canReadBureauArchive(grants: readonly AccountGrant[]) {
  return grants.some(grant => grant.scope === 'region' &&
    (grant.role === 'bureau_admin' || grant.role === 'bureau_operator'))
}

interface ReportRow {
  uid: string
  month: string
  source: 'api' | 'form'
  schoolCode: string
  schoolName: string
  periodStatus: string
  submittedAt: string
  receivedAt: string
  revision: number | null
}

const summaryColumns = `
  r.report_uid AS uid, r.month, r.report_source AS source, r.revision,
  json_extract(r.original_payload, '$.school_code') AS schoolCode,
  json_extract(r.original_payload, '$.school_name') AS schoolName,
  json_extract(r.original_payload, '$.period_status') AS periodStatus,
  json_extract(r.original_payload, '$.submitted_at') AS submittedAt,
  COALESCE(r.desktop_received_at, json_extract(r.original_payload, '$.received_at')) AS receivedAt
`

function publicSummary({ revision, ...row }: ReportRow) {
  return revision === null ? row : { ...row, revision }
}

export function createBureauArchiveReader(db: PlatformDatabase, view: BureauReportView = 'archive') {
  const source = bureauReportRows(db, view)
  const page = db.prepare<{
    month: string | null; afterMonth: string | null; afterUid: string | null; limit: number
  }, ReportRow>(`
    WITH report_rows AS NOT MATERIALIZED (${source}), page AS MATERIALIZED (
      SELECT r.report_uid
      FROM report_rows AS r JOIN org_schools AS s ON s.school_uid = r.school_uid
      WHERE s.status <> 'unverified' AND ${notUnverifiedProvisioning(db)}
        AND (@month IS NULL OR r.month = @month)
        AND (@afterMonth IS NULL OR (r.month, r.report_uid) < (@afterMonth, @afterUid))
      ORDER BY r.month DESC, r.report_uid DESC
      LIMIT @limit
    )
    SELECT ${summaryColumns}
    FROM page JOIN report_rows AS r USING (report_uid)
    ORDER BY r.month DESC, r.report_uid DESC
  `)
  const detail = db.prepare<[string], ReportRow & { payload: string }>(`
    SELECT ${summaryColumns},
           CASE WHEN r.desktop_received_at IS NULL THEN r.original_payload
                ELSE json_set(r.original_payload, '$.received_at', r.desktop_received_at) END AS payload
    FROM (${source}) AS r JOIN org_schools AS s ON s.school_uid = r.school_uid
    WHERE r.report_uid = ? AND s.status <> 'unverified' AND ${notUnverifiedProvisioning(db)}
  `)
  return {
    list(month: string | null, after: { month: string; uid: string } | null) {
      const found = page.all({
        month, afterMonth: after?.month ?? null, afterUid: after?.uid ?? null, limit: archivePageSize + 1,
      })
      const reports = found.slice(0, archivePageSize).map(publicSummary)
      const last = reports.at(-1)
      const nextCursor = found.length > archivePageSize && last ? last.month + ':' + last.uid : null
      return { reports, nextCursor }
    },
    read(uid: string) {
      const result = detail.get(uid)
      if (!result) return null
      const { payload, ...report } = result
      const original: unknown = JSON.parse(payload)
      return { ...publicSummary(report), original }
    },
  }
}
