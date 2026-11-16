import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openPlatformDatabase } from '../src/server/database.js'
import { applyLicenseClaim, claimSigningText, ClaimRejected, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { identityNumberDigest } from '../src/server/people/identity-number.js'
import { importPeople } from '../src/server/people/person-import.js'
import { assertKeysMatchDatabase, deriveRegionKeys, generateRegionKeyLine, loadRegionKeys, parseRegionKeyLine } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const alice = '11010119900101004X'
const now = Date.parse('2026-11-17T00:00:00Z')
const pair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })

// "Same code, separate database, region configuration only": two instances are built from nothing but the region profile.
function instance(regionUid: string, name: string) {
  const db = openPlatformDatabase(':memory:', 14)
  initializeRegion(db, { uid: regionUid, name, administrativeCode: regionUid.length.toString().padStart(6, '0'), preferredSchoolScheme: 'finance_code' })
  const school = { system: 'travel', table: 'schools', id: '1' }
  registerSchool(db, { uid: 'school-1', name: '同名虚构学校', sources: [school], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: '1:p1' }, schoolSource: school, identity: alice, name: '虚构张三' }] }, keys, 1, 'tester')
  return { db, keys, regionUid }
}

test('two regions built from the same code keep their people, keys and schools separate', t => {
  const a = instance('region-a', '虚构地区甲')
  const b = instance('region-b', '虚构地区乙')
  t.after(() => { a.db.close(); b.db.close() })
  const digest = (db: typeof a.db) => db.prepare<[], { identity_digest: string }>('SELECT identity_digest FROM people_persons').get()?.identity_digest
  assert.notEqual(digest(a.db), digest(b.db))
  assert.equal(digest(a.db), identityNumberDigest(alice, a.keys.digestKey))
  assert.notEqual(digest(a.db), identityNumberDigest(alice, b.keys.digestKey))
  assertKeysMatchDatabase(a.db, a.keys)
  assert.throws(() => assertKeysMatchDatabase(a.db, b.keys), /key id does not match/)
  assert.throws(() => assertKeysMatchDatabase(b.db, a.keys), /key id does not match/)
  assert.throws(() => importPeople(b.db, { regionUid: 'region-a', rows: [] }, b.keys, 2, 'tester'), /region/)
  const uid = (db: typeof a.db) => db.prepare<[], { person_uid: string }>('SELECT person_uid FROM people_persons').get()?.person_uid
  assert.notEqual(uid(a.db), uid(b.db))
  assert.equal(a.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM org_schools').get()?.n, 1)
})

test('a region key file only loads into its own region', t => {
  const line = generateRegionKeyLine('region-a')
  assert.throws(() => parseRegionKeyLine(line, 'region-b'), /different region/)
  assert.doesNotThrow(() => parseRegionKeyLine(line, 'region-a'))
  assert.throws(() => loadRegionKeys({ regionUid: 'region-a' }), /No region key location/)
  void t
})

test('a license claim issued for one region is refused by another and opens a school only where it belongs', t => {
  const a = instance('region-a', '虚构地区甲')
  const b = instance('region-b', '虚构地区乙')
  t.after(() => { a.db.close(); b.db.close() })
  const payload: ClaimPayload = { v: 1, claimUid: 'claim-a', sequence: 1, regionUid: 'region-a', globalSchoolId: 'GS-9', school: { name: '甲地新学校' },
    modules: [{ module: 'hr', validFrom: now, validUntil: now + 86_400_000 }], issuedAt: now }
  const claim = { keyId: 'k1', payload, signature: sign(null, Buffer.from(claimSigningText(payload)), pair.privateKey).toString('base64url') }
  assert.throws(() => applyLicenseClaim(b.db, claim, trusted, now), (error: unknown) => error instanceof ClaimRejected && error.reason === 'wrong-region')
  assert.equal(b.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM org_schools').get()?.n, 1)
  assert.equal(applyLicenseClaim(a.db, claim, trusted, now).created, true)
  assert.equal(a.db.prepare<[], { n: number }>('SELECT count(*) AS n FROM org_schools').get()?.n, 2)
})

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap(name => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|vue|css|html)$/.test(name) ? [path] : []
  })
}

test('no county-specific names, hosts or addresses are written into the application source', () => {
  // Local test fixtures are fictional; this guards the product code (everything under src).
  const forbidden = [/沭阳/, /宿迁/, /jyj\.yunbg\.vip/, /yunbg\.vip/, /10\.10\.1\.20/, /\bEasyTier\b/i]
  const hits = sources(join(process.cwd(), 'src')).flatMap(file => {
    const content = readFileSync(file, 'utf8')
    return forbidden.filter(pattern => pattern.test(content)).map(pattern => file.replace(process.cwd(), '') + ' ' + pattern)
  })
  assert.deepEqual(hits, [])
})
