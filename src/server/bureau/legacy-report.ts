import type { PlatformDatabase } from '../database.js'

export type LegacyBureauVersion = '0.1.0' | '1.1.1'
export const legacyReportTextFields = ['school_code', 'school_name', 'month', 'period_status', 'submitted_at', 'received_at'] as const
export const legacyReportJsonFields = ['expense_detail', 'income_expense', 'meal_fee', 'balance_sheet'] as const

export function legacyReportHasSource(version: LegacyBureauVersion) {
  if (version !== '0.1.0' && version !== '1.1.1') throw new Error('Unsupported legacy report version')
  return version === '1.1.1'
}

export function legacyReportColumns(db: PlatformDatabase, hasSource: boolean) {
  const fields = [...legacyReportTextFields, ...legacyReportJsonFields]
  const columns = new Set(db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('school_reports')")
    .all().map(column => column.name))
  if (columns.has('report_source') !== hasSource || ['id', ...fields].some(column => !columns.has(column))) {
    throw new Error('Legacy school_reports schema does not match the selected version')
  }
  return [...fields, hasSource ? 'report_source' : 'NULL AS report_source'].join(', ')
}

function readText(value: unknown, position: string): string {
  if (typeof value !== 'string') throw new Error('Legacy snapshot ' + position + ' requires a text value')
  return value
}

function readJsonDetail(value: unknown, position: string): object {
  const text = readText(value, position)
  let parsed: unknown
  try {
    parsed = JSON.parse(text, (_key: string, entry: unknown) => {
      if (typeof entry === 'number' && (!Number.isFinite(entry) || (Number.isInteger(entry) && !Number.isSafeInteger(entry)))) {
        throw new Error('Legacy snapshot ' + position + ' contains a number outside the supported precision')
      }
      return entry
    })
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new Error('Legacy snapshot ' + position + ' contains invalid JSON')
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('Legacy snapshot ' + position + ' requires a JSON object or array')
  }
  return parsed
}

export function readLegacyBureauReportSnapshot(db: PlatformDatabase, options: { regionUid: string; legacyVersion: LegacyBureauVersion }) {
  if (!db.readonly) throw new Error('Legacy snapshot requires a read-only database connection')
  if (typeof options.regionUid !== 'string' || !options.regionUid.trim()) throw new Error('Legacy snapshot requires a region UID')
  const hasSource = legacyReportHasSource(options.legacyVersion)
  return db.transaction(() => {
    const columns = legacyReportColumns(db, hasSource)
    const records = db.prepare<[], Record<string, unknown>>(`
      SELECT CASE WHEN typeof(id) = 'integer' THEN CAST(id AS TEXT) END AS sourceId, ${columns}
      FROM school_reports ORDER BY id
    `)
    const rows: Record<string, unknown>[] = []
    for (const record of records.iterate()) {
      const position = 'row ' + (rows.length + 1) + ' field '
      const source = record.report_source
      const row: Record<string, unknown> = {
        sourceId: readText(record.sourceId, position + 'id'),
        report_source: source === null ? null : readText(source, position + 'report_source'),
      }
      for (const field of legacyReportTextFields) row[field] = readText(record[field], position + field)
      for (const field of legacyReportJsonFields) row[field] = readJsonDetail(record[field], position + field)
      rows.push(row)
    }
    return { regionUid: options.regionUid, rows }
  })()
}
