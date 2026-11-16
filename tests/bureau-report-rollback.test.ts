import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { createDesktopReportWriter, desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { createPublicFormPreview, readPublicFormInput } from '../src/server/bureau/public-form-preview.js'
import { readLegacyBureauReportSnapshot } from '../src/server/bureau/legacy-report.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { previewBureauReports } from '../src/server/bureau/report-import-preview.js'
import { previewBureauReportRollback } from '../src/server/bureau/report-rollback.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { applyFixturePlan } from './support/bureau-rollback-fixture.js'

const regionUid = 'fictional-rollback-region'
const firstReceipt = '2026-11-02 16:00:00.000 +08:00'
const initial = Date.UTC(2026, 10, 15, 8)
const archived = {
  sourceId: '9007199254740993', school_code: '000001', school_name: '虚构旧校名', month: '2026-10',
  period_status: 'open', submitted_at: '2026-11-01T00:00:00Z', received_at: firstReceipt,
  expense_detail: { z: 1, a: '001.50' }, income_expense: {}, meal_fee: [], balance_sheet: {}, report_source: 'api',
}

function setup(t: TestContext, version: '0.1.0' | '1.1.1', platformVersion: 4 | 5 = 4) {
  const dir = mkdtempSync(join(tmpdir(), 'bureau-rollback-'))
  const platformFile = join(dir, 'platform.db')
  const legacyFile = join(dir, 'legacy.db')
  const platform = openPlatformDatabase(platformFile, platformVersion)
  const legacy = new Database(legacyFile)
  t.after(() => {
    platform.close()
    legacy.close()
    for (const file of readdirSync(dir)) rmSync(join(dir, file))
    rmdirSync(dir)
  })
  initializeRegion(platform, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(platform, { uid: 'fictional-alpha', name: '虚构已登记校名', sources: [], identifiers: [
    { scheme: 'bureau_code', value: '000001' }, { scheme: 'bureau_code', value: '000011' },
  ] })
  importBureauReports(platform, { regionUid, rows: [archived] }, 'fictional-rollback-batch')
  const hasSource = version === '1.1.1'
  legacy.exec(`
    CREATE TABLE school_registry (school_code TEXT UNIQUE, report_mode TEXT, status TEXT);
    INSERT INTO school_registry VALUES ('000001', 'api', 'active'), ('000011', 'api', 'active');
    CREATE TABLE school_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT, school_code TEXT NOT NULL, school_name TEXT NOT NULL, month TEXT NOT NULL,
      period_status TEXT NOT NULL, submitted_at TEXT NOT NULL, received_at DATETIME NOT NULL,
      expense_detail JSON NOT NULL, income_expense JSON NOT NULL, meal_fee JSON NOT NULL, balance_sheet JSON NOT NULL,
      ${hasSource ? 'report_source TEXT, ' : ''} UNIQUE(school_code, month)
    );
    INSERT INTO school_reports VALUES (9007199254740993, '000001', '虚构旧校名', '2026-10', 'open',
      '2026-11-01T00:00:00Z', '2026-11-02 16:00:00.000 +08:00', '{"z":1,"a":"001.50"}', '{}', '[]', '{}'
      ${hasSource ? ", 'api'" : ''});
  `)
  let now = initial
  const writer = createDesktopReportWriter(platform, () => now)
  function submit(month: string, code: string, amount: string) {
    const result = writer.write({ schoolUid: 'fictional-alpha', schoolCode: code, keyDigest: '', reportMode: 'api' }, {
      school_code: code, school_name: '虚构客户端校名', month, period_status: 'open',
      submitted_at: '2026-11-15T00:00:00Z', expense_detail: { amount }, income_expense: {}, meal_fee: [], balance_sheet: {},
    })
    assert.equal(result.status, 'accepted')
    now += 60_000
    return result
  }
  function preview(region = regionUid, target = version, includeWebForms = false) {
    const source = new Database(platformFile, { readonly: true, fileMustExist: true })
    const destination = new Database(legacyFile, { readonly: true, fileMustExist: true })
    try {
      return previewBureauReportRollback(source, destination, { regionUid: region, legacyVersion: target, includeWebForms })
    } finally {
      destination.close()
      source.close()
    }
  }
  return { platform, legacy, legacyFile, submit, preview, hasSource }
}

test('the desktop rollback plan stays blocked when 005 holds web reports it cannot transfer', t => {
  const { platform, legacy, submit, preview } = setup(t, '1.1.1', 5)
  submit('2026-11', '000001', '008.00')
  const forms = createPublicFormPreview(platform, [{ schoolUid: 'fictional-alpha', schoolCode: '000001',
    keyDigest: desktopReportDigest(randomBytes(24).toString('hex')) }], () => initial)
  const school = forms.school('000001')
  const input = readPublicFormInput({ simplified_report: { total_income: 60, personnel_expense: 15, operating_expense: 20 } })
  assert.ok(school && input)
  assert.equal(forms.write(school, '2026-12', input), 'saved')
  const plan = preview()
  assert.equal(plan.status, 'blocked')
  assert.deepEqual(plan.conflicts, [{ schoolUid: 'fictional-alpha', month: '2026-12', reason: 'web-form-rollback-unsupported' }])
  assert.deepEqual(plan.operations, [])
  assert.equal(legacy.prepare('SELECT count(*) FROM school_reports').pluck().get(), 1)
})

for (const version of ['0.1.0', '1.1.1'] as const) {
  test(`web form rollback reconciles a mixed report batch on a fictional ${version} database`, t => {
    const { platform, legacy, legacyFile, submit, preview, hasSource } = setup(t, version, 5)
    const formUid = 'fictional-beta'
    const formCode = '000002'
    const alias = '000012'
    registerSchool(platform, { uid: formUid, name: '虚构填报学校', sources: [], identifiers: [
      { scheme: 'bureau_code', value: formCode }, { scheme: 'bureau_code', value: alias },
    ] })
    const original = { ...archived, sourceId: '9007199254740994', school_code: formCode, school_name: '虚构旧填报名',
      period_status: 'closed', report_source: 'form', income_expense: { current: {
        private_school: { total_income: 55, personnel_expense: 15, operating_expense: 20 },
      } } }
    importBureauReports(platform, { regionUid, rows: [original] }, 'fictional-web-rollback-source')
    legacy.prepare("INSERT INTO school_registry VALUES (?, 'form', 'active'), (?, 'form', 'active')").run(formCode, alias)
    legacy.prepare(`INSERT INTO school_reports (id, school_code, school_name, month, period_status, submitted_at, received_at,
      expense_detail, income_expense, meal_fee, balance_sheet${hasSource ? ', report_source' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${hasSource ? ", 'form'" : ''})`)
      .run(original.sourceId, formCode, original.school_name, original.month, original.period_status, original.submitted_at,
        firstReceipt, JSON.stringify(original.expense_detail), JSON.stringify(original.income_expense), '[]', '{}')
    submit('2026-11', '000001', '003.50')
    const forms = createPublicFormPreview(platform, [{ schoolUid: formUid, schoolCode: alias,
      keyDigest: desktopReportDigest(randomBytes(24).toString('hex')) }], () => initial)
    const school = forms.school(alias)
    const input = readPublicFormInput({ simplified_report: { total_income: 21.25, personnel_expense: 15.15, operating_expense: 20.75 } })
    assert.ok(school && input)
    assert.equal(forms.write(school, '2026-10', input), 'saved')
    assert.equal(forms.write(school, '2026-12', input), 'saved')
    const webHistory = platform.prepare('SELECT * FROM bureau_form_report_versions ORDER BY month').all()
    const before = legacy.prepare('SELECT * FROM school_reports ORDER BY id').safeIntegers().all()
    const plan = preview(regionUid, version, true)
    assert.equal(plan.status, 'ready')
    assert.deepEqual(plan.summary, { candidates: 3, inserts: 2, updates: 1, unchanged: 0, conflicts: 0 })
    const update = plan.operations.find(op => op.action === 'update')
    assert.ok(update?.action === 'update')
    assert.equal(update.sourceId, original.sourceId)
    assert.equal(update.values.school_code, formCode)
    assert.equal(update.values.received_at, firstReceipt)
    assert.equal(update.values.report_source, hasSource ? 'form' : undefined)
    assert.equal(JSON.parse(update.values.income_expense).current.simplified_report.surplus, -14.65)
    assert.deepEqual(legacy.prepare('SELECT * FROM school_reports ORDER BY id').safeIntegers().all(), before)

    legacy.prepare("UPDATE school_reports SET school_name = '虚构停写后改名' WHERE school_code = ?").run(formCode)
    const stale = legacy.prepare('SELECT * FROM school_reports ORDER BY id').safeIntegers().all()
    assert.throws(() => applyFixturePlan(legacy, plan, hasSource), /Stale legacy report hash/)
    assert.deepEqual(legacy.prepare('SELECT * FROM school_reports ORDER BY id').safeIntegers().all(), stale)
    assert.deepEqual(preview(regionUid, version, true).conflicts.map(row => row.reason), ['legacy-row-changed'])
    legacy.prepare('UPDATE school_reports SET school_name = ? WHERE school_code = ?').run(original.school_name, formCode)

    if (hasSource) {
      legacy.prepare("UPDATE school_reports SET report_source = 'api' WHERE school_code = ?").run(formCode)
      assert.deepEqual(preview(regionUid, version, true).conflicts.map(row => row.reason), ['legacy-software'])
      legacy.prepare("UPDATE school_reports SET report_source = 'form' WHERE school_code = ?").run(formCode)
    } else {
      legacy.prepare("UPDATE school_reports SET income_expense = '{}' WHERE school_code = ?").run(formCode)
      assert.deepEqual(preview(regionUid, version, true).conflicts.map(row => row.reason), ['legacy-source-unconfirmed'])
      legacy.prepare('UPDATE school_reports SET income_expense = ? WHERE school_code = ?').run(JSON.stringify(original.income_expense), formCode)
    }
    applyFixturePlan(legacy, plan, hasSource)
    assert.equal(legacy.pragma('integrity_check', { simple: true }), 'ok')
    assert.deepEqual(preview(regionUid, version, true).summary, { candidates: 3, inserts: 0, updates: 0, unchanged: 3, conflicts: 0 })
    assert.deepEqual(platform.prepare('SELECT * FROM bureau_form_report_versions ORDER BY month').all(), webHistory)
    const restored = new Database(legacyFile, { readonly: true, fileMustExist: true })
    try {
      const snapshot = readLegacyBureauReportSnapshot(restored, { regionUid, legacyVersion: version })
      const rows = snapshot.rows.filter(row => row.school_code === formCode || row.school_code === alias)
      assert.equal(rows.length, 2)
      assert.deepEqual(previewBureauReports(platform, { regionUid, rows }).records.map(row => row.reportSource), ['form', 'form'])
    } finally {
      restored.close()
    }
  })

  test(`rollback preview rehearses amendments and new months on a fictional ${version} database`, t => {
    const { platform, legacy, submit, preview, hasSource } = setup(t, version)
    submit('2026-10', '000011', '005.00')
    submit('2026-10', '000011', '007.50')
    assert.deepEqual(submit('2026-11', '000001', '008.00'), {
      status: 'accepted', receivedAt: new Date(initial + 120_000).toISOString(),
    })
    submit('2026-11', '000011', '009.00')
    const archivedState = platform.prepare('SELECT * FROM bureau_report_imports').all()
    const versionState = platform.prepare('SELECT * FROM bureau_desktop_report_versions').all()
    const oldState = legacy.prepare('SELECT * FROM school_reports').safeIntegers().all()
    const plan = preview()
    assert.equal(plan.status, 'ready')
    assert.deepEqual(plan.summary, { candidates: 2, inserts: 1, updates: 1, unchanged: 0, conflicts: 0 })
    assert.deepEqual(legacy.prepare('SELECT * FROM school_reports').safeIntegers().all(), oldState)

    const [change, added] = plan.operations
    assert.ok(change?.action === 'update' && added?.action === 'insert')
    assert.equal(change.sourceId, archived.sourceId)
    assert.match(change.expectedHash, /^[a-f0-9]{64}$/)
    assert.equal(change.values.school_code, '000001')
    assert.equal(change.values.school_name, '虚构已登记校名')
    assert.equal(change.values.received_at, firstReceipt)
    assert.equal(change.values.expense_detail, '{"amount":"007.50"}')
    assert.equal(added.values.school_code, '000001')
    assert.equal(added.values.expense_detail, '{"amount":"009.00"}')
    assert.equal(new Date(added.values.received_at).toISOString(), new Date(initial + 120_000).toISOString())
    for (const operation of plan.operations) assert.equal(operation.values.report_source, hasSource ? 'api' : undefined)

    // Rehearsal only. The planner opens no write path to an old service.
    legacy.transaction(() => {
      const columns = Object.keys(change.values)
      const amended = legacy.prepare(`UPDATE school_reports SET ${columns.map(c => `${c} = @${c}`)} WHERE id = @id`)
        .run({ ...change.values, id: change.sourceId })
      assert.equal(amended.changes, 1)
      legacy.prepare(`INSERT INTO school_reports (${columns}) VALUES (${columns.map(c => '@' + c)})`).run(added.values)
    })()
    assert.equal(legacy.pragma('integrity_check', { simple: true }), 'ok')
    assert.deepEqual(preview().summary, { candidates: 2, inserts: 0, updates: 0, unchanged: 2, conflicts: 0 })
    assert.deepEqual(platform.prepare('SELECT * FROM bureau_report_imports').all(), archivedState)
    assert.deepEqual(platform.prepare('SELECT * FROM bureau_desktop_report_versions').all(), versionState)
  })
}

test('rollback preview withholds the entire batch when a target row changed or aliases collide', t => {
  const { legacy, submit, preview } = setup(t, '1.1.1')
  submit('2026-10', '000011', '002.00')
  submit('2026-11', '000001', '003.00')
  legacy.prepare("UPDATE school_reports SET received_at = '2026-11-03 16:00:00.000 +08:00'").run()
  const changed = preview()
  assert.equal(changed.status, 'blocked')
  assert.deepEqual(changed.operations, [])
  assert.deepEqual(changed.conflicts.map(row => row.reason), ['legacy-row-changed'])

  legacy.prepare("UPDATE school_reports SET received_at = ?, report_source = 'form'").run(firstReceipt)
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-form'])
  legacy.prepare('UPDATE school_reports SET report_source = NULL').run()
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-source-unconfirmed'])
  legacy.prepare("UPDATE school_reports SET report_source = 'api', school_code = '000011'").run()
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-alias-in-use'])
  legacy.prepare("UPDATE school_reports SET school_code = '000001', id = 5").run()
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-id-mismatch'])
  legacy.prepare('DELETE FROM school_reports').run()
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-row-missing'])
})

test('rollback preview protects a form archive imported after a desktop submission', t => {
  const { platform, submit, preview } = setup(t, '0.1.0')
  submit('2026-11', '000001', '003.00')
  importBureauReports(platform, { regionUid, rows: [{
    ...archived, sourceId: '2', month: '2026-11', report_source: 'form',
  }] }, 'form-archive-batch')
  const plan = preview()
  assert.equal(plan.status, 'blocked')
  assert.deepEqual(plan.operations, [])
  assert.deepEqual(plan.conflicts.map(row => row.reason), ['platform-form'])
})

test('rollback preview requires read-only inputs, the expected region, and a matching legacy shape', t => {
  const { platform, legacy, submit, preview } = setup(t, '0.1.0')
  assert.throws(() => previewBureauReportRollback(platform, legacy, { regionUid, legacyVersion: '0.1.0' }), /read-only/)
  assert.throws(() => preview('another-region'), /region/)
  assert.throws(() => preview(regionUid, '1.1.1'), /schema/)
  submit('2026-11', '000001', '003.00')
  legacy.prepare("UPDATE school_registry SET report_mode = 'form' WHERE school_code = '000001'").run()
  assert.deepEqual(preview().conflicts.map(row => row.reason), ['legacy-school-unavailable'])
})
