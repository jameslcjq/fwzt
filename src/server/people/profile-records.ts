import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { decryptIdentityNumber, encryptIdentityNumber } from './identity-cipher.js'
import { normalizeIdentityNumber, identityNumberDigest } from './identity-number.js'
import { cstYear } from './payroll-settings.js'
import { assertKeyId } from './key-state.js'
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
  const personEverAffiliated = db.prepare<[string, string], { person_uid: string; name: string; identity_digest: string }>(`
    SELECT p.person_uid, p.name, p.identity_digest FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? WHERE p.person_uid = ? LIMIT 1`)
  const byPerson = db.prepare<[string, string], Row>('SELECT * FROM hr_records WHERE school_uid = ? AND person_uid = ? ORDER BY kind, valid_from, record_uid')
  const byUid = db.prepare<[string], Row>('SELECT * FROM hr_records WHERE record_uid = ?')

  function decodeWithAttachments(row: Row): ProfileRecord {
    const rec = decode(row)
    if (!rec.attachments.length && hasPlatformMigration(db, 26)) {
      const linked = db.prepare<[string, string], string>(
        "SELECT file_uid FROM file_links WHERE school_uid = ? AND owner_type = 'hr_record' AND owner_uid = ? ORDER BY created_at, file_uid",
      ).pluck().all(row.school_uid, row.record_uid)
      if (linked.length) rec.attachments = linked
    }
    return rec
  }

  const list = (schoolUid: string, personUid: string): ProfileRecord[] | null =>
    person.get(schoolUid, personUid) ? byPerson.all(schoolUid, personUid).map(decodeWithAttachments) : null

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
    // AGENTS.md §2 & doc/人事档案对照表与导入导出方案 §5: identity numbers are allowed only in basic.身份证号码
    // (and certificate numbers strictly on credential.证书号码 / education.证书号); suspected 18-digit identity numbers
    // anywhere else — including custom fields and source_json — are refused.
    const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
    const containsSuspectedIdentity = (val: unknown): boolean => {
      if (typeof val === 'string') return suspectedIdentity.test(val)
      if (Array.isArray(val)) return val.some(containsSuspectedIdentity)
      if (val && typeof val === 'object') return Object.values(val).some(containsSuspectedIdentity)
      return false
    }
    const isAllowedIdentityField = (key: string) =>
      (data.kind === 'basic' && key === '身份证号码')
      || (data.kind === 'credential' && key === '证书号码')
      || (data.kind === 'education' && key === '证书号')
    for (const [key, value] of Object.entries(data.values)) {
      if (!isAllowedIdentityField(key) && typeof value === 'string' && suspectedIdentity.test(value)) {
        throw new Error(key + '中不能包含疑似身份证号码')
      }
    }
    if (suspectedIdentity.test(data.basis)) throw new Error('依据/修改原因中不能包含疑似身份证号码')
    if (data.source !== null && data.source !== undefined && containsSuspectedIdentity(data.source)) {
      throw new Error('来源说明中不能包含疑似身份证号码')
    }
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
      const recordUid = input.recordUid || randomUUID()
      const oldRow = byUid.get(recordUid)
      if (oldRow && oldRow.school_uid !== schoolUid) throw new Error('资料不属于本校')
      // Allow voiding an existing record that already belongs to this school even after the teacher's active affiliation
      // ended (e.g. transferred out, and Smart Timetable or HR removes their current-term teaching assignment).
      const holder = person.get(schoolUid, input.personUid)
        ?? (data.status === 'voided' && oldRow && oldRow.person_uid === input.personUid
          ? personEverAffiliated.get(schoolUid, input.personUid)
          : undefined)
      if (!holder) throw new Error('本校人员不存在')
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
        // Preserve hidden legacy fields when omitted by everyday forms, and track 工作年限核定年份 for annual +1.
        if (old) {
          for (const keep of ['财政单位编码', '单位名称'] as const) {
            if (data.values[keep] === undefined && old.values[keep] !== undefined) data.values[keep] = old.values[keep]
          }
        }
        const nextYears = data.values.工作年限 == null ? '' : String(data.values.工作年限).trim()
        const prevYears = old?.values.工作年限 == null ? '' : String(old.values.工作年限).trim()
        if (nextYears) {
          if (nextYears !== prevYears && !data.values.工作年限核定年份) {
            data.values.工作年限核定年份 = String(cstYear(now))
          } else if (!data.values.工作年限核定年份 && old?.values.工作年限核定年份) {
            data.values.工作年限核定年份 = old.values.工作年限核定年份
          }
        } else {
          delete data.values.工作年限核定年份
        }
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
      // Decision 4: when adding or confirming a newer open-ended period record (employment, non-concurrent same-category
      // appointment, or same-credential registration), automatically close any older open-ended (validTo === null)
      // confirmed sibling while preserving its original basis. Historical closed backfills (validTo !== null) do not
      // truncate an ongoing record.
      if (data.status === 'confirmed' && data.datePrecision === 'day' && data.validFrom && data.validTo === null &&
          (data.kind === 'employment' || data.kind === 'appointment' || data.kind === 'registration')) {
        for (const sib of siblings) {
          if (sib.status !== 'confirmed' || sib.datePrecision !== 'day' || sib.validTo !== null || !sib.validFrom) continue
          if (sib.validFrom >= data.validFrom) continue
          if (data.kind === 'appointment' && (sib.values.职务类别 !== data.values.职务类别 || sib.values.是否兼任 === '是' || data.values.是否兼任 === '是')) continue
          if (data.kind === 'registration' && sib.values.资格记录号 !== data.values.资格记录号) continue
          const nextRev = sib.revision + 1
          const truncNote = `后续记录衔接自动截断至 ${data.validFrom}`
          const truncBasis = sib.basis && !sib.basis.includes(truncNote) ? `${sib.basis}（${truncNote}）` : (sib.basis || truncNote)
          const sibBefore = { personUid: sib.personUid, recordUid: sib.recordUid, revision: sib.revision, kind: sib.kind, attachments: sib.attachments, values: sib.values,
            validFrom: sib.validFrom, validTo: sib.validTo, datePrecision: sib.datePrecision, status: sib.status, basis: sib.basis, source: sib.source }
          const sibAfter = { ...sibBefore, revision: nextRev, validTo: data.validFrom, basis: truncBasis }
          db.prepare('UPDATE hr_records SET revision = ?, valid_to = ?, basis = ? WHERE record_uid = ?')
            .run(nextRev, data.validFrom, truncBasis, sib.recordUid)
          db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
            .run(randomUUID(), sib.recordUid, nextRev, JSON.stringify(canonical(sibBefore)), JSON.stringify(canonical(sibAfter)), actor.accountUid, actor.name, new Date(now).toISOString(), hashRecord(sibAfter))
          sib.validTo = data.validFrom
          sib.revision = nextRev
          sib.basis = truncBasis
        }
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

      // Decision 5: when a confirmed employment record sets 人员状态 to 调出, automatically release the person's active affiliation at this school.
      if (data.kind === 'employment' && data.status === 'confirmed' && data.values.人员状态 === '调出') {
        const closed = db.prepare(
          'UPDATE people_school_affiliations SET valid_until = CASE WHEN ? > valid_from THEN ? ELSE valid_from + 1 END WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL',
        ).run(now, now, input.personUid, schoolUid)
        if (closed.changes > 0) {
          db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
            .run(input.personUid, 'end_affiliation', actor.name, now, JSON.stringify({ school_uid: schoolUid, reason: data.basis }))
        }
      }
      return decodeWithAttachments(byUid.get(recordUid) as Row)
    }).immediate()
  }

  // Controlled correction of a person's name or identity number by HR or the school administrator, with a required reason,
  // logged in people_events and (when a basic record exists) as a new immutable version in hr_record_versions.
  function correctIdentity(
    schoolUid: string,
    actor: Actor,
    personUid: string,
    input: { name?: unknown; identity?: unknown; reason?: unknown },
    now: number,
  ) {
    if (!options.keys) throw new Error('未配置证件号校验密钥，暂不能更正姓名或证件号')
    const keys = options.keys
    assertKeyId(db, keys.keyId)
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason || reason.length > 500) throw new Error('请填写更正原因（500 字以内）')
    if (/(?:^|[^\d])\d{17}[\dXx](?!\d)/.test(reason)) throw new Error('更正原因中不能包含疑似身份证号码')

    return db.transaction(() => {
      const holder = db.prepare<[string, string], { person_uid: string; name: string; identity_digest: string; identity_cipher: string }>(`
        SELECT p.person_uid, p.name, p.identity_digest, p.identity_cipher FROM people_persons p
        JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL WHERE p.person_uid = ?`)
        .get(schoolUid, personUid)
      if (!holder) throw new Error('本校人员不存在')
      const nextName = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : holder.name
      if (nextName.length > 100) throw new Error('姓名过长')
      const currentIdentity = decryptIdentityNumber(holder.identity_cipher, keys.encryptionKey)
      let nextIdentity = currentIdentity
      let nextDigest = holder.identity_digest
      if (input.identity !== undefined && input.identity !== null && String(input.identity).trim() !== '') {
        const normalized = normalizeIdentityNumber(input.identity)
        if (!normalized.ok) throw new Error('身份证号码不符合 18 位规则')
        nextIdentity = normalized.value
        nextDigest = identityNumberDigest(nextIdentity, keys.digestKey)
      }
      if (nextName === holder.name && nextDigest === holder.identity_digest) throw new Error('姓名和身份证号码没有变化')
      if (nextDigest !== holder.identity_digest) {
        const taken = db.prepare<[string, string], { person_uid: string }>(
          'SELECT person_uid FROM people_persons WHERE identity_digest = ? AND person_uid <> ?',
        ).get(nextDigest, personUid)
        if (taken) throw new ProfileConflictError('该身份证号码已对应其他人员')
      }
      const oldDigest = holder.identity_digest
      const nextCipher = nextDigest === oldDigest ? holder.identity_cipher : encryptIdentityNumber(nextIdentity, keys.encryptionKey, keys.keyId)
      db.prepare('UPDATE people_persons SET name = ?, identity_digest = ?, identity_cipher = ? WHERE person_uid = ?')
        .run(nextName, nextDigest, nextCipher, personUid)
      db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
        .run(personUid, 'correct_identity', actor.name, now, JSON.stringify({
          school_uid: schoolUid, before_name: holder.name, after_name: nextName, identity_changed: nextDigest !== oldDigest, reason,
        }))

      const hasV49 = hasPlatformMigration(db, 49)
      if (hasPlatformMigration(db, 37)) {
        if (nextDigest !== oldDigest) {
          const payConflict = db.prepare<[string, string, string, string], { row_uid: string }>(`
            SELECT target.row_uid
            FROM fin_payroll_rows cur
            JOIN fin_payroll_rows target
              ON target.school_uid = cur.school_uid
             AND target.period = cur.period
             AND target.category_code = cur.category_code
             AND target.batch_code = cur.batch_code
             AND target.identity_hmac = ?
             AND target.row_uid <> cur.row_uid
            WHERE cur.person_uid = ? OR (cur.school_uid = ? AND cur.identity_hmac = ?)
            LIMIT 1
          `).get(nextDigest, personUid, schoolUid, oldDigest)
          if (payConflict) throw new ProfileConflictError('目标身份证号在同校同一月份工资台账中已有独立记录，请先核对工资台账')
        }
        if (hasV49) {
          db.prepare(`
            UPDATE fin_payroll_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?, identity_cipher = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, nextCipher, personUid, schoolUid, oldDigest)
        } else {
          db.prepare(`
            UPDATE fin_payroll_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, personUid, schoolUid, oldDigest)
        }
      }

      if (hasPlatformMigration(db, 43)) {
        if (nextDigest !== oldDigest) {
          const adjConflict = db.prepare<[string, string, string, string], { row_uid: string }>(`
            SELECT target.row_uid
            FROM fin_payroll_adjustment_rows cur
            JOIN fin_payroll_adjustment_rows target
              ON target.batch_uid = cur.batch_uid
             AND target.sheet_name = cur.sheet_name
             AND target.identity_hmac = ?
             AND target.row_uid <> cur.row_uid
            WHERE cur.person_uid = ? OR (cur.school_uid = ? AND cur.identity_hmac = ?)
            LIMIT 1
          `).get(nextDigest, personUid, schoolUid, oldDigest)
          if (adjConflict) throw new ProfileConflictError('目标身份证号在同校同一工资变动批次中已有独立记录，请先核对工资变动表')
        }
        if (hasV49) {
          db.prepare(`
            UPDATE fin_payroll_adjustment_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?, identity_cipher = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, nextCipher, personUid, schoolUid, oldDigest)
        } else {
          db.prepare(`
            UPDATE fin_payroll_adjustment_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, personUid, schoolUid, oldDigest)
        }
      }

      if (hasPlatformMigration(db, 48)) {
        if (hasV49) {
          db.prepare(`
            UPDATE hr_archive_page_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?, identity_cipher = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, nextCipher, personUid, schoolUid, oldDigest)
        } else {
          db.prepare(`
            UPDATE hr_archive_page_rows
            SET person_uid = ?, person_name = ?, identity_hmac = ?
            WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
          `).run(personUid, nextName, nextDigest, personUid, schoolUid, oldDigest)
        }
      }

      if (hasPlatformMigration(db, 50)) {
        if (nextDigest !== oldDigest) {
          const cardConflict = db.prepare<[string, string, string, string], { uid: string }>(`
            SELECT target.uid
            FROM fin_teacher_bank_cards cur
            JOIN fin_teacher_bank_cards target
              ON target.school_uid = cur.school_uid
             AND target.identity_hmac = ?
             AND target.uid <> cur.uid
            WHERE cur.person_uid = ? OR (cur.school_uid = ? AND cur.identity_hmac = ?)
            LIMIT 1
          `).get(nextDigest, personUid, schoolUid, oldDigest)
          if (cardConflict) throw new ProfileConflictError('目标身份证号在本校教职工工行卡库中已有独立记录，请先核对银行卡库')
        }
        db.prepare(`
          UPDATE fin_teacher_bank_cards
          SET person_uid = ?, teacher_name = ?, identity_hmac = ?, identity_cipher = ?
          WHERE person_uid = ? OR (school_uid = ? AND identity_hmac = ?)
        `).run(personUid, nextName, nextDigest, nextCipher, personUid, schoolUid, oldDigest)
      }

      const basicRow = db.prepare<[string, string], Row>("SELECT * FROM hr_records WHERE school_uid = ? AND person_uid = ? AND kind = 'basic'").get(schoolUid, personUid)
      if (basicRow) {
        const old = decode(basicRow)
        const revision = old.revision + 1
        const values = { ...old.values, 姓名: nextName, 身份证号码: nextIdentity }
        const basis = '更正姓名/证件号：' + reason
        const after = { personUid: old.personUid, recordUid: old.recordUid, revision, kind: old.kind, attachments: old.attachments, values,
          validFrom: old.validFrom, validTo: old.validTo, datePrecision: old.datePrecision, status: old.status, basis, source: old.source }
        const before = { personUid: old.personUid, recordUid: old.recordUid, revision: old.revision, kind: old.kind, attachments: old.attachments, values: old.values,
          validFrom: old.validFrom, validTo: old.validTo, datePrecision: old.datePrecision, status: old.status, basis: old.basis, source: old.source }
        db.prepare('UPDATE hr_records SET revision = ?, values_json = ?, basis = ? WHERE record_uid = ?')
          .run(revision, JSON.stringify(values), basis, old.recordUid)
        db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
          .run(randomUUID(), old.recordUid, revision, JSON.stringify(canonical(before)), JSON.stringify(canonical(after)), actor.accountUid, actor.name, new Date(now).toISOString(), hashRecord(after))
      }
      return { personUid, name: nextName, identity: nextIdentity }
    }).immediate()
  }

  // Explicitly transfers a person out of this school: updates their current employment record to 调出 and closes their school affiliation.
  function transferOut(
    schoolUid: string,
    actor: Actor,
    personUid: string,
    input: { reason?: unknown; date?: unknown },
    now: number,
  ) {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason || reason.length > 500) throw new Error('请填写调出原因或去向说明（500 字以内）')
    if (/(?:^|[^\d])\d{17}[\dXx](?!\d)/.test(reason)) throw new Error('调出说明中不能包含疑似身份证号码')
    const dateStr = typeof input.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.date.trim())
      ? input.date.trim()
      : new Date(now).toISOString().slice(0, 10)

    return db.transaction(() => {
      const holder = person.get(schoolUid, personUid)
      if (!holder) throw new Error('本校人员不存在或已调出')
      const schoolName = db.prepare<[string], string>('SELECT name FROM org_schools WHERE school_uid = ?').pluck().get(schoolUid) ?? '本校'
      const existingEmp = byPerson.all(schoolUid, personUid).map(decode)
        .filter(r => r.kind === 'employment' && r.status !== 'voided')
        .sort((a, b) => (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1) || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0) || String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? '')) || b.revision - a.revision)[0]

      // Preserve the historical 在职 employment record for earlier payroll snapshots: when an older confirmed record
      // predates dateStr, append a new 调出 record starting at dateStr so write() auto-truncates the old record's
      // valid_to to dateStr instead of mutating its historical status in place.
      const keepHistorical = Boolean(
        existingEmp
        && existingEmp.status === 'confirmed'
        && existingEmp.datePrecision === 'day'
        && existingEmp.validFrom
        && existingEmp.validFrom < dateStr,
      )
      write(
        schoolUid,
        actor,
        {
          kind: 'employment',
          personUid,
          ...(keepHistorical ? { baseRevision: 0 } : { recordUid: existingEmp?.recordUid, baseRevision: existingEmp?.revision ?? 0 }),
          values: {
            ...(existingEmp?.values ?? { 编制单位: schoolName, 实际工作单位: schoolName }),
            人员状态: '调出',
            是否在岗: '否',
            不在岗原因: reason,
          },
          status: 'confirmed',
          datePrecision: 'day',
          validFrom: dateStr,
          validTo: null,
          basis: '办理调出本校：' + reason,
        },
        null,
        now,
      )
      return { personUid, name: holder.name, transferredOutAt: dateStr }
    }).immediate()
  }

  // Removes a person from this school (e.g. mistyped/test entry or departed when the other school is not on the platform):
  // ends their active school affiliation (releasing their identity number) and voids their non-voided records at this
  // school while keeping immutable version and event history intact.
  function removePerson(
    schoolUid: string,
    actor: Actor,
    personUid: string,
    input: { reason?: unknown },
    now: number,
  ) {
    const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
    if (!reason || reason.length > 500) throw new Error('请填写删除原因（500 字以内）')
    if (/(?:^|[^\d])\d{17}[\dXx](?!\d)/.test(reason)) throw new Error('删除原因中不能包含疑似身份证号码')

    return db.transaction(() => {
      const holder = person.get(schoolUid, personUid)
      if (!holder) throw new Error('本校人员不存在或已移出')
      const liveRecords = byPerson.all(schoolUid, personUid).map(decode).filter(r => r.status !== 'voided')
      const stamp = new Date(now).toISOString()
      for (const old of liveRecords) {
        const revision = old.revision + 1
        const before = {
          personUid: old.personUid, recordUid: old.recordUid, revision: old.revision, kind: old.kind,
          attachments: old.attachments, values: old.values, validFrom: old.validFrom, validTo: old.validTo,
          datePrecision: old.datePrecision, status: old.status, basis: old.basis, source: old.source,
        }
        const after = { ...before, revision, status: 'voided' as const, basis: '删除人员：' + reason }
        db.prepare('UPDATE hr_records SET revision = ?, status = ?, basis = ? WHERE record_uid = ? AND school_uid = ?')
          .run(revision, 'voided', after.basis, old.recordUid, schoolUid)
        db.prepare(`INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
          .run(randomUUID(), old.recordUid, revision, JSON.stringify(canonical(before)), JSON.stringify(canonical(after)), actor.accountUid, actor.name, stamp, hashRecord(after))
      }
      db.prepare(
        'UPDATE people_school_affiliations SET valid_until = CASE WHEN ? > valid_from THEN ? ELSE valid_from + 1 END WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL',
      ).run(now, now, personUid, schoolUid)
      db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
        .run(personUid, 'end_affiliation', actor.name, now, JSON.stringify({ school_uid: schoolUid, action: 'remove_person', reason }))
      return { personUid, name: holder.name, voidedRecords: liveRecords.length }
    }).immediate()
  }

  return { list, versions, write, correctIdentity, transferOut, removePerson }
}
