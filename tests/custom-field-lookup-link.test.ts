import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLookups } from '../src/server/admin/lookups.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createCustomFields } from '../src/server/people/custom-fields.js'
import { resolveRegisterColumns, type Ctx, type PersonFile } from '../src/server/people/registers.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

test('custom select field linked to lookup table syncs dropdown options, blocks table deletion, and exports derived columns', (t) => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  const now = () => Date.parse('2026-11-20T04:00:00Z')
  initializeRegion(db, { uid: 'reg-lookup', name: '示例县教育局', administrativeCode: '990100', preferredSchoolScheme: 'finance_code' })

  const lookups = createLookups(db, now)
  const fields = createCustomFields(db, now)

  const tableUid = lookups.create({
    name: '乡镇补贴对照表',
    kind: 'reference',
    columns: ['乡镇名称', '片区类别', '补贴标准'],
    description: '测试参考表',
  }, '管理员')
  lookups.replaceRows(tableUid, [
    { 乡镇名称: '扎下镇', 片区类别: '二类乡镇', 补贴标准: '400' },
    { 乡镇名称: '塘沟镇', 片区类别: '三类乡镇', 补贴标准: '500' },
  ], '管理员')

  const created = fields.create({
    kind: 'basic',
    name: '所属乡镇',
    type: 'select',
    lookupTableUid: tableUid,
    lookupKeyColumn: '乡镇名称',
    lookupExportColumns: ['片区类别', '补贴标准'],
    notes: '关联乡镇补贴对照表',
  }, '管理员')

  assert.equal(created.lookupTableUid, tableUid)
  assert.equal(created.lookupTableName, '乡镇补贴对照表')
  assert.equal(created.lookupKeyColumn, '乡镇名称')
  assert.deepEqual(created.lookupExportColumns, ['片区类别', '补贴标准'])
  assert.deepEqual(created.options, ['扎下镇', '塘沟镇'])
  assert.deepEqual(fields.rulesFor('basic').find(r => r.name === '所属乡镇')?.options, ['扎下镇', '塘沟镇'])

  // Deleting a linked lookup table is blocked.
  assert.throws(() => lookups.remove(tableUid, '管理员'), /正被自定义字段.*所属乡镇.*关联/)

  // Resolve master register columns and verify derived export columns read live values.
  const cols = resolveRegisterColumns(db, 'master', now)
  const colTown = cols.find(c => c.header.at(-1) === '所属乡镇')
  const colCategory = cols.find(c => c.header.at(-1) === '片区类别')
  const colSubsidy = cols.find(c => c.header.at(-1) === '补贴标准')
  assert.ok(colTown && colCategory && colSubsidy)
  assert.equal(colCategory.write, undefined)
  assert.equal(colSubsidy.write, undefined)

  const person: PersonFile = {
    personUid: 'p-1',
    name: '测试教师',
    schoolName: '测试小学',
    ownership: '公办',
    records: [{
      recordUid: 'rec-basic-1',
      personUid: 'p-1',
      schoolUid: 's-1',
      kind: 'basic',
      revision: 1,
      status: 'confirmed',
      datePrecision: 'unknown',
      validFrom: null,
      validTo: null,
      values: { 姓名: '测试教师', 所属乡镇: '扎下镇' },
      attachments: [],
      basis: '测试',
      source: 'web',
    }],
  }

  const ctx1: Ctx = { lookups, customFields: fields.list().filter(f => f.active), fileName: '' }
  assert.equal(colTown.read(person, ctx1), '扎下镇')
  assert.equal(colCategory.read(person, ctx1), '二类乡镇')
  assert.equal(colSubsidy.read(person, ctx1), '400')

  // Updating lookup table rows immediately updates both dropdown options and exported values.
  lookups.replaceRows(tableUid, [
    { 乡镇名称: '扎下镇', 片区类别: '一类乡镇', 补贴标准: '480' },
    { 乡镇名称: '塘沟镇', 片区类别: '三类乡镇', 补贴标准: '500' },
    { 乡镇名称: '颜集镇', 片区类别: '二类乡镇', 补贴标准: '420' },
  ], '管理员')

  assert.deepEqual(fields.list().find(f => f.fieldUid === created.fieldUid)?.options, ['扎下镇', '塘沟镇', '颜集镇'])
  const ctx2: Ctx = { lookups, customFields: fields.list().filter(f => f.active), fileName: '' }
  assert.equal(colCategory.read(person, ctx2), '一类乡镇')
  assert.equal(colSubsidy.read(person, ctx2), '480')

  // Removing a lookup option row that is currently used in a live HR record is refused.
  registerSchool(db, { uid: 's-1', name: '测试小学', sources: [{ system: 'fixture', table: 'schools', id: '1' }], identifiers: [{ scheme: 'finance_code', value: '880099' }] })
  db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, revision, created_at) VALUES ('p-1', ?, 'v1.test', '测试教师', 1, 1)`).run('a'.repeat(64))
  db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
    VALUES ('rec-basic-1', 'p-1', 's-1', 'basic', 1, 'confirmed', 'unknown', NULL, NULL, ?, '[]', '测试')`)
    .run(JSON.stringify({ 姓名: '测试教师', 所属乡镇: '扎下镇' }))
  assert.throws(() => lookups.replaceRows(tableUid, [
    { 乡镇名称: '塘沟镇', 片区类别: '三类乡镇', 补贴标准: '500' },
  ], '管理员'), /已有档案使用值/)
})
