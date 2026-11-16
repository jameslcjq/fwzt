import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'

type ReportSource = 'api' | 'form'
type Issue = 'unknown-bureau-code' | 'invalid-month' | 'unknown-report-source' |
  'duplicate-source-id' | 'duplicate-school-month'

interface ReportPreviewRow {
  rowNumber: number
  sourceId: string
  schoolCode: string
  month: string
  schoolUid: string | null
  reportSource: ReportSource | null
  issues: Issue[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredText(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(path + ' must be nonempty text')
  return value
}

function sourceOf(row: Record<string, unknown>): ReportSource | null {
  if (row.report_source === 'api' || row.report_source === 'form') return row.report_source
  if (row.report_source != null || !isRecord(row.income_expense)) return null
  const summary = row.income_expense.current ?? row.income_expense
  return isRecord(summary) && (isRecord(summary.simplified_report) || isRecord(summary.private_school)) ? 'form' : null
}

function group(groups: Map<string, ReportPreviewRow[]>, key: string, row: ReportPreviewRow) {
  const entries = groups.get(key)
  if (entries) entries.push(row)
  else groups.set(key, [row])
}

function markDuplicates(groups: Map<string, ReportPreviewRow[]>, issue: Issue) {
  for (const entries of groups.values()) {
    if (entries.length > 1) for (const entry of entries) entry.issues.push(issue)
  }
}

export function parseBureauReportPackage(input: unknown) {
  if (!isRecord(input) || !Array.isArray(input.rows)) throw new Error('Expected a report package with rows')
  const regionUid = requiredText(input.regionUid, 'package.regionUid')
  const rows = Array.from(input.rows, (raw: unknown, index) => {
    if (!isRecord(raw)) throw new Error('rows[' + index + '] must be an object')
    return raw
  })
  return { regionUid, rows }
}

export function previewBureauReports(db: PlatformDatabase, input: unknown) {
  const { regionUid, rows } = parseBureauReportPackage(input)

  return db.transaction(() => {
    if (readRegion(db)?.uid !== regionUid) throw new Error('Report package region does not match the initialized region')
    const schoolByCode = new Map(db.prepare<[], { value: string; schoolUid: string }>(`
      SELECT value, school_uid AS schoolUid FROM org_school_identifiers WHERE scheme = 'bureau_code'
    `).all().map(row => [row.value, row.schoolUid]))
    const sourceGroups = new Map<string, ReportPreviewRow[]>()
    const schoolMonthGroups = new Map<string, ReportPreviewRow[]>()

    const records = rows.map((raw, index): ReportPreviewRow => {
      const rowNumber = index + 1
      const path = 'rows[' + index + ']'
      const sourceId = requiredText(raw.sourceId, path + '.sourceId')
      const schoolCode = requiredText(raw.school_code, path + '.school_code')
      const month = requiredText(raw.month, path + '.month')
      const schoolUid = schoolByCode.get(schoolCode) ?? null
      const reportSource = sourceOf(raw)
      const validMonth = /^[0-9]{4}-(0[1-9]|1[0-2])$/.test(month) && month.length === 7
      const issues: Issue[] = []
      if (!schoolUid) issues.push('unknown-bureau-code')
      if (!validMonth) issues.push('invalid-month')
      if (!reportSource) issues.push('unknown-report-source')
      const row = { rowNumber, sourceId, schoolCode, month, schoolUid, reportSource, issues }
      group(sourceGroups, sourceId, row)
      if (schoolUid && validMonth) group(schoolMonthGroups, JSON.stringify([schoolUid, month]), row)
      return row
    })
    markDuplicates(sourceGroups, 'duplicate-source-id')
    markDuplicates(schoolMonthGroups, 'duplicate-school-month')
    const ready = records.filter(record => record.issues.length === 0).length
    return {
      regionUid, summary: { inputRows: records.length, ready, needsReview: records.length - ready }, records,
    }
  })()
}
