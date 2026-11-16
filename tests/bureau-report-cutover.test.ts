import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { readLegacyBureauReportSnapshot } from '../src/server/bureau/legacy-report.js'
import { createBureauArchiveReader } from '../src/server/bureau/report-archive.js'
import { reconcileBureauReportSnapshot } from '../src/server/bureau/report-import-reconciliation.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { previewBureauReportRollback } from '../src/server/bureau/report-rollback.js'
import { openPlatformDatabase, type PlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'
import { applyFixturePlan } from './support/bureau-rollback-fixture.js'

const regionUid = 'fictional-cutover-region'
const schoolUid = 'fictional-cutover-school'
const schoolCode = '000007'
const schoolName = '虚构切换学校'
const legacyOptions = { regionUid, legacyVersion: '1.1.1' } as const
const firstReceipt = '2026-11-02 16:00:00.000 +08:00'
const initial = Date.UTC(2026, 10, 15, 8)
const key = 'fictional-cutover-api-key'

function report(month: string, amount: string) {
  return {
    school_code: schoolCode, school_name: schoolName, month, period_status: 'open',
    submitted_at: '2026-11-01T00:00:00Z', expense_detail: { subtotal: amount },
    income_expense: {}, meal_fee: [], balance_sheet: {},
  }
}

function addLegacyRow(db: PlatformDatabase, month: string, amount: string, reportSource: 'api' | 'form') {
  const row = report(month, amount)
  db.prepare(`
    INSERT INTO school_reports (school_code, school_name, month, period_status, submitted_at, received_at,
      expense_detail, income_expense, meal_fee, balance_sheet, report_source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(row.school_code, row.school_name, row.month, row.period_status, row.submitted_at, firstReceipt,
    JSON.stringify(row.expense_detail), '{}', '[]', '{}', reportSource)
}

test('fictional bureau handoff connects WAL snapshots, the desktop endpoint and an atomic legacy rollback rehearsal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bureau-cutover-'))
  const path = (name: string) => join(root, name + '.db')
  const connections: PlatformDatabase[] = []
  function keep(db: PlatformDatabase) {
    connections.push(db)
    return db
  }
  const readOnly = (name: string) => keep(new Database(path(name), { readonly: true, fileMustExist: true }))
  t.after(() => {
    for (const db of connections.reverse()) if (db.open) db.close()
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  })

  const legacy = keep(new Database(path('legacy')))
  legacy.pragma('journal_mode = WAL')
  legacy.pragma('wal_autocheckpoint = 0')
  legacy.exec(`
    CREATE TABLE school_registry (school_code TEXT UNIQUE, report_mode TEXT, status TEXT);
    INSERT INTO school_registry VALUES ('000007', 'api', 'active');
    CREATE TABLE school_reports (
      id INTEGER PRIMARY KEY, school_code TEXT NOT NULL, school_name TEXT NOT NULL, month TEXT NOT NULL,
      period_status TEXT NOT NULL, submitted_at TEXT NOT NULL, received_at DATETIME NOT NULL,
      expense_detail JSON NOT NULL, income_expense JSON NOT NULL, meal_fee JSON NOT NULL, balance_sheet JSON NOT NULL,
      report_source TEXT, UNIQUE(school_code, month)
    );
  `)
  addLegacyRow(legacy, '2026-10', '001.50', 'api')
  addLegacyRow(legacy, '2026-09', '003.00', 'form')
  await legacy.backup(path('before-freeze'))

  const base = keep(openPlatformDatabase(path('existing-platform'), 2))
  initializeRegion(base, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(base, { uid: schoolUid, name: schoolName, sources: [], identifiers: [{ scheme: 'bureau_code', value: schoolCode }] })
  await base.backup(path('trial'))
  const trial = keep(openPlatformDatabase(path('trial'), 4))
  const before = readLegacyBureauReportSnapshot(readOnly('before-freeze'), legacyOptions)
  assert.deepEqual(importBureauReports(trial, before, 'fictional-trial'), { inserted: 2, alreadyPresent: 0 })

  legacy.prepare('UPDATE school_reports SET expense_detail = ? WHERE month = ?').run('{"subtotal":"001.60"}', '2026-10')
  addLegacyRow(legacy, '2026-08', '000.50', 'api')
  await legacy.backup(path('frozen'))
  legacy.close()
  const frozen = readOnly('frozen')
  const final = readLegacyBureauReportSnapshot(frozen, legacyOptions)
  assert.deepEqual(reconcileBureauReportSnapshot(trial, final).summary, {
    archived: 2, incoming: 3, unchanged: 1, added: 1, changed: 1, conflict: 0, needsReview: 0, missing: 0,
  })

  await base.backup(path('enabled'))
  const enabled = keep(openPlatformDatabase(path('enabled'), 4))
  assert.deepEqual(importBureauReports(enabled, final, 'fictional-final'), { inserted: 3, alreadyPresent: 0 })
  assert.equal(reconcileBureauReportSnapshot(enabled, final).matchesArchive, true)
  const options = { db: enabled, trustedOrigin: 'https://bureau-fixture.invalid', sessionTtlMs: 60_000, now: () => initial }
  const pausedApp = createPlatformApp(options)
  const activeApp = createPlatformApp({ ...options, bureauDesktopReportBindings: [
    { schoolUid, schoolCode, reportMode: 'api', keyDigest: desktopReportDigest(key) },
  ] })
  const submit = (app: ReturnType<typeof createPlatformApp>, month: string, amount: string) => request(app, 'POST', '/api/school-report',
    { 'Content-Type': 'application/json', 'X-API-Key': key }, JSON.stringify(report(month, amount)))

  assert.equal((await submit(pausedApp, '2026-11', '009.00')).status, 404)
  const form = await submit(activeApp, '2026-09', '099.00')
  assert.equal(form.status, 409)
  const amended = await submit(activeApp, '2026-10', '007.50')
  assert.equal(amended.status, 200)
  assert.deepEqual(amended.body, { success: true, received_at: new Date(firstReceipt).toISOString() })
  assert.deepEqual((await submit(activeApp, '2026-10', '007.50')).body, amended.body)
  const added = await submit(activeApp, '2026-11', '009.00')
  assert.equal(added.status, 200)
  assert.deepEqual(added.body, { success: true, received_at: new Date(initial).toISOString() })
  assert.equal(enabled.prepare('SELECT count(*) FROM bureau_desktop_report_versions').pluck().get(), 2)
  const current = createBureauArchiveReader(enabled, 'current')
  const [october] = current.list('2026-10', null).reports
  assert.ok(october && 'revision' in october)
  assert.equal(october.revision, 1)
  assert.deepEqual(current.read(october.uid)?.original, {
    ...report('2026-10', '007.50'), received_at: new Date(firstReceipt).toISOString(), report_source: 'api',
  })
  assert.equal(reconcileBureauReportSnapshot(enabled, final).matchesArchive, true)
  enabled.close()

  const frozenPlatform = readOnly('enabled')
  const plan = previewBureauReportRollback(frozenPlatform, frozen, legacyOptions)
  assert.equal(plan.status, 'ready')
  assert.deepEqual(plan.operations.map(operation => [operation.action, operation.values.month]), [
    ['update', '2026-10'], ['insert', '2026-11'],
  ])
  await frozen.backup(path('collision-copy'))
  const collision = keep(new Database(path('collision-copy')))
  addLegacyRow(collision, '2026-11', '008.11', 'api')
  const stale = readLegacyBureauReportSnapshot(readOnly('collision-copy'), legacyOptions)
  assert.throws(() => applyFixturePlan(collision, plan), /UNIQUE constraint failed/)
  assert.deepEqual(readLegacyBureauReportSnapshot(readOnly('collision-copy'), legacyOptions), stale)
  collision.prepare('UPDATE school_reports SET expense_detail = ? WHERE month = ?').run('{"subtotal":"001.61"}', '2026-10')
  const edited = readLegacyBureauReportSnapshot(readOnly('collision-copy'), legacyOptions)
  assert.throws(() => applyFixturePlan(collision, plan), /Stale legacy report hash/)
  assert.deepEqual(readLegacyBureauReportSnapshot(readOnly('collision-copy'), legacyOptions), edited)

  await frozen.backup(path('rollback-copy'))
  const rollback = keep(new Database(path('rollback-copy')))
  applyFixturePlan(rollback, plan)
  assert.equal(rollback.pragma('integrity_check', { simple: true }), 'ok')
  const returned = readOnly('rollback-copy')
  const result = readLegacyBureauReportSnapshot(returned, legacyOptions)
  assert.deepEqual(result.rows.map(row => [row.month, row.expense_detail]), [
    ['2026-10', { subtotal: '007.50' }], ['2026-09', { subtotal: '003.00' }],
    ['2026-08', { subtotal: '000.50' }], ['2026-11', { subtotal: '009.00' }],
  ])
  assert.equal(result.rows[0]?.sourceId, final.rows[0]?.sourceId)
  assert.equal(result.rows[0]?.received_at, firstReceipt)
  assert.equal(result.rows[3]?.received_at, new Date(initial).toISOString())
  assert.deepEqual(readLegacyBureauReportSnapshot(frozen, legacyOptions), final)
  assert.deepEqual(previewBureauReportRollback(frozenPlatform, returned, legacyOptions).summary,
    { candidates: 2, inserts: 0, updates: 0, unchanged: 2, conflicts: 0 })
  assert.deepEqual(frozenPlatform.pragma('foreign_key_check'), [])
  assert.equal(frozenPlatform.prepare('SELECT count(*) FROM org_schools').pluck().get(), 1)
})
