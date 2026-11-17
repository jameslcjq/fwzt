import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

// The rehearsal tool runs on copies and must never change what it is pointed at.
const tool = join(process.cwd(), 'dist', 'src', 'server', 'tools', 'import-rehearsal.js')
const application = (id: number, extra: Record<string, unknown> = {}) => ({ id, application_no: 'T2026' + id, school_id: 1, unit_name: '虚构学校一', applicant_name: '虚构申请人', department: '教务处', transport: '汽车',
  status: 'approved', source_channel: 'web', traveler_count: 1, total_days: 2, total_amount: 300.5, remark: null, rejection_reason: null, batch_no: null, approval_print_count: 0,
  approval_printed_at: null, reimbursement_print_count: 0, reimbursement_printed_at: null, created_by: null, created_at: '2026-10-01 08:00:00', updated_at: '2026-10-02 08:00:00',
  submitted_at: null, approved_at: null, archived_at: null, ...extra })

function legacyFile(directory: string, rows: Record<string, unknown>[]) {
  const file = join(directory, 'travel.db')
  const db = new Database(file)
  const keys = Object.keys(rows[0])
  db.exec(`CREATE TABLE travel_applications (${keys.map(key => `"${key}"`).join(', ')})`)
  const insert = db.prepare(`INSERT INTO travel_applications (${keys.map(key => `"${key}"`).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
  for (const row of rows) insert.run(...keys.map(key => row[key] as never))
  db.close()
  return file
}

function run(directory: string, travelRows: Record<string, unknown>[]) {
  const platform = join(directory, 'platform.db')
  const db = openPlatformDatabase(platform, 15)
  initializeRegion(db, { uid: 'rehearsal', name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [{ system: 'travel', table: 'schools', id: '1' }], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  db.close()
  const before = statSync(platform).mtimeMs
  const result = spawnSync(process.execPath, [tool, platform, 'rehearsal', '--travel', legacyFile(directory, travelRows)], { encoding: 'utf8' })
  const check = new Database(platform, { readonly: true })
  const stored = check.prepare<[], { n: number }>('SELECT count(*) AS n FROM travel_applications').get()?.n
  check.close()
  return { result, stored, untouched: statSync(platform).mtimeMs === before }
}

test('a clean copy is reported ready and nothing is written anywhere', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rehearsal-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { result, stored } = run(directory, [application(1), application(2)])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /travel_applications\s+rows\s+2\s+ready\s+2\s+existing\s+0\s+review\s+0/)
  assert.match(result.stdout, /Nothing was written/)
  assert.equal(stored, 0)
  assert.equal(result.stdout.includes('虚构申请人'), false)
})

test('rows that need review are counted by issue code and make the exit code 1', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rehearsal-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const { result, stored } = run(directory, [application(1), application(2, { school_id: 99 }), application(3, { application_no: 'T20261' })])
  assert.equal(result.status, 1)
  assert.match(result.stdout, /review\s+2\s+\[.*unknown-school:1/)
  assert.match(result.stdout, /some rows need review/)
  assert.equal(stored, 0)
})

test('a file without any of the expected tables is a failure, not a clean result', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rehearsal-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'empty.db')
  new Database(file).close()
  const platform = join(directory, 'platform.db')
  const db = openPlatformDatabase(platform, 15)
  initializeRegion(db, { uid: 'rehearsal', name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  db.close()
  const result = spawnSync(process.execPath, [tool, platform, 'rehearsal', '--travel', file], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /none of the expected tables/)
})

test('bad arguments are refused with exit code 2', () => {
  assert.equal(spawnSync(process.execPath, [tool], { encoding: 'utf8' }).status, 2)
  assert.equal(spawnSync(process.execPath, [tool, 'x.db', 'r', '--unknown', 'y'], { encoding: 'utf8' }).status, 2)
})
