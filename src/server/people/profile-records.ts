import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { normalizeIdentityNumber, identityNumberDigest } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import { canonical, hashRecord, validateRecord, type ProfileRecordData } from './profile-rules.js'
import { createCustomFields } from './custom-fields.js'
import { createEvidence } from './evidence.js'
import { createAcademicTerms } from './academic-terms.js'

// Read and write of profile records with the legacy rules ported from travel-web/hr-profile-service.cjs write():
// optimistic revisions, one basic record per person, identity and name changes only through a separate correction flow,
// registration tied to a live credential, duplicate education or credential refused, and overlap rules for appointments,
// employment and registration. Every change adds an immutable version row (before, after, actor, request id, hash).
//
// Not enabled yet because the data they depend on is not migrated (0 rows online, see the decision list D-06):
// attachments, appointment evidence numbers and teaching arrangements (academic terms). They are refused with a clear message.
export class ProfileConflictError extends Error {}

export interface ProfileRecord extends ProfileRecordData {
  recordUid: string
  personUid: string
  schoolUid: string
  revision: number
}

export interface RecordInput {
  kind: unknown
  personUid: string
  recordUid?: string
  baseRevision: number
  values: unknown
  status: unknown
  datePrecision?: unknown
  validFrom?: unknown
  validTo?: unknown
  basis: unknown
  attachments?: unknown
  source?: unknown
}

export interface Actor { accountUid: string | null; name: string }

interface Row {
  record_uid: string; person_uid: string; school_uid: string; kind: ProfileRecord['kind']; revision: number; status: ProfileRecord['status']
  date_precision: ProfileRecord['datePrecision']; valid_from: string | null; valid_to: string | null; values_json: string
  attachments_json: string; basis: string; source_json: string | null
}

const decode = (row: Row): ProfileRecord => ({
  recordUid: row.record_uid, personUid: row.person_uid, schoolUid: row.school_uid, kind: row.kind, revision: row.revision, status: row.status,
  datePrecision: row.date_precision, validFrom: row.valid_from, validTo: row.valid_to, values: JSON.parse(row.values_json),
  attachments: JSON.parse(row.attachments_json), basis: row.basis, source: row.source_json === null ? null : JSON.parse(row.source_json),
})

const overlaps = (a: ProfileRecordData, b: ProfileRecordData) =>
  a.datePrecision === 'day' && b.datePrecision === 'day' && (!a.validTo || (b.validFrom as string) < a.validTo) && (!b.validTo || (a.validFrom as string) < b.validTo)

export function createProfileRecords(db: PlatformDatabase, options: { keys?: PersonKeys } = {}) {
  // The region's own fields (migration 028) are accepted alongside the built-in ones.
  const customFields = createCustomFields(db, () => Date.now())
  const person = db.prepare<[string, string], { person_uid: string; name: string; identity_digest: string }>(`
    SELECT p.person_uid, p.name, p.identity_digest FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL WHERE p.person_uid = ?`)
  const byPerson = db.prepare<[string, string], Row>('SELECT * FROM hr_records WHERE school_uid = ? AND person_uid = ? ORDER BY kind, valid_from, record_uid')
  const byUid = db.prepare<[string], Row>('SELECT * FROM hr_records WHERE record_uid = ?')

  const list = (schoolUid: string, personUid: string): ProfileRecord[] | null =>
    person.get(schoolUid, personUid) ? byPerson.all(schoolUid, personUid).map(decode) : null

  function versions(schoolUid: string, recordUid: string) {
    const row = byUid.get(recordUid)
    if (!row || row.school_uid !== schoolUid) return null
    return db.prepare<[string], { revision: number; before_json: string | null; after_json: string; actor_name: string; request_uid: string | null; recorded_at: string; payload_hash: string }>(
      'SELECT revision, before_json, after_json, actor_name, request_uid, recorded_at, payload_hash FROM hr_record_versions WHERE record_uid = ? ORDER BY revision').all(recordUid)
      .map(version => ({ revision: version.revision, before: version.before_json === null ? null : JSON.parse(version.before_json) as Record<string, unknown>,
        after: JSON.parse(version.after_json) as Record<string, unknown>, actorName: version.actor_name, requestUid: version.request_uid,
        recordedAt: version.recorded_at, payloadHash: version.payload_hash }))
  }

  function write(schoolUid: string, actor: Actor, input: RecordInput, requestUid: string | null, now: number): ProfileRecord {
    const data = validateRecord({ kind: input.kind, values: input.values, attachments: input.attachments, status: input.status, datePrecision: input.datePrecision,
      validFrom: input.validFrom, validTo: input.validTo, basis: input.basis, source: input.source }, customFields.rulesFor(String(input.kind)))
    if (data.attachments.length) throw new Error('附件功能尚未启用，暂不能关联证明附件')
    if (data.kind === 'teaching') {
      const terms = createAcademicTerms(db, () => Date.now())
      const term = terms.usable(schoolUid, String(data.values['学期编号']))
      if (!term) throw new Error('任教安排必须选择本校已启用的教务学期')
    }
    if (data.kind === 'appointment' && data.values.依据编号) {
      const approved = createEvidence(db, () => Date.now()).approvedFor(schoolUid, String(data.values.依据编号))
      if (!approved) throw new Error('依据编号须先在“依据编号登记”中登记并审批')
    }

    return db.transaction((): ProfileRecord => {
      const holder = person.get(schoolUid, input.personUid)
      if (!holder) throw new Error('本校人员不存在')
      const recordUid = input.recordUid || randomUUID()
      const oldRow = byUid.get(recordUid)
      if (oldRow && oldRow.school_uid !== schoolUid) throw new Error('资料不属于本校')
      const old = oldRow ? decode(oldRow) : null
      if (requestUid && old) {
        const replay = db.prepare<[string, string], { revision: number }>('SELECT revision FROM hr_record_versions WHERE record_uid = ? AND request_uid = ?').get(recordUid, requestUid)
        if (replay) return old
      }
      if ((old?.revision ?? 0) !== input.baseRevision || (old && old.personUid !== input.personUid)) throw new ProfileConflictError('资料版本已变化，请重新核对')
      if (old && old.kind !== data.kind) throw new Error('不能改变资料类别')

      const records = byPerson.all(schoolUid, input.personUid).map(decode)
      const siblings = records.filter(record => record.recordUid !== recordUid && record.kind === data.kind && record.status !== 'voided')
      if (data.kind === 'basic') {
        if (data.status === 'voided') throw new Error('基本身份档案不能作废，请通过任职状态记录变动')
        if (data.values.姓名 !== holder.name) throw new Error('姓名证件变更须使用身份更正流程')
        if (old) {
          if (data.values.身份证号码 !== old.values.身份证号码) throw new Error('姓名证件变更须使用身份更正流程')
        } else {
          if (!options.keys) throw new Error('未配置证件号校验密钥，暂不能新建基本资料')
          const normalized = normalizeIdentityNumber(data.values.身份证号码)
          if (!normalized.ok || identityNumberDigest(normalized.value, options.keys.digestKey) !== holder.identity_digest) throw new Error('姓名证件变更须使用身份更正流程')
        }
        if (records.some(record => record.kind === 'basic' && record.recordUid !== recordUid)) throw new Error('基本资料只能维护一份')
      }
      if (data.kind === 'credential' && data.status === 'voided' &&
          records.some(record => record.kind === 'registration' && record.status !== 'voided' && record.values.资格记录号 === recordUid)) {
        throw new Error('请先作废该证书的注册记录并保留原因')
      }
      if (data.kind === 'registration' && !records.some(record => record.recordUid === data.values.资格记录号 && record.kind === 'credential' && record.status !== 'voided')) {
        throw new Error('须关联本人未作废资格证')
      }
      if (data.status !== 'voided' && (data.kind === 'education' || data.kind === 'credential')) {
        const keys = data.kind === 'credential' ? ['证书号码'] : ['毕业日期', '学历', '毕业院校', '专业', '学习形式']
        if (siblings.some(record => keys.every(key => record.values[key] === data.values[key]))) throw new Error('相同经历或证书已存在，请选择原记录更新')
      }
      if (data.kind === 'appointment' && data.status === 'confirmed' &&
          siblings.some(record => record.status === 'confirmed' && overlaps(record, data) && record.values.职务类别 === data.values.职务类别 &&
            record.values.是否兼任 !== '是' && data.values.是否兼任 !== '是')) throw new Error('同类非兼任聘任期间重叠')
      if (data.status === 'confirmed' && (data.kind === 'employment' || data.kind === 'registration') &&
          siblings.some(record => record.status === 'confirmed' && overlaps(record, data) && (data.kind !== 'registration' || record.values.资格记录号 === data.values.资格记录号))) {
        throw new Error('同类状态或注册有效期间重叠')
      }

      const revision = (old?.revision ?? 0) + 1
      const after = { ...data, recordUid, personUid: input.personUid, revision }
      db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis, source_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (record_uid) DO UPDATE SET revision = excluded.revision, status = excluded.status, date_precision = excluded.date_precision, valid_from = excluded.valid_from,
          valid_to = excluded.valid_to, values_json = excluded.values_json, attachments_json = excluded.attachments_json, basis = excluded.basis, source_json = excluded.source_json`)
        .run(recordUid, input.personUid, schoolUid, data.kind, revision, data.status, data.datePrecision, data.validFrom, data.validTo, JSON.stringify(data.values),
          JSON.stringify(data.attachments), data.basis, data.source === null || data.source === undefined ? null : JSON.stringify(data.source))
      const before = old ? { personUid: old.personUid, recordUid: old.recordUid, revision: old.revision, kind: old.kind, attachments: old.attachments, values: old.values,
        validFrom: old.validFrom, validTo: old.validTo, datePrecision: old.datePrecision, status: old.status, basis: old.basis, source: old.source } : null
      db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(randomUUID(), recordUid, revision, before ? JSON.stringify(canonical(before)) : null, JSON.stringify(canonical(after)), actor.accountUid, actor.name, requestUid,
          new Date(now).toISOString(), hashRecord(after))
      return decode(byUid.get(recordUid) as Row)
    }).immediate()
  }

  return { list, versions, write }
}
