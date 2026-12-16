import { randomBytes, randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { type TravelSettings, validateApplication } from './rules.js'

// Travel registration storage. Numbers: an application number CLyyyymmdd0001 (per day) and a numeric `seq` that the payroll
// desktop uses to refer to an application. Deleting is soft. Local time strings match the legacy "YYYY-MM-DD HH:MM:SS".
const pad = (value: number) => String(value).padStart(2, '0')
const chinaOffsetMs = 8 * 60 * 60 * 1000
export const localText = (time: number) => {
  const d = new Date(time + chinaOffsetMs)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

const settingKeys = ['approvalTitle', 'reimbursementTitle', 'defaultTransport', 'defaultAllowanceStandard', 'approverName', 'handlerName', 'reimbursementSubject', 'noteText', 'printLayout', 'printEnabledForms'] as const

interface AppRow {
  uid: string; seq: number | null; application_no: string; school_uid: string | null; unit_name: string; applicant_name: string; department: string | null
  transport: string | null; status: string; source_channel: string; traveler_count: number; total_days: number; total_amount: number; remark: string | null
  rejection_reason: string | null; batch_no: string | null; approval_print_count: number; approval_printed_at: string | null; reimbursement_print_count: number
  reimbursement_printed_at: string | null; created_by_account_uid: string | null; created_at: string; updated_at: string; submitted_at: string | null
  approved_at: string | null; archived_at: string | null; deleted_at: string | null
}
interface LineRow { uid: string; application_uid: string; sort_order: number; [key: string]: unknown }

export function createTravelApplications(db: PlatformDatabase, now: () => number) {
  const schoolName = db.prepare<[string], string>("SELECT name FROM org_schools WHERE school_uid = ? AND status <> 'inactive'").pluck()
  const globalSettings = db.prepare<[], { key: string; value: string }>('SELECT key, value FROM travel_settings')
  const schoolSettings = db.prepare<[string], { key: string; value: string }>('SELECT key, value FROM travel_school_settings WHERE school_uid = ?')
  const appByUid = db.prepare<[string, string], AppRow>('SELECT * FROM travel_applications WHERE uid = ? AND school_uid = ? AND deleted_at IS NULL')
  const linesOf = db.prepare<[string], LineRow>('SELECT * FROM travel_trip_lines WHERE application_uid = ? ORDER BY sort_order, uid')

  function settings(schoolUid: string): TravelSettings {
    const result: TravelSettings = Object.fromEntries(globalSettings.all().map(row => [row.key, row.value]))
    for (const row of schoolSettings.all(schoolUid)) result[row.key] = row.value
    const name = schoolName.get(schoolUid)
    if (name) result.unitName = name
    return result
  }

  function saveSettings(schoolUid: string, payload: Record<string, unknown>): TravelSettings {
    const upsert = db.prepare(`INSERT INTO travel_school_settings (uid, school_uid, key, value) VALUES (?, ?, ?, ?)
      ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value`)
    db.transaction(() => {
      for (const key of settingKeys) if (Object.hasOwn(payload, key)) upsert.run(randomUUID(), schoolUid, key, String(payload[key] ?? ''))
    }).immediate()
    return settings(schoolUid)
  }

  function present(row: AppRow, withLines: boolean) {
    const lines = withLines ? linesOf.all(row.uid) : undefined
    return { uid: row.uid, seq: row.seq, applicationNo: row.application_no, schoolUid: row.school_uid, unitName: row.unit_name, applicantName: row.applicant_name,
      department: row.department ?? '', transport: row.transport ?? '', status: row.status, sourceChannel: row.source_channel, travelerCount: row.traveler_count,
      totalDays: row.total_days, totalAmount: row.total_amount, remark: row.remark ?? '', batchNo: row.batch_no ?? '',
      approvedAt: row.approved_at ?? null, archivedAt: row.archived_at ?? null,
      approvalPrintCount: row.approval_print_count, reimbursementPrintCount: row.reimbursement_print_count,
      createdAt: row.created_at, updatedAt: row.updated_at, ...(lines ? { lines } : {}) }
  }

  function insertLines(applicationUid: string, lines: ReturnType<typeof validateApplication>['lines']) {
    const insert = db.prepare(`INSERT INTO travel_trip_lines (uid, application_uid, travel_date, start_place, end_place, purpose, days, allowance_standard,
      allowance_amount, transport_fee, hotel_fee, meal_allowance, city_transport_fee, insurance_fee, ticket_fee, meeting_fee, hotel_nights, line_amount, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const l of lines) {
      insert.run(randomUUID(), applicationUid, l.travel_date, l.start_place, l.end_place, l.purpose, l.days, l.allowance_standard, l.allowance_amount, l.transport_fee,
        l.hotel_fee, l.meal_allowance, l.city_transport_fee, l.insurance_fee, l.ticket_fee, l.meeting_fee, l.hotel_nights, l.line_amount, l.sort_order)
    }
  }

  function create(schoolUid: string, accountUid: string | null, payload: Record<string, unknown>, sourceChannel: 'web' | 'qr') {
    const name = schoolName.get(schoolUid)
    if (!name) throw new Error('学校不存在')
    const time = now()
    const stamp = localText(time)
    const { app, lines } = validateApplication({ ...payload, unit_name: sourceChannel === 'qr' ? name : payload.unit_name }, settings(schoolUid), stamp.slice(0, 10))
    return db.transaction(() => {
      const prefix = 'CL' + stamp.slice(0, 10).replaceAll('-', '')
      const max = db.prepare<[string], { m: string | null }>('SELECT MAX(application_no) AS m FROM travel_applications WHERE application_no LIKE ?').get(prefix + '%')?.m
      const number = prefix + String((max ? Number(max.slice(prefix.length)) : 0) + 1).padStart(4, '0')
      const seq = (db.prepare<[], { m: number | null }>('SELECT MAX(seq) AS m FROM travel_applications').get()?.m ?? 0) + 1
      const uid = randomUUID()
      db.prepare(`INSERT INTO travel_applications (uid, seq, application_no, school_uid, unit_name, applicant_name, department, transport, status, source_channel, traveler_count,
        total_days, total_amount, remark, approval_print_count, reimbursement_print_count, created_by_account_uid, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'registered', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`)
        .run(uid, seq, number, schoolUid, app.unit_name, app.applicant_name, app.department, app.transport, sourceChannel, app.traveler_count, app.total_days,
          app.total_amount, app.remark, accountUid, stamp, stamp)
      insertLines(uid, lines)
      db.prepare("INSERT INTO travel_approval_logs (uid, application_uid, step_name, approver_name, decision, comment, created_at) VALUES (?, ?, '登记', ?, 'register', '差旅登记', ?)")
        .run(randomUUID(), uid, app.applicant_name, stamp)
      return detail(schoolUid, uid) as NonNullable<ReturnType<typeof detail>>
    }).immediate()
  }

  function update(schoolUid: string, uid: string, payload: Record<string, unknown>, actorName: string) {
    const stamp = localText(now())
    const { app, lines } = validateApplication(payload, settings(schoolUid), stamp.slice(0, 10))
    return db.transaction(() => {
      const existing = appByUid.get(uid, schoolUid)
      if (!existing) return null
      if (existing.status === 'reimbursed' || existing.batch_no) {
        throw new Error(`该差旅登记已归入报账批次 ${existing.batch_no || ''}，如需修改请先在「已报发票」页面撤销该批次`)
      }
      if (existing.status === 'checked' || existing.status === 'approved') {
        db.prepare("UPDATE travel_applications SET status = 'registered', approved_at = NULL WHERE uid = ?").run(uid)
        db.prepare(`INSERT INTO travel_approval_logs (uid, application_uid, step_name, approver_name, decision, comment, created_at)
          VALUES (?, ?, '撤回初审', ?, 'uncheck', '修改差旅登记，需重新初审', ?)`).run(randomUUID(), uid, actorName, stamp)
      }
      db.prepare(`UPDATE travel_applications SET unit_name = ?, applicant_name = ?, department = ?, transport = ?, traveler_count = ?, total_days = ?, total_amount = ?,
        remark = ?, updated_at = ? WHERE uid = ?`).run(app.unit_name, app.applicant_name, app.department, app.transport, app.traveler_count, app.total_days, app.total_amount, app.remark, stamp, uid)
      db.prepare('DELETE FROM travel_trip_lines WHERE application_uid = ?').run(uid)
      insertLines(uid, lines)
      return detail(schoolUid, uid)
    }).immediate()
  }

  function remove(schoolUid: string, uid: string): boolean {
    const existing = appByUid.get(uid, schoolUid)
    if (!existing) return false
    if (existing.status === 'reimbursed' || existing.batch_no) {
      throw new Error(`该差旅登记已归入报账批次 ${existing.batch_no || ''}，不能直接删除；请先在「已报发票」撤销该批次`)
    }
    const stamp = localText(now())
    return db.prepare('UPDATE travel_applications SET deleted_at = ?, updated_at = ? WHERE uid = ? AND school_uid = ? AND deleted_at IS NULL').run(stamp, stamp, uid, schoolUid).changes > 0
  }

  function setPreliminaryCheck(schoolUid: string, uids: ReadonlyArray<string>, checked: boolean, actorName: string): { updatedCount: number } {
    const cleanUids = [...new Set(uids.map(u => String(u || '').trim()).filter(Boolean))]
    if (!cleanUids.length) throw new Error('请先勾选差旅登记记录')
    const stamp = localText(now())
    let updatedCount = 0
    db.transaction(() => {
      for (const uid of cleanUids) {
        const existing = appByUid.get(uid, schoolUid)
        if (!existing) continue
        if (existing.status === 'reimbursed' || existing.batch_no) {
          throw new Error(`差旅登记 ${existing.application_no} 已入账归档，不能变更初审状态`)
        }
        const nextStatus = checked ? 'checked' : 'registered'
        if (existing.status === nextStatus) continue
        db.prepare(`
          UPDATE travel_applications
          SET status = ?, approved_at = ?, updated_at = ?
          WHERE uid = ? AND school_uid = ? AND deleted_at IS NULL
        `).run(nextStatus, checked ? stamp : null, stamp, uid, schoolUid)
        db.prepare(`
          INSERT INTO travel_approval_logs (uid, application_uid, step_name, approver_name, decision, comment, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          randomUUID(),
          uid,
          checked ? '现金初审' : '撤回初审',
          actorName || '现金岗',
          checked ? 'check' : 'uncheck',
          checked ? '现金岗初审通过' : '现金岗撤回初审状态',
          stamp,
        )
        updatedCount += 1
      }
    }).immediate()
    return { updatedCount }
  }

  function detail(schoolUid: string, uid: string) {
    const row = appByUid.get(uid, schoolUid)
    if (!row) return null
    const logs = db.prepare<[string], { step_name: string; approver_name: string; decision: string; comment: string | null; created_at: string }>(
      'SELECT step_name, approver_name, decision, comment, created_at FROM travel_approval_logs WHERE application_uid = ? ORDER BY created_at, uid').all(uid)
    return { ...present(row, true), logs }
  }

  function list(schoolUid: string, query: { month?: string; keyword?: string; status?: string }) {
    const clauses = ['a.school_uid = ?', 'a.deleted_at IS NULL']
    const params: string[] = [schoolUid]
    if (query.status) { clauses.push('a.status = ?'); params.push(query.status) }
    if (query.month) { clauses.push('EXISTS (SELECT 1 FROM travel_trip_lines tl WHERE tl.application_uid = a.uid AND substr(tl.travel_date, 1, 7) = ?)'); params.push(query.month) }
    if (query.keyword) {
      clauses.push(`(a.application_no LIKE ? OR a.applicant_name LIKE ? OR a.unit_name LIKE ? OR EXISTS (SELECT 1 FROM travel_trip_lines tl
        WHERE tl.application_uid = a.uid AND (tl.start_place LIKE ? OR tl.end_place LIKE ? OR tl.purpose LIKE ?)))`)
      const kw = `%${query.keyword}%`
      params.push(kw, kw, kw, kw, kw, kw)
    }
    const rows = db.prepare<string[], AppRow & { line_count: number; start_date: string | null; end_date: string | null }>(`
      SELECT a.*, count(l.uid) AS line_count, min(l.travel_date) AS start_date, max(l.travel_date) AS end_date
      FROM travel_applications a LEFT JOIN travel_trip_lines l ON l.application_uid = a.uid WHERE ${clauses.join(' AND ')}
      GROUP BY a.uid ORDER BY a.created_at DESC, a.seq DESC`).all(...params)
    return rows.map(row => ({ ...present(row, false), lineCount: row.line_count, startDate: row.start_date, endDate: row.end_date }))
  }

  // Public registration by QR code. The slug is random (not derived from the school code) and kept in the school settings.
  function qrSlug(schoolUid: string, regenerate = false, readOnly = false): string {
    const found = db.prepare<[string], string>("SELECT value FROM travel_school_settings WHERE school_uid = ? AND key = 'qr_slug'").pluck().get(schoolUid)
    if (found && !regenerate) return found
    if (readOnly && !regenerate) return ''
    const slug = randomBytes(8).toString('hex')
    db.prepare(`INSERT INTO travel_school_settings (uid, school_uid, key, value) VALUES (?, ?, 'qr_slug', ?) ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value`)
      .run(randomUUID(), schoolUid, slug)
    return slug
  }
  const schoolBySlug = (slug: string) => db.prepare<[string], string>(`SELECT s.school_uid FROM travel_school_settings s JOIN org_schools o ON o.school_uid = s.school_uid
    WHERE s.key = 'qr_slug' AND s.value = ? AND o.status = 'active'`).pluck().get(slug)

  // Desktop integration (legacy field names, numeric ids). Deleting needs the school code as a second check.
  function integrationList(query: { status?: string; month?: string; schoolCode?: string; keyword?: string }) {
    const clauses = ['a.deleted_at IS NULL']
    const params: string[] = []
    const statuses = query.status ? query.status.split(',').map(item => item.trim()).filter(Boolean) : []
    if (statuses.length) { clauses.push(`a.status IN (${statuses.map(() => '?').join(',')})`); params.push(...statuses) }
    if (query.schoolCode) { clauses.push("EXISTS (SELECT 1 FROM org_school_identifiers i WHERE i.school_uid = a.school_uid AND i.scheme = 'finance_code' AND i.value = ?)"); params.push(query.schoolCode) }
    if (query.month) { clauses.push('EXISTS (SELECT 1 FROM travel_trip_lines tl WHERE tl.application_uid = a.uid AND substr(tl.travel_date, 1, 7) = ?)'); params.push(query.month) }
    if (query.keyword) { clauses.push('(a.application_no LIKE ? OR a.applicant_name LIKE ? OR a.unit_name LIKE ?)'); const kw = `%${query.keyword}%`; params.push(kw, kw, kw) }
    const rows = db.prepare<string[], AppRow & { school_code: string | null; school_name: string | null }>(`
      SELECT a.*,
        (SELECT i.value FROM org_school_identifiers i WHERE i.school_uid = a.school_uid AND i.scheme = 'finance_code' ORDER BY i.value LIMIT 1) AS school_code,
        o.name AS school_name
      FROM travel_applications a
      LEFT JOIN org_schools o ON o.school_uid = a.school_uid
      WHERE ${clauses.join(' AND ')} ORDER BY a.created_at DESC, a.seq DESC`).all(...params)
    const settingsBySchool: Record<string, TravelSettings> = {}
    const applications = rows.map(row => {
      const { uid, seq, ...rest } = row
      if (row.school_uid && row.school_code && !settingsBySchool[row.school_code]) settingsBySchool[row.school_code] = settings(row.school_uid)
      return { ...rest, id: seq, school_id: row.school_code, lines: linesOf.all(uid).map((line, index) => ({ ...line, id: index + 1, application_id: seq })) }
    })
    return { applications, settingsBySchool }
  }

  function integrationDelete(seq: number, schoolCode: string) {
    if (!schoolCode) throw new Error('缺少 school_code，无法确认删除范围')
    const row = db.prepare<[number], AppRow>('SELECT * FROM travel_applications WHERE seq = ?').get(seq)
    if (!row || row.deleted_at) throw new Error('差旅登记不存在或已删除')
    const ownsCode = row.school_uid
      ? Boolean(db.prepare<[string, string], number>("SELECT 1 FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' AND value = ?").get(row.school_uid, schoolCode))
      : false
    if (!ownsCode) throw new Error('该差旅登记不属于本校，不能删除')
    const stamp = localText(now())
    db.prepare('UPDATE travel_applications SET deleted_at = ?, updated_at = ? WHERE uid = ?').run(stamp, stamp, row.uid)
    return { id: row.seq, application_no: row.application_no, applicant_name: row.applicant_name, unit_name: row.unit_name, total_amount: row.total_amount, deleted_at: stamp }
  }

  return { settings, saveSettings, create, update, remove, setPreliminaryCheck, detail, list, qrSlug, schoolBySlug, integrationList, integrationDelete }
}
