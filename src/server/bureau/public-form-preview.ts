import { randomUUID } from 'node:crypto'
import type { AccountGrant } from '../auth/accounts.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import type { RegistryLookup } from './school-registry.js'
import { desktopReportDigest } from './desktop-report.js'
import { currentPeriod, fields } from './financial-overview.js'
import { canonicalReportJson } from './report-json.js'

export interface PublicFormPreviewBinding {
  schoolUid: string
  schoolCode: string
  keyDigest: string
}

export interface BureauFormSchool {
  schoolUid: string
  schoolCode: string
  schoolName: string
}

export function canCollectBureauForms(grants: readonly AccountGrant[]) {
  return grants.some(grant => grant.scope === 'region' && grant.role === 'bureau_admin')
}

export function readPublicFormInput(value: unknown) {
  const body = fields(value)
  const input = fields(body.simplified_report ?? body.private_school)
  function cents(field: string) {
    const amount = input[field]
    if (typeof amount !== 'number' || amount < 0) return null
    const number = Math.round(amount * 100)
    return Number.isSafeInteger(number) ? number : null
  }
  const income = cents('total_income')
  const personnel = cents('personnel_expense')
  const operating = cents('operating_expense')
  if (income === null || personnel === null || operating === null) return null
  const expense = personnel + operating
  if (!Number.isSafeInteger(expense)) return null
  return { total_income: income / 100, personnel_expense: personnel / 100, operating_expense: operating / 100,
    total_expense: expense / 100, surplus: (income - expense) / 100 }
}

export function createPublicFormPreview(db: PlatformDatabase, bindings: readonly PublicFormPreviewBinding[], now: () => number,
  registry?: RegistryLookup) {
  const byCode = new Map<string, PublicFormPreviewBinding>()
  const byDigest = new Map<string, PublicFormPreviewBinding>()
  for (const binding of bindings) {
    const { schoolCode, schoolUid, keyDigest } = binding
    if (!schoolCode.trim() || !schoolUid.trim() || keyDigest.length !== 64 || !/^[a-f0-9]{64}$/.test(keyDigest) ||
        byCode.has(schoolCode) || byDigest.has(keyDigest)) throw new Error('Invalid or duplicate public form preview binding')
    const copy = { ...binding }
    byCode.set(schoolCode, copy)
    byDigest.set(keyDigest, copy)
  }
  const findSchool = db.prepare<[string, string], { schoolName: string }>(`
    SELECT s.name AS schoolName FROM org_school_identifiers AS i JOIN org_schools AS s ON s.school_uid = i.school_uid
    WHERE i.scheme = 'bureau_code' AND i.value = ? AND s.school_uid = ? AND s.status = 'active'
  `)
  function school(code: string) {
    const registered = registry?.byCode(code)
    const binding = registered ? (registered.status === 'active' && registered.reportMode === 'form' ? registered : undefined) : byCode.get(code)
    if (!binding) return null
    const match = findSchool.get(code, binding.schoolUid)
    return match ? { schoolUid: binding.schoolUid, schoolCode: code, schoolName: match.schoolName } : null
  }
  return { ...createBureauFormStore(db, now), school, authenticate(key: string | undefined, requestedCode?: string) {
    if (!key) return null
    const digest = desktopReportDigest(key)
    const fixed = byDigest.get(digest)
    if (fixed && !registry?.isRegistered(fixed.schoolUid)) return school(fixed.schoolCode)
    const found = registry?.byDigest(digest)
    if (!found || found.reportMode !== 'form') return null
    const targetCode = requestedCode && registry?.hasCode(found.schoolUid, requestedCode) ? requestedCode : found.schoolCode
    return school(targetCode)
  } }
}

export function createBureauFormStore(db: PlatformDatabase, now: () => number) {
  const existing = db.prepare<[string, string], { source: 'api' | 'form'; payload: string }>(`
    SELECT report_source AS source, original_payload AS payload FROM bureau_report_imports
    WHERE school_uid = ? AND month = ?
  `)
  const desktop = db.prepare<[string, string]>(`
    SELECT 1 FROM bureau_desktop_report_versions WHERE school_uid = ? AND month = ? LIMIT 1
  `)
  const saved = new Map<string, unknown>()
  const persistent = hasPlatformMigration(db, 5)
  const latest = persistent ? db.prepare<[string, string], { revision: number; payload: string; contentHash: string }>(`
    SELECT revision, payload, content_hash AS contentHash FROM bureau_form_report_versions
    WHERE school_uid = ? AND month = ? ORDER BY revision DESC LIMIT 1
  `) : undefined
  const insert = persistent ? db.prepare(`
    INSERT INTO bureau_form_report_versions (version_uid, school_uid, month, revision, payload, content_hash)
    VALUES (?, ?, ?, ?, ?, ?)
  `) : undefined
  const reportKey = (schoolUid: string, month: string) => JSON.stringify([schoolUid, month])
  function read(scope: BureauFormSchool, month: string) {
    const original = existing.get(scope.schoolUid, month)
    if (original?.source === 'api' || desktop.get(scope.schoolUid, month)) return { status: 'software' as const }
    const previous = latest?.get(scope.schoolUid, month)
    const storedPayload = previous?.payload ?? original?.payload
    const data: unknown = saved.get(reportKey(scope.schoolUid, month)) ?? (storedPayload === undefined ? null : JSON.parse(storedPayload))
    return { status: 'form' as const, data, previous }
  }
  const write = db.transaction((scope: BureauFormSchool, month: string, summary: NonNullable<ReturnType<typeof readPublicFormInput>>) => {
    const current = read(scope, month)
    if (current.status === 'software') return 'software'
    if (current.data !== null) {
      const income = currentPeriod(fields(current.data).income_expense)
      if (!readPublicFormInput(income)) return 'historical'
    }
    const { total_income, personnel_expense, operating_expense, total_expense, surplus } = summary
    const payload = {
      school_code: scope.schoolCode, school_name: scope.schoolName, month,
      period_status: 'closed', report_source: 'form',
      expense_detail: { current: { rows: [
        { key: 'personnel', label: '人员支出', amount: personnel_expense, student: 0, teacher: 0, other: personnel_expense },
        { key: 'operating', label: '非人员经费支出', amount: operating_expense, student: 0, teacher: 0, other: operating_expense },
      ] } },
      income_expense: { current: { simplified_report: summary,
        income: { student: 0, teacher: 0, other: total_income }, expense: { student: 0, teacher: 0, other: total_expense },
        closing: { student: 0, teacher: 0, other: surplus } } },
      meal_fee: { current: { opening_balance: 0, collections: 0, payments_school: 0, refunds: 0, closing_balance: 0 } },
      balance_sheet: [],
    }
    const submittedAt = new Date(now()).toISOString()
    if (insert) {
      const hash = desktopReportDigest(canonicalReportJson(payload))
      if (current.previous?.contentHash === hash) return 'saved'
      const previousReceipt = fields(current.data).received_at
      const receivedAt = typeof previousReceipt === 'string' ? previousReceipt : submittedAt
      const serialized = canonicalReportJson({ ...payload, submitted_at: submittedAt, received_at: receivedAt })
      insert.run(randomUUID(), scope.schoolUid, month, (current.previous?.revision ?? 0) + 1, serialized, hash)
    } else {
      saved.set(reportKey(scope.schoolUid, month), { ...payload, submitted_at: submittedAt })
    }
    return 'saved'
  })
  return { read, write: write.immediate }
}
