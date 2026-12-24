import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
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
    const hasV37 = hasPlatformMigration(db, 37)
    const hasV43 = hasPlatformMigration(db, 43)
    const hasV48 = hasPlatformMigration(db, 48)
    const hasV49 = hasPlatformMigration(db, 49)
    const hasV50 = hasPlatformMigration(db, 50)
    const extraStoredCount = hasV49
      ? (
        (db.prepare<[], number>('SELECT count(*) FROM fin_payroll_rows WHERE identity_cipher IS NOT NULL').pluck().get() ?? 0)
        + (db.prepare<[], number>('SELECT count(*) FROM fin_payroll_adjustment_rows WHERE identity_cipher IS NOT NULL').pluck().get() ?? 0)
        + (db.prepare<[], number>('SELECT count(*) FROM hr_archive_page_rows WHERE identity_cipher IS NOT NULL').pluck().get() ?? 0)
        + (hasV50 ? (db.prepare<[], number>('SELECT count(*) FROM fin_teacher_bank_cards WHERE identity_cipher IS NOT NULL').pluck().get() ?? 0) : 0)
      )
      : 0
    if (state === undefined ? (rows.length > 0 || extraStoredCount > 0) : state !== oldKeys.keyId) {
      throw new Error('The current key does not match the database')
    }

    const update = db.prepare('UPDATE people_persons SET identity_digest = ?, identity_cipher = ? WHERE person_uid = ?')
    const byPersonUid = new Map<string, { digest: string; cipher: string }>()
    const byOldDigest = new Map<string, { digest: string; cipher: string }>()
    // Digests are unique, so move every row to a temporary value first: two rows can never collide mid-update.
    const staged = rows.map(row => {
      if (identityCipherKeyId(row.identity_cipher) !== oldKeys.keyId) throw new Error('A stored value was not written with the current key')
      const identity = decryptIdentityNumber(row.identity_cipher, oldKeys.encryptionKey)
      if (identityNumberDigest(identity, oldKeys.digestKey) !== row.identity_digest) throw new Error('A stored digest does not match the current key')
      const entry = {
        personUid: row.person_uid,
        oldDigest: row.identity_digest,
        digest: identityNumberDigest(identity, newKeys.digestKey),
        cipher: encryptIdentityNumber(identity, newKeys.encryptionKey, newKeys.keyId),
      }
      byPersonUid.set(row.person_uid, { digest: entry.digest, cipher: entry.cipher })
      byOldDigest.set(row.identity_digest, { digest: entry.digest, cipher: entry.cipher })
      return entry
    })
    const park = db.prepare('UPDATE people_persons SET identity_digest = ? WHERE person_uid = ?')
    staged.forEach((row, index) => park.run(index.toString(16).padStart(64, '0'), row.personUid))
    for (const row of staged) update.run(row.digest, row.cipher, row.personUid)

    const resolveAssociatedRow = (row: { person_uid: string | null; identity_hmac: string | null; identity_cipher?: string | null }) => {
      if (row.person_uid && byPersonUid.has(row.person_uid)) return byPersonUid.get(row.person_uid)!
      if (row.identity_hmac && byOldDigest.has(row.identity_hmac)) return byOldDigest.get(row.identity_hmac)!
      if (row.identity_cipher) {
        if (identityCipherKeyId(row.identity_cipher) !== oldKeys.keyId) {
          throw new Error('A stored value was not written with the current key')
        }
        const identity = decryptIdentityNumber(row.identity_cipher, oldKeys.encryptionKey)
        const expectedOldDigest = identityNumberDigest(identity, oldKeys.digestKey)
        if (row.identity_hmac && row.identity_hmac !== expectedOldDigest) {
          throw new Error('A stored digest does not match the current key')
        }
        const rotated = {
          digest: identityNumberDigest(identity, newKeys.digestKey),
          cipher: encryptIdentityNumber(identity, newKeys.encryptionKey, newKeys.keyId),
        }
        byOldDigest.set(expectedOldDigest, rotated)
        return rotated
      }
      return null
    }

    const rotateAssociatedTable = (tableName: string, hasUniqueHmac: boolean, idCol = 'row_uid') => {
      const cols = hasV49 ? `${idCol} AS row_uid, person_uid, identity_hmac, identity_cipher` : `${idCol} AS row_uid, person_uid, identity_hmac`
      const assocRows = db.prepare<[], {
        row_uid: string
        person_uid: string | null
        identity_hmac: string | null
        identity_cipher?: string | null
      }>(`SELECT ${cols} FROM ${tableName} ORDER BY ${idCol}`).all()
      const updates: { rowUid: string; digest: string; cipher: string }[] = []
      let unrotatable = 0
      for (const r of assocRows) {
        if (!r.person_uid && !r.identity_hmac && !r.identity_cipher) continue
        const resolved = resolveAssociatedRow(r)
        if (resolved) {
          updates.push({ rowUid: r.row_uid, digest: resolved.digest, cipher: resolved.cipher })
        } else if (r.identity_hmac) {
          unrotatable += 1
        }
      }
      if (unrotatable > 0) {
        throw new Error(`Cannot rotate keys: ${tableName} has ${unrotatable} unlinked row(s) without encrypted identity_cipher`)
      }
      if (!updates.length) return
      if (hasUniqueHmac) {
        const parkRow = db.prepare(`UPDATE ${tableName} SET identity_hmac = ? WHERE ${idCol} = ?`)
        updates.forEach((u, idx) => parkRow.run(idx.toString(16).padStart(64, '0'), u.rowUid))
      }
      if (hasV49) {
        const upd = db.prepare(`UPDATE ${tableName} SET identity_hmac = ?, identity_cipher = ? WHERE ${idCol} = ?`)
        for (const u of updates) upd.run(u.digest, u.cipher, u.rowUid)
      } else {
        const upd = db.prepare(`UPDATE ${tableName} SET identity_hmac = ? WHERE ${idCol} = ?`)
        for (const u of updates) upd.run(u.digest, u.rowUid)
      }
    }

    if (hasV37) rotateAssociatedTable('fin_payroll_rows', true)
    if (hasV43) rotateAssociatedTable('fin_payroll_adjustment_rows', true)
    if (hasV48) rotateAssociatedTable('hr_archive_page_rows', false)
    if (hasV50) rotateAssociatedTable('fin_teacher_bank_cards', true, 'uid')

    // Prove the result before committing.
    const check = db.prepare<[], { person_uid: string; identity_digest: string; identity_cipher: string }>(
      'SELECT person_uid, identity_digest, identity_cipher FROM people_persons').all()
    for (const row of check) {
      const identity = decryptIdentityNumber(row.identity_cipher, newKeys.encryptionKey)
      if (identityNumberDigest(identity, newKeys.digestKey) !== row.identity_digest) throw new Error('Rotation verification failed')
    }
    if (check.length !== rows.length) throw new Error('Rotation verification failed')

    if (hasV49) {
      const verifyAssoc = (tableName: string) => {
        const assocCheck = db.prepare<[], { identity_hmac: string | null; identity_cipher: string | null }>(
          `SELECT identity_hmac, identity_cipher FROM ${tableName} WHERE identity_cipher IS NOT NULL`,
        ).all()
        for (const row of assocCheck) {
          if (identityCipherKeyId(row.identity_cipher!) !== newKeys.keyId) throw new Error('Rotation verification failed')
          const identity = decryptIdentityNumber(row.identity_cipher!, newKeys.encryptionKey)
          if (row.identity_hmac && identityNumberDigest(identity, newKeys.digestKey) !== row.identity_hmac) {
            throw new Error('Rotation verification failed')
          }
        }
      }
      if (hasV37) verifyAssoc('fin_payroll_rows')
      if (hasV43) verifyAssoc('fin_payroll_adjustment_rows')
      if (hasV48) verifyAssoc('hr_archive_page_rows')
      if (hasV50) verifyAssoc('fin_teacher_bank_cards')
    }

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
