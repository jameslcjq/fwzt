import type { PlatformDatabase } from '../database.js'

// The database remembers which region key its identity data currently belongs to. Every write and every start-up
// compares it with the key that was loaded, so a wrong or stale key stops the service instead of corrupting matches.
export function readKeyId(db: PlatformDatabase): string | undefined {
  return db.prepare<[], { key_id: string }>('SELECT key_id FROM people_key_state WHERE singleton = 1').get()?.key_id
}

export function assertKeyId(db: PlatformDatabase, keyId: string): void {
  const stored = readKeyId(db)
  if (stored !== undefined && stored !== keyId) throw new Error('The region key id does not match the database')
}

export function bindKeyId(db: PlatformDatabase, keyId: string, now: number): void {
  assertKeyId(db, keyId)
  if (readKeyId(db) === undefined) {
    db.prepare('INSERT INTO people_key_state (singleton, key_id, changed_at) VALUES (1, ?, ?)').run(keyId, now)
  }
}
