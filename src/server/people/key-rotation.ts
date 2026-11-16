import type { PlatformDatabase } from '../database.js'
import { decryptIdentityNumber, encryptIdentityNumber, identityCipherKeyId } from './identity-cipher.js'
import { identityNumberDigest } from './identity-number.js'
import { readKeyId } from './key-state.js'
import type { PersonKeys } from './person-import.js'

// Re-encrypts every identity number with a new region key and recomputes every matching digest in ONE transaction.
// Any failure rolls everything back, so the database is never left half on the old key and half on the new one.
// Run it with the service stopped (single writer) and after a verified backup (the command line tool enforces this).
export function rotateRegionKeys(db: PlatformDatabase, oldKeys: PersonKeys, newKeys: PersonKeys, now: number, actor: string) {
  if (!actor.trim() || !Number.isSafeInteger(now) || now < 0) throw new Error('An actor and a valid time are required')
  if (oldKeys.keyId === newKeys.keyId) throw new Error('The new key must differ from the current key')
  return db.transaction(() => {
    const state = readKeyId(db)
    const rows = db.prepare<[], { person_uid: string; identity_digest: string; identity_cipher: string }>(
      'SELECT person_uid, identity_digest, identity_cipher FROM people_persons ORDER BY person_uid').all()
    if (state === undefined ? rows.length > 0 : state !== oldKeys.keyId) throw new Error('The current key does not match the database')

    const update = db.prepare('UPDATE people_persons SET identity_digest = ?, identity_cipher = ? WHERE person_uid = ?')
    // Digests are unique, so move every row to a temporary value first: two rows can never collide mid-update.
    const staged = rows.map(row => {
      if (identityCipherKeyId(row.identity_cipher) !== oldKeys.keyId) throw new Error('A stored value was not written with the current key')
      const identity = decryptIdentityNumber(row.identity_cipher, oldKeys.encryptionKey)
      if (identityNumberDigest(identity, oldKeys.digestKey) !== row.identity_digest) throw new Error('A stored digest does not match the current key')
      return {
        personUid: row.person_uid,
        digest: identityNumberDigest(identity, newKeys.digestKey),
        cipher: encryptIdentityNumber(identity, newKeys.encryptionKey, newKeys.keyId),
      }
    })
    const park = db.prepare('UPDATE people_persons SET identity_digest = ? WHERE person_uid = ?')
    staged.forEach((row, index) => park.run(index.toString(16).padStart(64, '0'), row.personUid))
    for (const row of staged) update.run(row.digest, row.cipher, row.personUid)

    // Prove the result before committing.
    const check = db.prepare<[], { person_uid: string; identity_digest: string; identity_cipher: string }>(
      'SELECT person_uid, identity_digest, identity_cipher FROM people_persons').all()
    for (const row of check) {
      const identity = decryptIdentityNumber(row.identity_cipher, newKeys.encryptionKey)
      if (identityNumberDigest(identity, newKeys.digestKey) !== row.identity_digest) throw new Error('Rotation verification failed')
    }
    if (check.length !== rows.length) throw new Error('Rotation verification failed')

    if (state === undefined) {
      db.prepare('INSERT INTO people_key_state (singleton, key_id, changed_at) VALUES (1, ?, ?)').run(newKeys.keyId, now)
    } else {
      db.prepare('UPDATE people_key_state SET key_id = ?, changed_at = ? WHERE singleton = 1').run(newKeys.keyId, now)
    }
    db.prepare('INSERT INTO people_key_rotations (from_key_id, to_key_id, person_count, actor, rotated_at) VALUES (?, ?, ?, ?, ?)')
      .run(oldKeys.keyId, newKeys.keyId, rows.length, actor, now)
    return { rotated: rows.length, fromKeyId: oldKeys.keyId, toKeyId: newKeys.keyId }
  }).immediate()
}
