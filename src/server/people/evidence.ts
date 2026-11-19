import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'

export type EvidenceStatus = 'pending' | 'approved' | 'rejected' | 'voided'
export interface EvidenceInput {
  docNumber: string
  title?: string | null
  issuedBy?: string | null
  issuedDate?: string | null
  basis?: string | null
}
export interface EvidenceRow {
  evidenceUid: string; schoolUid: string; docNumber: string; title: string | null; issuedBy: string | null; issuedDate: string | null; status: EvidenceStatus; revision: number; createdAt: string; updatedAt: string
}
const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0

export function createEvidence(db: PlatformDatabase, now: () => number) {
  const hasTable = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'hr_evidence'").get())
  const read = db.prepare<[string, string], { evidence_uid: string; school_uid: string; doc_number: string; title: string | null; issued_by: string | null; issued_date: string | null; status: EvidenceStatus; revision: number; created_at: string; updated_at: string }>(
    'SELECT evidence_uid, school_uid, doc_number, title, issued_by, issued_date, status, revision, created_at, updated_at FROM hr_evidence WHERE school_uid = ? AND doc_number = ?')
  const all = db.prepare<[string], { evidence_uid: string; school_uid: string; doc_number: string; title: string | null; issued_by: string | null; issued_date: string | null; status: EvidenceStatus; revision: number; created_at: string; updated_at: string }>(
    'SELECT evidence_uid, school_uid, doc_number, title, issued_by, issued_date, status, revision, created_at, updated_at FROM hr_evidence WHERE school_uid = ? ORDER BY doc_number')
  const map = (row: NonNullable<ReturnType<typeof read.get>>) => ({ evidenceUid: row.evidence_uid, schoolUid: row.school_uid, docNumber: row.doc_number, title: row.title, issuedBy: row.issued_by, issuedDate: row.issued_date, status: row.status, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at })

  function create(schoolUid: string, actor: { accountUid: string | null; name: string }, input: EvidenceInput) {
    const docNumber = input.docNumber.trim()
    if (!docNumber || docNumber.length > 100) throw new Error('依据编号不能为空或超过 100 字')
    if (['title', 'issuedBy', 'issuedDate', 'basis'].some(key => input[key as keyof EvidenceInput] != null && String(input[key as keyof EvidenceInput]).length > 500)) throw new Error('说明过长')
    const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
    for (const val of [docNumber, input.title, input.issuedBy, input.issuedDate, input.basis]) {
      if (typeof val === 'string' && suspectedIdentity.test(val)) throw new Error('依据登记信息中不能包含疑似身份证号码')
    }
    const stamp = localText(now())
    const uid = 'ev_' + randomUUID()
    const after = { docNumber, title: input.title?.trim() || null, issuedBy: input.issuedBy?.trim() || null, issuedDate: input.issuedDate?.trim() || null, status: 'pending' as EvidenceStatus, revision: 1, basis: input.basis?.trim() || null }
    db.transaction(() => {
      try {
        db.prepare('INSERT INTO hr_evidence (evidence_uid, school_uid, doc_number, title, issued_by, issued_date, status, basis, revision, created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
          .run(uid, schoolUid, docNumber, after.title, after.issuedBy, after.issuedDate, after.status, after.basis, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, stamp)
      } catch (error) {
        if (String((error as { code?: string }).code).startsWith('SQLITE_CONSTRAINT')) throw new Error('这个依据编号已存在')
        throw error
      }
      db.prepare('INSERT INTO hr_evidence_events (event_uid, evidence_uid, revision, before_json, after_json, actor_account_uid, actor_name, recorded_at) VALUES (?, ?, 1, NULL, ?, ?, ?, ?)').run('ev_e' + randomUUID(), uid, JSON.stringify(after), actor.accountUid, actor.name, stamp)
    })()
    const saved = read.get(schoolUid, docNumber)
    if (!saved) throw new Error('依据编号保存失败')
    return map(saved)
  }

  function setStatus(schoolUid: string, docNumber: string, status: EvidenceStatus, actor: { accountUid: string | null; name: string }) {
    if (!['pending', 'approved', 'rejected', 'voided'].includes(status)) throw new Error('审批状态无效')
    const row = read.get(schoolUid, docNumber)
    if (!row) throw new Error('依据编号不存在')
    const revision = row.revision + 1
    const before = { docNumber: row.doc_number, status: row.status, revision: row.revision }
    const after = { ...before, status, revision }
    db.transaction(() => {
      db.prepare('UPDATE hr_evidence SET status = ?, revision = ?, updated_by_account_uid = ?, updated_by_name = ?, updated_at = ? WHERE evidence_uid = ?').run(status, revision, actor.accountUid, actor.name, localText(now()), row.evidence_uid)
      db.prepare('INSERT INTO hr_evidence_events (event_uid, evidence_uid, revision, before_json, after_json, actor_account_uid, actor_name, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('ev_e' + randomUUID(), row.evidence_uid, revision, JSON.stringify(before), JSON.stringify(after), actor.accountUid, actor.name, localText(now()))
    })()
    const saved = read.get(schoolUid, docNumber)
    return saved ? map(saved) : null
  }

  function approvedFor(schoolUid: string, docNumber: string) {
    if (!hasTable()) throw new Error('依据编号登记表未初始化')
    const row = read.get(schoolUid, docNumber)
    return row && row.status === 'approved' ? map(row) : null
  }

  return { create, setStatus, approvedFor, list: (schoolUid: string) => all.all(schoolUid).map(map) }
}
