import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { canonical, hashRecord } from './profile-rules.js'

interface RecordRow {
  record_uid: string
  person_uid: string
  kind: string
  revision: number
  status: string
  date_precision: string
  valid_from: string | null
  valid_to: string | null
  values_json: string
  attachments_json: string
  basis: string
  source_json: string | null
}

export function createVerification(db: PlatformDatabase, now: () => number) {
  const has = (name: string) => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name))
  const read = has('verify_events') ? db.prepare<[string], { record_uid: string; person_uid: string; revision: number; from_status: string; to_status: string; actor_account_uid: string | null; actor_name: string; recorded_at: string }>(
    'SELECT record_uid, person_uid, revision, from_status, to_status, actor_account_uid, actor_name, recorded_at FROM verify_events WHERE record_uid = ? ORDER BY revision') : null

  function summary(schoolUid: string) {
    const total = db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM hr_records WHERE school_uid = ? AND status <> 'voided'").get(schoolUid)?.n ?? 0
    const verified = db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM hr_records WHERE school_uid = ? AND status <> 'voided' AND values_json LIKE '%\"核实状态\":\"已核实\"%'").get(schoolUid)?.n ?? 0
    return { total, verified, pending: total - verified }
  }

  function events(schoolUid: string, recordUid: string) {
    const owned = db.prepare<[string, string], { one: number }>('SELECT 1 AS one FROM hr_records WHERE record_uid = ? AND school_uid = ?').get(recordUid, schoolUid)
    if (!owned) return null
    return read?.all(recordUid).map(row => ({ revision: row.revision, fromStatus: row.from_status, toStatus: row.to_status, actorName: row.actor_name, recordedAt: row.recorded_at })) ?? []
  }

  function flip(schoolUid: string, actor: { accountUid?: string | null; name: string }, recordUid: string, toStatus: '已核实' | '待核实', basis: string) {
    if (!has('verify_events')) throw new Error('核对记录表未初始化')
    const cleanBasis = basis.trim()
    if (!cleanBasis) throw new Error('核对依据不能为空')
    if (/(?:^|[^\d])\d{17}[\dXx](?!\d)/.test(cleanBasis)) throw new Error('核对依据中不能包含疑似身份证号码')
    return db.transaction(() => {
      const current = db.prepare<[string, string], RecordRow>(
        'SELECT record_uid, person_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis, source_json FROM hr_records WHERE record_uid = ? AND school_uid = ?',
      ).get(recordUid, schoolUid)
      if (!current) throw new Error('档案记录不存在')
      const values = JSON.parse(current.values_json) as Record<string, unknown>
      const from = String(values.核实状态 ?? '')
      if (from === toStatus) return { changed: false }
      const revision = current.revision
      const nextRevision = revision + 1
      const stamp = new Date(now()).toISOString()
      const actorUid = actor.accountUid ?? null
      db.prepare('INSERT INTO verify_events (event_uid, record_uid, person_uid, revision, from_status, to_status, basis, actor_account_uid, actor_name, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ve_' + randomUUID(), recordUid, current.person_uid, revision, from, toStatus, cleanBasis, actorUid, actor.name, stamp)
      const afterValues = { ...values, 核实状态: toStatus }
      const attachments = JSON.parse(current.attachments_json) as unknown[]
      const source = current.source_json ? JSON.parse(current.source_json) as Record<string, unknown> : null
      const beforeSnapshot = {
        personUid: current.person_uid,
        recordUid: current.record_uid,
        revision,
        kind: current.kind,
        attachments,
        values,
        validFrom: current.valid_from,
        validTo: current.valid_to,
        datePrecision: current.date_precision,
        status: current.status,
        basis: current.basis,
        source,
      }
      const afterSnapshot = {
        ...beforeSnapshot,
        revision: nextRevision,
        values: afterValues,
        basis: cleanBasis,
      }
      db.prepare('UPDATE hr_records SET values_json = ?, revision = ?, basis = ? WHERE record_uid = ?')
        .run(JSON.stringify(afterValues), nextRevision, cleanBasis, recordUid)
      db.prepare('INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run('ver_' + randomUUID(), recordUid, nextRevision, JSON.stringify(canonical(beforeSnapshot)), JSON.stringify(canonical(afterSnapshot)), actorUid, actor.name, stamp, hashRecord(afterSnapshot))
      return { changed: true }
    }).immediate()
  }

  return { summary, events, flip }
}
