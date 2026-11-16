import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion, readRegion, setPreferredSchoolScheme } from '../src/server/regions.js'
import { buildSchoolImportPreview, type SchoolImportRow } from '../src/server/school-import-preview.js'
import { registerSchool } from '../src/server/schools.js'

const region = {
  uid: 'fixture-region', name: '虚构地区', administrativeCode: '000001',
  preferredSchoolScheme: 'finance_code' as const,
}
const sourceA = { system: 'fixture-travel', table: 'schools', id: '001' }
const sourceB = { system: 'fixture-bureau', table: 'school_registry', id: '002' }

function directory(t: TestContext) {
  const db = openPlatformDatabase(':memory:')
  t.after(() => db.close())
  initializeRegion(db, region)
  registerSchool(db, {
    uid: 'school-a', name: '示例学校', identifiers: [
      { scheme: 'finance_code', value: '000123' }, { scheme: 'bureau_code', value: 'B-001' },
    ], sources: [sourceA],
  })
  registerSchool(db, {
    uid: 'school-b', name: '示例学校', identifiers: [{ scheme: 'finance_code', value: '123' }], sources: [sourceB],
  })
  return db
}

function row(identifier = '000123', id = 'incoming-a'): SchoolImportRow {
  return {
    source: { system: 'fixture-import', table: 'schools', id }, name: '示例学校',
    identifiers: [{ scheme: 'finance_code', value: identifier }],
  }
}

test('numbered migration creates a persistent WAL database and rejects a changed migration record', () => {
  const root = mkdtempSync(join(tmpdir(), 'platform-phase-one-'))
  const file = join(root, 'fixture.db')
  try {
    const db = openPlatformDatabase(file)
    try {
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
      assert.ok(Number(db.pragma('busy_timeout', { simple: true })) > 0)
      assert.equal(db.prepare('SELECT count(*) FROM migration_schema_migrations').pluck().get(), 1)
      const tables = db.prepare("SELECT name FROM pragma_table_list WHERE strict = 1 AND schema = 'main'")
      assert.equal(tables.all().length, 6)
      initializeRegion(db, region)
    } finally {
      db.close()
    }
    const reopened = openPlatformDatabase(file)
    try {
      assert.deepEqual(readRegion(reopened), region)
      assert.equal(reopened.prepare('SELECT count(*) FROM migration_schema_migrations').pluck().get(), 1)
      reopened.exec("UPDATE migration_schema_migrations SET checksum = printf('%064d', 0)")
    } finally {
      reopened.close()
    }
    assert.throws(() => openPlatformDatabase(file), /migration/i)
  } finally {
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  }
})

test('region is a singleton and preferred school codes are configurable', t => {
  const db = directory(t)
  initializeRegion(db, region)
  assert.throws(() => initializeRegion(db, { ...region, uid: 'other-region' }), /region/i)
  assert.throws(() => db.exec("INSERT INTO region_profile VALUES (2, 'r2', '虚构二区', '000002')"))
  const preview = () => buildSchoolImportPreview(db, { regionUid: region.uid, rows: [row()] })
  assert.equal(preview().records[0].displayCode, '000123')
  setPreferredSchoolScheme(db, 'bureau_code')
  assert.equal(preview().records[0].displayCode, 'B-001')
})

test('strong matches preserve the exact code and names only suggest matches', t => {
  const db = directory(t)
  const result = buildSchoolImportPreview(db, { regionUid: region.uid, rows: [row(), row('123', 'b'), row('900000', 'c')] })
  assert.deepEqual(result.records.map(record => [record.status, record.schoolUid, record.displayCode]), [
    ['matched', 'school-a', '000123'], ['matched', 'school-b', '123'], ['needs-review', null, null],
  ])
  assert.deepEqual(result.records[2].nameCandidateUids, ['school-a', 'school-b'])
  assert.deepEqual(result.records[0].identifiers, [{ scheme: 'finance_code', value: '000123' }])
})

test('packages for another region or non-string codes are rejected without writes', t => {
  const db = directory(t)
  const changes = () => db.prepare('SELECT total_changes()').pluck().get()
  const before = changes()
  assert.throws(() => buildSchoolImportPreview(db, { regionUid: 'other-region', rows: [row()] }), /region/i)
  assert.throws(() => buildSchoolImportPreview(db, {
    regionUid: region.uid, rows: [{ ...row(), identifiers: [{ scheme: 'finance_code', value: 123 }] }],
  }), /rows\[0\].*value/)
  assert.equal(changes(), before)
})

test('duplicate records are replay-safe and a conflicting source record is reviewable', t => {
  const db = directory(t)
  const old = db.prepare('SELECT total_changes()').pluck().get()
  const incoming = { regionUid: region.uid, rows: [row(), row(), { ...row('123', 'b'), source: sourceA }] }
  const first = buildSchoolImportPreview(db, incoming)
  assert.deepEqual(buildSchoolImportPreview(db, incoming), first)
  assert.equal(first.summary.duplicateRows, 1)
  assert.deepEqual(first.records[0].rowNumbers, [1, 2])
  assert.equal(first.records[1].schoolUid, null)
  assert.ok(first.records[1].issues.some(issue => issue.code === 'identity-conflict'))
  assert.equal(db.prepare('SELECT total_changes()').pluck().get(), old)
  const divergent = buildSchoolImportPreview(db, { regionUid: region.uid, rows: [row(), row('123')] })
  assert.ok(divergent.records.every(record => record.issues.some(issue => issue.code === 'source-conflict')))
})

test('shared unregistered codes and multiple codes for one school are flagged', t => {
  const db = directory(t)
  const result = buildSchoolImportPreview(db, { regionUid: region.uid, rows: [
    row('900000', 'a'), row('900000', 'b'), { ...row('900001', 'c'), source: sourceA },
    { ...row('900002', 'd'), identifiers: [] },
  ] })
  assert.ok(result.records.slice(0, 2).every(record => record.issues.some(issue =>
    issue.code === 'batch-code-conflict' && issue.rowNumbers?.join(',') === '1,2' &&
    issue.scheme === 'finance_code' && issue.values?.[0] === '900000')))
  assert.ok(result.records[2].issues.some(issue => issue.code === 'multiple-codes-for-scheme'))
  assert.ok(result.records[3].issues.some(issue => issue.code === 'missing-identifiers'))
  assert.ok(result.records.every(record => record.status === 'needs-review'))
})

test('school, identifier and source mappings are written atomically', t => {
  const db = directory(t)
  assert.throws(() => registerSchool(db, {
    uid: 'new-school', name: '合成学校', identifiers: [{ scheme: 'bureau_code', value: 'B-NEW' }], sources: [sourceA],
  }), /UNIQUE/)
  assert.equal(db.prepare('SELECT count(*) FROM org_schools WHERE school_uid = ?').pluck().get('new-school'), 0)
  assert.equal(db.prepare('SELECT count(*) FROM org_school_identifiers WHERE value = ?').pluck().get('B-NEW'), 0)
})

test('a local WAL snapshot restores the same fictional school preview', async () => {
  const root = mkdtempSync(join(tmpdir(), 'platform-phase-one-restore-'))
  const databasePath = join(root, 'working.db')
  const backupPath = join(root, 'snapshot.db')
  try {
    const db = openPlatformDatabase(databasePath)
    try {
      initializeRegion(db, region)
      db.pragma('wal_autocheckpoint = 0')
      db.pragma('wal_checkpoint(TRUNCATE)')
      registerSchool(db, {
        uid: 'restored-school', name: '示例学校',
        identifiers: [{ scheme: 'finance_code', value: '000123' }], sources: [],
      })
      const input = { regionUid: region.uid, rows: [row()] }
      const original = buildSchoolImportPreview(db, input)
      assert.equal(original.records[0].displayCode, '000123')
      await db.backup(backupPath)
      setPreferredSchoolScheme(db, 'bureau_code')
      assert.equal(buildSchoolImportPreview(db, input).records[0].displayCode, null)

      const restored = openPlatformDatabase(backupPath)
      try {
        assert.equal(restored.pragma('quick_check', { simple: true }), 'ok')
        assert.deepEqual(buildSchoolImportPreview(restored, input), original)
      } finally {
        restored.close()
      }
    } finally {
      db.close()
    }
  } finally {
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  }
})
