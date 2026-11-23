import { randomBytes, randomUUID } from 'node:crypto'
import type { AccountGrant } from '../auth/accounts.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { desktopReportDigest } from './desktop-report.js'
import type { ReportModeLookup } from './supervision-rules.js'

export function isPlatformAdmin(grants: readonly AccountGrant[]) {
  return grants.some(grant => grant.scope === 'platform' && grant.role === 'platform_admin')
}

export function canManageBureauSchools(grants: readonly AccountGrant[]) {
  return grants.some(grant => grant.scope === 'region' && grant.role === 'bureau_admin')
}

export type RegistryReportMode = 'api' | 'form'
export type RegistryStatus = 'active' | 'disabled' | 'deleted'

interface RegistryRow {
  schoolUid: string
  schoolCode: string
  schoolName: string
  reportMode: RegistryReportMode
  contactName: string | null
  contactPhone: string | null
  status: RegistryStatus
  previousStatus: 'active' | 'disabled' | null
  deletedAt: number | null
  registeredAt: number
}

export interface RegistrySchool {
  school_code: string
  school_name: string
  contact_name: string | null
  contact_phone: string | null
  report_mode: RegistryReportMode
  status: RegistryStatus
  previous_status: 'active' | 'disabled' | null
  deleted_at: string | null
  registered_at: string
  latest_report: { month: string; received_at: string } | null
}

export interface CreateSchoolInput {
  schoolCode: string
  schoolName: string
  contactName?: string | null
  contactPhone?: string | null
  reportMode: RegistryReportMode
  // D-54: a school already opened by a licence claim (or listed by the region) is claimed by its finance code instead of
  // creating a second school; a new school keeps the finance code so a later licence claim links to it.
  financeCode?: string | null
}

export interface UpdateSchoolInput {
  schoolName?: string
  contactName?: string | null
  contactPhone?: string | null
  reportMode?: RegistryReportMode
  status?: 'active' | 'disabled'
}

export type RegistryFailure = 'not_found' | 'code_exists' | 'in_trash' | 'name_mismatch' | 'report_mode_locked' | 'finance_code_taken'
export type RegistryResult<T> = { ok: true; value: T } | { ok: false; failure: RegistryFailure }

const selectRow = `
  SELECT r.school_uid AS schoolUid,
    (SELECT min(value) FROM org_school_identifiers WHERE school_uid = r.school_uid AND scheme = 'bureau_code') AS schoolCode,
    s.name AS schoolName, r.report_mode AS reportMode, r.contact_name AS contactName, r.contact_phone AS contactPhone,
    r.status AS status, r.previous_status AS previousStatus, r.deleted_at AS deletedAt, r.registered_at AS registeredAt
  FROM bureau_school_registry r JOIN org_schools s ON s.school_uid = r.school_uid`

const latestReportSql = `
  SELECT month, received_at AS receivedAt FROM (
    SELECT month, json_extract(original_payload, '$.received_at') AS received_at
      FROM bureau_report_imports WHERE school_uid = @uid
    UNION ALL SELECT month, received_at FROM bureau_desktop_report_versions WHERE school_uid = @uid
    UNION ALL SELECT month, json_extract(payload, '$.received_at') FROM bureau_form_report_versions WHERE school_uid = @uid
  ) WHERE received_at IS NOT NULL ORDER BY received_at DESC LIMIT 1`

const reportCountSql = `
  SELECT (SELECT count(*) FROM bureau_report_imports WHERE school_uid = @uid)
       + (SELECT count(*) FROM bureau_desktop_report_versions WHERE school_uid = @uid)
       + (SELECT count(*) FROM bureau_form_report_versions WHERE school_uid = @uid) AS total`

function newKey() {
  return randomBytes(24).toString('hex')
}

export function createBureauSchoolRegistry(db: PlatformDatabase, now: () => number, invoiceDb?: PlatformDatabase) {
  const byCode = db.prepare<[string], { schoolUid: string }>(
    "SELECT school_uid AS schoolUid FROM org_school_identifiers WHERE scheme = 'bureau_code' AND value = ?")
  const rowByUid = db.prepare<[string], RegistryRow>(selectRow + ' WHERE r.school_uid = ?')
  const rowsByStatus = db.prepare<[string, string], RegistryRow>(
    selectRow + ' WHERE r.status IN (?, ?) ORDER BY r.registered_at DESC, r.school_uid')
  const orgNameByUid = db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?')
  const byFinanceCode = db.prepare<[string], { schoolUid: string }>(
    "SELECT school_uid AS schoolUid FROM org_school_identifiers WHERE scheme = 'finance_code' AND value = ?")
  const hasBureauCode = db.prepare<[string], { one: number }>(
    "SELECT 1 AS one FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'bureau_code'")
  const hasRegistry = db.prepare<[string], { one: number }>('SELECT 1 AS one FROM bureau_school_registry WHERE school_uid = ?')
  const latestReport = db.prepare<{ uid: string }, { month: string; receivedAt: string }>(latestReportSql)
  const reportCount = db.prepare<{ uid: string }, { total: number }>(reportCountSql)
  const audit = db.prepare(`INSERT INTO bureau_school_audit
    (school_uid, school_code, action, actor_account_uid, occurred_at, detail) VALUES (?, ?, ?, ?, ?, ?)`)

  function record(row: { schoolUid: string; schoolCode: string }, action: string, actor: string, detail: object = {}) {
    audit.run(row.schoolUid, row.schoolCode, action, actor, now(), JSON.stringify(detail))
  }

  function hasOtherPlatformBusiness(schoolUid: string): boolean {
    if (hasPlatformMigration(db, 2) && db.prepare("SELECT 1 FROM auth_memberships WHERE scope = 'school' AND school_uid = ? LIMIT 1").get(schoolUid)) return true
    if (hasPlatformMigration(db, 7) && db.prepare('SELECT 1 FROM people_school_affiliations WHERE school_uid = ? LIMIT 1').get(schoolUid)) return true
    if (hasPlatformMigration(db, 14) && db.prepare('SELECT 1 FROM school_modules WHERE school_uid = ? LIMIT 1').get(schoolUid)) return true
    return false
  }

  function syncOrgStatus(schoolUid: string, status: RegistryStatus) {
    if (status !== 'active' && hasOtherPlatformBusiness(schoolUid)) return
    db.prepare(`UPDATE org_schools SET status = ?, revision = revision + 1
      WHERE school_uid = ? AND status IN ('active', 'inactive') AND status <> ?`)
      .run(status === 'active' ? 'active' : 'inactive', schoolUid, status === 'active' ? 'active' : 'inactive')
  }

  function present(row: RegistryRow): RegistrySchool {
    const latest = latestReport.get({ uid: row.schoolUid })
    return {
      school_code: row.schoolCode, school_name: row.schoolName, contact_name: row.contactName,
      contact_phone: row.contactPhone, report_mode: row.reportMode, status: row.status,
      previous_status: row.previousStatus,
      deleted_at: row.deletedAt === null ? null : new Date(row.deletedAt).toISOString(),
      registered_at: new Date(row.registeredAt).toISOString(),
      latest_report: latest ? { month: latest.month, received_at: latest.receivedAt } : null,
    }
  }

  function find(schoolCode: string, statuses: readonly RegistryStatus[]) {
    const mapped = byCode.get(schoolCode)
    const row = mapped && rowByUid.get(mapped.schoolUid)
    return row && statuses.includes(row.status) ? { ...row, schoolCode } : null
  }

  const live = ['active', 'disabled'] as const
  const run = <T>(work: () => T) => db.transaction(work).immediate()

  return {
    list: (trash: boolean) => db.transaction(() =>
      (trash ? rowsByStatus.all('deleted', 'deleted') : rowsByStatus.all('active', 'disabled')).map(present))(),

    create(input: CreateSchoolInput, actor: string): RegistryResult<{ school: RegistrySchool; apiKey: string }> {
      return run(() => {
        const existing = byCode.get(input.schoolCode)
        let schoolUid: string
        if (existing) {
          const registered = rowByUid.get(existing.schoolUid)
          if (registered) return { ok: false, failure: registered.status === 'deleted' ? 'in_trash' : 'code_exists' }
          if (orgNameByUid.get(existing.schoolUid)?.name !== input.schoolName) return { ok: false, failure: 'name_mismatch' }
          schoolUid = existing.schoolUid
        } else {
          const claimed = input.financeCode ? byFinanceCode.get(input.financeCode) : undefined
          if (claimed) {
            if (hasBureauCode.get(claimed.schoolUid) || rowByUid.get(claimed.schoolUid)) return { ok: false, failure: 'finance_code_taken' }
            if (orgNameByUid.get(claimed.schoolUid)?.name !== input.schoolName) return { ok: false, failure: 'name_mismatch' }
            schoolUid = claimed.schoolUid
          } else {
            schoolUid = randomUUID()
            db.prepare("INSERT INTO org_schools (school_uid, name, status) VALUES (?, ?, 'active')").run(schoolUid, input.schoolName)
            if (input.financeCode) {
              db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'finance_code', ?)").run(schoolUid, input.financeCode)
            }
          }
          db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'bureau_code', ?)")
            .run(schoolUid, input.schoolCode)
        }
        const apiKey = newKey()
        db.prepare(`INSERT INTO bureau_school_registry
          (school_uid, report_mode, contact_name, contact_phone, status, key_digest, registered_at)
          VALUES (?, ?, ?, ?, 'active', ?, ?)`)
          .run(schoolUid, input.reportMode, input.contactName || null, input.contactPhone || null,
            desktopReportDigest(apiKey), now())
        syncOrgStatus(schoolUid, 'active')
        record({ schoolUid, schoolCode: input.schoolCode }, 'create', actor,
          { report_mode: input.reportMode, adopted: existing !== undefined })
        const row = rowByUid.get(schoolUid)
        if (!row) throw new Error('Registered school could not be read back')
        return { ok: true, value: { school: present({ ...row, schoolCode: input.schoolCode }), apiKey } }
      })
    },

    update(schoolCode: string, patch: UpdateSchoolInput, actor: string): RegistryResult<RegistrySchool> {
      return run(() => {
        const row = find(schoolCode, live)
        if (!row) return { ok: false, failure: 'not_found' }
        if (patch.reportMode && patch.reportMode !== row.reportMode &&
            (reportCount.get({ uid: row.schoolUid })?.total ?? 0) > 0) {
          return { ok: false, failure: 'report_mode_locked' }
        }
        const next = {
          name: patch.schoolName ?? row.schoolName,
          contactName: patch.contactName !== undefined ? patch.contactName : row.contactName,
          contactPhone: patch.contactPhone !== undefined ? patch.contactPhone : row.contactPhone,
          reportMode: patch.reportMode ?? row.reportMode,
          status: patch.status ?? row.status,
        }
        const changed = next.name !== row.schoolName || next.contactName !== row.contactName ||
          next.contactPhone !== row.contactPhone || next.reportMode !== row.reportMode
        if (next.name !== row.schoolName) {
          db.prepare('UPDATE org_schools SET name = ?, revision = revision + 1 WHERE school_uid = ?').run(next.name, row.schoolUid)
          if (hasPlatformMigration(db, 13)) {
            const linkedFund = db.prepare<[string], { uid: string; year: number }>('SELECT uid, year FROM fund_schools WHERE school_uid = ?').all(row.schoolUid)
            for (const f of linkedFund) {
              const clash = db.prepare<[number, string, string], number>('SELECT 1 FROM fund_schools WHERE year = ? AND unit_name = ? AND uid <> ?').get(f.year, next.name, f.uid)
              if (!clash) db.prepare('UPDATE fund_schools SET unit_name = ? WHERE uid = ?').run(next.name, f.uid)
            }
          }
        }
        if (patch.schoolName !== undefined) {
          const invDb = invoiceDb ?? db
          const hasFpglUnits = Boolean(invDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_units'").get())
          if (hasFpglUnits) {
            const finCode = db.prepare<[string], string>("SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1").pluck().get(row.schoolUid)
            if (finCode) {
              invDb.prepare("UPDATE fpgl_units SET name = ?, updated_at = ? WHERE code = ? AND status = 'active' AND name <> ?").run(next.name, new Date(now()).toISOString(), finCode, next.name)
            }
          }
        }
        db.prepare('UPDATE bureau_school_registry SET contact_name = ?, contact_phone = ?, report_mode = ?, status = ? WHERE school_uid = ?')
          .run(next.contactName, next.contactPhone, next.reportMode, next.status, row.schoolUid)
        if (next.status !== row.status) {
          syncOrgStatus(row.schoolUid, next.status)
          record(row, next.status === 'active' ? 'enable' : 'disable', actor)
        }
        if (changed) record(row, 'update', actor, { fields: [
          ...(next.name !== row.schoolName ? ['school_name'] : []),
          ...(next.contactName !== row.contactName ? ['contact_name'] : []),
          ...(next.contactPhone !== row.contactPhone ? ['contact_phone'] : []),
          ...(next.reportMode !== row.reportMode ? ['report_mode'] : []),
        ] })
        const saved = find(schoolCode, live)
        if (!saved) throw new Error('Updated school could not be read back')
        return { ok: true, value: present(saved) }
      })
    },

    resetKey(schoolCode: string, actor: string): RegistryResult<{ apiKey: string }> {
      return run(() => {
        const row = find(schoolCode, live)
        if (!row) return { ok: false, failure: 'not_found' }
        const apiKey = newKey()
        db.prepare('UPDATE bureau_school_registry SET key_digest = ?, key_version = key_version + 1 WHERE school_uid = ?')
          .run(desktopReportDigest(apiKey), row.schoolUid)
        record(row, 'reset_key', actor)
        return { ok: true, value: { apiKey } }
      })
    },

    trash(schoolCode: string, actor: string): RegistryResult<true> {
      return run(() => {
        const row = find(schoolCode, live)
        if (!row) return { ok: false, failure: 'not_found' }
        db.prepare("UPDATE bureau_school_registry SET previous_status = status, status = 'deleted', deleted_at = ? WHERE school_uid = ?")
          .run(now(), row.schoolUid)
        syncOrgStatus(row.schoolUid, 'deleted')
        record(row, 'trash', actor, { previous_status: row.status })
        return { ok: true, value: true }
      })
    },

    restore(schoolCode: string, actor: string): RegistryResult<true> {
      return run(() => {
        const row = find(schoolCode, ['deleted'])
        if (!row || !row.previousStatus) return { ok: false, failure: 'not_found' }
        db.prepare('UPDATE bureau_school_registry SET status = previous_status, previous_status = NULL, deleted_at = NULL WHERE school_uid = ?')
          .run(row.schoolUid)
        syncOrgStatus(row.schoolUid, row.previousStatus)
        record(row, 'restore', actor, { status: row.previousStatus })
        return { ok: true, value: true }
      })
    },

    // Reports are immutable history (AGENTS.md section 7): purging removes the registration and its
    // key, never the archived reports. Unlike the legacy service, nothing is deleted from report tables.
    purge(schoolCode: string, actor: string): RegistryResult<{ retainedReports: number }> {
      return run(() => {
        const row = find(schoolCode, ['deleted'])
        if (!row) return { ok: false, failure: 'not_found' }
        const retainedReports = reportCount.get({ uid: row.schoolUid })?.total ?? 0
        db.prepare('DELETE FROM bureau_school_registry WHERE school_uid = ?').run(row.schoolUid)
        if (hasRegistry.get(row.schoolUid)) throw new Error('Registration was not removed')
        record(row, 'purge', actor, { retained_reports: retainedReports })
        return { ok: true, value: { retainedReports } }
      })
    },
  }
}

export interface RegistryKeyBinding { schoolUid: string; schoolCode: string; reportMode: RegistryReportMode }

// Reads the registry for request-time decisions. The registry is authoritative for every school it holds:
// a school with a registration is never authenticated by a startup-configured key or report mode.
export function createRegistryLookup(db: PlatformDatabase) {
  const identity = `(SELECT min(value) FROM org_school_identifiers WHERE school_uid = r.school_uid AND scheme = 'bureau_code')`
  const byDigest = db.prepare<[string], RegistryKeyBinding>(`
    SELECT r.school_uid AS schoolUid, ${identity} AS schoolCode, r.report_mode AS reportMode
    FROM bureau_school_registry r JOIN org_schools s ON s.school_uid = r.school_uid
    WHERE r.key_digest = ? AND r.status = 'active' AND s.status = 'active'`)
  const byCode = db.prepare<[string], RegistryKeyBinding & { status: RegistryStatus }>(`
    SELECT r.school_uid AS schoolUid, i.value AS schoolCode, r.report_mode AS reportMode, r.status AS status
    FROM org_school_identifiers i JOIN bureau_school_registry r ON r.school_uid = i.school_uid
    WHERE i.scheme = 'bureau_code' AND i.value = ?`)
  const registered = db.prepare<[string], { one: number }>('SELECT 1 AS one FROM bureau_school_registry WHERE school_uid = ?')
  const mode = db.prepare<[string], { reportMode: RegistryReportMode }>('SELECT report_mode AS reportMode FROM bureau_school_registry WHERE school_uid = ?')
  const ownsCode = db.prepare<[string, string], { one: number }>("SELECT 1 AS one FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'bureau_code' AND value = ?")
  return {
    byDigest: (digest: string) => byDigest.get(digest),
    byCode: (code: string) => byCode.get(code),
    hasCode: (schoolUid: string, code: string) => ownsCode.get(schoolUid, code) !== undefined,
    isRegistered: (schoolUid: string) => registered.get(schoolUid) !== undefined,
    reportMode: (schoolUid: string) => mode.get(schoolUid)?.reportMode,
  }
}

export type RegistryLookup = ReturnType<typeof createRegistryLookup>

export function registryReportModes(db: PlatformDatabase, fallback: ReportModeLookup): ReportModeLookup {
  const lookup = createRegistryLookup(db)
  return { get: schoolUid => lookup.reportMode(schoolUid) ?? fallback.get(schoolUid) }
}
