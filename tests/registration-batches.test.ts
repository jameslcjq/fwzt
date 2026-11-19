import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createRegistrationBatches } from '../src/server/people/registration-import.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const regionUid = 'registration-batches'
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

test('a batch previews, matches people, rejects duplicates and applies only once', async t => {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('1'), identity: '110101199001010015', name: '虚构乙' },
  ] }, deriveRegionKeys(randomBytes(32), regionUid), 1, 'tester')
  const batches = createRegistrationBatches(db, () => Date.now())
  assert.ok(batches)
  const preview = batches.preview('s1', { form: 'basicInfo', fileName: 'test.xlsx', rows: [
    { name: '虚构甲', kind: 'basic', values: { 姓名: '虚构甲' } },
    { name: '虚构丙', kind: 'basic', values: { 姓名: '虚构丙' } },
  ] })
  assert.deepEqual([preview.total, preview.matched], [2, 1])
  assert.equal(batches.apply(preview.batchUid, 's1', { name: 'tester' }).applied, true)
  assert.equal(db.prepare<[string], { n: number }>('SELECT count(*) AS n FROM hr_registration_batches WHERE batch_uid = ?').get(preview.batchUid)?.n, 1)
})

test('P1-11: registration batches reject suspected IDs and only match people affiliated with the current school', t => {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校二', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: 'b' }, schoolSource: school('2'), identity: '110101199001010015', name: '虚构外校' },
  ] }, deriveRegionKeys(randomBytes(32), regionUid), 1, 'tester')
  const batches = createRegistrationBatches(db, () => Date.now())!
  const outsiderUid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '虚构外校'").pluck().get()!

  // Suspected ID in fileName, name, or non-ID value rejected
  assert.throws(() => batches.preview('s1', { form: 'basicInfo', fileName: '11010119900101004X.xlsx', rows: [{ name: '虚构甲', kind: 'basic', values: { 姓名: '虚构甲' } }] }), /疑似身份证号码/)
  assert.throws(() => batches.preview('s1', { form: 'basicInfo', fileName: 'ok.xlsx', rows: [{ name: '虚构甲', kind: 'basic', values: { 备注: '11010119900101004X' } }] }), /疑似身份证号码/)

  // Cross-school person is not matched by name, and explicit cross-school personUid throws
  const crossName = batches.preview('s1', { form: 'basicInfo', fileName: 'ok.xlsx', rows: [{ name: '虚构外校', kind: 'basic', values: { 姓名: '虚构外校' } }] })
  assert.equal(crossName.matched, 0)
  assert.throws(() => batches.preview('s1', { form: 'basicInfo', fileName: 'ok.xlsx', rows: [{ personUid: outsiderUid, name: '虚构外校', kind: 'basic', values: { 姓名: '虚构外校' } }] }), /不属于本校/)
})
