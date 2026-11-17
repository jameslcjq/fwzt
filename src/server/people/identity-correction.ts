import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { assertKeyId } from './key-state.js'
import { encryptIdentityNumber } from './identity-cipher.js'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import { canonical, hashRecord } from './profile-rules.js'

export class IdentityCorrectionConflictError extends Error {}
export interface IdentityCorrectionInput {
  personUid: string
  name: string
  identity: string
  reason: string
  requestUid?: string | null
}
export interface IdentityCorrectionResult {
  personUid: string
  name: string
  revision: number
  recordUid: string | null
  checksumValid: boolean
  notes: string[]
}

const notEmpty = (value: unknown) => typeof value === 'string' && value.trim().length > 0
const nonemptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

export function correctIdentity(db: PlatformDatabase, keys: PersonKeys, schoolUid: string, actor: { accountUid: string | null; name: string }, input: IdentityCorrectionInput, now: number) {
  if (!keys) throw new Error('未配置证件号校验密钥')
  if (!nonemptyText(input.personUid) || !nonemptyText(input.name) || !nonemptyText(input.reason)) throw new Error('姓名、证件号和更正原因都不能为空')
  const normalized = normalizeIdentityNumber(input.identity)
  if (!normalized.ok) throw new Error('证件号须为 18 位，末位为数字或大写 X')
  assertKeyId(db, keys.keyId)
  const checksumValid = hasValidIdentityChecksum(normalized.value)
  const digest = identityNumberDigest(normalized.value, keys.digestKey)
  const cipher = encryptIdentityNumber(normalized.value, keys.encryptionKey, keys.keyId)

  return db.transaction(() => {
    const person = db.prepare<[string, string], { person_uid: string; name: string; revision: number; identity_digest: string }>(`
      SELECT p.person_uid, p.name, p.revision, p.identity_digest FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      WHERE p.person_uid = ?`).get(schoolUid, input.personUid)
    if (!person) throw new Error('本校人员不存在')
    const clash = db.prepare<[string, string], { person_uid: string }>(
      'SELECT person_uid FROM people_persons WHERE identity_digest = ? AND person_uid <> ?').get(digest, input.personUid)
    if (clash) throw new IdentityCorrectionConflictError('新证件号已属于另一名人员')

    const basicRow = db.prepare<[string, string], { record_uid: string; revision: number; values_json: string; status: string; date_precision: string; valid_from: string | null; valid_to: string | null; attachments_json: string; basis: string; source_json: string | null }>(
      "SELECT record_uid, revision, values_json, status, date_precision, valid_from, valid_to, attachments_json, basis, source_json FROM hr_records WHERE school_uid = ? AND person_uid = ? AND kind = 'basic' ORDER BY revision DESC LIMIT 1").get(schoolUid, input.personUid)
    const oldValues = basicRow ? JSON.parse(basicRow.values_json) as Record<string, unknown> : {}
    const oldName = String(oldValues.姓名 ?? person.name)
    const oldIdentity = oldValues.身份证号码
    const nameChanged = oldName !== input.name.trim()
    const identityChanged = oldIdentity !== normalized.value
    if (!nameChanged && !identityChanged) return { personUid: input.personUid, name: input.name.trim(), revision: person.revision, recordUid: basicRow?.record_uid ?? null, checksumValid, notes: [] }

    const nextRevision = person.revision + 1
    const detail = JSON.stringify({ school_uid: schoolUid, changed: nameChanged ? 'name' : 'identity', reason: input.reason.trim(), request_uid: input.requestUid ?? null })
    db.prepare('UPDATE people_persons SET name = ?, identity_digest = ?, identity_cipher = ?, revision = ? WHERE person_uid = ?')
      .run(input.name.trim(), digest, cipher, nextRevision, input.personUid)
    db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
      .run(input.personUid, identityChanged ? 'correct_identity' : 'correct_name', actor.name, now, detail)

    let recordUid: string | null = null
    if (basicRow) {
      recordUid = basicRow.record_uid
      const newValues = { ...oldValues, 姓名: input.name.trim(), 身份证号码: normalized.value }
      const after = {
        values: newValues,
        attachments: JSON.parse(basicRow.attachments_json),
        status: basicRow.status,
        datePrecision: basicRow.date_precision,
        validFrom: basicRow.valid_from,
        validTo: basicRow.valid_to,
        basis: input.reason.trim(),
        source: basicRow.source_json === null ? null : JSON.parse(basicRow.source_json),
        recordUid,
        personUid: input.personUid,
        revision: basicRow.revision + 1,
      }
      const before = {
        values: oldValues,
        attachments: JSON.parse(basicRow.attachments_json),
        status: basicRow.status,
        datePrecision: basicRow.date_precision,
        validFrom: basicRow.valid_from,
        validTo: basicRow.valid_to,
        basis: basicRow.basis,
        source: basicRow.source_json === null ? null : JSON.parse(basicRow.source_json),
        recordUid,
        personUid: input.personUid,
        revision: basicRow.revision,
      }
      db.prepare('UPDATE hr_records SET revision = ?, values_json = ?, basis = ? WHERE record_uid = ?')
        .run(basicRow.revision + 1, JSON.stringify(newValues), input.reason.trim(), recordUid)
      db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), recordUid, basicRow.revision + 1, JSON.stringify(canonical(before)), JSON.stringify(canonical(after)), actor.accountUid, actor.name, input.requestUid ?? null, new Date(now).toISOString(), hashRecord(after))
    }

    return { personUid: input.personUid, name: input.name.trim(), revision: nextRevision, recordUid, checksumValid, notes: checksumValid ? [] : ['check digit note'] }
  }).immediate()
}

export const isIdentityCorrectionInput = (value: unknown): value is IdentityCorrectionInput => !!value && typeof value === 'object' && !Array.isArray(value) && nonemptyText((value as Partial<IdentityCorrectionInput>).personUid) && nonemptyText((value as Partial<IdentityCorrectionInput>).name) && nonemptyText((value as Partial<IdentityCorrectionInput>).identity) && nonemptyText((value as Partial<IdentityCorrectionInput>).reason)
