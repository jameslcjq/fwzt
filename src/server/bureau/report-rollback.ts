import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'
import { desktopReportDigest } from './desktop-report.js'
import { currentPeriod } from './financial-overview.js'
import { legacyReportColumns, legacyReportHasSource, legacyReportJsonFields, legacyReportTextFields, type LegacyBureauVersion } from './legacy-report.js'
import { readPublicFormInput } from './public-form-preview.js'
import { canonicalReportJson } from './report-json.js'

type LegacyValues = Record<(typeof legacyReportTextFields)[number] | (typeof legacyReportJsonFields)[number], string> & { report_source?: string }
type LegacyRow = Omit<LegacyValues, 'report_source'> & { id: string; report_source: string | null }
type Candidate = {
  schoolUid: string; month: string; versionUid: string; payload: string; payloadHash: string; firstCode: unknown
  source: 'api' | 'form'
  receivedAt: string; sourceId: string | null; sourceHash: string | null
  originalPayload: string | null; originalSource: 'api' | 'form' | null
}
type Operation = { versionUid: string; values: LegacyValues } & (
  { action: 'insert' } | { action: 'update'; sourceId: string; expectedHash: string }
)
type ConflictReason = 'platform-form' | 'platform-software' | 'web-form-rollback-unsupported' | 'school-code-mismatch' | 'legacy-school-unavailable' |
  'legacy-alias-in-use' | 'legacy-form' | 'legacy-software' | 'legacy-source-unconfirmed' | 'legacy-row-missing' | 'legacy-id-mismatch' |
  'legacy-row-changed' | 'legacy-row-exists'
type Conflict = { schoolUid: string; month: string; reason: ConflictReason }

function parsePayload(payload: string): Record<string, unknown> {
  const value: unknown = JSON.parse(payload)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid rollback report object')
  return Object.fromEntries(Object.entries(value))
}

function reportText(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new Error('Invalid rollback report field ' + field)
  return value
}

function detailJson(value: unknown): string {
  if (value === null || typeof value !== 'object') throw new Error('Invalid rollback report detail')
  return canonicalReportJson(value)
}

function legacyValues(payload: Record<string, unknown>, code: string, receipt: string,
  source: Candidate['source'], hasSource: boolean): LegacyValues {
  return {
    school_code: code,
    school_name: reportText(payload.school_name, 'school_name'),
    month: reportText(payload.month, 'month'),
    period_status: reportText(payload.period_status, 'period_status'),
    submitted_at: reportText(payload.submitted_at, 'submitted_at'),
    received_at: receipt,
    expense_detail: detailJson(payload.expense_detail),
    income_expense: detailJson(payload.income_expense),
    meal_fee: detailJson(payload.meal_fee),
    balance_sheet: detailJson(payload.balance_sheet),
    ...(hasSource ? { report_source: source } : {}),
  }
}

export function previewBureauReportRollback(
  platform: PlatformDatabase, legacy: PlatformDatabase,
  options: { regionUid: string; legacyVersion: LegacyBureauVersion; includeWebForms?: boolean },
) {
  if (!platform.readonly || !legacy.readonly) throw new Error('Rollback preview requires two read-only database connections')
  const hasSource = legacyReportHasSource(options.legacyVersion)
  return platform.transaction(() => legacy.transaction(() => {
    if (readRegion(platform)?.uid !== options.regionUid) throw new Error('Rollback preview region does not match platform database')
    const columns = legacyReportColumns(legacy, hasSource)
    const report = legacy.prepare<[string, string], LegacyRow>(`
      SELECT CAST(id AS TEXT) AS id, ${columns}
      FROM school_reports WHERE school_code = ? AND month = ?
    `)
    const registered = legacy.prepare(`
      SELECT 1 FROM school_registry WHERE school_code = ? AND status = 'active' AND report_mode = ?
    `)
    const hasReport = legacy.prepare('SELECT 1 FROM school_reports WHERE school_code = ? AND month = ?')
    const aliases = platform.prepare<[string], { code: string }>(`
      SELECT value AS code FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'bureau_code'
    `)
    const hasWebForms = hasPlatformMigration(platform, 5)
    const includeWebForms = hasWebForms && options.includeWebForms === true
    const forms = includeWebForms ? `
      UNION ALL
      SELECT v.school_uid, v.month, v.version_uid, v.payload, v.content_hash, 'form',
             json_extract(first.payload, '$.school_code'), json_extract(v.payload, '$.received_at'),
             a.source_id, a.source_hash, a.original_payload, a.report_source
      FROM bureau_form_report_versions v
      LEFT JOIN bureau_form_report_versions first ON first.school_uid = v.school_uid AND first.month = v.month AND first.revision = 1
      LEFT JOIN bureau_report_imports a ON a.school_uid = v.school_uid AND a.month = v.month
      WHERE v.revision = (SELECT max(revision) FROM bureau_form_report_versions
                          WHERE school_uid = v.school_uid AND month = v.month)
    ` : ''
    const candidates = platform.prepare<[], Candidate>(`
      SELECT v.school_uid AS schoolUid, v.month AS month, v.version_uid AS versionUid, v.payload, v.payload_hash AS payloadHash, 'api' AS source,
             json_extract(first.payload, '$.school_code') AS firstCode, v.received_at AS receivedAt,
             a.source_id AS sourceId, a.source_hash AS sourceHash, a.original_payload AS originalPayload,
             a.report_source AS originalSource
      FROM bureau_desktop_report_versions v
      LEFT JOIN bureau_desktop_report_versions first ON first.school_uid = v.school_uid AND first.month = v.month AND first.revision = 1
      LEFT JOIN bureau_report_imports a ON a.school_uid = v.school_uid AND a.month = v.month
      WHERE v.revision = (SELECT max(revision) FROM bureau_desktop_report_versions
                          WHERE school_uid = v.school_uid AND month = v.month)
      ${forms}
      ORDER BY schoolUid, month, source
    `)
    const hasDesktopReport = platform.prepare('SELECT 1 FROM bureau_desktop_report_versions WHERE school_uid = ? AND month = ? LIMIT 1')
    const operations: Operation[] = []
    const conflicts: Conflict[] = []
    const summary = { candidates: 0, inserts: 0, updates: 0, unchanged: 0, conflicts: 0 }
    if (hasWebForms && !includeWebForms) {
      const forms = platform.prepare<[], { schoolUid: string; month: string }>(`
        SELECT school_uid AS schoolUid, month FROM bureau_form_report_versions
        GROUP BY school_uid, month ORDER BY school_uid, month
      `)
      for (const form of forms.iterate()) {
        conflicts.push({ ...form, reason: 'web-form-rollback-unsupported' })
        summary.candidates++
        summary.conflicts++
      }
    }

    function reconcile(candidate: Candidate): Operation | ConflictReason | undefined {
      const { source } = candidate
      if (source === 'api' && candidate.originalSource === 'form') return 'platform-form'
      if (source === 'form' && (candidate.originalSource === 'api' || hasDesktopReport.get(candidate.schoolUid, candidate.month))) {
        return 'platform-software'
      }
      const payload = parsePayload(candidate.payload)
      const { submitted_at: _submitted, received_at: _received, ...formContent } = payload
      const hashed = source === 'form' ? canonicalReportJson(formContent) : candidate.payload
      if (desktopReportDigest(hashed) !== candidate.payloadHash ||
          (candidate.originalPayload !== null && desktopReportDigest(candidate.originalPayload) !== candidate.sourceHash)) {
        throw new Error('Rollback platform payload hash mismatch')
      }
      const original = candidate.originalPayload === null ? undefined : parsePayload(candidate.originalPayload)
      const firstCode = reportText(candidate.firstCode, 'school_code')
      const code = original ? reportText(original.school_code, 'school_code') : firstCode
      const receipt = original ? reportText(original.received_at, 'received_at') : candidate.receivedAt
      if (payload.report_source !== source || payload.month !== candidate.month ||
          (original && original.month !== candidate.month) ||
          new Date(receipt).toISOString() !== new Date(candidate.receivedAt).toISOString()) {
        throw new Error('Rollback report identity or receipt mismatch')
      }

      const codes = aliases.all(candidate.schoolUid).map(row => row.code)
      if (!codes.includes(code) || !codes.includes(firstCode) || !codes.includes(reportText(payload.school_code, 'school_code'))) {
        return 'school-code-mismatch'
      }
      if (!registered.get(code, source)) return 'legacy-school-unavailable'
      if (codes.some(alias => alias !== code && hasReport.get(alias, candidate.month))) return 'legacy-alias-in-use'
      const existing = report.get(code, candidate.month)
      const values = legacyValues(payload, code, receipt, source, hasSource)
      if (!existing) return original ? 'legacy-row-missing' : { action: 'insert', versionUid: candidate.versionUid, values }
      if (hasSource && existing.report_source !== source) {
        if (existing.report_source === 'form') return 'legacy-form'
        if (existing.report_source === 'api') return 'legacy-software'
        return 'legacy-source-unconfirmed'
      }
      if (!hasSource && source === 'form' && !readPublicFormInput(currentPeriod(JSON.parse(existing.income_expense)))) {
        return 'legacy-source-unconfirmed'
      }
      if (original && existing.id !== candidate.sourceId) return 'legacy-id-mismatch'

      const { id, report_source, ...legacyFields } = existing
      const normalized = { ...legacyFields, ...(hasSource ? { report_source } : {}) }
      for (const field of legacyReportJsonFields) normalized[field] = detailJson(JSON.parse(existing[field]))
      const actual = canonicalReportJson(normalized)
      if (actual === canonicalReportJson(values)) return undefined
      if (!original) return 'legacy-row-exists'
      if (actual !== canonicalReportJson(legacyValues(original, code, receipt, source, hasSource))) return 'legacy-row-changed'
      return { action: 'update', sourceId: id, expectedHash: desktopReportDigest(actual), versionUid: candidate.versionUid, values }
    }

    for (const candidate of candidates.iterate()) {
      summary.candidates++
      const result = reconcile(candidate)
      if (result === undefined) summary.unchanged++
      else if (typeof result === 'string') {
        conflicts.push({ schoolUid: candidate.schoolUid, month: candidate.month, reason: result })
        summary.conflicts++
      } else {
        operations.push(result)
        if (result.action === 'insert') summary.inserts++
        else summary.updates++
      }
    }
    const status = conflicts.length ? 'blocked' : 'ready'
    return { status, summary, conflicts, operations: status === 'ready' ? operations : [] }
  })())()
}
