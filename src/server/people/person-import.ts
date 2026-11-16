import { randomUUID } from 'node:crypto'
import type { LegacySource } from '../auth/accounts.js'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'
import { encryptIdentityNumber } from './identity-cipher.js'
import { assertKeyId, bindKeyId } from './key-state.js'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber, type IdentityNumberRejection } from './identity-number.js'

export interface LegacyPersonInput {
  source: LegacySource
  schoolSource: LegacySource
  identity: unknown
  name: unknown
}

interface PersonPackage { regionUid: string; rows: LegacyPersonInput[] }
export interface PersonKeys { digestKey: Uint8Array; encryptionKey: Uint8Array; keyId: string }

type IssueCode = 'invalid-identity' | 'invalid-name' | 'unknown-school' | 'source-conflict' | 'duplicate-in-school' |
  'name-conflict' | 'existing-person-differs'
type NoteCode = 'cross-school' | 'checksum-mismatch' | 'links-existing-person'
interface Issue { code: IssueCode; reason?: IdentityNumberRejection; rowNumbers?: number[] }

interface Candidate {
  input: LegacyPersonInput
  name: string
  normalized: string | null
  digest: string | null
  schoolUid: string | null
  mappedPersonUid: string | null
  linkPersonUid: string | null
  rowNumbers: number[]
  issues: Issue[]
  notes: Set<NoteCode>
}

interface StoredPerson { personUid: string; digest: string; name: string }

const sourceKey = (source: LegacySource) => JSON.stringify([source.system, source.table, source.id])
const nonemptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const validSource = (source: LegacySource) => !!source && nonemptyText(source.system) && nonemptyText(source.table) && nonemptyText(source.id)

function inspectPackage(db: PlatformDatabase, input: PersonPackage, keys: PersonKeys): Candidate[] {
  const region = readRegion(db)
  if (!region || !input || input.regionUid !== region.uid) throw new Error('Person package region does not match the database')
  if (!Array.isArray(input.rows)) throw new Error('Person package rows must be an array')
  assertKeyId(db, keys.keyId)

  const schoolBySource = db.prepare<[string, string, string], string>(
    'SELECT target_uid FROM migration_school_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const personBySource = db.prepare<[string, string, string], StoredPerson>(`
    SELECT p.person_uid AS personUid, p.identity_digest AS digest, p.name AS name
    FROM migration_person_id_map m JOIN people_persons p ON p.person_uid = m.target_uid
    WHERE m.source_system = ? AND m.source_table = ? AND m.source_id = ?`)
  const personByDigest = db.prepare<[string], StoredPerson>(
    'SELECT person_uid AS personUid, identity_digest AS digest, name FROM people_persons WHERE identity_digest = ?')

  const unique = new Map<string, Candidate>()
  for (const [index, row] of input.rows.entries()) {
    if (!row || !validSource(row.source) || !validSource(row.schoolSource)) throw new Error('Invalid person metadata at row ' + (index + 1))
    const signature = JSON.stringify([sourceKey(row.source), sourceKey(row.schoolSource), row.identity, row.name])
    const same = unique.get(signature)
    if (same) {
      same.rowNumbers.push(index + 1)
      continue
    }
    const issues: Issue[] = []
    const identity = normalizeIdentityNumber(row.identity)
    if (!identity.ok) issues.push({ code: 'invalid-identity', reason: identity.reason })
    const nameOk = nonemptyText(row.name) && row.name.trim().length <= 100
    if (!nameOk) issues.push({ code: 'invalid-name' })
    const schoolUid = schoolBySource.get(row.schoolSource.system, row.schoolSource.table, row.schoolSource.id) ?? null
    if (!schoolUid) issues.push({ code: 'unknown-school' })
    const notes = new Set<NoteCode>()
    if (identity.ok && !hasValidIdentityChecksum(identity.value)) notes.add('checksum-mismatch')
    unique.set(signature, {
      input: row, name: nameOk ? String(row.name).trim() : '', normalized: identity.ok ? identity.value : null,
      digest: identity.ok ? identityNumberDigest(identity.value, keys.digestKey) : null, schoolUid,
      mappedPersonUid: null, linkPersonUid: null, rowNumbers: [index + 1], issues, notes,
    })
  }

  const candidates = [...unique.values()]
  const flag = (group: Candidate[], issue: Issue) => {
    const rowNumbers = group.flatMap(candidate => candidate.rowNumbers).sort((a, b) => a - b)
    for (const candidate of group) candidate.issues.push({ ...issue, rowNumbers })
  }
  const groupBy = (key: (candidate: Candidate) => string | null) => {
    const groups = new Map<string, Candidate[]>()
    for (const candidate of candidates) {
      const id = key(candidate)
      if (id !== null) groups.set(id, [...(groups.get(id) ?? []), candidate])
    }
    return [...groups.values()].filter(group => group.length > 1)
  }

  for (const group of groupBy(candidate => sourceKey(candidate.input.source))) flag(group, { code: 'source-conflict' })
  for (const group of groupBy(candidate => candidate.digest)) {
    const bySchool = new Set(group.map(candidate => candidate.schoolUid))
    const names = new Set(group.map(candidate => candidate.name))
    if (names.size > 1) flag(group, { code: 'name-conflict' })
    if (bySchool.size < group.length) {
      for (const school of bySchool) {
        const sameSchool = group.filter(candidate => candidate.schoolUid === school)
        if (sameSchool.length > 1) flag(sameSchool, { code: 'duplicate-in-school' })
      }
    }
    if (bySchool.size > 1) for (const candidate of group) candidate.notes.add('cross-school')
  }

  for (const candidate of candidates) {
    const { source } = candidate.input
    const mapped = personBySource.get(source.system, source.table, source.id)
    if (mapped) {
      candidate.mappedPersonUid = mapped.personUid
      if (mapped.digest !== candidate.digest || mapped.name !== candidate.name) candidate.issues.push({ code: 'existing-person-differs' })
    } else if (candidate.digest) {
      const existing = personByDigest.get(candidate.digest)
      if (existing) {
        candidate.linkPersonUid = existing.personUid
        candidate.notes.add('links-existing-person')
        if (existing.name !== candidate.name) candidate.issues.push({ code: 'name-conflict' })
      }
    }
  }
  return candidates
}

// Preview only: neither the identity number nor its digest appears in the result.
export function buildPersonImportPreview(db: PlatformDatabase, input: PersonPackage, keys: PersonKeys) {
  return db.transaction(() => {
    const candidates = inspectPackage(db, input, keys)
    const created = new Set<string>()
    return {
      regionUid: input.regionUid,
      duplicateRows: input.rows.length - candidates.length,
      records: candidates.map(candidate => {
        let action: 'none' | 'create' | 'link' = 'none'
        if (!candidate.mappedPersonUid && candidate.digest) {
          if (candidate.linkPersonUid || created.has(candidate.digest)) action = 'link'
          else { action = 'create'; created.add(candidate.digest) }
        }
        return {
          source: { ...candidate.input.source }, schoolUid: candidate.schoolUid,
          personUid: candidate.mappedPersonUid ?? candidate.linkPersonUid, rowNumbers: candidate.rowNumbers,
          issues: candidate.issues, notes: [...candidate.notes].sort(), action,
          status: candidate.issues.length > 0 ? 'needs-review' as const : candidate.mappedPersonUid ? 'existing' as const : 'ready' as const,
        }
      }),
    }
  })()
}

export function importPeople(db: PlatformDatabase, input: PersonPackage, keys: PersonKeys, now: number, actor: string) {
  if (!nonemptyText(actor) || !Number.isSafeInteger(now) || now < 0) throw new Error('An actor and a valid time are required')
  return db.transaction(() => {
    const candidates = inspectPackage(db, input, keys)
    if (candidates.some(candidate => candidate.issues.length > 0)) throw new Error('Person package requires review')
    bindKeyId(db, keys.keyId, now)
    const insertPerson = db.prepare(`INSERT INTO people_persons (person_uid, identity_digest, identity_cipher, name, created_at)
      VALUES (?, ?, ?, ?, ?)`)
    const insertMap = db.prepare(`INSERT INTO migration_person_id_map (source_system, source_table, source_id, target_uid)
      VALUES (?, ?, ?, ?)`)
    const hasAffiliation = db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL')
    const insertAffiliation = db.prepare('INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from) VALUES (?, ?, 0)')
    const insertEvent = db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
    const created = new Map<string, string>()
    let createdCount = 0
    let linked = 0
    for (const candidate of candidates) {
      if (candidate.mappedPersonUid || !candidate.digest || !candidate.normalized || !candidate.schoolUid) continue
      let personUid = candidate.linkPersonUid ?? created.get(candidate.digest)
      const detail = JSON.stringify({ source: candidate.input.source, school_uid: candidate.schoolUid })
      if (personUid) {
        insertEvent.run(personUid, 'link', actor, now, detail)
        linked += 1
      } else {
        personUid = randomUUID()
        insertPerson.run(personUid, candidate.digest, encryptIdentityNumber(candidate.normalized, keys.encryptionKey, keys.keyId), candidate.name, now)
        created.set(candidate.digest, personUid)
        insertEvent.run(personUid, 'import', actor, now, detail)
        createdCount += 1
      }
      const { source } = candidate.input
      insertMap.run(source.system, source.table, source.id, personUid)
      if (!hasAffiliation.get(personUid, candidate.schoolUid)) insertAffiliation.run(personUid, candidate.schoolUid)
    }
    return { created: createdCount, linked, alreadyPresent: candidates.filter(candidate => candidate.mappedPersonUid).length }
  }).immediate()
}
