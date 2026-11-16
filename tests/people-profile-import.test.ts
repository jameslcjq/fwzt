import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { identityNumberDigest } from '../src/server/people/identity-number.js'
import { importPeople, type PersonKeys } from '../src/server/people/person-import.js'
import {
  buildProfileImportPreview, importProfiles, type LegacyEventInput, type LegacyRecordInput, type LegacyVersionInput,
} from '../src/server/people/profile-import.js'
import { hashRecord, validateRecord } from '../src/server/people/profile-rules.js'

const regionUid = 'profile-fixture'
const alice = '11010119900101004X'
const bob = '110101199001010015'
const keys: PersonKeys = { digestKey: randomBytes(32), encryptionKey: randomBytes(32), keyId: '0a1b2c3d' }
const school = (id: string) => ({ system: 'travel', table: 'schools', id })
const personSource = (id: string) => ({ system: 'hr', table: 'hr_people', id })

function base(kind: string, values: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { kind, attachments: [], values, validFrom: '2020-09-01', validTo: null, datePrecision: 'day', status: 'confirmed',
    basis: '虚构依据', source: null, ...extra }
}

// Builds a legacy record the way travel-web wrote it: validated data, and after/before JSON per revision.
function legacy(id: string, kind: string, values: Record<string, unknown>, options: { person?: string; revisions?: number; school?: string } = {}) {
  const person = options.person ?? '1:p1'
  const revisions = options.revisions ?? 1
  const versions: LegacyVersionInput[] = []
  let previous: Record<string, unknown> | null = null
  let data: ReturnType<typeof validateRecord> | undefined
  for (let revision = 1; revision <= revisions; revision += 1) {
    data = validateRecord(base(kind, values, { basis: '虚构依据 第' + revision + '次' }))
    const after = { ...data, recordUid: id, personUid: person, revision }
    versions.push({ eventUid: id + '-v' + revision, revision, before: previous, after, actorSource: { system: 'travel', table: 'users', id: '7' },
      actorName: '虚构操作员', requestUid: null, recordedAt: '2026-10-0' + revision + 'T00:00:00.000Z', payloadHash: hashRecord(after) })
    previous = { schoolId: 1, ...after }
  }
  const record: LegacyRecordInput = { source: { system: 'hr', table: 'hr_profile_records', id: '1:' + id }, schoolSource: school(options.school ?? '1'),
    personSource: personSource(person), recordUid: id, kind, revision: revisions, data, versions }
  return record
}

const pkg = (records: LegacyRecordInput[], events: LegacyEventInput[] = []) => ({ regionUid, records, events })

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 9)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const id of ['1', '2']) {
    registerSchool(db, { uid: 'school-' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: '10000' + id }] })
  }
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  importAccounts(db, { regionUid, rows: [{ source: { system: 'travel', table: 'users', id: '7' }, loginName: 'operator', displayName: '虚构操作员',
    passwordHash: salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex'), disabled: false, mustChangePassword: false,
    grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }] }] })
  importPeople(db, { regionUid, rows: [
    { source: personSource('1:p1'), schoolSource: school('1'), identity: alice, name: '虚构张三' },
    { source: personSource('1:p2'), schoolSource: school('1'), identity: bob, name: '虚构李四' },
  ] }, keys, 1, 'tester')
  const count = (table: string) => db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n
  const codes = (records: LegacyRecordInput[], events: LegacyEventInput[] = []) => {
    const preview = buildProfileImportPreview(db, pkg(records, events), keys)
    return { records: preview.records.map(record => record.issues.map(issue => issue.code)), events: preview.events.map(event => event.issues.map(issue => issue.code)), preview }
  }
  return { db, count, codes }
}

const basicValues = (identity = alice) => ({ 姓名: '虚构张三', 身份证号码: identity, 性别: '男' })
const education = { 学习形式: '全日制', 学历: '本科', 毕业院校: '虚构大学', 专业: '虚构专业', 取得状态: '已取得', 核实状态: '已核实', 证书号: '12345678901234567' }

test('a basic record keeps the identity number in its JSON, as decided, and nothing else is copied', t => {
  const { db, count } = setup(t)
  const result = importProfiles(db, pkg([legacy('r1', 'basic', basicValues(), { revisions: 2 })]), keys)
  assert.deepEqual(result, { records: 1, versions: 2, events: 0, alreadyPresent: 0 })
  const row = db.prepare<[], { values_json: string; revision: number; person_uid: string; school_uid: string }>('SELECT * FROM hr_records').get()
  assert.equal(row?.revision, 2)
  assert.deepEqual(JSON.parse(row?.values_json ?? '{}'), { 姓名: '虚构张三', 身份证号码: alice, 性别: '男' })
  assert.equal(row?.school_uid, 'school-1')
  const versions = db.prepare<[], { after_json: string }>('SELECT after_json FROM hr_record_versions ORDER BY revision').all()
  assert.ok(versions.every(version => JSON.parse(version.after_json).values.身份证号码 === alice))
  const dump = JSON.stringify(['hr_records', 'hr_record_versions', 'hr_profile_events', 'migration_hr_id_map'].map(table => db.prepare(`SELECT * FROM ${table}`).all()))
  assert.equal(dump.includes(identityNumberDigest(alice, keys.digestKey)), false)
  assert.equal(dump.includes(bob), false)
  assert.equal(count('hr_record_versions'), 2)
})

test('version history keeps order, actors, before and after and a verifiable hash', t => {
  const { db } = setup(t)
  importProfiles(db, pkg([legacy('r1', 'education', education, { revisions: 3 })]), keys)
  const versions = db.prepare<[], { revision: number; before_json: string | null; after_json: string; actor_account_uid: string | null; actor_name: string; payload_hash: string; legacy_payload_hash: string }>(
    'SELECT * FROM hr_record_versions ORDER BY revision').all()
  assert.deepEqual(versions.map(version => version.revision), [1, 2, 3])
  assert.equal(versions[0].before_json, null)
  assert.equal(JSON.parse(versions[1].before_json ?? '{}').revision, 1)
  assert.ok(versions.every(version => version.actor_account_uid !== null && version.actor_name === '虚构操作员'))
  for (const version of versions) {
    const after = JSON.parse(version.after_json)
    assert.equal(after.personUid, db.prepare<[], { person_uid: string }>('SELECT person_uid FROM hr_records').get()?.person_uid)
    assert.equal(hashRecord(after), version.payload_hash)
    assert.match(version.legacy_payload_hash, /^[0-9a-f]{64}$/)
    assert.notEqual(version.legacy_payload_hash, version.payload_hash)
  }
  assert.throws(() => db.prepare("UPDATE hr_record_versions SET actor_name = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM hr_record_versions').run(), /immutable/)
})

test('records that break the legacy rules or the migration invariants are held for review', t => {
  const { codes } = setup(t)
  const tamper = (record: LegacyRecordInput, change: (version: LegacyVersionInput) => void) => { change(record.versions[0]); return record }
  const cases: [string, LegacyRecordInput, string][] = [
    ['invalid record', { ...legacy('a', 'education', education), data: { ...(legacy('a', 'education', education).data as object), values: { 学历: '本科' } } }, 'invalid-record'],
    ['kind mismatch', { ...legacy('b', 'education', education), kind: 'credential' }, 'kind-mismatch'],
    ['unknown person', legacy('c', 'education', education, { person: '9:nobody' }), 'unknown-person'],
    ['unknown school', legacy('d', 'education', education, { school: '9' }), 'unknown-school'],
    ['revision gap', { ...legacy('e', 'education', education, { revisions: 2 }), revision: 3 }, 'revision-gap'],
    ['hash mismatch', tamper(legacy('f', 'education', education), version => { version.payloadHash = '0'.repeat(64) }), 'version-hash-mismatch'],
    ['identity mismatch', legacy('g', 'basic', basicValues(bob)), 'identity-mismatch'],
    ['identity in text', { ...legacy('h', 'education', education), data: base('education', education, { basis: '身份证 ' + alice }) }, 'identity-in-text'],
  ]
  for (const [name, record, code] of cases) assert.ok(codes([record]).records[0].includes(code as never), name)
  const leaking = legacy('i', 'education', { ...education, 毕业院校: '虚构大学' }, { revisions: 1 })
  const withText = { ...leaking, data: { ...(leaking.data as Record<string, unknown>), basis: '见' + bob + '材料' } }
  withText.versions = [{ ...leaking.versions[0], after: { ...(leaking.versions[0].after as object), basis: '见' + bob + '材料' } }]
  assert.ok(codes([withText]).records[0].includes('identity-in-text'))
})

test('certificate numbers that look like identity numbers are allowed, other free text is not', t => {
  const { codes } = setup(t)
  assert.deepEqual(codes([legacy('r', 'education', { ...education, 证书号: bob })]).records, [[]])
  assert.deepEqual(codes([legacy('c', 'credential', { 学段: '小学', 学科: '语文', 证书号码: alice, 证书状态: '有效', 核实状态: '已核实' })]).records, [[]])
  assert.deepEqual(codes([legacy('t', 'experience', { 工作单位: '虚构单位' + bob, 职务岗位: '教师', 核实状态: '已核实' })]).records, [['identity-in-text']])
})

test('an identity number outside the basic identity field is still held for review', t => {
  const { codes } = setup(t)
  assert.deepEqual(codes([legacy('n', 'basic', { ...basicValues(), 备注: '另见 ' + alice })]).records, [['identity-in-text']])
  assert.deepEqual(codes([legacy('m', 'basic', basicValues())]).records, [[]])
})

test('duplicate record numbers and a second basic record for one person need review', t => {
  const { codes } = setup(t)
  const result = codes([legacy('same', 'education', education), { ...legacy('same', 'education', education), source: { system: 'hr', table: 'hr_profile_records', id: '2:same' } }]).records
  assert.deepEqual(result, [['duplicate-record'], ['duplicate-record']])
  const basic = codes([legacy('b1', 'basic', basicValues()), legacy('b2', 'basic', basicValues())]).records
  assert.deepEqual(basic, [['duplicate-basic'], ['duplicate-basic']])
})

test('the preview does not leak identity numbers or digests and an import with review items writes nothing', t => {
  const { db, count, codes } = setup(t)
  const records = [legacy('ok', 'basic', basicValues()), legacy('bad', 'education', education, { person: '9:nobody' })]
  const { preview } = codes(records)
  const text = JSON.stringify(preview)
  for (const secret of [alice, bob, identityNumberDigest(alice, keys.digestKey)]) assert.equal(text.includes(secret), false)
  assert.throws(() => importProfiles(db, pkg(records), keys), /requires review/)
  assert.deepEqual([count('hr_records'), count('hr_record_versions'), count('migration_hr_id_map')], [0, 0, 0])
})

test('importing again is idempotent and a changed legacy record is flagged', t => {
  const { db, count, codes } = setup(t)
  const records = [legacy('r1', 'education', education, { revisions: 2 }), legacy('r2', 'basic', basicValues())]
  importProfiles(db, pkg(records), keys)
  assert.deepEqual(importProfiles(db, pkg(records), keys), { records: 0, versions: 0, events: 0, alreadyPresent: 2 })
  assert.deepEqual([count('hr_records'), count('hr_record_versions')], [2, 3])
  assert.deepEqual(codes(records).preview.records.map(record => record.status), ['existing', 'existing'])
  const changed = legacy('r1', 'education', { ...education, 毕业院校: '另一所虚构大学' }, { revisions: 2 })
  assert.deepEqual(codes([changed]).records, [['existing-record-differs']])
})

test('profile events are imported with a mapped actor and refused when they contain an identity number', t => {
  const { db, count, codes } = setup(t)
  const event = (id: string, data: unknown, actor: LegacyEventInput['actorSource'] = { system: 'travel', table: 'users', id: '7' }): LegacyEventInput =>
    ({ source: { system: 'hr', table: 'hr_profile_events', id: '1:' + id }, schoolSource: school('1'), actorSource: actor, kind: 'canonical-cutover', data, createdAt: '2026-10-01T00:00:00.000Z' })
  assert.deepEqual(codes([], [event('e1', { count: 2 }), event('e2', { name: '虚构', identity: alice })]).events, [[], ['event-contains-identity']])
  const unknown = codes([], [event('e3', { count: 1 }, { system: 'travel', table: 'users', id: '404' })]).preview.events[0]
  assert.deepEqual([unknown.status, unknown.notes], ['ready', ['unknown-actor']])
  assert.deepEqual(importProfiles(db, pkg([], [event('e1', { count: 2 }), event('e3', { count: 1 }, null)]), keys), { records: 0, versions: 0, events: 2, alreadyPresent: 0 })
  assert.equal(count('hr_profile_events'), 2)
  assert.deepEqual(importProfiles(db, pkg([], [event('e1', { count: 2 })]), keys), { records: 0, versions: 0, events: 0, alreadyPresent: 1 })
  assert.throws(() => db.prepare('DELETE FROM hr_profile_events').run(), /immutable/)
})

test('a package for another region or built with another key is refused', t => {
  const { db } = setup(t)
  assert.throws(() => buildProfileImportPreview(db, { regionUid: 'other', records: [], events: [] }, keys), /region/)
  assert.throws(() => buildProfileImportPreview(db, pkg([]), { ...keys, keyId: 'ffffffff' }), /key id/)
  assert.throws(() => buildProfileImportPreview(db, pkg([{ ...legacy('x', 'education', education), recordUid: '' }]), keys), /metadata/)
})
