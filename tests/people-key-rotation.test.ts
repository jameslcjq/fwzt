import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { decryptIdentityNumber, identityCipherKeyId } from '../src/server/people/identity-cipher.js'
import { identityNumberDigest } from '../src/server/people/identity-number.js'
import { rotateRegionKeys } from '../src/server/people/key-rotation.js'
import { readKeyId } from '../src/server/people/key-state.js'
import { importPeople } from '../src/server/people/person-import.js'
import { assertKeysMatchDatabase, deriveRegionKeys, generateRegionKeyLine, loadRegionKeys } from '../src/server/people/region-keys.js'

const region = 'rotation-fixture'
const school = { system: 'travel', table: 'schools', id: '1' }
const identities = ['11010119900101004X', '110101199001010015', '110101198505050012']
const person = (index: number) => ({ source: { system: 'hr', table: 'hr_people', id: String(index) }, schoolSource: school,
  identity: identities[index], name: '虚构人员' + index })
const register = (db: ReturnType<typeof openPlatformDatabase>) => {
  initializeRegion(db, { uid: region, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校', sources: [school], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 8)
  t.after(() => db.close())
  register(db)
  const oldKeys = deriveRegionKeys(randomBytes(32), region)
  importPeople(db, { regionUid: region, rows: identities.map((_, index) => person(index)) }, oldKeys, 1, 'tester')
  return { db, oldKeys, newKeys: deriveRegionKeys(randomBytes(32), region) }
}

const stored = (db: ReturnType<typeof openPlatformDatabase>) =>
  db.prepare<[], { person_uid: string; identity_digest: string; identity_cipher: string }>('SELECT * FROM people_persons ORDER BY person_uid').all()

test('the first import binds the database to the key id and a different key is refused', t => {
  const { db, oldKeys, newKeys } = setup(t)
  assert.equal(readKeyId(db), oldKeys.keyId)
  assert.ok(stored(db).every(row => identityCipherKeyId(row.identity_cipher) === oldKeys.keyId))
  assert.throws(() => importPeople(db, { regionUid: region, rows: [] }, newKeys, 2, 'tester'), /key id does not match/)
  assertKeysMatchDatabase(db, oldKeys)
})

test('rotation re-encrypts and re-digests every person in one step and logs it', t => {
  const { db, oldKeys, newKeys } = setup(t)
  const before = stored(db)
  const result = rotateRegionKeys(db, oldKeys, newKeys, 10, 'operator')
  assert.deepEqual(result, { rotated: 3, fromKeyId: oldKeys.keyId, toKeyId: newKeys.keyId })
  const after = stored(db)
  assert.equal(after.length, 3)
  for (const [index, row] of after.entries()) {
    assert.equal(row.person_uid, before[index].person_uid)
    assert.equal(identityCipherKeyId(row.identity_cipher), newKeys.keyId)
    const identity = decryptIdentityNumber(row.identity_cipher, newKeys.encryptionKey)
    assert.ok(identities.includes(identity))
    assert.equal(row.identity_digest, identityNumberDigest(identity, newKeys.digestKey))
    assert.notEqual(row.identity_digest, before[index].identity_digest)
    assert.throws(() => decryptIdentityNumber(row.identity_cipher, oldKeys.encryptionKey))
  }
  assert.equal(readKeyId(db), newKeys.keyId)
  assert.deepEqual(db.prepare('SELECT from_key_id, to_key_id, person_count, actor, rotated_at FROM people_key_rotations').all(),
    [{ from_key_id: oldKeys.keyId, to_key_id: newKeys.keyId, person_count: 3, actor: 'operator', rotated_at: 10 }])
  assert.throws(() => db.prepare('DELETE FROM people_key_rotations').run(), /immutable/)
  assertKeysMatchDatabase(db, newKeys)
  assert.throws(() => assertKeysMatchDatabase(db, oldKeys), /key id does not match/)
  // Matching still works after rotation: the same person links instead of being duplicated.
  const again = importPeople(db, { regionUid: region, rows: [{ ...person(0), source: { system: 'hr', table: 'hr_people', id: 'again' } }] },
    newKeys, 11, 'tester')
  assert.deepEqual(again, { created: 0, linked: 1, alreadyPresent: 0 })
})

test('rotation refuses a wrong current key, the same key, or a bad actor and changes nothing', t => {
  const { db, oldKeys, newKeys } = setup(t)
  const snapshot = JSON.stringify(stored(db))
  const wrong = deriveRegionKeys(randomBytes(32), region)
  assert.throws(() => rotateRegionKeys(db, wrong, newKeys, 10, 'operator'), /does not match/)
  assert.throws(() => rotateRegionKeys(db, oldKeys, oldKeys, 10, 'operator'), /must differ/)
  assert.throws(() => rotateRegionKeys(db, oldKeys, newKeys, 10, '  '), /actor/)
  assert.throws(() => rotateRegionKeys(db, oldKeys, newKeys, -1, 'operator'), /valid time/)
  assert.equal(JSON.stringify(stored(db)), snapshot)
  assert.equal(readKeyId(db), oldKeys.keyId)
})

test('a failure part-way through rolls the whole rotation back', t => {
  const { db, oldKeys, newKeys } = setup(t)
  const snapshot = JSON.stringify(stored(db))
  const [, second] = stored(db)
  db.prepare('UPDATE people_persons SET identity_digest = ? WHERE person_uid = ?').run('f'.repeat(64), second.person_uid)
  const damaged = JSON.stringify(stored(db))
  assert.throws(() => rotateRegionKeys(db, oldKeys, newKeys, 10, 'operator'), /digest does not match/)
  assert.equal(JSON.stringify(stored(db)), damaged)
  assert.notEqual(damaged, snapshot)
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM people_key_rotations').get()?.n, 0)
  assert.equal(readKeyId(db), oldKeys.keyId)
})

test('an empty database can be rotated and then holds the new key id', t => {
  const db = openPlatformDatabase(':memory:', 8)
  t.after(() => db.close())
  register(db)
  const [oldKeys, newKeys] = [deriveRegionKeys(randomBytes(32), region), deriveRegionKeys(randomBytes(32), region)]
  assert.equal(rotateRegionKeys(db, oldKeys, newKeys, 1, 'operator').rotated, 0)
  assert.equal(readKeyId(db), newKeys.keyId)
})

test('the command line rotates a file database after writing a backup and refuses unsafe use', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rotation-tool-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dbFile = join(dir, 'platform.sqlite')
  const oldFile = join(dir, 'old.key')
  const newFile = join(dir, 'new.key')
  writeFileSync(oldFile, generateRegionKeyLine(region) + '\n', { mode: 0o400 })
  const newLine = generateRegionKeyLine(region)
  writeFileSync(newFile, newLine + '\n', { mode: 0o400 })
  const oldKeys = loadRegionKeys({ regionUid: region, file: oldFile })
  const newKeys = loadRegionKeys({ regionUid: region, file: newFile })
  const db = openPlatformDatabase(dbFile, 8)
  register(db)
  importPeople(db, { regionUid: region, rows: identities.map((_, index) => person(index)) }, oldKeys, 1, 'tester')
  db.close()

  const tool = join(process.cwd(), 'dist', 'src', 'server', 'tools', 'region-key.js')
  const backup = join(dir, 'before-rotation.sqlite')
  const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' })
  assert.notEqual(run('rotate', region, oldFile, newFile, join(dir, 'missing.sqlite'), backup).status, 0)
  assert.equal(existsSync(backup), false)
  assert.notEqual(run('rotate', region, newFile, oldFile, dbFile, backup).status, 0)
  assert.equal(existsSync(backup), true)
  rmSync(backup)
  const done = run('rotate', region, oldFile, newFile, dbFile, backup)
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /Rotated 3 people/)
  assert.equal(done.stdout.includes(newLine.split(':')[2]), false)
  assert.notEqual(run('rotate', region, oldFile, newFile, dbFile, backup).status, 0)

  const rotated = openPlatformDatabase(dbFile, 8)
  const original = openPlatformDatabase(backup, 8)
  try {
    assertKeysMatchDatabase(rotated, newKeys)
    assertKeysMatchDatabase(original, oldKeys)
    assert.equal(readKeyId(original), oldKeys.keyId)
  } finally {
    rotated.close()
    original.close()
  }
})
