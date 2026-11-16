import { randomUUID } from 'node:crypto'
import type { LegacySource } from '../auth/accounts.js'
import type { PlatformDatabase } from '../database.js'
import { readRegion } from '../regions.js'
import { identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import { assertKeyId } from './key-state.js'
import type { PersonKeys } from './person-import.js'
import { canonical, hashRecord, validateRecord, type ProfileRecordData } from './profile-rules.js'

// Migrates legacy profile records, their immutable version history and profile events. The identity number is
// removed from every `basic` record and version (it lives only in people_persons, encrypted); the migration
// refuses any package where an identity-looking number remains anywhere else, so no plain copy can slip in.
export interface LegacyVersionInput {
  eventUid: string
  revision: number
  before: unknown
  after: unknown
  actorSource: LegacySource | null
  actorName: string
  requestUid: string | null
  recordedAt: string
  payloadHash: string
}

export interface LegacyRecordInput {
  source: LegacySource
  schoolSource: LegacySource
  personSource: LegacySource
  recordUid: string
  kind: string
  revision: number
  data: unknown
  versions: LegacyVersionInput[]
}

export interface LegacyEventInput {
  source: LegacySource
  schoolSource: LegacySource
  actorSource: LegacySource | null
  kind: string
  data: unknown
  createdAt: string
}

interface ProfilePackage { regionUid: string; records: LegacyRecordInput[]; events: LegacyEventInput[] }

type IssueCode = 'unknown-school' | 'unknown-person' | 'invalid-record' | 'kind-mismatch' | 'duplicate-record' | 'source-conflict' |
  'duplicate-basic' | 'revision-gap' | 'version-hash-mismatch' | 'latest-version-differs' | 'identity-mismatch' | 'identity-in-text' |
  'existing-record-differs' | 'invalid-event' | 'event-contains-identity'
type NoteCode = 'unknown-actor' | 'historical-identity-removed'
interface Issue { code: IssueCode; detail?: string; revision?: number }

interface PlannedVersion {
  eventUid: string
  revision: number
  before: Record<string, unknown> | null
  after: Record<string, unknown>
  actorAccountUid: string | null
  actorName: string
  requestUid: string | null
  recordedAt: string
  payloadHash: string
  legacyPayloadHash: string
}

interface RecordPlan {
  input: LegacyRecordInput
  recordUid: string
  personUid: string | null
  schoolUid: string | null
  data: ProfileRecordData | null
  versions: PlannedVersion[]
  existing: boolean
  issues: Issue[]
  notes: Set<NoteCode>
}

interface EventPlan {
  input: LegacyEventInput
  schoolUid: string | null
  actorAccountUid: string | null
  existing: boolean
  issues: Issue[]
  notes: Set<NoteCode>
}

const identityText = /\d{17}[\dXx]/
const identityKey = '身份证号码'
const certificateKeys = new Set(['证书号码', '证书号'])
const sourceKey = (source: LegacySource) => JSON.stringify([source.system, source.table, source.id])
const nonemptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const validSource = (source: LegacySource) => !!source && nonemptyText(source.system) && nonemptyText(source.table) && nonemptyText(source.id)
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

// True when text that looks like an identity number remains. Certificate numbers are long digit strings and are exempt.
function containsIdentityText(value: unknown): boolean {
  if (typeof value === 'string') return identityText.test(value)
  if (Array.isArray(value)) return value.some(containsIdentityText)
  if (isObject(value)) return Object.entries(value).some(([key, inner]) => !certificateKeys.has(key) && containsIdentityText(inner))
  return false
}

function stripIdentity(record: Record<string, unknown>): { value: Record<string, unknown>; removed: unknown } {
  const copy: Record<string, unknown> = { ...record }
  delete copy.schoolId
  if (!isObject(copy.values)) return { value: copy, removed: undefined }
  const { [identityKey]: removed, ...rest } = copy.values
  copy.values = rest
  return { value: copy, removed }
}

function planRecord(db: PlatformDatabase, input: LegacyRecordInput, keys: PersonKeys, lookups: ReturnType<typeof createLookups>): RecordPlan {
  const issues: Issue[] = []
  const notes = new Set<NoteCode>()
  const plan: RecordPlan = { input, recordUid: input.recordUid, personUid: null, schoolUid: null, data: null, versions: [], existing: false, issues, notes }

  plan.schoolUid = lookups.school(input.schoolSource)
  if (!plan.schoolUid) issues.push({ code: 'unknown-school' })
  plan.personUid = lookups.person(input.personSource)
  const person = plan.personUid ? lookups.personRow(plan.personUid) : undefined
  if (!person) issues.push({ code: 'unknown-person' })

  let data: ProfileRecordData | null = null
  try {
    data = validateRecord(input.data)
  } catch (error) {
    issues.push({ code: 'invalid-record', detail: error instanceof Error ? error.message : 'invalid' })
  }
  plan.data = data
  if (data && data.kind !== input.kind) issues.push({ code: 'kind-mismatch' })

  const versions = [...input.versions].sort((a, b) => a.revision - b.revision)
  if (versions.length === 0 || versions.some((version, index) => version.revision !== index + 1) || versions.at(-1)?.revision !== input.revision) {
    issues.push({ code: 'revision-gap' })
  }
  const memo = person?.personUid ?? ''
  for (const version of versions) {
    if (!version || !nonemptyText(version.eventUid) || !isObject(version.after) || !(version.before === null || isObject(version.before)) ||
        !nonemptyText(version.actorName) || !nonemptyText(version.recordedAt) || typeof version.payloadHash !== 'string') {
      throw new Error('Invalid profile version metadata for record ' + input.recordUid)
    }
    if (hashRecord(version.after) !== version.payloadHash) issues.push({ code: 'version-hash-mismatch', revision: version.revision })
    const after = stripIdentity(version.after)
    const before = version.before === null ? null : stripIdentity(version.before as Record<string, unknown>)
    if (data?.kind === 'basic' && (after.removed !== undefined && version.revision !== input.revision || before?.removed !== undefined)) {
      notes.add('historical-identity-removed')
    }
    const actorAccountUid = version.actorSource ? lookups.account(version.actorSource) : null
    if (version.actorSource && !actorAccountUid) notes.add('unknown-actor')
    const migrated = { ...after.value, personUid: memo }
    const migratedBefore = before ? { ...before.value, personUid: memo } : null
    plan.versions.push({
      eventUid: version.eventUid, revision: version.revision, before: migratedBefore, after: migrated, actorAccountUid,
      actorName: version.actorName, requestUid: version.requestUid, recordedAt: version.recordedAt,
      payloadHash: hashRecord(migrated), legacyPayloadHash: version.payloadHash,
    })
  }

  const latest = versions.at(-1)
  if (data && latest && isObject(latest.after)) {
    const expected = { ...data, recordUid: input.recordUid, revision: input.revision }
    const { personUid: _personUid, schoolId: _schoolId, ...actual } = latest.after
    if (JSON.stringify(canonical(actual)) !== JSON.stringify(canonical(expected))) issues.push({ code: 'latest-version-differs' })
  }

  if (data?.kind === 'basic' && person) {
    const normalized = normalizeIdentityNumber(data.values[identityKey])
    if (!normalized.ok || identityNumberDigest(normalized.value, keys.digestKey) !== person.digest) issues.push({ code: 'identity-mismatch' })
  }
  if (data) {
    const { [identityKey]: _removed, ...values } = data.values
    if (containsIdentityText({ ...data, values }) || plan.versions.some(version => containsIdentityText(version.after) || containsIdentityText(version.before))) {
      issues.push({ code: 'identity-in-text' })
    }
  }

  const mapped = lookups.record(input.source)
  if (mapped) {
    plan.existing = true
    const stored = lookups.storedHash(mapped)
    const last = plan.versions.at(-1)
    if (mapped !== input.recordUid || !stored || stored.revision !== input.revision || stored.hash !== last?.payloadHash) {
      issues.push({ code: 'existing-record-differs' })
    }
  }
  return plan
}

function planEvent(input: LegacyEventInput, lookups: ReturnType<typeof createLookups>): EventPlan {
  const issues: Issue[] = []
  const notes = new Set<NoteCode>()
  const schoolUid = lookups.school(input.schoolSource)
  if (!schoolUid) issues.push({ code: 'unknown-school' })
  if (!nonemptyText(input.kind) || !nonemptyText(input.createdAt) || input.data === undefined) issues.push({ code: 'invalid-event' })
  if (containsIdentityText(input.data)) issues.push({ code: 'event-contains-identity' })
  const actorAccountUid = input.actorSource ? lookups.account(input.actorSource) : null
  if (input.actorSource && !actorAccountUid) notes.add('unknown-actor')
  return { input, schoolUid, actorAccountUid, existing: lookups.event(input.source) !== undefined, issues, notes }
}

function createLookups(db: PlatformDatabase) {
  const one = <T>(sql: string) => db.prepare<[string, string, string], T>(sql)
  const school = one<string>('SELECT target_uid FROM migration_school_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const personMap = one<string>('SELECT target_uid FROM migration_person_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const account = one<string>('SELECT target_uid FROM migration_account_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const hrMap = one<string>('SELECT target_uid FROM migration_hr_id_map WHERE source_system = ? AND source_table = ? AND source_id = ?').pluck()
  const personRow = db.prepare<[string], { personUid: string; digest: string }>(
    'SELECT person_uid AS personUid, identity_digest AS digest FROM people_persons WHERE person_uid = ?')
  const stored = db.prepare<[string], { revision: number; hash: string }>(`
    SELECT r.revision AS revision, v.payload_hash AS hash FROM hr_records r
    JOIN hr_record_versions v ON v.record_uid = r.record_uid AND v.revision = r.revision WHERE r.record_uid = ?`)
  return {
    school: (source: LegacySource) => validSource(source) ? school.get(source.system, source.table, source.id) ?? null : null,
    person: (source: LegacySource) => validSource(source) ? personMap.get(source.system, source.table, source.id) ?? null : null,
    account: (source: LegacySource) => validSource(source) ? account.get(source.system, source.table, source.id) ?? null : null,
    record: (source: LegacySource) => hrMap.get(source.system, source.table, source.id),
    event: (source: LegacySource) => hrMap.get(source.system, source.table, source.id),
    personRow: (uid: string) => personRow.get(uid),
    storedHash: (recordUid: string) => stored.get(recordUid),
  }
}

function inspect(db: PlatformDatabase, input: ProfilePackage, keys: PersonKeys) {
  const region = readRegion(db)
  if (!region || !input || input.regionUid !== region.uid) throw new Error('Profile package region does not match the database')
  if (!Array.isArray(input.records) || !Array.isArray(input.events)) throw new Error('Profile package rows must be arrays')
  assertKeyId(db, keys.keyId)
  const lookups = createLookups(db)

  const unique = new Map<string, LegacyRecordInput>()
  let duplicateRows = 0
  for (const [index, record] of input.records.entries()) {
    if (!record || !validSource(record.source) || !validSource(record.schoolSource) || !validSource(record.personSource) ||
        !nonemptyText(record.recordUid) || !Number.isSafeInteger(record.revision) || record.revision < 1 || !Array.isArray(record.versions)) {
      throw new Error('Invalid profile record metadata at row ' + (index + 1))
    }
    const signature = JSON.stringify([sourceKey(record.source), record])
    if (unique.has(signature)) duplicateRows += 1
    else unique.set(signature, record)
  }
  const records = [...unique.values()].map(record => planRecord(db, record, keys, lookups))

  const flag = (group: RecordPlan[], code: IssueCode) => { for (const plan of group) plan.issues.push({ code }) }
  const groups = (key: (plan: RecordPlan) => string | null) => {
    const found = new Map<string, RecordPlan[]>()
    for (const plan of records) {
      const id = key(plan)
      if (id !== null) found.set(id, [...(found.get(id) ?? []), plan])
    }
    return [...found.values()].filter(group => group.length > 1)
  }
  for (const group of groups(plan => sourceKey(plan.input.source))) flag(group, 'source-conflict')
  for (const group of groups(plan => plan.recordUid)) flag(group, 'duplicate-record')
  for (const group of groups(plan => plan.data?.kind === 'basic' && plan.personUid ? plan.personUid : null)) flag(group, 'duplicate-basic')
  const basicExisting = db.prepare<[string], { record_uid: string }>("SELECT record_uid FROM hr_records WHERE person_uid = ? AND kind = 'basic'")
  for (const plan of records) {
    if (plan.data?.kind === 'basic' && plan.personUid && !plan.existing && basicExisting.get(plan.personUid)) plan.issues.push({ code: 'duplicate-basic' })
  }

  const eventSignatures = new Set<string>()
  const events: EventPlan[] = []
  for (const [index, event] of input.events.entries()) {
    if (!event || !validSource(event.source) || !validSource(event.schoolSource) || (event.actorSource !== null && !validSource(event.actorSource))) {
      throw new Error('Invalid profile event metadata at row ' + (index + 1))
    }
    const signature = JSON.stringify([sourceKey(event.source), event])
    if (eventSignatures.has(signature)) { duplicateRows += 1; continue }
    eventSignatures.add(signature)
    events.push(planEvent(event, lookups))
  }
  const eventSources = new Map<string, EventPlan[]>()
  for (const plan of events) eventSources.set(sourceKey(plan.input.source), [...(eventSources.get(sourceKey(plan.input.source)) ?? []), plan])
  for (const group of eventSources.values()) if (group.length > 1) for (const plan of group) plan.issues.push({ code: 'source-conflict' })
  return { records, events, duplicateRows }
}

// Preview only: neither identity numbers nor their digests appear in the result.
export function buildProfileImportPreview(db: PlatformDatabase, input: ProfilePackage, keys: PersonKeys) {
  return db.transaction(() => {
    const { records, events, duplicateRows } = inspect(db, input, keys)
    const status = (plan: { issues: Issue[]; existing: boolean }) =>
      plan.issues.length > 0 ? 'needs-review' as const : plan.existing ? 'existing' as const : 'ready' as const
    return {
      regionUid: input.regionUid, duplicateRows,
      records: records.map(plan => ({
        source: { ...plan.input.source }, recordUid: plan.recordUid, kind: plan.input.kind, revision: plan.input.revision,
        personUid: plan.personUid, schoolUid: plan.schoolUid, versions: plan.versions.length,
        issues: plan.issues, notes: [...plan.notes].sort(), status: status(plan),
      })),
      events: events.map(plan => ({
        source: { ...plan.input.source }, kind: plan.input.kind, issues: plan.issues, notes: [...plan.notes].sort(), status: status(plan),
      })),
    }
  })()
}

export function importProfiles(db: PlatformDatabase, input: ProfilePackage, keys: PersonKeys) {
  return db.transaction(() => {
    const { records, events } = inspect(db, input, keys)
    if (records.some(plan => plan.issues.length > 0) || events.some(plan => plan.issues.length > 0)) throw new Error('Profile package requires review')
    const insertRecord = db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision,
      valid_from, valid_to, values_json, attachments_json, basis, source_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertVersion = db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json,
      actor_account_uid, actor_name, request_uid, recorded_at, payload_hash, legacy_payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertEvent = db.prepare(`INSERT INTO hr_profile_events (event_uid, school_uid, actor_account_uid, kind, data_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
    const insertMap = db.prepare('INSERT INTO migration_hr_id_map (source_system, source_table, source_id, target_uid) VALUES (?, ?, ?, ?)')
    let recordCount = 0
    let versionCount = 0
    let eventCount = 0
    for (const plan of records) {
      if (plan.existing || !plan.data || !plan.personUid || !plan.schoolUid) continue
      const { [identityKey]: _removed, ...values } = plan.data.values
      insertRecord.run(plan.recordUid, plan.personUid, plan.schoolUid, plan.data.kind, plan.input.revision, plan.data.status,
        plan.data.datePrecision, plan.data.validFrom, plan.data.validTo, JSON.stringify(values), JSON.stringify(plan.data.attachments),
        plan.data.basis, plan.data.source === null ? null : JSON.stringify(plan.data.source))
      for (const version of plan.versions) {
        insertVersion.run(version.eventUid, plan.recordUid, version.revision, version.before ? JSON.stringify(canonical(version.before)) : null,
          JSON.stringify(canonical(version.after)), version.actorAccountUid, version.actorName, version.requestUid, version.recordedAt,
          version.payloadHash, version.legacyPayloadHash)
        versionCount += 1
      }
      const { source } = plan.input
      insertMap.run(source.system, source.table, source.id, plan.recordUid)
      recordCount += 1
    }
    for (const plan of events) {
      if (plan.existing || !plan.schoolUid) continue
      const eventUid = randomUUID()
      insertEvent.run(eventUid, plan.schoolUid, plan.actorAccountUid, plan.input.kind, JSON.stringify(plan.input.data), plan.input.createdAt)
      const { source } = plan.input
      insertMap.run(source.system, source.table, source.id, eventUid)
      eventCount += 1
    }
    return {
      records: recordCount, versions: versionCount, events: eventCount,
      alreadyPresent: records.filter(plan => plan.existing).length + events.filter(plan => plan.existing).length,
    }
  }).immediate()
}
