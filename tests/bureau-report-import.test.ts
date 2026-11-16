import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { readLegacyBureauReportSnapshot } from '../src/server/bureau/legacy-report.js'
import { previewBureauReports } from '../src/server/bureau/report-import-preview.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { reconcileBureauReportSnapshot } from '../src/server/bureau/report-import-reconciliation.js'
import { openPlatformDatabase, type PlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const regionUid = 'bureau-import-fixture'
const batchUid = 'fixture-batch-one'
const report = {
  sourceId: '001', school_code: '000071', school_name: '历史校名示例', month: '2026-10', report_source: 'api',
  period_status: 'closed', submitted_at: '2026-11-01T08:00:00+08:00', received_at: '2026-11-01 00:00:01.100 +00:00',
  expense_detail: { subtotal: '10.01', detail: [null, 3] }, income_expense: { total: 10.01 },
  meal_fee: [], balance_sheet: [{ account_code: '0030', amount: '012.30' }],
}
const pack = (rows: object[], uid = regionUid) => ({ regionUid: uid, rows })

function seed(db: PlatformDatabase) {
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000011', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 'school-fixture', name: '现行校名示例', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000071' }, { scheme: 'bureau_code', value: 'alias' }],
  })
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 3)
  t.after(() => db.close())
  seed(db)
  return db
}

const count = (db: PlatformDatabase) => db.prepare('SELECT count(*) FROM bureau_report_imports').pluck().get()

test('import keeps the old snapshot and first batch UID even when JSON keys arrive in a different order', t => {
  const db = setup(t)
  assert.deepEqual(importBureauReports(db, pack([report]), batchUid), { inserted: 1, alreadyPresent: 0 })
  const stored = db.prepare<[], {
    school_uid: string; report_uid: string; source_hash: string; batch_uid: string; original_payload: string
  }>('SELECT school_uid, report_uid, source_hash, batch_uid, original_payload FROM bureau_report_imports').get()
  assert.ok(stored)
  assert.equal(stored.school_uid, 'school-fixture')
  assert.match(stored.report_uid, /^[\da-f-]{36}$/)
  assert.match(stored.source_hash, /^[\da-f]{64}$/)
  const { sourceId: _sourceId, ...original } = report
  assert.deepEqual(JSON.parse(stored.original_payload), original)
  const replay = { ...report, expense_detail: { detail: [null, 3], subtotal: '10.01' } }
  assert.deepEqual(importBureauReports(db, pack([replay]), 'fixture-batch-two'), { inserted: 0, alreadyPresent: 1 })
  assert.equal(count(db), 1)
  assert.equal(db.prepare('SELECT batch_uid FROM bureau_report_imports').pluck().get(), batchUid)
  assert.throws(() => db.prepare("UPDATE bureau_report_imports SET source_hash = ''").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM bureau_report_imports').run(), /immutable/)
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO bureau_report_imports SELECT * FROM bureau_report_imports').run(), /immutable/)
})

test('a changed legacy record or school-month collision aborts the entire batch', t => {
  const db = setup(t)
  importBureauReports(db, pack([report]), batchUid)
  const newReport = { ...report, sourceId: '002', month: '2026-11' }
  assert.throws(() => importBureauReports(db, pack([newReport, { ...report, meal_fee: [5] }]), 'fixture-batch-two'), /source.*conflict/i)
  assert.equal(count(db), 1)
  assert.throws(() => importBureauReports(db, pack([newReport, { ...report, sourceId: '003', school_code: 'alias' }]), 'fixture-batch-two'), /school.month.*conflict/i)
  assert.equal(count(db), 1)
})

test('import requires a reviewed source, same district and JSON data without silently converting invalid values', t => {
  const db = setup(t)
  assert.throws(() => importBureauReports(db, pack([{ ...report, report_source: null }]), batchUid), /require review/i)
  assert.throws(() => importBureauReports(db, pack([report], 'other'), batchUid), /region/)
  assert.throws(() => importBureauReports(db, pack([{ ...report, meal_fee: [Infinity] }]), batchUid), /JSON/)
  const legacy = { ...report, submitted_at: '', report_source: null,
    income_expense: { current: { simplified_report: { total: '10.01' } } } }
  assert.deepEqual(importBureauReports(db, pack([legacy]), batchUid), { inserted: 1, alreadyPresent: 0 })
  assert.equal(db.prepare('SELECT report_source FROM bureau_report_imports').pluck().get(), 'form')
  assert.equal(db.prepare("SELECT json_type(original_payload, '$.report_source') FROM bureau_report_imports").pluck().get(), 'null')
  assert.equal(db.prepare("SELECT json_extract(original_payload, '$.submitted_at') FROM bureau_report_imports").pluck().get(), '')
})

test('final report snapshot reconciles unchanged, amended, new and missing reports without touching the archive', t => {
  const db = setup(t)
  const amended = { ...report, sourceId: '002', month: '2026-11' }
  const missing = { ...report, sourceId: '003', month: '2026-09' }
  importBureauReports(db, pack([report, amended, missing]), batchUid)
  const before = db.prepare('SELECT * FROM bureau_report_imports ORDER BY source_id').all()
  db.pragma('query_only = ON')

  const same = { ...report, expense_detail: { detail: [null, 3], subtotal: '10.01' } }
  assert.equal(reconcileBureauReportSnapshot(db, pack([same, amended, missing])).matchesArchive, true)
  const latest = [same, { ...amended, balance_sheet: [{ account_code: '0030', amount: '012.31' }] },
    { ...report, sourceId: '004', month: '2026-12' }]
  const result = reconcileBureauReportSnapshot(db, pack(latest))
  assert.equal(result.matchesArchive, false)
  assert.deepEqual(result.summary, {
    archived: 3, incoming: 3, unchanged: 1, added: 1, changed: 1, conflict: 0, needsReview: 0, missing: 1,
  })
  assert.deepEqual(result.records.map(({ sourceId, schoolCode, status }) => [sourceId, schoolCode, status]), [
    ['001', '000071', 'unchanged'], ['002', '000071', 'changed'], ['004', '000071', 'added'],
  ])
  assert.deepEqual(result.missing, [{ sourceId: '003', schoolUid: 'school-fixture', month: '2026-09' }])
  assert.equal(JSON.stringify(result).includes('012.31'), false)
  assert.deepEqual(db.prepare('SELECT * FROM bureau_report_imports ORDER BY source_id').all(), before)

  const fresh = setup(t)
  assert.deepEqual(importBureauReports(fresh, pack(latest), 'fixture-final-snapshot'), { inserted: 3, alreadyPresent: 0 })
  assert.equal(reconcileBureauReportSnapshot(fresh, pack(latest)).matchesArchive, true)
  assert.deepEqual(fresh.pragma('foreign_key_check'), [])
})

test('final report snapshot keeps identity conflicts distinct from unresolved source and duplicate rows', t => {
  const db = setup(t)
  importBureauReports(db, pack([report, { ...report, sourceId: '002', month: '2026-11' }]), batchUid)
  const result = reconcileBureauReportSnapshot(db, pack([
    { ...report, sourceId: '009', school_code: 'alias' },
    { ...report, sourceId: '002', month: '2026-12' },
    { ...report, sourceId: '006', month: '2026-08', report_source: null },
    { ...report, sourceId: '007', month: '2026-07' },
    { ...report, sourceId: '007', month: '2026-06' },
  ]))
  assert.deepEqual(result.records.map(row => row.status), ['conflict', 'conflict', 'needs-review', 'needs-review', 'needs-review'])
  assert.deepEqual(result.records.map(row => row.reason), ['school-month-id-changed', 'source-id-remapped', null, null, null])
  assert.deepEqual(result.records[2]?.issues, ['unknown-report-source'])
  assert.deepEqual(result.records[3]?.issues, ['duplicate-source-id'])
  assert.deepEqual(result.missing.map(row => row.sourceId), ['001'])
  assert.equal(reconcileBureauReportSnapshot(db, pack([])).summary.missing, 2)
  assert.throws(() => reconcileBureauReportSnapshot(db, pack([], 'other')), /region/)
  assert.throws(() => reconcileBureauReportSnapshot(db, pack([{ ...report, meal_fee: false }])), /meal_fee/)
  assert.equal(count(db), 2)
})

function legacyFixture(t: TestContext, version: '0.1.0' | '1.1.1') {
  const root = mkdtempSync(join(tmpdir(), 'bureau-legacy-snapshot-'))
  const file = join(root, 'legacy.db')
  const writer = new Database(file)
  t.after(() => {
    writer.close()
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  })
  writer.pragma('journal_mode = WAL')
  writer.pragma('wal_autocheckpoint = 0')
  const sourceColumn = version === '1.1.1' ? ', report_source TEXT' : ''
  writer.exec(`
    CREATE TABLE school_reports (
      id INTEGER PRIMARY KEY, school_code TEXT NOT NULL, school_name TEXT NOT NULL, month TEXT NOT NULL,
      period_status TEXT NOT NULL, submitted_at TEXT NOT NULL, received_at DATETIME NOT NULL,
      expense_detail JSON NOT NULL, income_expense JSON NOT NULL, meal_fee JSON NOT NULL, balance_sheet JSON NOT NULL
      ${sourceColumn}, UNIQUE(school_code, month)
    );
  `)
  writer.pragma('wal_checkpoint(TRUNCATE)')
  const insert = writer.prepare(`INSERT INTO school_reports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${sourceColumn ? ', ?' : ''})`)
  function add(id: bigint, month: string, income: object = report.income_expense, source = report.report_source) {
    insert.run(
      id, report.school_code, report.school_name, month, report.period_status, report.submitted_at, report.received_at,
      JSON.stringify(report.expense_detail), JSON.stringify(income), JSON.stringify(report.meal_fee),
      JSON.stringify(report.balance_sheet), ...(sourceColumn ? [source] : []),
    )
  }
  function read(path = file, selectedVersion = version) {
    const readonly = new Database(path, { readonly: true, fileMustExist: true })
    try { return readLegacyBureauReportSnapshot(readonly, { regionUid, legacyVersion: selectedVersion }) }
    finally { readonly.close() }
  }
  return { root, file, writer, add, read }
}

test('a WAL backup supplies an exact immutable legacy snapshot for import and final reconciliation', async t => {
  const legacy = legacyFixture(t, '1.1.1')
  const checkpointed = readFileSync(legacy.file)
  legacy.add(9007199254740993n, '2026-10')
  assert.deepEqual(readFileSync(legacy.file), checkpointed)
  const initialPath = join(legacy.root, 'initial.db')
  await legacy.writer.backup(initialPath)
  const initial = legacy.read(initialPath)
  assert.deepEqual(initial, pack([{ ...report, sourceId: '9007199254740993' }]))
  const platform = setup(t)
  assert.deepEqual(importBureauReports(platform, initial, batchUid), { inserted: 1, alreadyPresent: 0 })

  legacy.writer.prepare('UPDATE school_reports SET expense_detail = ?').run('{"subtotal":"10.02","detail":[null,3]}')
  legacy.add(9n, '2026-11')
  const finalPath = join(legacy.root, 'final.db')
  await legacy.writer.backup(finalPath)
  const final = legacy.read(finalPath)
  assert.deepEqual(final.rows.map(row => row.sourceId), ['9', '9007199254740993'])
  assert.deepEqual(legacy.read(initialPath), initial)
  assert.deepEqual(reconcileBureauReportSnapshot(platform, final).records.map(row => row.status), ['added', 'changed'])
  assert.equal(count(platform), 1)
})

test('the 0.1.0 snapshot leaves unmarked report origins open for existing review', t => {
  const legacy = legacyFixture(t, '0.1.0')
  legacy.add(1n, '2026-10')
  legacy.add(2n, '2026-11', { current: { simplified_report: { subtotal: '10.01' } } })
  const snapshot = legacy.read()
  assert.deepEqual(snapshot.rows.map(row => row.report_source), [null, null])
  const review = previewBureauReports(setup(t), snapshot)
  assert.deepEqual(review.records.map(row => row.reportSource), [null, 'form'])
  assert.deepEqual(review.records[0]?.issues, ['unknown-report-source'])
  assert.throws(() => legacy.read(legacy.file, '1.1.1'), /schema/)
  assert.throws(() => readLegacyBureauReportSnapshot(legacy.writer, { regionUid, legacyVersion: '0.1.0' }), /read-only/)
})

test('legacy snapshot rejects malformed details and unsafe numeric values without exposing the raw row', t => {
  const legacy = legacyFixture(t, '1.1.1')
  const update = legacy.writer.prepare('UPDATE school_reports SET meal_fee = ?')
  legacy.add(1n, '2026-10')
  for (const invalid of ['{fictional-bad-legacy-details}', 'false', '[9007199254740993]', '[1e400]']) {
    update.run(invalid)
    assert.throws(() => legacy.read(), { message: /^Legacy snapshot row 1.*meal_fee\b(?!.*fictional-bad-legacy-details).*$/ })
  }
  update.run('["9007199254740993"]')
  assert.deepEqual(legacy.read().rows[0]?.meal_fee, ['9007199254740993'])
})

test('a 002 WAL backup restores the pre-import database after an isolated 003 migration rehearsal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'platform-bureau-rehearsal-'))
  const targetPath = join(root, 'target.db')
  const legacyPath = join(root, 'legacy.db')
  const backupPath = join(root, 'backup.db')
  const restoredPath = join(root, 'restored.db')
  try {
    const legacy = new Database(legacyPath)
    try {
      legacy.exec(`
        CREATE TABLE school_reports (
          id INTEGER PRIMARY KEY, school_code TEXT NOT NULL, school_name TEXT NOT NULL, month TEXT NOT NULL,
          period_status TEXT NOT NULL, report_source TEXT, submitted_at TEXT NOT NULL, received_at TEXT NOT NULL,
          expense_detail TEXT NOT NULL, income_expense TEXT NOT NULL, meal_fee TEXT NOT NULL, balance_sheet TEXT NOT NULL
        ) STRICT
      `)
      legacy.prepare('INSERT INTO school_reports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        1, report.school_code, report.school_name, report.month, report.period_status, report.report_source,
        report.submitted_at, report.received_at, JSON.stringify(report.expense_detail), JSON.stringify(report.income_expense),
        JSON.stringify(report.meal_fee), JSON.stringify(report.balance_sheet),
      )
    } finally { legacy.close() }
    const sourceHash = createHash('sha256').update(readFileSync(legacyPath)).digest('hex')
    const source = new Database(legacyPath, { readonly: true, fileMustExist: true })
    let rows: object[]
    try {
      rows = source.prepare<[], {
        expense_detail: string; income_expense: string; meal_fee: string; balance_sheet: string
      }>(`
        SELECT CAST(id AS TEXT) AS sourceId, school_code, school_name, month, period_status, report_source,
               submitted_at, received_at, expense_detail, income_expense, meal_fee, balance_sheet
        FROM school_reports ORDER BY id
      `).all().map(row => ({
        ...row, expense_detail: JSON.parse(row.expense_detail), income_expense: JSON.parse(row.income_expense),
        meal_fee: JSON.parse(row.meal_fee), balance_sheet: JSON.parse(row.balance_sheet),
      }))
    } finally { source.close() }
    const before = openPlatformDatabase(targetPath, 2)
    try {
      before.pragma('wal_autocheckpoint = 0')
      seed(before)
      assert.equal(before.pragma('journal_mode', { simple: true }), 'wal')
      await before.backup(backupPath)
    } finally { before.close() }
    const target = openPlatformDatabase(targetPath, 3)
    try {
      assert.deepEqual(importBureauReports(target, pack(rows), batchUid), { inserted: 1, alreadyPresent: 0 })
      const data = target.prepare<[], { snapshot: string }>('SELECT original_payload AS snapshot FROM bureau_report_imports').get()
      assert.ok(data)
      const { sourceId: _sourceId, ...original } = report
      assert.deepEqual(JSON.parse(data.snapshot), original)
      assert.equal(target.prepare('SELECT source_id FROM bureau_report_imports').pluck().get(), '1')
      assert.deepEqual(target.pragma('foreign_key_check'), [])
      assert.equal(target.pragma('quick_check', { simple: true }), 'ok')
    } finally { target.close() }
    const snapshot = new Database(backupPath, { readonly: true, fileMustExist: true })
    try { await snapshot.backup(restoredPath) } finally { snapshot.close() }
    const restored = new Database(restoredPath, { readonly: true, fileMustExist: true })
    try {
      assert.equal(restored.pragma('quick_check', { simple: true }), 'ok')
      assert.equal(restored.prepare('SELECT max(version) FROM migration_schema_migrations').pluck().get(), 2)
      assert.equal(restored.prepare('SELECT count(*) FROM org_schools').pluck().get(), 1)
      assert.equal(restored.prepare("SELECT name FROM sqlite_schema WHERE name = 'bureau_report_imports'").get(), undefined)
    } finally { restored.close() }
    assert.equal(createHash('sha256').update(readFileSync(legacyPath)).digest('hex'), sourceHash)
  } finally {
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  }
})
