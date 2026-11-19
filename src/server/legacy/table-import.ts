import { createHash, randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'

// Generic, reviewable import of legacy table rows. Every legacy row keeps its source identity in
// migration_row_map, so an import is idempotent and a changed legacy row is reported instead of overwritten.
// A preview runs the real inserts inside a transaction that is always rolled back, so constraint violations,
// missing parents and unknown schools or accounts are found exactly as a real import would find them.
export type ColumnKind = 'text' | 'integer' | 'real' | 'json' | 'school' | 'account' | 'ref'

export interface ColumnSpec {
  column: string
  from?: string
  kind: ColumnKind
  required?: boolean
  // school/account: where the legacy numeric or text id is looked up (migration_school_id_map / migration_account_id_map).
  lookup?: { system: string; table: string }
  // ref: the earlier table spec whose imported row this column points to.
  ref?: string
  // school/account: what to do when the legacy value has no mapping.
  unmapped?: 'issue' | 'null'
  // Used when the legacy row has no value (the target column is NOT NULL with a default).
  defaultValue?: string | number
}

export interface TableSpec {
  id: string
  system: string
  sourceTable: string
  sourceKey: string[]
  target: string
  // The legacy field kept as the new primary key (for ids that are already stable text); otherwise a new uid is made.
  uidFrom?: string
  columns: ColumnSpec[]
  // Legacy columns that have no declared target column are kept here, so nothing a later schema change added is lost.
  extraColumn?: string
  // True only where the legacy rows are known to hold identity numbers by design.
  allowIdentity?: boolean
}

export interface TablePackage { regionUid: string; tables: { spec: TableSpec; rows: Record<string, unknown>[] }[] }

export type IssueCode = 'missing-required' | 'invalid-value' | 'unknown-school' | 'unknown-account' | 'unknown-reference' |
  'identity-in-text' | 'source-conflict' | 'existing-differs' | 'rejected'

export interface RowReport { table: string; sourceId: string; status: 'ready' | 'existing' | 'needs-review'; issues: IssueCode[]; reasons: string[] }
export interface ImportReport { regionUid: string; inserted: number; existing: number; duplicateRows: number; rows: RowReport[] }

const identityText = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value
const hashRow = (row: unknown) => createHash('sha256').update(JSON.stringify(canonical(row))).digest('hex')

function containsIdentity(value: unknown): boolean {
  if (typeof value === 'string') return identityText.test(value)
  if (Array.isArray(value)) return value.some(containsIdentity)
  if (value && typeof value === 'object') return Object.values(value).some(containsIdentity)
  return false
}

class Rollback extends Error { constructor(readonly report: ImportReport) { super('rollback') } }

function run(db: PlatformDatabase, input: TablePackage, commit: boolean): ImportReport {
  const region = readRegion(db)
  if (!region || !input || input.regionUid !== region.uid) throw new Error('Import package region does not match the database')
  if (!Array.isArray(input.tables)) throw new Error('Import package tables must be an array')
  const lookupSchool = db.prepare<[string, string, string], string>('SELECT target_uid FROM migration_school_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const lookupAccount = db.prepare<[string, string, string], string>('SELECT target_uid FROM migration_account_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const lookupRow = db.prepare<[string, string, string], { target: string; hash: string }>('SELECT target_uid AS target, content_hash AS hash FROM migration_row_map WHERE source_system = ? AND source_table = ? AND source_id = ?')
  const insertMap = db.prepare('INSERT INTO migration_row_map (source_system, source_table, source_id, target_table, target_uid, content_hash) VALUES (?, ?, ?, ?, ?, ?)')

  const report: ImportReport = { regionUid: input.regionUid, inserted: 0, existing: 0, duplicateRows: 0, rows: [] }
  const specs = new Map<string, TableSpec>()
  for (const { spec } of input.tables) specs.set(spec.id, spec)

  for (const { spec, rows } of input.tables) {
    if (!Array.isArray(rows)) throw new Error('Rows of ' + spec.id + ' must be an array')
    const seen = new Map<string, string>()
    for (const row of rows) {
      const issues: IssueCode[] = []
      const reasons: string[] = []
      const flag = (code: IssueCode, reason?: string) => { if (!issues.includes(code)) issues.push(code); if (reason) reasons.push(reason) }
      const parts = spec.sourceKey.map(key => row[key])
      if (parts.some(part => part === null || part === undefined || String(part).trim() === '')) throw new Error('A row of ' + spec.id + ' has no source key')
      const sourceId = parts.map(String).join(':')
      const hash = hashRow(row)
      const previous = seen.get(sourceId)
      if (previous !== undefined) {
        if (previous === hash) { report.duplicateRows += 1; continue }
        flag('source-conflict')
      }
      seen.set(sourceId, hash)

      const known = lookupRow.get(spec.system, spec.sourceTable, sourceId)
      if (known && issues.length === 0) {
        if (known.hash !== hash) flag('existing-differs')
        report.rows.push({ table: spec.id, sourceId, status: issues.length ? 'needs-review' : 'existing', issues, reasons })
        if (!issues.length) report.existing += 1
        continue
      }

      const values: unknown[] = []
      const columns: string[] = []
      const mapped = new Set<string>(spec.sourceKey)
      const uid = spec.uidFrom ? String(row[spec.uidFrom] ?? '') : randomUUID()
      if (!uid.trim()) flag('missing-required', spec.uidFrom)
      columns.push('uid')
      values.push(uid)
      for (const column of spec.columns) {
        if (column.from) mapped.add(column.from)
        const raw = column.from ? row[column.from] : undefined
        const empty = raw === null || raw === undefined || (raw === '' && column.kind !== 'text')
        let value: unknown = null
        if (empty) {
          if (column.required) flag('missing-required', column.column)
        } else if (column.kind === 'text') {
          if (typeof raw !== 'string' && typeof raw !== 'number') flag('invalid-value', column.column)
          else value = String(raw)
        } else if (column.kind === 'integer' || column.kind === 'real') {
          const number = typeof raw === 'number' ? raw : Number(raw)
          if (!Number.isFinite(number) || (column.kind === 'integer' && !Number.isSafeInteger(number))) flag('invalid-value', column.column)
          else value = number
        } else if (column.kind === 'json') {
          if (typeof raw === 'string') {
            try { JSON.parse(raw); value = raw } catch { flag('invalid-value', column.column) }
          } else value = JSON.stringify(raw)
        } else if (column.kind === 'school' || column.kind === 'account') {
          const lookup = column.lookup
          const found = lookup ? (column.kind === 'school' ? lookupSchool : lookupAccount).get(lookup.system, lookup.table, String(raw)) : undefined
          if (found) value = found
          else if (column.unmapped !== 'null') flag(column.kind === 'school' ? 'unknown-school' : 'unknown-account', column.column)
        } else if (column.kind === 'ref') {
          const target = column.ref ? specs.get(column.ref) : undefined
          const found = target ? lookupRow.get(target.system, target.sourceTable, String(raw)) : undefined
          if (found) value = found.target
          else flag('unknown-reference', column.column)
        }
        if (value === null && column.defaultValue !== undefined) value = column.defaultValue
        columns.push(column.column)
        values.push(value)
      }
      if (spec.extraColumn) {
        const extra = Object.fromEntries(Object.entries(row).filter(([key]) => !mapped.has(key) && key !== spec.uidFrom))
        columns.push(spec.extraColumn)
        values.push(Object.keys(extra).length ? JSON.stringify(extra) : null)
      }
      if (!spec.allowIdentity && containsIdentity(row)) flag('identity-in-text')

      if (issues.length === 0) {
        try {
          db.prepare(`INSERT INTO ${spec.target} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...values)
          insertMap.run(spec.system, spec.sourceTable, sourceId, spec.target, uid, hash)
          report.inserted += 1
        } catch (error) {
          flag('rejected', error instanceof Error && 'code' in error ? String(error.code) : 'rejected')
        }
      }
      report.rows.push({ table: spec.id, sourceId, status: issues.length ? 'needs-review' : 'ready', issues, reasons })
    }
  }
  if (!commit || report.rows.some(row => row.status === 'needs-review')) throw new Rollback(report)
  return report
}

function execute(db: PlatformDatabase, input: TablePackage, commit: boolean): ImportReport {
  try {
    return db.transaction(() => run(db, input, commit)).immediate()
  } catch (error) {
    if (error instanceof Rollback) return error.report
    throw error
  }
}

// The preview never includes row contents, only source ids, statuses and issue codes.
export const previewTableImport = (db: PlatformDatabase, input: TablePackage) => execute(db, input, false)

export function importTables(db: PlatformDatabase, input: TablePackage): ImportReport {
  const report = execute(db, input, true)
  if (report.rows.some(row => row.status === 'needs-review')) throw new Error('Import package requires review')
  return report
}
