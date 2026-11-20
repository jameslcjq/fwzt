import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { buildPersonnelSnapshot, createPayrollPublications, type PublicationPackage, type SchoolIdentity } from '../src/server/people/payroll-publication.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { hashRecord } from '../src/server/people/profile-rules.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const regionUid = 'payroll-fixture'
const now = Date.parse('2026-11-17T00:00:00Z')
const alice = '11010119900101004X'
const bob = '110101199001010015'
const school: SchoolIdentity = { schoolUid: 's1', code: '100001', name: '虚构学校' }

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 14)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const source = { system: 'travel', table: 'schools', id: '1' }
  registerSchool(db, { uid: 's1', name: '虚构学校', sources: [source], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [
    { source: { system: 'hr', table: 'hr_people', id: '1:a' }, schoolSource: source, identity: alice, name: '虚构甲' },
    { source: { system: 'hr', table: 'hr_people', id: '1:b' }, schoolSource: source, identity: bob, name: '虚构乙' },
  ] }, keys, 1, 'tester')
  const person = (name: string) => db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid as string
  let sequence = 0
  const record = (personUid: string, kind: string, values: object, extra: Partial<{ status: string; datePrecision: string; validFrom: string | null; validTo: string | null }> = {}) => {
    sequence += 1
    const data = { status: 'confirmed', datePrecision: 'day', validFrom: '2020-01-01', validTo: null, ...extra }
    db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
      VALUES (?, ?, 's1', ?, 1, ?, ?, ?, ?, ?, '[]', '虚构依据')`).run('r' + sequence, personUid, kind, data.status, data.datePrecision, data.validFrom, data.validTo, JSON.stringify(values))
    db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_name, recorded_at, payload_hash)
      VALUES (?, ?, 1, NULL, ?, '虚构', '2026-01-01', ?)`).run('v' + sequence, 'r' + sequence, JSON.stringify({ kind, values, ...data }), '0'.repeat(64))
  }
  return { db, person, record, publications: createPayrollPublications(db) }
}

const pkg = (overrides: Partial<PublicationPackage> = {}, rows?: PublicationPackage['rows']): PublicationPackage => ({
  format: 'gongzi.payroll-publication', version: 1, schoolCode: '100001', schoolName: '虚构学校', period: '2026-10', source: 'current',
  generatedAt: '2026-10-31T00:00:00.000Z', rows: rows ?? [{ identity: alice, name: '虚构甲', category: '在职', batch: 'b1', values: { 人员编号: 'P001', 实发工资: 5000 } }], ...overrides })

test('a publication is validated, previewed against the chain, published once and never moved backwards', t => {
  const { db, publications } = setup(t)
  const first = publications.preview(school, pkg())
  assert.deepEqual([first.count, first.baseHash, first.repeated], [1, null, false])
  assert.equal(first.sourceHash, hashRecord(pkg()))
  assert.equal(publications.publish(school, null, pkg(), null, now).repeated, false)
  assert.deepEqual(publications.publish(school, null, pkg(), first.sourceHash, now), { repeated: true })
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM payroll_web_publications').get()?.n, 1)
  const newer = pkg({ generatedAt: '2026-11-02T00:00:00.000Z' })
  const view = publications.preview(school, newer)
  assert.equal(view.baseHash, first.sourceHash)
  assert.throws(() => publications.publish(school, null, newer, null, now), /预览后线上工资已变化/)
  publications.publish(school, null, newer, first.sourceHash, now)
  assert.throws(() => publications.preview(school, pkg({ generatedAt: '2026-10-15T00:00:00.000Z' })), /不能倒退/)
  assert.equal(publications.publications(school, '2026-10').length, 1)
  assert.equal(publications.publications(school, '2026-10')[0].generatedAt, '2026-11-02T00:00:00.000Z')
  assert.throws(() => db.prepare("UPDATE payroll_web_publications SET period = 'x'").run(), /immutable/)
  assert.equal(db.prepare<[], { n: number }>("SELECT count(*) AS n FROM hr_profile_events WHERE kind = 'payroll-published'").get()?.n, 2)
})

test('files for another school, another version, a bad period or duplicate rows are refused', t => {
  const { publications } = setup(t)
  const check = (input: unknown, message: RegExp) => assert.throws(() => publications.preview(school, input), message)
  check(pkg({ schoolCode: '999999' }), /学校不一致/)
  check(pkg({ schoolName: '别的学校' }), /学校不一致/)
  check({ ...pkg(), version: 2 }, /版本/)
  check(null, /版本/)
  check(pkg({ period: '2026-13' }), /期间/)
  check(pkg({ source: 'x' as never }), /期间/)
  check(pkg({ generatedAt: 'not a date' }), /期间/)
  check(pkg({}, []), /数量/)
  check(pkg({}, [{ identity: alice, name: 'a', category: 'c', batch: 'b', values: {} }, { identity: alice, name: 'a', category: 'c', batch: 'b', values: {} }]), /重复/)
  check(pkg({}, [{ identity: '', name: 'a', category: 'c', batch: 'b', values: {} }]), /identity/)
  check(pkg({}, [{ identity: alice, name: 'a', category: 'c', batch: 'b', values: { x: { y: 1 } as never } }]), /类型/)
})

test('the month-end snapshot uses the employment record in force on the last day and stops on unverified people', t => {
  const { db, person, record, publications } = setup(t)
  record(person('虚构甲'), 'basic', { 姓名: '虚构甲', 身份证号码: alice })
  record(person('虚构乙'), 'basic', { 姓名: '虚构乙', 身份证号码: bob })
  record(person('虚构甲'), 'employment', { 人员状态: '在职' })
  assert.throws(() => buildPersonnelSnapshot(db, school, '2026-10', now), /虚构乙 的期间人员状态尚未核实/)
  record(person('虚构乙'), 'employment', { 人员状态: '退休' })
  const snapshot = buildPersonnelSnapshot(db, school, '2026-10', now)
  assert.equal(snapshot.asOf, '2026-10-31')
  assert.deepEqual(snapshot.rows.map(row => [row.name, row.status, row.code]), [['虚构乙', '退休', ''], ['虚构甲', '在职', '']])
  publications.publish(school, null, pkg(), null, now)
  const codeOf = (period: string) => buildPersonnelSnapshot(db, school, period, now).rows.find(row => row.name === '虚构甲')?.code
  assert.equal(codeOf('2026-10'), 'P001')
  assert.equal(codeOf('2026-09'), '')
  assert.deepEqual([snapshot.format, snapshot.version, snapshot.schoolCode], ['gongzi.payroll-personnel-snapshot', 1, '100001'])
  const events = db.prepare<[], { data_json: string }>("SELECT data_json FROM hr_profile_events WHERE kind = 'payroll-personnel-snapshot'").all()
  assert.ok(events.length >= 2)
  assert.equal(events.some(event => event.data_json.includes(alice)), false)
  assert.throws(() => buildPersonnelSnapshot(db, school, '2026-13', now), /月份/)
})

test('a status that is still to be confirmed stops the snapshot', t => {
  const { db, person, record } = setup(t)
  record(person('虚构甲'), 'basic', { 姓名: '虚构甲', 身份证号码: alice })
  record(person('虚构甲'), 'employment', { 人员状态: '待确认' })
  assert.throws(() => buildPersonnelSnapshot(db, school, '2026-10', now), /虚构甲 的期间人员状态尚未核实/)
})

test('an employment record that starts after month end or has ended is not used', t => {
  const { db, person, record } = setup(t)
  record(person('虚构甲'), 'basic', { 姓名: '虚构甲', 身份证号码: alice })
  record(person('虚构乙'), 'basic', { 姓名: '虚构乙', 身份证号码: bob })
  record(person('虚构甲'), 'employment', { 人员状态: '在职' }, { validFrom: '2026-11-01' })
  record(person('虚构乙'), 'employment', { 人员状态: '在职' }, { validTo: '2026-10-15' })
  assert.throws(() => buildPersonnelSnapshot(db, school, '2026-10', now), /尚未核实/)
  assert.throws(() => buildPersonnelSnapshot(db, school, '2026-11', now), /虚构乙 的期间人员状态尚未核实/)
})

test('a new hire whose confirmed employment starts after the snapshot month is excluded from earlier snapshots instead of failing the batch', t => {
  const { db, person, record } = setup(t)
  record(person('虚构甲'), 'basic', { 姓名: '虚构甲', 身份证号码: alice })
  record(person('虚构乙'), 'basic', { 姓名: '虚构乙', 身份证号码: bob })
  record(person('虚构甲'), 'employment', { 人员状态: '在职' }, { validFrom: '2020-01-01' })
  // 虚构乙 joins in November 2026
  record(person('虚构乙'), 'employment', { 人员状态: '在职' }, { validFrom: '2026-11-01' })

  const oct = buildPersonnelSnapshot(db, school, '2026-10', now)
  assert.equal(oct.asOf, '2026-10-31')
  assert.deepEqual(oct.rows.map(r => [r.name, r.status]), [['虚构甲', '在职']])

  const nov = buildPersonnelSnapshot(db, school, '2026-11', now)
  assert.equal(nov.asOf, '2026-11-30')
  assert.deepEqual(nov.rows.map(r => [r.name, r.status]), [['虚构乙', '在职'], ['虚构甲', '在职']])
})
