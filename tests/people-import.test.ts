import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { decryptIdentityNumber, encryptIdentityNumber, identityCipherKeyId } from '../src/server/people/identity-cipher.js'
import { identityNumberDigest } from '../src/server/people/identity-number.js'
import { buildPersonImportPreview, importPeople, type LegacyPersonInput, type PersonKeys } from '../src/server/people/person-import.js'

const regionUid = 'people-fixture'
const now = Date.parse('2026-11-16T00:00:00Z')
const alice = '11010119900101004X'
const bob = '110101199001010015'
const carol = '110101198505050012'
const keyId = '0a1b2c3d'
const keys: PersonKeys = { digestKey: randomBytes(32), encryptionKey: randomBytes(32), keyId }
const school = (id: string) => ({ system: 'travel', table: 'schools', id })
const source = (id: string) => ({ system: 'hr', table: 'hr_people', id })
const person = (id: string, schoolId: string, identity: unknown, name: unknown = '虚构人员 ' + id): LegacyPersonInput =>
  ({ source: source(id), schoolSource: school(schoolId), identity, name })

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 8)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const id of ['1', '2']) {
    registerSchool(db, { uid: 'school-' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: '10000' + id }] })
  }
  const count = (table: string) => db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n
  return { db, count, pkg: (rows: LegacyPersonInput[]) => ({ regionUid, rows }) }
}

test('identity numbers are encrypted with an authenticated, per-value random cipher', () => {
  const key = randomBytes(32)
  const stored = encryptIdentityNumber(alice, key, keyId)
  assert.match(stored, /^v1\.0a1b2c3d\.[\w-]+\.[\w-]+\.[\w-]+$/)
  assert.equal(stored.includes(alice), false)
  assert.notEqual(encryptIdentityNumber(alice, key, keyId), stored)
  assert.equal(decryptIdentityNumber(stored, key), alice)
  assert.throws(() => decryptIdentityNumber(stored, randomBytes(32)))
  const parts = stored.split('.')
  const tampered = [...parts.slice(0, 4), Buffer.from(Buffer.from(parts[4], 'base64url').map(byte => byte ^ 1)).toString('base64url')].join('.')
  assert.throws(() => decryptIdentityNumber(tampered, key))
  const relabelled = ['v1', 'ffffffff', ...parts.slice(2)].join('.')
  assert.throws(() => decryptIdentityNumber(relabelled, key))
  assert.equal(identityCipherKeyId(stored), keyId)
  assert.throws(() => decryptIdentityNumber('v2.a.b.c', key), /Unsupported/)
  assert.throws(() => decryptIdentityNumber('v1.a.b.c', key), /Unsupported/)
  assert.throws(() => encryptIdentityNumber(alice.toLowerCase(), key, keyId), /normalized/)
  assert.throws(() => encryptIdentityNumber(alice, randomBytes(16), keyId), /32 bytes/)
  assert.throws(() => encryptIdentityNumber(alice, key, 'XYZ'), /key id/)
})

test('a preview classifies each row and never exposes identity numbers or digests', t => {
  const { db, pkg } = setup(t)
  const preview = buildPersonImportPreview(db, pkg([
    person('a', '1', alice), person('b', '1', bob), person('c', '1', '110101900101001'), person('d', '9', carol),
    person('e', '1', 110101199001010015), person('f', '1', '110101197001010011', '   '),
  ]), keys)
  const byId = Object.fromEntries(preview.records.map(record => [record.source.id, record]))
  assert.deepEqual([byId.a.status, byId.a.action], ['ready', 'create'])
  assert.deepEqual(byId.c.issues.map(issue => [issue.code, issue.reason]), [['invalid-identity', 'wrong_length']])
  assert.deepEqual(byId.e.issues.map(issue => issue.reason), ['not_text'])
  assert.deepEqual(byId.d.issues.map(issue => issue.code), ['unknown-school'])
  assert.deepEqual(byId.f.issues.map(issue => issue.code), ['invalid-name'])
  const text = JSON.stringify(preview)
  for (const secret of [alice, bob, identityNumberDigest(alice, keys.digestKey), identityNumberDigest(bob, keys.digestKey)]) {
    assert.equal(text.includes(secret), false)
  }
  assert.throws(() => buildPersonImportPreview(db, { regionUid: 'other', rows: [] }, keys), /region/)
  assert.throws(() => buildPersonImportPreview(db, pkg([{ ...person('x', '1', alice), source: { system: '', table: 't', id: '1' } }]), keys), /metadata/)
})

test('the same identity in two schools becomes one regional person with two affiliations', t => {
  const { db, count, pkg } = setup(t)
  const rows = [person('a', '1', alice, '虚构张三'), person('b', '2', alice.toLowerCase() + ' ', '虚构张三'), person('c', '1', bob)]
  const preview = buildPersonImportPreview(db, pkg(rows), keys)
  assert.deepEqual(preview.records.map(record => record.action), ['create', 'link', 'create'])
  assert.deepEqual(preview.records[0].notes, ['cross-school'])
  assert.deepEqual(importPeople(db, pkg(rows), keys, now, 'import-tool'), { created: 2, linked: 1, alreadyPresent: 0 })
  assert.deepEqual([count('people_persons'), count('people_school_affiliations'), count('migration_person_id_map'), count('people_events')], [2, 3, 3, 3])
  const mapped = db.prepare<[], { target_uid: string }>('SELECT target_uid FROM migration_person_id_map ORDER BY source_id').all().map(row => row.target_uid)
  assert.equal(mapped[0], mapped[1])
  assert.notEqual(mapped[0], mapped[2])
})

test('an import with any row needing review writes nothing', t => {
  const { db, count, pkg } = setup(t)
  const rows = [person('a', '1', alice), person('b', '1', '12345')]
  assert.throws(() => importPeople(db, pkg(rows), keys, now, 'import-tool'), /requires review/)
  assert.deepEqual([count('people_persons'), count('migration_person_id_map'), count('people_events')], [0, 0, 0])
})

test('duplicates inside a school and conflicting names or sources are held for review', t => {
  const { db, pkg } = setup(t)
  const issues = (rows: LegacyPersonInput[]) => buildPersonImportPreview(db, pkg(rows), keys).records.flatMap(record => record.issues.map(issue => issue.code))
  assert.deepEqual(issues([person('a', '1', alice), person('b', '1', alice, '虚构人员 a')]).sort(), ['duplicate-in-school', 'duplicate-in-school'])
  assert.ok(issues([person('a', '1', alice, '虚构甲'), person('b', '2', alice, '虚构乙')]).includes('name-conflict'))
  assert.ok(issues([person('a', '1', alice), { ...person('a', '2', bob) }]).includes('source-conflict'))
  assert.equal(buildPersonImportPreview(db, pkg([person('a', '1', alice), person('a', '1', alice)]), keys).duplicateRows, 1)
})

test('repeating an import is idempotent and later rows link to an existing person', t => {
  const { db, count, pkg } = setup(t)
  const first = [person('a', '1', alice, '虚构张三'), person('b', '1', bob)]
  importPeople(db, pkg(first), keys, now, 'import-tool')
  const again = importPeople(db, pkg(first), keys, now + 1, 'import-tool')
  assert.deepEqual(again, { created: 0, linked: 0, alreadyPresent: 2 })
  assert.deepEqual([count('people_persons'), count('people_events')], [2, 2])
  assert.equal(buildPersonImportPreview(db, pkg(first), keys).records[0].status, 'existing')

  const next = [person('z', '2', alice, '虚构张三')]
  assert.deepEqual(importPeople(db, pkg(next), keys, now + 2, 'import-tool'), { created: 0, linked: 1, alreadyPresent: 0 })
  assert.deepEqual([count('people_persons'), count('people_school_affiliations')], [2, 3])
  const differing = buildPersonImportPreview(db, pkg([person('y', '2', alice, '虚构改名')]), keys)
  assert.deepEqual(differing.records[0].issues.map(issue => issue.code), ['name-conflict'])
  const changed = buildPersonImportPreview(db, pkg([person('a', '1', carol, '虚构张三')]), keys)
  assert.deepEqual(changed.records[0].issues.map(issue => issue.code), ['existing-person-differs'])
})

test('stored data contains no plain identity number, decrypts with the key and keeps events immutable', t => {
  const { db, pkg } = setup(t)
  importPeople(db, pkg([person('a', '1', alice, '虚构张三')]), keys, now, 'import-tool')
  const dump = JSON.stringify(['people_persons', 'people_school_affiliations', 'migration_person_id_map', 'people_events']
    .map(table => db.prepare(`SELECT * FROM ${table}`).all()))
  assert.equal(dump.includes(alice), false)
  const row = db.prepare<[], { identity_cipher: string; identity_digest: string }>('SELECT identity_cipher, identity_digest FROM people_persons').get()
  assert.equal(decryptIdentityNumber(row?.identity_cipher ?? '', keys.encryptionKey), alice)
  assert.equal(row?.identity_digest, identityNumberDigest(alice, keys.digestKey))
  assert.throws(() => db.prepare("UPDATE people_events SET actor = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM people_events').run(), /immutable/)
  assert.throws(() => db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, created_at)
    VALUES ('dup', ?, 'v1.a.b.c', 'x', 0)`).run(row?.identity_digest), /UNIQUE/)
  assert.throws(() => importPeople(db, pkg([]), keys, -1, 'import-tool'), /valid time/)
})
