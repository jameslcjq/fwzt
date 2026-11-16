import type { PlatformDatabase } from '../database.js'
import { prepareBureauArchivePayload } from './report-import.js'
import { parseBureauReportPackage, previewBureauReports } from './report-import-preview.js'

type ArchivedIdentity = { sourceId: string; schoolUid: string; month: string }
type ArchivedReport = ArchivedIdentity & { sourceHash: string; reportSource: 'api' | 'form' }
type Assessment = { status: 'unchanged' | 'added' | 'changed' | 'needs-review'; reason: null } |
  { status: 'conflict'; reason: 'source-id-remapped' | 'school-month-id-changed' }

const schoolMonthKey = (schoolUid: string, month: string) => JSON.stringify([schoolUid, month])

// The input is a full old-system snapshot. An omitted source ID counts as missing.
export function reconcileBureauReportSnapshot(db: PlatformDatabase, input: unknown) {
  const reportPackage = parseBureauReportPackage(input)
  return db.transaction(() => {
    const preview = previewBureauReports(db, reportPackage)
    const archived = db.prepare<[], ArchivedReport>(`
      SELECT source_id AS sourceId, school_uid AS schoolUid, month,
             source_hash AS sourceHash, report_source AS reportSource
      FROM bureau_report_imports ORDER BY source_id
    `).all()
    const bySource = new Map(archived.map(row => [row.sourceId, row]))
    const bySchoolMonth = new Map(archived.map(row => [schoolMonthKey(row.schoolUid, row.month), row.sourceId]))

    const records = preview.records.map(record => {
      const { rowNumber, sourceId, schoolUid, month, reportSource, issues } = record
      function assess(): Assessment {
        if (issues.length || schoolUid === null || reportSource === null) return { status: 'needs-review', reason: null }
        const { hash } = prepareBureauArchivePayload(reportPackage.rows[rowNumber - 1], rowNumber)
        const previous = bySource.get(sourceId)
        if (previous) {
          if (previous.schoolUid !== schoolUid || previous.month !== month) {
            return { status: 'conflict', reason: 'source-id-remapped' }
          }
          const equal = previous.sourceHash === hash && previous.reportSource === reportSource
          return { status: equal ? 'unchanged' : 'changed', reason: null }
        }
        if (bySchoolMonth.has(schoolMonthKey(schoolUid, month))) {
          return { status: 'conflict', reason: 'school-month-id-changed' }
        }
        return { status: 'added', reason: null }
      }
      return { ...record, ...assess() }
    })

    const incomingIds = new Set(records.map(row => row.sourceId))
    const missing = archived.filter(row => !incomingIds.has(row.sourceId))
      .map(({ sourceId, schoolUid, month }): ArchivedIdentity => ({ sourceId, schoolUid, month }))
    const counts = { unchanged: 0, added: 0, changed: 0, conflict: 0, 'needs-review': 0 }
    for (const row of records) counts[row.status]++

    return {
      regionUid: preview.regionUid,
      matchesArchive: counts.unchanged === records.length && missing.length === 0,
      summary: {
        archived: archived.length, incoming: records.length, unchanged: counts.unchanged,
        added: counts.added, changed: counts.changed, conflict: counts.conflict,
        needsReview: counts['needs-review'], missing: missing.length,
      },
      records, missing,
    }
  })()
}
