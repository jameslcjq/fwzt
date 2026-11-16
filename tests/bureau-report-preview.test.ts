import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { previewBureauReports } from '../src/server/bureau/report-import-preview.js'

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:')
  t.after(() => db.close())
  initializeRegion(db, { uid: 'preview-district', name: '虚构地区', administrativeCode: '000011', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 'one', name: '同名虚构学校', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000071' }, { scheme: 'bureau_code', value: 'alternate-one' }] })
  registerSchool(db, { uid: 'two', name: '同名虚构学校', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '71' }, { scheme: 'finance_code', value: '000072' }] })
  return db
}

const regionUid = 'preview-district'

test('report preview maps exact bureau codes and keeps legacy form inference without exposing totals', t => {
  const db = setup(t)
  const rows = [
    { sourceId: 'a', school_code: '000071', month: '2026-10', report_source: 'api', balance_sheet: [{ closing_debit: 100 }] },
    { sourceId: 'b', school_code: '71', month: '2026-10', income_expense: { current: { simplified_report: { total_income: 100 } } } },
    { sourceId: 'c', school_code: '000072', month: '2026-10', report_source: 'api' },
    { sourceId: 'd', school_code: '000071', month: '2026-13' },
  ]
  const preview = previewBureauReports(db, { regionUid, rows })
  assert.deepEqual(preview.summary, { inputRows: 4, ready: 2, needsReview: 2 })
  assert.deepEqual(preview.records[0], {
    rowNumber: 1, sourceId: 'a', schoolCode: '000071', month: '2026-10', schoolUid: 'one',
    reportSource: 'api', issues: [],
  })
  assert.equal(preview.records[1].schoolUid, 'two')
  assert.equal(preview.records[1].reportSource, 'form')
  assert.deepEqual(preview.records[2].issues, ['unknown-bureau-code'])
  assert.deepEqual(preview.records[3].issues, ['invalid-month', 'unknown-report-source'])
  assert.doesNotMatch(JSON.stringify(preview), /total_income|closing_debit/)
  assert.equal(db.prepare("SELECT COUNT(*) FROM sqlite_schema WHERE name GLOB 'bureau_*'").pluck().get(), 0)
})

test('report preview exposes both sides of duplicate source IDs and alias collisions without choosing a winner', t => {
  const db = setup(t)
  const preview = previewBureauReports(db, { regionUid, rows: [
    { sourceId: 'src-a', school_code: '000071', month: '2026-10', report_source: 'api' },
    { sourceId: 'src-b', school_code: 'alternate-one', month: '2026-10', report_source: 'form' },
    { sourceId: 'src-a', school_code: '71', month: '2026-10', report_source: 'api' },
  ] })
  assert.deepEqual(preview.records.map(record => record.issues), [
    ['duplicate-source-id', 'duplicate-school-month'], ['duplicate-school-month'], ['duplicate-source-id'],
  ])
  assert.deepEqual(preview.summary, { inputRows: 3, ready: 0, needsReview: 3 })
})

test('report preview refuses another district and does not coerce numeric school codes', t => {
  const db = setup(t)
  assert.throws(() => previewBureauReports(db, { regionUid: 'another-district', rows: [] }), /region/)
  assert.throws(() => previewBureauReports(db, { regionUid, rows: [
    { sourceId: 'numeric', school_code: 71, month: '2026-10', report_source: 'api' },
  ] }), /school_code/)
})
