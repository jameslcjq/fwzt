import { createHash, randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { legacyReportJsonFields, legacyReportTextFields } from './legacy-report.js'
import { parseBureauReportPackage, previewBureauReports } from './report-import-preview.js'
import { canonicalReportJson } from './report-json.js'

export function prepareBureauArchivePayload(row: Record<string, unknown>, rowNumber: number) {
  const payload: Record<string, unknown> = { report_source: row.report_source ?? null }
  for (const field of legacyReportTextFields) {
    const value = row[field]
    if (typeof value !== 'string') {
      throw new Error('Legacy row ' + rowNumber + ' requires text field ' + field)
    }
    payload[field] = value
  }
  for (const field of legacyReportJsonFields) {
    const value = row[field]
    if (typeof value !== 'object' || value === null) {
      throw new Error('Legacy row ' + rowNumber + ' requires JSON object or array field ' + field)
    }
    payload[field] = value
  }
  const serialized = canonicalReportJson(payload)
  return { payload: serialized, hash: createHash('sha256').update(serialized).digest('hex') }
}

export function importBureauReports(db: PlatformDatabase, input: unknown, batchUid: string) {
  if (typeof batchUid !== 'string' || batchUid.trim() === '') throw new Error('A nonempty report batch UID is required')
  const reportPackage = parseBureauReportPackage(input)
  return db.transaction(() => {
    const preview = previewBureauReports(db, reportPackage)
    if (preview.summary.needsReview) throw new Error(preview.summary.needsReview + ' legacy report rows require review')
    const existingSource = db.prepare<[string], { sourceHash: string; schoolUid: string; reportSource: string }>(`
      SELECT source_hash AS sourceHash, school_uid AS schoolUid, report_source AS reportSource
      FROM bureau_report_imports WHERE source_id = ?
    `)
    const existingMonth = db.prepare('SELECT 1 FROM bureau_report_imports WHERE school_uid = ? AND month = ?')
    const insert = db.prepare(`
      INSERT INTO bureau_report_imports (
        report_uid, source_id, source_hash, batch_uid, school_uid, month, report_source, original_payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    let inserted = 0
    let alreadyPresent = 0
    for (const record of preview.records) {
      const { rowNumber, sourceId, schoolUid, month, reportSource } = record
      if (schoolUid === null || reportSource === null) throw new Error('Missing resolved identity for legacy report row ' + rowNumber)
      const { payload, hash } = prepareBureauArchivePayload(reportPackage.rows[rowNumber - 1], rowNumber)
      const existing = existingSource.get(sourceId)
      if (existing) {
        if (existing.sourceHash !== hash || existing.schoolUid !== schoolUid || existing.reportSource !== reportSource) {
          throw new Error('Legacy report source conflict at row ' + rowNumber)
        }
        alreadyPresent++
        continue
      }
      if (existingMonth.get(schoolUid, month)) throw new Error('Legacy report school-month conflict at row ' + rowNumber)
      insert.run(randomUUID(), sourceId, hash, batchUid, schoolUid, month, reportSource, payload)
      inserted++
    }
    return { inserted, alreadyPresent }
  }).immediate()
}
