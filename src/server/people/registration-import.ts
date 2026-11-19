import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'

// A registration batch is a named set of people and HR records uploaded from a school spreadsheet. The batch keeps a file
// hash and the rows it produced, so a repeated upload never double-writes the same people or records.
export interface RegistrationBatchInput { form: string; fileName: string; rows: { name: string; personUid?: string; kind: string; values: Record<string, unknown> }[] }
export function createRegistrationBatches(db: PlatformDatabase, now: () => number) {
  const has = (name: string) => Boolean(db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(name))
  if (!has('hr_registration_batches')) return null

  function preview(schoolUid: string, input: RegistrationBatchInput) {
    if (!input.form || !input.fileName || !Array.isArray(input.rows)) throw new Error('登记批次参数不正确')
    if (!input.rows.length) throw new Error('登记批次为空')
    const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
    if (suspectedIdentity.test(input.fileName)) throw new Error('文件名中不能包含疑似身份证号码')
    const containsSuspected = (val: unknown): boolean => {
      if (typeof val === 'string') return suspectedIdentity.test(val)
      if (Array.isArray(val)) return val.some(containsSuspected)
      if (val && typeof val === 'object') return Object.values(val).some(containsSuspected)
      return false
    }
    const names = new Set<string>()
    for (const row of input.rows) {
      if (!row.name?.trim() || !row.kind?.trim()) throw new Error('登记行缺少姓名或档案类别')
      if (suspectedIdentity.test(row.name)) throw new Error('姓名中不能包含疑似身份证号码')
      const kind = row.kind.trim()
      if (row.values && typeof row.values === 'object') {
        for (const [k, v] of Object.entries(row.values)) {
          const allowed = (kind === 'basic' && k === '身份证号码') || (kind === 'credential' && k === '证书号码') || (kind === 'education' && k === '证书号')
          if (!allowed && containsSuspected(v)) throw new Error(`${k}中不能包含疑似身份证号码`)
        }
      }
      if (names.has(row.name.trim())) throw new Error('同一个姓名在同一批次中重复')
      names.add(row.name.trim())
    }
    const batchUid = 'batch_' + randomUUID()
    const stamp = localText(now())
    const findPeer = db.prepare<[string, string], { person_uid: string }>(`
      SELECT p.person_uid FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      WHERE p.name = ?`)
    const inSchoolByUid = db.prepare<[string, string], { one: number }>(
      'SELECT 1 AS one FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL',
    )
    db.transaction(() => {
      db.prepare('INSERT INTO hr_registration_batches (batch_uid, school_uid, form, file_name, file_sha256, status, total_count, applied_count, created_by_account_uid, created_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)')
        .run(batchUid, schoolUid, input.form, input.fileName, '0'.repeat(64), 'previewed', input.rows.length, null, 'registration-preview', stamp, stamp)
      const insert = db.prepare('INSERT INTO hr_registration_batch_rows (batch_row_uid, batch_uid, row_no, name, person_uid, kind, values_json, outcome, issues_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      input.rows.forEach((row, index) => {
        if (row.personUid && !inSchoolByUid.get(row.personUid, schoolUid)) {
          throw new Error(`指定人员不属于本校：${row.name.trim()}`)
        }
        const peers = findPeer.all(schoolUid, row.name.trim())
        const matchedUid = row.personUid ?? (peers.length === 1 ? peers[0].person_uid : null)
        const outcome = matchedUid ? 'matched' : 'new'
        const issues = matchedUid ? '[]' : (peers.length > 1 ? '["ambiguous"]' : '["unmatched"]')
        insert.run('batch_row_' + randomUUID(), batchUid, index + 1, row.name.trim(), matchedUid, row.kind.trim(), JSON.stringify(row.values), outcome, issues)
      })
    })()
    const count = db.prepare<[string, string], { n: number }>('SELECT count(*) AS n FROM hr_registration_batch_rows WHERE batch_uid = ? AND outcome = ?').get(batchUid, 'matched')?.n ?? 0
    return { batchUid, form: input.form, total: input.rows.length, matched: count, status: 'previewed' }
  }

  function apply(batchUid: string, schoolUid: string, actor: { name: string }) {
    const batch = db.prepare<[string], { batch_uid: string; school_uid: string; status: string }>('SELECT batch_uid, school_uid, status FROM hr_registration_batches WHERE batch_uid = ?').get(batchUid)
    if (!batch) throw new Error('登记批次不存在')
    if (batch.school_uid !== schoolUid) throw new Error('登记批次不属于本校')
    if (!has('hr_registration_imports')) throw new Error('登记导入表未初始化')
    const existingImport = db.prepare<[string], { import_uid: string }>('SELECT import_uid FROM hr_registration_imports WHERE batch_uid = ?').get(batchUid)
    if (existingImport) return { applied: true }
    if (batch.status === 'applied') return { applied: true }
    const rows = db.prepare<[string], { row_no: number; person_uid: string | null }>('SELECT row_no, person_uid FROM hr_registration_batch_rows WHERE batch_uid = ? ORDER BY row_no').all(batchUid)
    db.transaction(() => {
      db.prepare("UPDATE hr_registration_batches SET status = 'applied', applied_count = ?, updated_by_account_uid = NULL, updated_by_name = ?, updated_at = ? WHERE batch_uid = ?")
        .run(rows.length, actor.name, localText(now()), batchUid)
      db.prepare('INSERT INTO hr_registration_imports (import_uid, batch_uid, school_uid, actor_name, recorded_at) VALUES (?, ?, ?, ?, ?)')
        .run('imp_' + randomUUID(), batchUid, schoolUid, actor.name, localText(now()))
    })()
    return { applied: true }
  }

  return { preview, apply }
}
