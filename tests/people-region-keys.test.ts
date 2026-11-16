import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { spawnSync } from 'node:child_process'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { importPeople } from '../src/server/people/person-import.js'
import {
  assertKeysMatchDatabase, deriveRegionKeys, generateRegionKeyLine, loadRegionKeys, parseRegionKeyLine,
} from '../src/server/people/region-keys.js'

const region = 'region-key-fixture'
const posix = process.platform !== 'win32'

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'region-key-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a generated key line round-trips and is bound to its region with a check code', () => {
  const random = randomBytes(32)
  const line = generateRegionKeyLine(region, random)
  assert.match(line, /^v1:region-key-fixture:[0-9a-f]{64}:[0-9a-f]{8}$/)
  const parsed = parseRegionKeyLine(line + '\r\n', region)
  assert.deepEqual(parsed.master, random)
  assert.equal(parsed.check, line.slice(-8))
  assert.throws(() => parseRegionKeyLine(line, 'another-region'), /different region/)
  const mistyped = line.slice(0, 30) + (line[30] === 'a' ? 'b' : 'a') + line.slice(31)
  assert.throws(() => parseRegionKeyLine(mistyped, region), /check code/)
  for (const bad of ['', 'v2:' + line.slice(3), line.replace(/:[0-9a-f]{8}$/, ''), line.toUpperCase()]) {
    assert.throws(() => parseRegionKeyLine(bad, region), /format/)
  }
  assert.throws(() => generateRegionKeyLine('has space'), /region uid/)
  assert.throws(() => generateRegionKeyLine('a:b'), /region uid/)
  assert.throws(() => generateRegionKeyLine(region, randomBytes(16)), /32 bytes/)
  assert.notEqual(generateRegionKeyLine(region), generateRegionKeyLine(region))
})

test('two independent 32-byte keys are derived per region and stay stable', () => {
  const master = randomBytes(32)
  const keys = deriveRegionKeys(master, region)
  assert.equal(keys.digestKey.byteLength, 32)
  assert.equal(keys.encryptionKey.byteLength, 32)
  assert.notDeepEqual(keys.digestKey, keys.encryptionKey)
  assert.deepEqual(deriveRegionKeys(master, region).digestKey, keys.digestKey)
  assert.notDeepEqual(deriveRegionKeys(master, 'other-region').digestKey, keys.digestKey)
  assert.notDeepEqual(deriveRegionKeys(randomBytes(32), region).digestKey, keys.digestKey)
})

test('keys load from a systemd credentials directory or an explicit file, with strict permissions', t => {
  const dir = directory(t)
  const line = generateRegionKeyLine(region)
  const file = join(dir, 'region-key')
  writeFileSync(file, line + '\n', { mode: 0o400 })
  const viaCredential = loadRegionKeys({ regionUid: region, credentialsDirectory: dir })
  const viaFile = loadRegionKeys({ regionUid: region, file })
  assert.deepEqual(viaCredential.digestKey, viaFile.digestKey)
  assert.equal(viaFile.check, line.slice(-8))
  assert.throws(() => loadRegionKeys({ regionUid: 'other', file }), /different region/)
  assert.throws(() => loadRegionKeys({ regionUid: region }), /No region key location/)
  assert.throws(() => loadRegionKeys({ regionUid: region, file: join(dir, 'missing') }))
  assert.throws(() => loadRegionKeys({ regionUid: region, file: dir }), /not a file/)
  if (posix) {
    chmodSync(file, 0o644)
    assert.throws(() => loadRegionKeys({ regionUid: region, file }), /group or others/)
  }
})

test('start-up verification catches a key that does not match the stored people', t => {
  const db = openPlatformDatabase(':memory:', 8)
  t.after(() => db.close())
  initializeRegion(db, { uid: region, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const keys = deriveRegionKeys(randomBytes(32), region)
  assertKeysMatchDatabase(db, keys)
  const school = { system: 'travel', table: 'schools', id: '1' }
  registerSchool(db, { uid: 's1', name: '虚构学校', sources: [school], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  importPeople(db, { regionUid: region, rows: [{ source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school,
    identity: '11010119900101004X', name: '虚构张三' }] }, keys, Date.now(), 'tester')
  assertKeysMatchDatabase(db, keys)
  assert.throws(() => assertKeysMatchDatabase(db, deriveRegionKeys(randomBytes(32), region)), /key id does not match/)
  assert.throws(() => assertKeysMatchDatabase(db, { ...keys, encryptionKey: randomBytes(32) }), /does not decrypt/)
  assert.throws(() => assertKeysMatchDatabase(db, { ...keys, digestKey: randomBytes(32) }), /digests/)
})

test('the command line tool writes a read-only key, prints only the check code and refuses to overwrite', t => {
  const dir = directory(t)
  const file = join(dir, 'new.key')
  const tool = join(process.cwd(), 'dist', 'src', 'server', 'tools', 'region-key.js')
  assert.ok(existsSync(tool))
  const run = (...args: string[]) => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' })
  const made = run('generate', region, file)
  assert.equal(made.status, 0)
  const line = readFileSync(file, 'utf8').trim()
  assert.equal(made.stdout.includes(line.slice(0, -9).split(':')[2]), false)
  assert.ok(made.stdout.includes(line.slice(-8)))
  assert.notEqual(run('generate', region, file).status, 0)
  const checked = run('check', region, file)
  assert.equal(checked.status, 0)
  assert.ok(checked.stdout.includes(line.slice(-8)))
  assert.notEqual(run('check', 'wrong-region', file).status, 0)
  assert.equal(run('bogus').status, 2)
})
