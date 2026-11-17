import { randomUUID } from 'node:crypto'
import { randomBytes } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { canonical, hashRecord } from './profile-rules.js'

export function createVerification(db: PlatformDatabase, now: () => number) {
  const has = (name: string) => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name))
  const read = has('verify_events') ? db.prepare<[string], { record_uid: string; person_uid: string; revision: number; from_status: string; to_status: string; actor_account_uid: string | null; actor_name: string; recorded_at: string }>(
    'SELECT record_uid, person_uid, revision, from_status, to_status, actor_account_uid, actor_name, recorded_at FROM verify_events WHERE record_uid = ? ORDER BY revision') : null

  function summary(schoolUid: string) {
    const total = db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM hr_records WHERE school_uid = ? AND status <> 'voided'").get(schoolUid)?.n ?? 0
    const verified = db.prepare<[string], { n: number }>("SELECT count(*) AS n FROM hr_records WHERE school_uid = ? AND status <> 'voided' AND values_json LIKE '%\"核实状态\":\"已核实\"%'").get(schoolUid)?.n ?? 0
    return { total, verified, pending: total - verified }
  }

  function events(recordUid: string) {
    return read?.all(recordUid).map(row => ({ revision: row.revision, fromStatus: row.from_status, toStatus: row.to_status, actorName: row.actor_name, recordedAt: row.recorded_at })) ?? []
  }

  function flip(schoolUid: string, actor: { name: string }, recordUid: string, toStatus: '已核实' | '待核实', basis: string) {
    if (!has('verify_events')) throw new Error('核对记录表未初始化')
    if (!basis.trim()) throw new Error('核对依据不能为空')
    return db.transaction(() => {
      const current = db.prepare<[string, string], { record_uid: string; person_uid: string; revision: number; values_json: string }>(
        'SELECT record_uid, person_uid, revision, values_json FROM hr_records WHERE record_uid = ? AND school_uid = ?').get(recordUid, schoolUid)
      if (!current) throw new Error('档案记录不存在')
      const values = JSON.parse(current.values_json) as Record<string, unknown>
      const from = String(values.核实状态 ?? '')
      if (from === toStatus) return { changed: false }
      const revision = current.revision
      const stamp = new Date(now()).toISOString()
      db.prepare('INSERT INTO verify_events (event_uid, record_uid, person_uid, revision, from_status, to_status, basis, actor_account_uid, actor_name, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('ve_' + randomUUID(), recordUid, current.person_uid, revision, from, toStatus, basis.trim(), null, actor.name, stamp)
      const after = { ...values, 核实状态: toStatus }
      db.prepare('UPDATE hr_records SET values_json = ?, revision = ? WHERE record_uid = ?').run(JSON.stringify(after), revision + 1, recordUid)
      db.prepare('INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_account_uid, actor_name, request_uid, recorded_at, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)')
        .run('ver_' + randomUUID(), recordUid, revision + 1, JSON.stringify(canonical({ values, revision })), JSON.stringify(canonical({ values: after, revision: revision + 1 })), null, actor.name, new Date(now()).toISOString(), hashRecord(after))
      return { changed: true }
    })()
  }

  return { summary, events, flip }
}
