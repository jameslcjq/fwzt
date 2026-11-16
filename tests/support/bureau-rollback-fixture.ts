import assert from 'node:assert/strict'
import { desktopReportDigest } from '../../src/server/bureau/desktop-report.js'
import { legacyReportColumns, legacyReportJsonFields } from '../../src/server/bureau/legacy-report.js'
import { canonicalReportJson } from '../../src/server/bureau/report-json.js'
import type { previewBureauReportRollback } from '../../src/server/bureau/report-rollback.js'
import type { PlatformDatabase } from '../../src/server/database.js'

// Writes only to fixture connections created below. The application exposes a read-only planner.
export function applyFixturePlan(db: PlatformDatabase, plan: ReturnType<typeof previewBureauReportRollback>, hasSource = true) {
  assert.equal(plan.status, 'ready')
  const columns = legacyReportColumns(db, hasSource)
  const existing = db.prepare<[string, string], Record<string, string>>(`
    SELECT CAST(id AS TEXT) AS oldId, ${columns} FROM school_reports WHERE school_code = ? AND month = ?
  `)
  db.transaction(() => {
    for (const operation of plan.operations) {
      const { values } = operation
      const fields = Object.keys(values)
      if (operation.action === 'insert') {
        db.prepare(`INSERT INTO school_reports (${fields.join(', ')}) VALUES (${fields.map(field => '@' + field).join(', ')})`)
          .run(values)
        continue
      }
      const row = existing.get(values.school_code, values.month)
      assert.ok(row)
      const { oldId, report_source, ...oldValues } = row
      const original = hasSource ? { ...oldValues, report_source } : oldValues
      assert.equal(oldId, operation.sourceId)
      for (const field of legacyReportJsonFields) original[field] = canonicalReportJson(JSON.parse(original[field]))
      assert.equal(desktopReportDigest(canonicalReportJson(original)), operation.expectedHash, 'Stale legacy report hash')
      const changed = db.prepare(`UPDATE school_reports SET ${fields.map(field => `${field} = @${field}`).join(', ')}
        WHERE id = @oldId AND school_code = @school_code AND month = @month`).run({ ...values, oldId })
      assert.equal(changed.changes, 1)
    }
  }).immediate()
}
