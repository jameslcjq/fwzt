import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import {
  applyParsedInvoiceDefaults,
  buildIntegratedMappingNotes,
  DEFAULT_REIMBURSEMENT_SUBJECTS,
  defaultSubjectSummary,
  displayActualPayee,
  IMPORT_HEADERS,
  invoiceInstallments,
  invoiceProgress,
  isTravelReimbursementSubject,
  mapParserFieldsToInvoice,
  mapSubjectForIntegratedImport,
  moneyCents,
  parseInvoiceDate,
  selectInstallmentAmount,
  splitTravelPayee,
  TRAVEL_SUBJECT_ERROR,
  withInvoiceProgress,
} from '../../shared/reimbursement.js'
import type { PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'
import { parseInvoiceBuffer } from './parser/index.js'
import {
  type BankAccountImportRow,
  type SubjectImportRow,
} from './spreadsheets.js'

export interface ReimbursementServiceOptions {
  now: () => number
  attachmentDir?: string
  legacyInvoiceDb?: PlatformDatabase
  legacyInvoiceAttachmentDir?: string
}

export interface BankAccountRow {
  uid: string
  school_uid: string
  payee_name: string
  payee_bank: string
  payee_account: string
  source_uid: string | null
  created_at: string
  updated_at: string
}

export interface SubjectRow {
  uid: string
  school_uid: string
  name: string
  dept_eco_class: string
  default_summary: string
  sort_order: number
  is_common: number
  created_at: string
  updated_at: string
}

export interface InvoiceRow {
  uid: string
  school_uid: string
  seq_no: number
  invoice_code: string | null
  invoice_no: string | null
  invoice_date: string | null
  check_code: string | null
  amount: number | null
  tax_amount: number | null
  total_amount: number | null
  seller_name: string | null
  seller_tax_no: string | null
  buyer_name: string | null
  buyer_tax_no: string | null
  invoice_type: string
  status: '待报销' | '已报销'
  remark: string | null
  notes: string | null
  file_storage_key: string | null
  file_name: string | null
  file_mime_type: string | null
  file_size: number | null
  file_hash: string | null
  dup_warning_uid: string | null
  payee_name: string | null
  payee_type: 'vendor' | 'advance' | 'personal'
  reimburser_name: string | null
  pay_amount: number | null
  payee_account: string | null
  payee_bank: string | null
  reimbursement_subject: string | null
  dept_eco_class: string | null
  gov_eco_class: string | null
  budget_project: string | null
  indicator_source: string | null
  summary: string | null
  qr_raw: string | null
  drawer: string | null
  verify_status: string | null
  verify_source: string | null
  amount_source: string | null
  amount_kind: string | null
  payee_match_status: string | null
  import_status: string | null
  mismatch_fields: string | null
  confidence: number | null
  ocr_raw: string | null
  mp_capture_id: string | null
  reimbursement_date: string | null
  batch_no: string | null
  reimbursement_entries: string
  archived: number
  created_by_account_uid: string | null
  created_at: string
  updated_at: string
}

export interface ReimbursementOverride {
  amount?: number
  reimbursementSubject?: string
  summary?: string
  deptEcoClass?: string
}

export interface ReimbursementPackageDetailRow {
  seq: number
  uid: string
  seqNo?: number
  invoiceNo: string
  payeeName: string
  reimbursementSubject: string
  amount: number
  summary: string
  remark: string
  notes?: string
  payeeBank: string
  payeeAccount: string
  deptEcoClass: string
  sourceType: 'invoice' | 'travel'
  sourceUid: string
  sourceNo: string
}

export interface ReimbursementPackageData {
  batchNo: string
  date: string
  sourceKind: 'invoice' | 'travel'
  unitCode: string
  unitName: string
  unitShort: string
  count: number
  totalAmount: number
  detailRows: ReimbursementPackageDetailRow[]
  voucherRows: Array<{
    seq: number
    reimbursementSubject: string
    amount: number
    deptEcoClass: string
    summary: string
  }>
  importHeaders: readonly string[]
  importRows: Array<Record<string, unknown>>
  mappingNotes: string[]
  errors: string[]
  reportFingerprint: string
  missingBanks?: Array<{
    payeeName: string
    payeeBank: string
    payeeAccount: string
    bankAccountUid?: string
  }>
}

const AMOUNT_EPSILON = 0.005

function nullIfBlank(value: unknown): string | null {
  if (value === null || value === undefined) return null
  const s = String(value).trim()
  return s ? s : null
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const cleaned = String(value).replace(/[¥￥,\s]/g, '')
  if (!cleaned) return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
}

function safeMimeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.pdf': return 'application/pdf'
    case '.ofd': return 'application/ofd'
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.bmp': return 'image/bmp'
    case '.tif':
    case '.tiff': return 'image/tiff'
    default: return 'application/octet-stream'
  }
}

export function createReimbursementService(db: PlatformDatabase, options: ReimbursementServiceOptions) {
  const { now } = options

  const readSchool = db.prepare<[string], { name: string }>(
    "SELECT name FROM org_schools WHERE school_uid = ? AND status <> 'inactive'",
  )
  const readFinanceCode = db.prepare<[string], string>(
    "SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1",
  ).pluck()

  const countSubjectsStmt = db.prepare<[string], number>(
    'SELECT COUNT(*) FROM fin_reimburse_subjects WHERE school_uid = ?',
  ).pluck()

  function resolveSchoolStorageRoot(schoolUid: string): string | null {
    if (!options.attachmentDir) return null
    const base = resolve(options.attachmentDir, 'reimbursement')
    const dir = resolve(base, schoolUid)
    if (dir !== base && !dir.startsWith(base + sep)) {
      throw new Error('附件目录路径不合法')
    }
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
  }

  function saveAttachmentBytes(schoolUid: string, uid: string, fileName: string, data: Buffer): {
    storageKey: string
    mimeType: string
    fileHash: string
  } {
    const fileHash = createHash('sha256').update(data).digest('hex')
    const ext = (extname(fileName || '').toLowerCase() || '.bin').replace(/[^.a-z0-9]/g, '') || '.bin'
    const mimeType = safeMimeForExt(ext)
    const dir = resolveSchoolStorageRoot(schoolUid)
    if (!dir) {
      return { storageKey: '', mimeType, fileHash }
    }
    const storedFile = `${uid}${ext}`
    const fullPath = resolve(dir, storedFile)
    if (!fullPath.startsWith(dir + sep)) throw new Error('附件存储路径越界')
    writeFileSync(fullPath, data)
    return { storageKey: `${schoolUid}/${storedFile}`, mimeType, fileHash }
  }

  function resolveStoredFilePath(storageKey: string): string | null {
    if (!options.attachmentDir || !storageKey) return null
    if (storageKey.startsWith('legacy:')) {
      if (!options.legacyInvoiceAttachmentDir) return null
      const rel = storageKey.slice('legacy:'.length)
      const base = resolve(options.legacyInvoiceAttachmentDir)
      const target = resolve(base, rel)
      if (target !== base && !target.startsWith(base + sep)) return null
      return existsSync(target) ? target : null
    }
    const base = resolve(options.attachmentDir, 'reimbursement')
    const target = resolve(base, storageKey)
    if (target !== base && !target.startsWith(base + sep)) return null
    return existsSync(target) ? target : null
  }

  // ---- Initial subject seeding & idempotent sync from legacy invoice.db (WeChat mini-program) ----
  const initializedSchools = new Set<string>()
  const legacyBootstrappedSchools = new Set<string>()

  const DELETED_LEGACY_SUBJECTS_KEY = 'deleted_legacy_subjects'
  const DELETED_LEGACY_PAYEES_KEY = 'deleted_legacy_payees'

  function readTombstoneSet(schoolUid: string, key: string): Set<string> {
    const raw = db
      .prepare<[string, string], string>('SELECT value FROM fin_reimburse_settings WHERE school_uid = ? AND key = ?')
      .pluck()
      .get(schoolUid, key)
    if (!raw) return new Set()
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0)) : new Set()
    } catch {
      return new Set()
    }
  }

  function writeTombstoneSet(schoolUid: string, key: string, set: Set<string>, stamp: string): void {
    db.prepare(`
      INSERT INTO fin_reimburse_settings (uid, school_uid, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(randomUUID(), schoolUid, key, JSON.stringify([...set]), stamp)
  }

  function ensureLegacyBootstrapped(schoolUid: string): boolean {
    ensureSchoolInitialized(schoolUid)
    if (!legacyBootstrappedSchools.has(schoolUid)) {
      legacyBootstrappedSchools.add(schoolUid)
      syncFromLegacyInvoiceDb(schoolUid)
      return true
    }
    return false
  }

  function ensureSchoolInitialized(schoolUid: string): void {
    if (db.readonly) return
    const stamp = localText(now())
    if (!initializedSchools.has(schoolUid)) {
      const existingCount = countSubjectsStmt.get(schoolUid) ?? 0
      if (existingCount === 0) {
        const insertSubject = db.prepare(`
          INSERT OR IGNORE INTO fin_reimburse_subjects
            (uid, school_uid, name, dept_eco_class, default_summary, sort_order, is_common, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
        `)
        db.transaction(() => {
          DEFAULT_REIMBURSEMENT_SUBJECTS.forEach(([name, code], index) => {
            insertSubject.run(randomUUID(), schoolUid, name, code, defaultSubjectSummary(name), index + 1, stamp, stamp)
          })
        }).immediate()
      }
      initializedSchools.add(schoolUid)
    }
  }

  function syncFromLegacyInvoiceDb(
    schoolUid: string,
    syncOpts: { includeDictionaries?: boolean } = {},
  ): {
    syncedInvoices: number
    syncedPayees: number
    syncedSubjects: number
    skippedDuplicates: number
  } {
    const includeDictionaries = syncOpts.includeDictionaries !== false
    ensureSchoolInitialized(schoolUid)
    const legacyDb = options.legacyInvoiceDb
    if (!legacyDb || db.readonly) {
      return { syncedInvoices: 0, syncedPayees: 0, syncedSubjects: 0, skippedDuplicates: 0 }
    }
    const school = readSchool.get(schoolUid)
    if (!school) return { syncedInvoices: 0, syncedPayees: 0, syncedSubjects: 0, skippedDuplicates: 0 }
    const financeCode = readFinanceCode.get(schoolUid) ?? ''

    const hasUnitsTable = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_units'").get(),
    )
    if (!hasUnitsTable) return { syncedInvoices: 0, syncedPayees: 0, syncedSubjects: 0, skippedDuplicates: 0 }

    let unit: { id: string } | undefined
    if (/^\d{6}$/.test(financeCode)) {
      unit = legacyDb.prepare<[string], { id: string }>(
        "SELECT id FROM fpgl_units WHERE code = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      ).get(financeCode)
    }
    if (!unit) {
      unit = legacyDb.prepare<[string], { id: string }>(
        "SELECT id FROM fpgl_units WHERE name = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1",
      ).get(school.name)
    }
    if (!unit) return { syncedInvoices: 0, syncedPayees: 0, syncedSubjects: 0, skippedDuplicates: 0 }

    const stamp = localText(now())
    let syncedSubjects = 0
    let syncedPayees = 0
    let syncedInvoices = 0
    let skippedDuplicates = 0

    // 1. Sync legacy subjects
    const hasLegacySubjects = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_account_subjects'").get(),
    )
    const legacySubjects = hasLegacySubjects
      ? legacyDb.prepare<[string], {
          name: string
          dept_eco_class: string | null
          default_summary: string | null
          sort_order: number | null
          is_common: number | null
        }>('SELECT name, dept_eco_class, default_summary, sort_order, is_common FROM fpgl_account_subjects WHERE tenant_id = ?').all(unit.id)
      : []

    // 2. Sync legacy payees
    const hasLegacyPayees = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_payee_directory'").get(),
    )
    const payeeCols = hasLegacyPayees
      ? new Set(
          legacyDb.prepare<[], { name: string }>('PRAGMA table_info(fpgl_payee_directory)').all().map(c => c.name),
        )
      : new Set<string>()
    const hasPayeeStateTable = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_payee_directory_state'").get(),
    )
    const legacyPayees = hasLegacyPayees
      ? (payeeCols.has('state') && payeeCols.has('merged_into')
          ? legacyDb.prepare<[string], { source_uid: string; payee_name: string; payee_bank: string; payee_account: string }>(`
              SELECT source_uid, payee_name, payee_bank, payee_account
              FROM fpgl_payee_directory
              WHERE tenant_id = ?
                AND COALESCE(state, 'active') IN ('active', 'enabled')
                AND (merged_into IS NULL OR trim(merged_into) = '')
            `).all(unit.id)
          : hasPayeeStateTable
            ? legacyDb.prepare<[string], { source_uid: string; payee_name: string; payee_bank: string; payee_account: string }>(`
                SELECT p.source_uid, p.payee_name, p.payee_bank, p.payee_account
                FROM fpgl_payee_directory p
                LEFT JOIN fpgl_payee_directory_state s ON s.tenant_id = p.tenant_id AND s.source_uid = p.source_uid
                WHERE p.tenant_id = ? AND COALESCE(s.state, 'enabled') IN ('active', 'enabled') AND s.merged_into IS NULL
              `).all(unit.id)
            : legacyDb.prepare<[string], { source_uid: string; payee_name: string; payee_bank: string; payee_account: string }>(
                'SELECT source_uid, payee_name, payee_bank, payee_account FROM fpgl_payee_directory WHERE tenant_id = ?',
              ).all(unit.id))
      : []

    // 3. Sync un-imported captures (exclude desktop-imported, rejected, duplicate)
    const hasWorkflow = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_invoice_workflow'").get(),
    )
    const hasLegacyAtt = Boolean(
      legacyDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'fpgl_invoice_attachments'").get(),
    )
    const captures = legacyDb.prepare<[string], Record<string, unknown>>(`
      SELECT c.*${hasWorkflow ? ', w.finance_json AS workflow_finance_json' : ''}
      FROM fpgl_invoice_captures c
      ${hasWorkflow ? 'LEFT JOIN fpgl_invoice_workflow w ON w.capture_id = c.id AND w.tenant_id = c.tenant_id' : ''}
      WHERE c.tenant_id = ?
        AND COALESCE(c.status, 'pending') NOT IN ('imported', 'duplicate', 'rejected')
        AND (c.desktop_invoice_id IS NULL OR trim(c.desktop_invoice_id) = '')
      ORDER BY c.created_at ASC
    `).all(unit.id)

    const findLegacyAtt = hasLegacyAtt
      ? legacyDb.prepare<[string, string], { storage_key: string; file_name: string | null; mime_type: string | null; file_size: number | null; sha256: string | null }>(
          'SELECT storage_key, file_name, mime_type, file_size, sha256 FROM fpgl_invoice_attachments WHERE tenant_id = ? AND capture_id = ? ORDER BY created_at DESC LIMIT 1',
        )
      : null

    db.transaction(() => {
      if (includeDictionaries) {
        const insertSubj = db.prepare(`
          INSERT INTO fin_reimburse_subjects
            (uid, school_uid, name, dept_eco_class, default_summary, sort_order, is_common, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (school_uid, name) DO UPDATE SET
            dept_eco_class = CASE WHEN fin_reimburse_subjects.dept_eco_class = '' AND excluded.dept_eco_class <> '' THEN excluded.dept_eco_class ELSE fin_reimburse_subjects.dept_eco_class END,
            is_common = CASE WHEN excluded.is_common = 1 THEN 1 ELSE fin_reimburse_subjects.is_common END
        `)
        const deletedSubjects = readTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY)
        for (const s of legacySubjects) {
          const name = (s.name || '').trim()
          if (!name || deletedSubjects.has(name)) continue
          const info = insertSubj.run(
            randomUUID(),
            schoolUid,
            name,
            (s.dept_eco_class || '').trim(),
            (s.default_summary || '').trim() || defaultSubjectSummary(name),
            s.sort_order ?? 99,
            s.is_common ? 1 : 0,
            stamp,
            stamp,
          )
          if (info.changes > 0) syncedSubjects += 1
        }

        const insertPayee = db.prepare(`
          INSERT OR IGNORE INTO fin_bank_accounts
            (uid, school_uid, payee_name, payee_bank, payee_account, source_uid, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        const deletedPayees = readTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY)
        for (const p of legacyPayees) {
          const name = (p.payee_name || '').trim()
          const acct = (p.payee_account || '').replace(/[\s-]+/g, '')
          if (!name || !acct || deletedPayees.has(`acct:${acct}`) || (p.source_uid && deletedPayees.has(`src:${p.source_uid}`))) continue
          const info = insertPayee.run(randomUUID(), schoolUid, name, (p.payee_bank || '').trim(), acct, p.source_uid, stamp, stamp)
          if (info.changes > 0) syncedPayees += 1
        }
      }

      const alreadySyncedStmt = db.prepare<[string, string], { uid: string; status: string; payee_type: string | null; payee_bank: string | null; payee_account: string | null }>(
        'SELECT uid, status, payee_type, payee_bank, payee_account FROM fin_reimburse_invoices WHERE school_uid = ? AND mp_capture_id = ?',
      )

      const extractVerifyBank = (verifyRaw: unknown): { bank: string | null; account: string | null } => {
        if (typeof verifyRaw !== 'string' || !verifyRaw.trim()) return { bank: null, account: null }
        try {
          const parsed = JSON.parse(verifyRaw) as Record<string, unknown>
          const data = (parsed?.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>
          const info = (data?.info && typeof data.info === 'object' ? data.info : data) as Record<string, unknown>
          const raw = String(info?.salerBank ?? info?.sellerBank ?? info?.salerBankAccount ?? '').trim()
          if (!raw) return { bank: null, account: null }
          const m = /^(.*?)([0-9][0-9\s-]{7,})$/.exec(raw)
          if (m) {
            const bank = m[1].replace(/(?:开户行|银行账号|账号|[:：\s])+$/g, '').trim() || null
            const account = m[2].replace(/[\s-]+/g, '').trim() || null
            return { bank, account }
          }
          return { bank: raw, account: null }
        } catch {
          return { bank: null, account: null }
        }
      }

      for (const cap of captures) {
        const captureId = String(cap.id || '').trim()
        if (!captureId) continue
        const existingSynced = alreadySyncedStmt.get(schoolUid, captureId)
        if (existingSynced) {
          // Backfill bank/account from verify_raw if an earlier sync imported this pending vendor invoice without bank info
          if (
            existingSynced.status === '待报销' &&
            (existingSynced.payee_type ?? 'vendor') === 'vendor' &&
            (!existingSynced.payee_bank || !existingSynced.payee_account)
          ) {
            const vb = extractVerifyBank(cap.verify_raw)
            const nextBank = existingSynced.payee_bank || vb.bank
            const nextAcct = existingSynced.payee_account || vb.account
            if (nextBank !== existingSynced.payee_bank || nextAcct !== existingSynced.payee_account) {
              db.prepare(
                'UPDATE fin_reimburse_invoices SET payee_bank = ?, payee_account = ?, updated_at = ? WHERE uid = ? AND school_uid = ?',
              ).run(nextBank, nextAcct, stamp, existingSynced.uid, schoolUid)
            }
          }
          continue
        }

        let wf: Record<string, unknown> = {}
        if (typeof cap.workflow_finance_json === 'string' && cap.workflow_finance_json.trim()) {
          try {
            const parsed = JSON.parse(cap.workflow_finance_json)
            if (parsed && typeof parsed === 'object') wf = parsed as Record<string, unknown>
          } catch {
            wf = {}
          }
        }
        const merged = { ...cap, ...wf }
        const att = findLegacyAtt?.get(unit.id, captureId)
        const qrRaw = nullIfBlank(merged.qr_raw)
        const invoiceNo = nullIfBlank(merged.invoice_no)
        const invoiceCode = nullIfBlank(merged.invoice_code)
        const fileHash = nullIfBlank(att?.sha256)

        const hardHit = findHardDuplicate(schoolUid, { qrRaw, fileHash, invoiceNo, invoiceCode })
        if (hardHit) {
          skippedDuplicates += 1
          continue
        }

        const sellerName = nullIfBlank(merged.seller_name)
        const rawPayeeType = String(merged.payee_type || 'vendor').trim()
        const payeeType: 'vendor' | 'advance' | 'personal' =
          rawPayeeType === 'advance' || rawPayeeType === 'personal' ? rawPayeeType : 'vendor'
        const reimburserName = nullIfBlank(merged.reimburser_name)
        const payeeName = nullIfBlank(merged.payee_name) ?? (payeeType === 'advance' ? reimburserName : null) ?? sellerName
        const totalAmount = numOrNull(merged.total_amount)
        const payAmount = numOrNull(merged.pay_amount) ?? totalAmount
        const rawSubject = nullIfBlank(merged.account_subject ?? merged.reimbursement_subject)
        const subjectInfo = rawSubject ? findSubjectByName(schoolUid, rawSubject) : undefined

        let payeeBank = nullIfBlank(merged.payee_bank)
        let payeeAccount = nullIfBlank(merged.payee_account)?.replace(/[\s-]+/g, '') ?? null
        if (payeeType === 'vendor' && (!payeeBank || !payeeAccount)) {
          const vb = extractVerifyBank(cap.verify_raw)
          payeeBank = payeeBank || vb.bank
          payeeAccount = payeeAccount || vb.account
        }
        if (payeeName && (!payeeBank || !payeeAccount)) {
          const matchedBanks = findBanksByPayeeName(schoolUid, payeeName)
          if (matchedBanks.length === 1) {
            payeeBank = payeeBank || matchedBanks[0].payee_bank || null
            payeeAccount = payeeAccount || matchedBanks[0].payee_account || null
          }
        }

        const dateCandidate = nullIfBlank(merged.issue_date)
        const normDate = dateCandidate ? (parseInvoiceDate(dateCandidate).ok ? (parseInvoiceDate(dateCandidate) as { ok: true; value: string }).value : dateCandidate) : null
        const softHit = findSoftDuplicate(schoolUid, { payeeName, invoiceDate: normDate, payAmount })
        const seqNo = nextInvoiceSeqNo(schoolUid, stamp)
        const uid = randomUUID()

        db.prepare(`
          INSERT INTO fin_reimburse_invoices (
            uid, school_uid, seq_no, invoice_code, invoice_no, invoice_date, check_code,
            amount, tax_amount, total_amount, seller_name, seller_tax_no, buyer_name, buyer_tax_no,
            invoice_type, status, remark, notes, file_storage_key, file_name, file_mime_type, file_size, file_hash,
            dup_warning_uid, payee_name, payee_type, reimburser_name, pay_amount, payee_account, payee_bank,
            reimbursement_subject, dept_eco_class, summary, qr_raw, verify_status, amount_source, mp_capture_id,
            created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?,
            ?, '待报销', ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?, ?, ?, ?,
            ?, ?
          )
        `).run(
          uid,
          schoolUid,
          seqNo,
          invoiceCode,
          invoiceNo,
          normDate,
          nullIfBlank(merged.check_code),
          numOrNull(merged.amount_without_tax),
          numOrNull(merged.tax_amount),
          totalAmount,
          sellerName,
          nullIfBlank(merged.seller_tax_no),
          nullIfBlank(merged.buyer_name),
          nullIfBlank(merged.buyer_tax_no),
          nullIfBlank(merged.invoice_type) ?? '普通发票',
          nullIfBlank(merged.remark),
          nullIfBlank(merged.notes),
          att?.storage_key ? `legacy:${att.storage_key}` : null,
          att?.file_name ?? null,
          att?.mime_type ?? null,
          att?.file_size ?? null,
          fileHash,
          softHit?.uid ?? null,
          payeeName,
          payeeType,
          reimburserName,
          payAmount,
          payeeAccount,
          payeeBank,
          rawSubject,
          subjectInfo?.dept_eco_class || null,
          nullIfBlank(merged.summary) ?? (rawSubject ? (subjectInfo?.default_summary || defaultSubjectSummary(rawSubject)) : null),
          qrRaw,
          nullIfBlank(merged.verify_status) ?? (qrRaw ? 'auto' : 'manual'),
          qrRaw ? 'qr' : 'manual',
          captureId,
          String(cap.created_at || stamp),
          stamp,
        )
        syncedInvoices += 1
      }
    }).immediate()

    return { syncedInvoices, syncedPayees, syncedSubjects, skippedDuplicates }
  }

  // ---- Internal lookups & deduplication ----
  function nextInvoiceSeqNo(schoolUid: string, stamp: string): number {
    const month = stamp.slice(0, 7)
    const key = `invoice-registration-counter:${month}`
    const base = Number(month.slice(2).replace('-', '')) * 1000
    const lastUsed = db.prepare<[string, number, number], number | null>(`
      SELECT MAX(seq_no) FROM fin_reimburse_invoices
      WHERE school_uid = ? AND seq_no > ? AND seq_no <= ?
    `).pluck().get(schoolUid, base, base + 999) ?? base
    const stored = db.prepare<[string, string], string>(`
      SELECT value FROM fin_reimburse_settings WHERE school_uid = ? AND key = ?
    `).pluck().get(schoolUid, key)
    const seqNo = Math.max(lastUsed, stored === undefined ? base : Number(stored)) + 1
    if (!Number.isSafeInteger(seqNo) || seqNo > base + 999) {
      throw new Error('无法分配本月发票登记号，请核对编号计数及当月登记数量')
    }
    // Store the high-water mark in the same transaction as the invoice so deletion cannot release a number.
    db.prepare(`
      INSERT INTO fin_reimburse_settings (uid, school_uid, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(randomUUID(), schoolUid, key, String(seqNo), stamp)
    return seqNo
  }

  function findSubjectByName(schoolUid: string, name: string): SubjectRow | undefined {
    return db.prepare<[string, string], SubjectRow>(
      'SELECT * FROM fin_reimburse_subjects WHERE school_uid = ? AND name = ?',
    ).get(schoolUid, name.trim())
  }

  function findBanksByPayeeName(schoolUid: string, payeeName: string): BankAccountRow[] {
    return db.prepare<[string, string], BankAccountRow>(
      'SELECT * FROM fin_bank_accounts WHERE school_uid = ? AND trim(payee_name) = trim(?) ORDER BY updated_at DESC, uid DESC',
    ).all(schoolUid, payeeName)
  }

  function maybeRememberBankAccount(schoolUid: string, payeeName: string | null, payeeBank: string | null, payeeAccount: string | null, stamp: string): void {
    const name = (payeeName || '').trim()
    const bank = (payeeBank || '').trim()
    const acct = (payeeAccount || '').replace(/[\s-]+/g, '')
    if (!name || !bank || !acct) return
    db.prepare(`
      INSERT OR IGNORE INTO fin_bank_accounts
        (uid, school_uid, payee_name, payee_bank, payee_account, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(randomUUID(), schoolUid, name, bank, acct, stamp, stamp)
  }

  interface HardDupHit {
    layer: 'qr_raw' | 'file_hash' | 'invoice_no'
    existing: { uid: string; seq_no: number; invoice_no: string | null; payee_name: string | null; status: string; batch_no: string | null }
  }

  function findHardDuplicate(
    schoolUid: string,
    opts: {
      qrRaw?: string | null
      fileHash?: string | null
      invoiceNo?: string | null
      invoiceCode?: string | null
      excludeUid?: string | null
    },
  ): HardDupHit | null {
    const exclude = opts.excludeUid ?? ''
    const cols = 'uid, seq_no, invoice_no, payee_name, status, batch_no'

    const qr = nullIfBlank(opts.qrRaw)
    if (qr) {
      const hit = db.prepare<[string, string, string], HardDupHit['existing']>(
        `SELECT ${cols} FROM fin_reimburse_invoices WHERE school_uid = ? AND qr_raw = ? AND uid <> ? LIMIT 1`,
      ).get(schoolUid, qr, exclude)
      if (hit) return { layer: 'qr_raw', existing: hit }
    }

    const hash = nullIfBlank(opts.fileHash)
    if (hash) {
      const hit = db.prepare<[string, string, string], HardDupHit['existing']>(
        `SELECT ${cols} FROM fin_reimburse_invoices WHERE school_uid = ? AND file_hash = ? AND uid <> ? LIMIT 1`,
      ).get(schoolUid, hash, exclude)
      if (hit) return { layer: 'file_hash', existing: hit }
    }

    const no = nullIfBlank(opts.invoiceNo)
    if (no) {
      const code = nullIfBlank(opts.invoiceCode) ?? ''
      const hit = db.prepare<[string, string, string, string], HardDupHit['existing']>(
        `SELECT ${cols} FROM fin_reimburse_invoices WHERE school_uid = ? AND invoice_no = ? AND coalesce(invoice_code, '') = ? AND uid <> ? LIMIT 1`,
      ).get(schoolUid, no, code, exclude)
      if (hit) return { layer: 'invoice_no', existing: hit }
    }

    return null
  }

  function describeHardDuplicate(hit: HardDupHit): string {
    const reason = hit.layer === 'qr_raw' ? '二维码内容相同' : hit.layer === 'file_hash' ? '文件完全相同' : `发票号码 ${hit.existing.invoice_no} 已存在`
    const state = hit.existing.batch_no ? `已报销（批次 ${hit.existing.batch_no}）` : hit.existing.status
    return `重复发票拦截（${reason}）：与本校第 #${hit.existing.seq_no} 号发票（${hit.existing.payee_name || '未填收款人'}，${state}）重复`
  }

  function findSoftDuplicate(
    schoolUid: string,
    opts: { payeeName?: string | null; invoiceDate?: string | null; payAmount?: number | null; excludeUid?: string | null },
  ): { uid: string; seq_no: number; invoice_no: string | null; payee_name: string | null; status: string; batch_no: string | null; reimbursement_date: string | null } | null {
    const payee = nullIfBlank(opts.payeeName)
    const date = nullIfBlank(opts.invoiceDate)
    const amount = typeof opts.payAmount === 'number' && Number.isFinite(opts.payAmount) ? opts.payAmount : null
    if (!payee || !date || amount === null) return null
    const exclude = opts.excludeUid ?? ''
    return (
      db.prepare<[string, string, string, number, number, string], {
        uid: string; seq_no: number; invoice_no: string | null; payee_name: string | null; status: string; batch_no: string | null; reimbursement_date: string | null
      }>(`
        SELECT uid, seq_no, invoice_no, payee_name, status, batch_no, reimbursement_date
        FROM fin_reimburse_invoices
        WHERE school_uid = ? AND payee_name = ? AND invoice_date = ?
          AND pay_amount BETWEEN ? AND ?
          AND uid <> ?
        ORDER BY seq_no ASC LIMIT 1
      `).get(schoolUid, payee, date, amount - AMOUNT_EPSILON, amount + AMOUNT_EPSILON, exclude) ?? null
    )
  }

  function listSoftDuplicates(schoolUid: string, invoiceUid: string) {
    const row = db.prepare<[string, string], InvoiceRow>(
      'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, invoiceUid)
    if (!row) return { current: null, matches: [] }
    const actualPayee = displayActualPayee(row) || row.payee_name
    const amount = row.pay_amount ?? row.total_amount
    if (!actualPayee || !row.invoice_date || amount === null) {
      return { current: withInvoiceProgress(row), matches: [] }
    }
    const matches = db.prepare<[string, string, string, number, number, string], InvoiceRow>(`
      SELECT * FROM fin_reimburse_invoices
      WHERE school_uid = ? AND payee_name = ? AND invoice_date = ?
        AND pay_amount BETWEEN ? AND ?
        AND uid <> ?
      ORDER BY seq_no ASC
    `).all(schoolUid, actualPayee, row.invoice_date, amount - AMOUNT_EPSILON, amount + AMOUNT_EPSILON, invoiceUid)
    return { current: withInvoiceProgress(row), matches: matches.map(withInvoiceProgress) }
  }

  // ---- Bank Accounts CRUD ----
  function listBankAccounts(schoolUid: string, keyword = '', readOnly = false): BankAccountRow[] {
    if (!readOnly) ensureLegacyBootstrapped(schoolUid)
    const rows = db.prepare<[string], BankAccountRow>(
      'SELECT * FROM fin_bank_accounts WHERE school_uid = ? ORDER BY payee_name COLLATE NOCASE ASC, updated_at DESC',
    ).all(schoolUid)
    const kw = keyword.trim().toLowerCase()
    if (!kw) return rows
    return rows.filter(
      r => r.payee_name.toLowerCase().includes(kw) || r.payee_bank.toLowerCase().includes(kw) || r.payee_account.toLowerCase().includes(kw),
    )
  }

  function createBankAccount(schoolUid: string, payload: Record<string, unknown>): BankAccountRow {
    ensureSchoolInitialized(schoolUid)
    const payeeName = String(payload.payee_name ?? '').trim()
    const payeeBank = String(payload.payee_bank ?? '').trim()
    const payeeAccount = String(payload.payee_account ?? '').replace(/[\s-]+/g, '')
    if (!payeeName || !payeeAccount) throw new Error('收款人和银行账号不能为空')
    if (db.prepare('SELECT 1 FROM fin_bank_accounts WHERE school_uid = ? AND payee_account = ?').get(schoolUid, payeeAccount)) {
      throw new Error(`银行账号「${payeeAccount}」已存在于本校银行账号库中`)
    }
    const uid = randomUUID()
    const stamp = localText(now())
    db.transaction(() => {
      db.prepare(`
        INSERT INTO fin_bank_accounts (uid, school_uid, payee_name, payee_bank, payee_account, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(uid, schoolUid, payeeName, payeeBank, payeeAccount, stamp, stamp)
      const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY)
      if (tombstones.delete(`acct:${payeeAccount}`)) {
        writeTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY, tombstones, stamp)
      }
    }).immediate()
    return db.prepare<[string], BankAccountRow>('SELECT * FROM fin_bank_accounts WHERE uid = ?').get(uid)!
  }

  function updateBankAccount(schoolUid: string, uid: string, payload: Record<string, unknown>): BankAccountRow | null {
    const existing = db.prepare<[string, string], BankAccountRow>(
      'SELECT * FROM fin_bank_accounts WHERE uid = ? AND school_uid = ?',
    ).get(uid, schoolUid)
    if (!existing) return null
    const payeeName = String(payload.payee_name ?? existing.payee_name).trim()
    const payeeBank = String(payload.payee_bank ?? existing.payee_bank).trim()
    const payeeAccount = String(payload.payee_account ?? existing.payee_account).replace(/[\s-]+/g, '')
    if (!payeeName || !payeeAccount) throw new Error('收款人和银行账号不能为空')
    const dup = db.prepare<[string, string, string], { uid: string }>(
      'SELECT uid FROM fin_bank_accounts WHERE school_uid = ? AND payee_account = ? AND uid <> ?',
    ).get(schoolUid, payeeAccount, uid)
    if (dup) throw new Error(`银行账号「${payeeAccount}」与其他收款人记录冲突`)
    const stamp = localText(now())
    db.prepare(`
      UPDATE fin_bank_accounts SET payee_name = ?, payee_bank = ?, payee_account = ?, updated_at = ?
      WHERE uid = ? AND school_uid = ?
    `).run(payeeName, payeeBank, payeeAccount, stamp, uid, schoolUid)
    return db.prepare<[string], BankAccountRow>('SELECT * FROM fin_bank_accounts WHERE uid = ?').get(uid)!
  }

  function deleteBankAccount(schoolUid: string, uid: string): boolean {
    const existing = db.prepare<[string, string], BankAccountRow>(
      'SELECT * FROM fin_bank_accounts WHERE uid = ? AND school_uid = ?',
    ).get(uid, schoolUid)
    if (!existing) return false
    const stamp = localText(now())
    return db.transaction(() => {
      const ok = db.prepare('DELETE FROM fin_bank_accounts WHERE uid = ? AND school_uid = ?').run(uid, schoolUid).changes > 0
      if (ok) {
        const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY)
        if (existing.payee_account) tombstones.add(`acct:${existing.payee_account}`)
        if (existing.source_uid) tombstones.add(`src:${existing.source_uid}`)
        writeTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY, tombstones, stamp)
      }
      return ok
    }).immediate()
  }

  function importBankAccounts(schoolUid: string, rows: ReadonlyArray<BankAccountImportRow>): { created: number; updated: number } {
    ensureSchoolInitialized(schoolUid)
    const stamp = localText(now())
    let created = 0
    let updated = 0
    const findByAcct = db.prepare<[string, string], { uid: string }>(
      'SELECT uid FROM fin_bank_accounts WHERE school_uid = ? AND payee_account = ?',
    )
    const insertStmt = db.prepare(`
      INSERT INTO fin_bank_accounts (uid, school_uid, payee_name, payee_bank, payee_account, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const updateStmt = db.prepare(`
      UPDATE fin_bank_accounts SET payee_name = ?, payee_bank = ?, updated_at = ? WHERE uid = ?
    `)
    db.transaction(() => {
      const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY)
      let tombstonesChanged = false
      for (const row of rows) {
        const acct = row.payee_account.replace(/[\s-]+/g, '')
        const existing = findByAcct.get(schoolUid, acct)
        if (existing) {
          updateStmt.run(row.payee_name.trim(), row.payee_bank.trim(), stamp, existing.uid)
          updated += 1
        } else {
          insertStmt.run(randomUUID(), schoolUid, row.payee_name.trim(), row.payee_bank.trim(), acct, stamp, stamp)
          created += 1
        }
        if (tombstones.delete(`acct:${acct}`)) tombstonesChanged = true
      }
      if (tombstonesChanged) writeTombstoneSet(schoolUid, DELETED_LEGACY_PAYEES_KEY, tombstones, stamp)
    }).immediate()
    return { created, updated }
  }

  function batchSaveMissingBanks(
    schoolUid: string,
    rows: ReadonlyArray<{ payeeName: string; payeeBank: string; payeeAccount: string; bankAccountUid?: string }>,
  ): void {
    ensureSchoolInitialized(schoolUid)
    const stamp = localText(now())
    db.transaction(() => {
      for (const item of rows) {
        const name = String(item.payeeName ?? '').trim()
        const bank = String(item.payeeBank ?? '').trim()
        const acct = String(item.payeeAccount ?? '').replace(/[\s-]+/g, '')
        if (!name || !bank || !acct) throw new Error(`请完整填写「${name || '收款人'}」的开户行和银行账号`)
        if (item.bankAccountUid) {
          updateBankAccount(schoolUid, item.bankAccountUid, { payee_name: name, payee_bank: bank, payee_account: acct })
        } else {
          const existing = db.prepare<[string, string], { uid: string }>(
            'SELECT uid FROM fin_bank_accounts WHERE school_uid = ? AND payee_account = ?',
          ).get(schoolUid, acct)
          if (existing) {
            db.prepare('UPDATE fin_bank_accounts SET payee_name = ?, payee_bank = ?, updated_at = ? WHERE uid = ?')
              .run(name, bank, stamp, existing.uid)
          } else {
            db.prepare(`
              INSERT INTO fin_bank_accounts (uid, school_uid, payee_name, payee_bank, payee_account, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(randomUUID(), schoolUid, name, bank, acct, stamp, stamp)
          }
        }
      }
    }).immediate()
  }

  // ---- Account Subjects CRUD ----
  function listSubjects(schoolUid: string, readOnly = false): SubjectRow[] {
    if (!readOnly) ensureLegacyBootstrapped(schoolUid)
    return db.prepare<[string], SubjectRow>(
      'SELECT * FROM fin_reimburse_subjects WHERE school_uid = ? ORDER BY is_common DESC, sort_order ASC, name COLLATE NOCASE ASC',
    ).all(schoolUid)
  }

  function createSubject(schoolUid: string, payload: Record<string, unknown>): SubjectRow {
    ensureSchoolInitialized(schoolUid)
    const name = String(payload.name ?? '').trim()
    if (!name) throw new Error('科目名称不能为空')
    if (findSubjectByName(schoolUid, name)) throw new Error(`记账科目「${name}」已存在`)
    const deptEcoClass = String(payload.dept_eco_class ?? '').trim()
    const summary = String(payload.default_summary ?? '').trim() || defaultSubjectSummary(name)
    const maxOrder = db.prepare<[string], number | null>(
      'SELECT MAX(sort_order) FROM fin_reimburse_subjects WHERE school_uid = ?',
    ).pluck().get(schoolUid) ?? 0
    const sortOrder = Number.isInteger(Number(payload.sort_order)) && Number(payload.sort_order) > 0
      ? Number(payload.sort_order)
      : maxOrder + 1
    const isCommon = payload.is_common ? 1 : 0
    const uid = randomUUID()
    const stamp = localText(now())
    db.transaction(() => {
      db.prepare(`
        INSERT INTO fin_reimburse_subjects
          (uid, school_uid, name, dept_eco_class, default_summary, sort_order, is_common, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(uid, schoolUid, name, deptEcoClass, summary, sortOrder, isCommon, stamp, stamp)
      const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY)
      if (tombstones.delete(name)) {
        writeTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY, tombstones, stamp)
      }
    }).immediate()
    return db.prepare<[string], SubjectRow>('SELECT * FROM fin_reimburse_subjects WHERE uid = ?').get(uid)!
  }

  function updateSubject(schoolUid: string, uid: string, payload: Record<string, unknown>): SubjectRow | null {
    const existing = db.prepare<[string, string], SubjectRow>(
      'SELECT * FROM fin_reimburse_subjects WHERE uid = ? AND school_uid = ?',
    ).get(uid, schoolUid)
    if (!existing) return null
    const name = payload.name !== undefined ? String(payload.name).trim() : existing.name
    if (!name) throw new Error('科目名称不能为空')
    const dup = db.prepare<[string, string, string], { uid: string }>(
      'SELECT uid FROM fin_reimburse_subjects WHERE school_uid = ? AND name = ? AND uid <> ?',
    ).get(schoolUid, name, uid)
    if (dup) throw new Error(`记账科目「${name}」已存在`)
    const deptEcoClass = payload.dept_eco_class !== undefined ? String(payload.dept_eco_class).trim() : existing.dept_eco_class
    const summary = payload.default_summary !== undefined
      ? (String(payload.default_summary).trim() || defaultSubjectSummary(name))
      : existing.default_summary
    const sortOrder = payload.sort_order !== undefined && Number.isInteger(Number(payload.sort_order)) && Number(payload.sort_order) > 0
      ? Number(payload.sort_order)
      : existing.sort_order
    const isCommon = payload.is_common !== undefined ? (payload.is_common ? 1 : 0) : existing.is_common
    const stamp = localText(now())
    db.transaction(() => {
      db.prepare(`
        UPDATE fin_reimburse_subjects
        SET name = ?, dept_eco_class = ?, default_summary = ?, sort_order = ?, is_common = ?, updated_at = ?
        WHERE uid = ? AND school_uid = ?
      `).run(name, deptEcoClass, summary, sortOrder, isCommon, stamp, uid, schoolUid)
      if (name !== existing.name) {
        const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY)
        tombstones.add(existing.name)
        tombstones.delete(name)
        writeTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY, tombstones, stamp)
      }
    }).immediate()
    return db.prepare<[string], SubjectRow>('SELECT * FROM fin_reimburse_subjects WHERE uid = ?').get(uid)!
  }

  function deleteSubject(schoolUid: string, uid: string): boolean {
    const existing = db.prepare<[string, string], SubjectRow>(
      'SELECT * FROM fin_reimburse_subjects WHERE uid = ? AND school_uid = ?',
    ).get(uid, schoolUid)
    if (!existing) return false
    const stamp = localText(now())
    return db.transaction(() => {
      const ok = db.prepare('DELETE FROM fin_reimburse_subjects WHERE uid = ? AND school_uid = ?').run(uid, schoolUid).changes > 0
      if (ok) {
        const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY)
        tombstones.add(existing.name)
        writeTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY, tombstones, stamp)
      }
      return ok
    }).immediate()
  }

  function importSubjects(schoolUid: string, rows: ReadonlyArray<SubjectImportRow>): { created: number; updated: number } {
    ensureSchoolInitialized(schoolUid)
    const stamp = localText(now())
    let created = 0
    let updated = 0
    db.transaction(() => {
      const tombstones = readTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY)
      let tombstonesChanged = false
      for (const row of rows) {
        const existing = findSubjectByName(schoolUid, row.name)
        if (existing) {
          db.prepare(`
            UPDATE fin_reimburse_subjects
            SET dept_eco_class = ?, default_summary = ?, sort_order = ?, is_common = ?, updated_at = ?
            WHERE uid = ?
          `).run(row.dept_eco_class, row.default_summary, row.sort_order, row.is_common, stamp, existing.uid)
          updated += 1
        } else {
          db.prepare(`
            INSERT INTO fin_reimburse_subjects
              (uid, school_uid, name, dept_eco_class, default_summary, sort_order, is_common, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(randomUUID(), schoolUid, row.name, row.dept_eco_class, row.default_summary, row.sort_order, row.is_common, stamp, stamp)
          created += 1
        }
        if (tombstones.delete(row.name)) tombstonesChanged = true
      }
      if (tombstonesChanged) writeTombstoneSet(schoolUid, DELETED_LEGACY_SUBJECTS_KEY, tombstones, stamp)
    }).immediate()
    return { created, updated }
  }

  // ---- Invoices CRUD, Upload/Parse & Workbook Import ----
  function listInvoices(
    schoolUid: string,
    filter: { status?: 'pending' | 'archived' | 'all'; keyword?: string; batchNo?: string; year?: string; month?: string; readOnly?: boolean } = {},
  ) {
    if (!filter.readOnly) {
      if (!ensureLegacyBootstrapped(schoolUid)) {
        syncFromLegacyInvoiceDb(schoolUid, { includeDictionaries: false })
      }
    }
    const clauses = ['school_uid = ?']
    const params: unknown[] = [schoolUid]

    if (filter.status === 'pending' || !filter.status) {
      clauses.push("status = '待报销'")
    } else if (filter.status === 'archived') {
      clauses.push("status = '已报销'")
    }
    if (filter.batchNo?.trim()) {
      clauses.push('batch_no = ?')
      params.push(filter.batchNo.trim())
    }
    if (filter.month?.trim()) {
      clauses.push('substr(coalesce(reimbursement_date, invoice_date, created_at), 1, 7) = ?')
      params.push(filter.month.trim())
    } else if (filter.year?.trim()) {
      clauses.push('substr(coalesce(reimbursement_date, invoice_date, created_at), 1, 4) = ?')
      params.push(filter.year.trim())
    }
    if (filter.keyword?.trim()) {
      const kw = `%${filter.keyword.trim()}%`
      clauses.push(`(
        coalesce(invoice_no, '') LIKE ? OR
        coalesce(seller_name, '') LIKE ? OR
        coalesce(payee_name, '') LIKE ? OR
        coalesce(reimburser_name, '') LIKE ? OR
        coalesce(reimbursement_subject, '') LIKE ? OR
        coalesce(summary, '') LIKE ? OR
        coalesce(batch_no, '') LIKE ? OR
        CAST(seq_no AS TEXT) = ?
      )`)
      params.push(kw, kw, kw, kw, kw, kw, kw, filter.keyword.trim().replace(/^#/, ''))
    }

    const rows = db.prepare<unknown[], InvoiceRow>(
      `SELECT * FROM fin_reimburse_invoices WHERE ${clauses.join(' AND ')} ORDER BY seq_no DESC`,
    ).all(...params)

    return rows.map(row => ({
      ...withInvoiceProgress(row),
      actual_payee: displayActualPayee(row),
      has_attachment: Boolean(row.file_storage_key && resolveStoredFilePath(row.file_storage_key)),
    }))
  }

  function getInvoice(schoolUid: string, uid: string) {
    const row = db.prepare<[string, string], InvoiceRow>(
      'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, uid)
    if (!row) return null
    return {
      ...withInvoiceProgress(row),
      actual_payee: displayActualPayee(row),
      has_attachment: Boolean(row.file_storage_key && resolveStoredFilePath(row.file_storage_key)),
    }
  }

  function prepareInvoicePayload(
    schoolUid: string,
    payload: Record<string, unknown>,
    excludeUid?: string,
    allowMissingRequired = false,
  ) {
    const rawPayeeType = String(payload.payee_type ?? 'vendor').trim()
    const payeeType: 'vendor' | 'advance' | 'personal' =
      rawPayeeType === 'advance' || rawPayeeType === 'personal' ? rawPayeeType : 'vendor'
    const sellerName = nullIfBlank(payload.seller_name)
    const reimburserName = nullIfBlank(payload.reimburser_name)
    const explicitPayee = nullIfBlank(payload.payee_name)
    const payeeName = payeeType === 'advance' ? (reimburserName ?? explicitPayee ?? sellerName) : (explicitPayee ?? sellerName)

    const rawDate = payload.invoice_date ?? payload.issue_date
    let invoiceDate: string | null = null
    if (rawDate !== undefined && rawDate !== null && String(rawDate).trim() !== '') {
      const parsedDate = parseInvoiceDate(rawDate, new Date(now()))
      if (!parsedDate.ok) throw new Error(parsedDate.message)
      invoiceDate = parsedDate.value
    } else if (!allowMissingRequired) {
      throw new Error('请填写开票日期（如 2026-09-15 或 20260915）')
    }

    const totalAmount = numOrNull(payload.total_amount)
    const payAmount = numOrNull(payload.pay_amount) ?? totalAmount
    if (!allowMissingRequired) {
      if (!payeeName) throw new Error(payeeType === 'advance' ? '请填写实际报销人姓名' : '请填写收款人名称')
      if (payAmount === null || payAmount <= 0) throw new Error('支付金额必须大于 0')
    }

    const invoiceNo = nullIfBlank(payload.invoice_no)
    const invoiceCode = nullIfBlank(payload.invoice_code)
    const qrRaw = nullIfBlank(payload.qr_raw)
    const fileHash = nullIfBlank(payload.file_hash)

    const hardHit = findHardDuplicate(schoolUid, { qrRaw, fileHash, invoiceNo, invoiceCode, excludeUid })
    if (hardHit) throw new Error(describeHardDuplicate(hardHit))

    const subject = nullIfBlank(payload.reimbursement_subject ?? payload.account_subject)
    const subjectRow = subject ? findSubjectByName(schoolUid, subject) : undefined
    const deptEcoClass = nullIfBlank(payload.dept_eco_class) ?? (subjectRow?.dept_eco_class ? subjectRow.dept_eco_class : null)
    const summary = nullIfBlank(payload.summary) ?? (subject ? (subjectRow?.default_summary || defaultSubjectSummary(subject)) : null)

    let payeeBank = nullIfBlank(payload.payee_bank)
    let payeeAccount = nullIfBlank(payload.payee_account)?.replace(/[\s-]+/g, '') ?? null
    if (payeeName && (!payeeBank || !payeeAccount)) {
      const matched = findBanksByPayeeName(schoolUid, payeeName)
      if (matched.length === 1) {
        payeeBank = payeeBank ?? (matched[0].payee_bank || null)
        payeeAccount = payeeAccount ?? (matched[0].payee_account || null)
      }
    }

    const softHit = findSoftDuplicate(schoolUid, { payeeName, invoiceDate, payAmount, excludeUid })

    return {
      invoice_code: invoiceCode,
      invoice_no: invoiceNo,
      invoice_date: invoiceDate,
      check_code: nullIfBlank(payload.check_code),
      amount: numOrNull(payload.amount),
      tax_amount: numOrNull(payload.tax_amount),
      total_amount: totalAmount ?? payAmount,
      seller_name: sellerName ?? (payeeType === 'vendor' ? payeeName : null),
      seller_tax_no: nullIfBlank(payload.seller_tax_no),
      buyer_name: nullIfBlank(payload.buyer_name),
      buyer_tax_no: nullIfBlank(payload.buyer_tax_no),
      invoice_type: nullIfBlank(payload.invoice_type) ?? '普通发票',
      remark: nullIfBlank(payload.remark),
      notes: nullIfBlank(payload.notes),
      dup_warning_uid: softHit?.uid ?? null,
      payee_name: payeeName,
      payee_type: payeeType,
      reimburser_name: reimburserName,
      pay_amount: payAmount,
      payee_account: payeeAccount,
      payee_bank: payeeBank,
      reimbursement_subject: subject,
      dept_eco_class: deptEcoClass,
      summary,
      qr_raw: qrRaw,
      drawer: nullIfBlank(payload.drawer),
      verify_status: nullIfBlank(payload.verify_status) ?? 'manual',
      verify_source: nullIfBlank(payload.verify_source) ?? '["manual"]',
      amount_source: nullIfBlank(payload.amount_source) ?? 'manual',
      payee_match_status: nullIfBlank(payload.payee_match_status),
      confidence: typeof payload.confidence === 'number' ? payload.confidence : null,
      ocr_raw: typeof payload.ocr_raw === 'string' && payload.ocr_raw.trim() ? payload.ocr_raw : null,
    }
  }

  function createInvoice(schoolUid: string, accountUid: string | null, payload: Record<string, unknown>) {
    ensureSchoolInitialized(schoolUid)
    const stamp = localText(now())
    const prepared = prepareInvoicePayload(schoolUid, payload)
    const uid = randomUUID()
    db.transaction(() => {
      const seqNo = nextInvoiceSeqNo(schoolUid, stamp)
      db.prepare(`
        INSERT INTO fin_reimburse_invoices (
          uid, school_uid, seq_no, invoice_code, invoice_no, invoice_date, check_code,
          amount, tax_amount, total_amount, seller_name, seller_tax_no, buyer_name, buyer_tax_no,
          invoice_type, status, remark, notes, dup_warning_uid,
          payee_name, payee_type, reimburser_name, pay_amount, payee_account, payee_bank,
          reimbursement_subject, dept_eco_class, summary, qr_raw, drawer,
          verify_status, verify_source, amount_source, payee_match_status, confidence, ocr_raw,
          created_by_account_uid, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, '待报销', ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?
        )
      `).run(
        uid,
        schoolUid,
        seqNo,
        prepared.invoice_code,
        prepared.invoice_no,
        prepared.invoice_date,
        prepared.check_code,
        prepared.amount,
        prepared.tax_amount,
        prepared.total_amount,
        prepared.seller_name,
        prepared.seller_tax_no,
        prepared.buyer_name,
        prepared.buyer_tax_no,
        prepared.invoice_type,
        prepared.remark,
        prepared.notes,
        prepared.dup_warning_uid,
        prepared.payee_name,
        prepared.payee_type,
        prepared.reimburser_name,
        prepared.pay_amount,
        prepared.payee_account,
        prepared.payee_bank,
        prepared.reimbursement_subject,
        prepared.dept_eco_class,
        prepared.summary,
        prepared.qr_raw,
        prepared.drawer,
        prepared.verify_status,
        prepared.verify_source,
        prepared.amount_source,
        prepared.payee_match_status,
        prepared.confidence,
        prepared.ocr_raw,
        accountUid,
        stamp,
        stamp,
      )
      maybeRememberBankAccount(schoolUid, prepared.payee_name, prepared.payee_bank, prepared.payee_account, stamp)
    }).immediate()
    return getInvoice(schoolUid, uid)!
  }

  function batchCreateInvoices(schoolUid: string, accountUid: string | null, items: ReadonlyArray<Record<string, unknown>>) {
    if (!items.length) throw new Error('请至少填写一条发票记录')
    ensureSchoolInitialized(schoolUid)
    const createdUids: string[] = []
    db.transaction(() => {
      for (let i = 0; i < items.length; i += 1) {
        try {
          const created = createInvoice(schoolUid, accountUid, items[i])
          createdUids.push(created.uid)
        } catch (error) {
          throw new Error(`第 ${i + 1} 行：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }).immediate()
    return createdUids.map(uid => getInvoice(schoolUid, uid)!)
  }

  function updateInvoice(schoolUid: string, uid: string, payload: Record<string, unknown>) {
    const existing = db.prepare<[string, string], InvoiceRow>(
      'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, uid)
    if (!existing) return null
    if (existing.status === '已报销') {
      throw new Error('该发票已报完归档，如需修改请先在「已报发票」页面撤销对应报账批次')
    }
    const progress = invoiceProgress(existing)
    const mergedInput: Record<string, unknown> = {
      ...existing,
      ...payload,
    }
    const prepared = prepareInvoicePayload(schoolUid, mergedInput, uid)
    if (prepared.pay_amount !== null && moneyCents(prepared.pay_amount) < progress.used) {
      throw new Error(`该发票已有分批报账记录（已报 ${(progress.used / 100).toFixed(2)} 元），支付金额不能低于累计已报金额`)
    }
    const stamp = localText(now())
    const nextStatus = prepared.pay_amount !== null && progress.used > 0 && moneyCents(prepared.pay_amount) === progress.used
      ? '已报销'
      : '待报销'

    db.transaction(() => {
      db.prepare(`
        UPDATE fin_reimburse_invoices SET
          invoice_code = ?, invoice_no = ?, invoice_date = ?, check_code = ?,
          amount = ?, tax_amount = ?, total_amount = ?, seller_name = ?, seller_tax_no = ?,
          buyer_name = ?, buyer_tax_no = ?, invoice_type = ?, status = ?, remark = ?, notes = ?,
          dup_warning_uid = ?, payee_name = ?, payee_type = ?, reimburser_name = ?,
          pay_amount = ?, payee_account = ?, payee_bank = ?,
          reimbursement_subject = ?, dept_eco_class = ?, summary = ?, drawer = ?,
          payee_match_status = ?, updated_at = ?
        WHERE uid = ? AND school_uid = ?
      `).run(
        prepared.invoice_code,
        prepared.invoice_no,
        prepared.invoice_date,
        prepared.check_code,
        prepared.amount,
        prepared.tax_amount,
        prepared.total_amount,
        prepared.seller_name,
        prepared.seller_tax_no,
        prepared.buyer_name,
        prepared.buyer_tax_no,
        prepared.invoice_type,
        nextStatus,
        prepared.remark,
        prepared.notes,
        prepared.dup_warning_uid,
        prepared.payee_name,
        prepared.payee_type,
        prepared.reimburser_name,
        prepared.pay_amount,
        prepared.payee_account,
        prepared.payee_bank,
        prepared.reimbursement_subject,
        prepared.dept_eco_class,
        prepared.summary,
        prepared.drawer,
        prepared.payee_match_status,
        stamp,
        uid,
        schoolUid,
      )
      // Resolve bank_conflict note once finance confirms & saves matching account
      if (prepared.payee_name && prepared.payee_bank && prepared.payee_account) {
        maybeRememberBankAccount(schoolUid, prepared.payee_name, prepared.payee_bank, prepared.payee_account, stamp)
      }
    }).immediate()
    return getInvoice(schoolUid, uid)!
  }

  function deleteInvoice(schoolUid: string, uid: string): boolean {
    const existing = db.prepare<[string, string], InvoiceRow>(
      'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, uid)
    if (!existing) return false
    const hasActiveInstallment = invoiceInstallments(existing).some(entry => !entry.cancelled)
    if (existing.status === '已报销' || hasActiveInstallment) {
      throw new Error('该发票已进入报账批次，不能直接删除；请先在「已报发票」撤销对应批次')
    }
    db.prepare('UPDATE fin_reimburse_invoices SET dup_warning_uid = NULL WHERE school_uid = ? AND dup_warning_uid = ?').run(schoolUid, uid)
    const deleted = db.prepare('DELETE FROM fin_reimburse_invoices WHERE uid = ? AND school_uid = ?').run(uid, schoolUid).changes > 0
    if (deleted && existing.mp_capture_id && options.legacyInvoiceDb) {
      try {
        options.legacyInvoiceDb
          .prepare(
            "UPDATE fpgl_invoice_captures SET status = 'rejected' WHERE id = ? AND COALESCE(status, 'pending') NOT IN ('imported', 'rejected')",
          )
          .run(existing.mp_capture_id)
      } catch {
        // Ignore if legacy table is unavailable
      }
    }
    if (deleted && existing.file_storage_key && !existing.file_storage_key.startsWith('legacy:')) {
      const fullPath = resolveStoredFilePath(existing.file_storage_key)
      if (fullPath) {
        try { unlinkSync(fullPath) } catch { /* ignore */ }
      }
    }
    return deleted
  }

  function attachInvoiceFile(schoolUid: string, uid: string, fileName: string, data: Buffer) {
    const existing = db.prepare<[string, string], InvoiceRow>(
      'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, uid)
    if (!existing) return null
    const hasActiveInstallment = invoiceInstallments(existing).some(entry => !entry.cancelled)
    if (existing.status === '已报销' || existing.archived === 1 || hasActiveInstallment) {
      throw new Error('该发票已进入报账批次或已报完归档，不能替换电子附件；如需修改请先在「已报发票」撤销对应报账批次')
    }
    const fileHash = createHash('sha256').update(data).digest('hex')
    const hardHit = findHardDuplicate(schoolUid, { fileHash, excludeUid: uid })
    if (hardHit) throw new Error(describeHardDuplicate(hardHit))
    const oldKey = existing.file_storage_key
    const saved = saveAttachmentBytes(schoolUid, uid, fileName, data)
    const stamp = localText(now())
    db.prepare(`
      UPDATE fin_reimburse_invoices
      SET file_storage_key = ?, file_name = ?, file_mime_type = ?, file_size = ?, file_hash = ?, updated_at = ?
      WHERE uid = ? AND school_uid = ?
    `).run(saved.storageKey || null, fileName, saved.mimeType, data.length, saved.fileHash, stamp, uid, schoolUid)
    if (oldKey && !oldKey.startsWith('legacy:') && oldKey !== saved.storageKey) {
      const oldPath = resolveStoredFilePath(oldKey)
      if (oldPath) {
        try { unlinkSync(oldPath) } catch { /* ignore */ }
      }
    }
    return getInvoice(schoolUid, uid)
  }

  async function uploadAndProcessInvoiceFile(
    schoolUid: string,
    accountUid: string | null,
    fileName: string,
    data: Buffer,
  ): Promise<{
    fileName: string
    kind: 'invoice-saved' | 'spreadsheet-imported' | 'rejected'
    message: string
    invoice?: ReturnType<typeof getInvoice>
    importedCount?: number
    errors?: string[]
  }> {
    ensureSchoolInitialized(schoolUid)
    const lower = fileName.toLowerCase()
    const magic = data.subarray(0, 8).toString('hex')

    if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv') || magic === 'd0cf11e0a1b11ae1') {
      return {
        fileName,
        kind: 'rejected',
        message: '发票登记不支持上传 Excel 表格，请上传 PDF、OFD 或图片电子发票（多张手工登记请点「批量录入」）',
      }
    }

    // Electronic invoice or image file (.pdf / .ofd / image)
    const fileHash = createHash('sha256').update(data).digest('hex')
    const hashHit = findHardDuplicate(schoolUid, { fileHash })
    if (hashHit) {
      return { fileName, kind: 'rejected', message: describeHardDuplicate(hashHit) }
    }

    const { sniff, merged } = await parseInvoiceBuffer(data, fileName)
    if (!sniff.isPdf && !sniff.isOfd && !sniff.isImage) {
      return { fileName, kind: 'rejected', message: '仅支持上传 PDF、OFD 或图片（PNG/JPG/BMP/WEBP）电子发票' }
    }

    const mapped = mapParserFieldsToInvoice(merged.fields, merged as unknown as Record<string, unknown>)
    const candidateSeller = typeof mapped.seller_name === 'string' ? mapped.seller_name : ''
    const bankMatches = candidateSeller ? findBanksByPayeeName(schoolUid, candidateSeller) : []
    applyParsedInvoiceDefaults(mapped, merged.fields, bankMatches)

    const noHit = findHardDuplicate(schoolUid, {
      invoiceNo: typeof mapped.invoice_no === 'string' ? mapped.invoice_no : null,
      invoiceCode: typeof mapped.invoice_code === 'string' ? mapped.invoice_code : null,
    })
    if (noHit) {
      return { fileName, kind: 'rejected', message: describeHardDuplicate(noHit) }
    }

    const uid = randomUUID()
    const stamp = localText(now())
    const ocrRaw = JSON.stringify({
      steps: merged.results.map(r => ({
        step: r.source,
        status: Object.keys(r.fields || {}).length > 0 ? ((r.errors?.length ?? 0) > 0 ? 'partial' : 'success') : 'fail',
        fields: r.fields,
        confidence: r.confidence,
        errors: r.errors,
      })),
      merged: merged.fields,
      tier: merged.meta?.tier,
    })

    const prepared = prepareInvoicePayload(
      schoolUid,
      {
        ...mapped,
        file_hash: fileHash,
        amount_source: sniff.isPdf || sniff.isOfd ? 'structured' : 'manual',
        ocr_raw: ocrRaw,
      },
      undefined,
      true, // Allow partial/image upload to land in pending table so user can complete missing fields next to preview
    )

    // Buyer mismatch hint against school name
    const school = readSchool.get(schoolUid)
    let notes = prepared.notes
    if (school && prepared.buyer_name && !prepared.buyer_name.includes(school.name) && !school.name.includes(prepared.buyer_name)) {
      const warn = `[购方名称提醒] 票面购方为「${prepared.buyer_name}」，与本校名称「${school.name}」不一致，请核对`
      notes = notes ? `${warn}\n${notes}` : warn
    }

    const savedFile = saveAttachmentBytes(schoolUid, uid, fileName, data)
    try {
    db.transaction(() => {
      const seqNo = nextInvoiceSeqNo(schoolUid, stamp)
      db.prepare(`
        INSERT INTO fin_reimburse_invoices (
          uid, school_uid, seq_no, invoice_code, invoice_no, invoice_date, check_code,
          amount, tax_amount, total_amount, seller_name, seller_tax_no, buyer_name, buyer_tax_no,
          invoice_type, status, remark, notes, file_storage_key, file_name, file_mime_type, file_size, file_hash,
          dup_warning_uid, payee_name, payee_type, reimburser_name, pay_amount, payee_account, payee_bank,
          reimbursement_subject, dept_eco_class, summary, qr_raw, drawer,
          verify_status, verify_source, amount_source, payee_match_status, confidence, ocr_raw,
          created_by_account_uid, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, '待报销', ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?
        )
      `).run(
        uid,
        schoolUid,
        seqNo,
        prepared.invoice_code,
        prepared.invoice_no,
        prepared.invoice_date,
        prepared.check_code,
        prepared.amount,
        prepared.tax_amount,
        prepared.total_amount,
        prepared.seller_name,
        prepared.seller_tax_no,
        prepared.buyer_name,
        prepared.buyer_tax_no,
        prepared.invoice_type,
        prepared.remark,
        notes,
        savedFile.storageKey || null,
        fileName,
        savedFile.mimeType,
        data.length,
        fileHash,
        prepared.dup_warning_uid,
        prepared.payee_name,
        prepared.payee_type,
        prepared.reimburser_name,
        prepared.pay_amount,
        prepared.payee_account,
        prepared.payee_bank,
        prepared.reimbursement_subject,
        prepared.dept_eco_class,
        prepared.summary,
        prepared.qr_raw,
        prepared.drawer,
        prepared.verify_status,
        prepared.verify_source,
        prepared.amount_source,
        prepared.payee_match_status,
        prepared.confidence,
        prepared.ocr_raw,
        accountUid,
        stamp,
        stamp,
      )
      if (prepared.payee_name && prepared.payee_bank && prepared.payee_account && prepared.payee_match_status !== 'bank_conflict') {
        maybeRememberBankAccount(schoolUid, prepared.payee_name, prepared.payee_bank, prepared.payee_account, stamp)
      }
    }).immediate()
    } catch (err) {
      if (savedFile.storageKey) {
        const orphan = resolveStoredFilePath(savedFile.storageKey)
        if (orphan) {
          try { unlinkSync(orphan) } catch { /* ignore */ }
        }
      }
      throw err
    }

    const created = getInvoice(schoolUid, uid)!
    const needsManual = !created.payee_name || !created.pay_amount || !created.invoice_date
    return {
      fileName,
      kind: 'invoice-saved',
      invoice: created,
      message: needsManual
        ? `已保存附件（第 #${created.seq_no} 号），部分字段未能自动提取，请点击编辑对照预览补全`
        : `已自动解析入库（第 #${created.seq_no} 号 · ${created.payee_name} · ¥${Number(created.pay_amount || 0).toFixed(2)}）`,
    }
  }

  function readInvoiceAttachment(schoolUid: string, uid: string): { filePath: string; fileName: string; mimeType: string } | null {
    const row = db.prepare<[string, string], { file_storage_key: string | null; file_name: string | null; file_mime_type: string | null }>(
      'SELECT file_storage_key, file_name, file_mime_type FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).get(schoolUid, uid)
    if (!row?.file_storage_key) return null
    const filePath = resolveStoredFilePath(row.file_storage_key)
    if (!filePath) return null
    return {
      filePath,
      fileName: row.file_name || 'invoice',
      mimeType: row.file_mime_type || safeMimeForExt(extname(filePath)),
    }
  }

  // ---- Batch Reimbursement Engine (Invoices + Travel unified) ----
  function requireSchoolReimbursementUnit(schoolUid: string): { unitCode: string; unitName: string; unitShort: string } {
    const school = readSchool.get(schoolUid)
    if (!school) throw new Error('学校不存在或已停用')
    const unitCode = (readFinanceCode.get(schoolUid) ?? '').trim()
    if (!/^\d{6}$/.test(unitCode)) {
      throw new Error('本校尚未配置 6 位财政单位编码，请先联系管理员补填 6 位财政编码后再生成报账表')
    }
    return {
      unitCode,
      unitName: school.name.trim(),
      unitShort: school.name.trim(),
    }
  }

  function nextBatchNo(schoolUid: string, dateStr: string): string {
    const prefix = String(dateStr || '').replace(/-/g, '')
    if (!/^\d{8}$/.test(prefix)) throw new Error('报账日期格式无效（应为 YYYY-MM-DD）')
    const row = db.prepare<[string, string, string, string, string], { max_no: string | null }>(`
      SELECT MAX(batch_no) AS max_no
      FROM (
        SELECT batch_no FROM fin_reimburse_invoices WHERE school_uid = ?
        UNION ALL
        SELECT batch_no FROM fin_reimburse_batches WHERE school_uid = ?
        UNION ALL
        SELECT batch_no FROM fin_reimburse_source_items WHERE school_uid = ?
        UNION ALL
        SELECT batch_no FROM travel_applications WHERE school_uid = ?
      )
      WHERE batch_no LIKE ?
    `).get(schoolUid, schoolUid, schoolUid, schoolUid, `${prefix}%`)
    if (!row?.max_no) return `${prefix}001`
    const seq = Number.parseInt(String(row.max_no).slice(-3), 10) + 1
    if (!Number.isFinite(seq) || seq > 999) throw new Error('当天报账批次已达 999 批上限')
    return `${prefix}${String(seq).padStart(3, '0')}`
  }

  function computeFingerprint(date: string, batchNo: string, detailRows: unknown, importRows: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify([date, batchNo, detailRows, importRows]))
      .digest('hex')
  }

  function assemblePackage(input: {
    batchNo: string
    date: string
    sourceKind: 'invoice' | 'travel'
    unit: { unitCode: string; unitName: string; unitShort: string }
    detailRows: ReimbursementPackageDetailRow[]
    errors: string[]
    lookupDeptEcoClass: (subjectName: string) => string
    missingBanks?: ReimbursementPackageData['missingBanks']
  }): ReimbursementPackageData {
    const { batchNo, date, sourceKind, unit, detailRows, errors, lookupDeptEcoClass, missingBanks } = input
    const voucherMap = new Map<string, { reimbursementSubject: string; amount: number; deptEcoClass: string; summary: string }>()
    for (const row of detailRows) {
      const key = row.reimbursementSubject || '未分类'
      const current = voucherMap.get(key) || {
        reimbursementSubject: key,
        amount: 0,
        deptEcoClass: row.deptEcoClass,
        summary: row.summary,
      }
      current.amount = Math.round((current.amount + Number(row.amount || 0)) * 100) / 100
      voucherMap.set(key, current)
    }
    const voucherRows = Array.from(voucherMap.values()).map((row, index) => ({ seq: index + 1, ...row }))
    const mappingResults = detailRows.map(row =>
      mapSubjectForIntegratedImport(row.reimbursementSubject, row.deptEcoClass, lookupDeptEcoClass),
    )
    const importRows = detailRows.map((row, index) => ({
      '*单位代码': unit.unitCode,
      '*单位名称': unit.unitName,
      '*部门经济科目代码': mappingResults[index].deptEcoClass,
      '*部门经济科目名称': mappingResults[index].subject,
      '摘要': row.summary,
      '*金额': row.amount,
      '*收款账户名称': row.payeeName,
      '*收款账户开户行': row.payeeBank,
      '*收款账户账号': row.payeeAccount,
      '经办人': '',
      '审核人': '',
      '支付业务类型': '',
      '确认不是政府采购项目支付': '是',
    }))

    const strippedDetails = detailRows.map(({ notes: _notes, ...rest }) => rest)
    const reportFingerprint = computeFingerprint(date, batchNo, strippedDetails, importRows)
    const totalAmount = Math.round(detailRows.reduce((sum, row) => sum + Math.round(Number(row.amount || 0) * 100), 0)) / 100

    return {
      batchNo,
      date,
      sourceKind,
      unitCode: unit.unitCode,
      unitName: unit.unitName,
      unitShort: unit.unitShort,
      count: detailRows.length,
      totalAmount,
      detailRows,
      voucherRows,
      importHeaders: IMPORT_HEADERS,
      importRows,
      mappingNotes: buildIntegratedMappingNotes(mappingResults, detailRows.map(r => r.amount)),
      errors,
      reportFingerprint,
      ...(missingBanks ? { missingBanks } : {}),
    }
  }

  function buildInvoicePackageInternal(
    schoolUid: string,
    invoiceUids: ReadonlyArray<string>,
    dateStr: string,
    batchNo: string,
    overrides: Record<string, ReimbursementOverride> = {},
  ): ReimbursementPackageData {
    if (!invoiceUids.length) throw new Error('请先勾选需要报账的发票')
    const unit = requireSchoolReimbursementUnit(schoolUid)
    const subjects = listSubjects(schoolUid)
    const subjectMap = new Map(subjects.map(s => [s.name.trim(), s]))

    const placeholders = invoiceUids.map(() => '?').join(',')
    const fetched = db.prepare<unknown[], InvoiceRow>(
      `SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid IN (${placeholders})`,
    ).all(schoolUid, ...invoiceUids)
    const byUid = new Map(fetched.map(r => [r.uid, r]))
    const orderedRows = invoiceUids.map(uid => byUid.get(uid)).filter((r): r is InvoiceRow => Boolean(r))
    if (orderedRows.length !== invoiceUids.length) {
      throw new Error('部分所选发票不存在或已被删除，请刷新列表后重试')
    }

    const errors: string[] = []
    const detailRows: ReimbursementPackageDetailRow[] = orderedRows.map((row, index) => {
      if (row.status !== '待报销') {
        errors.push(`第 ${index + 1} 行（#${row.seq_no}）：该发票已报完归档，请取消勾选`)
      }
      const override = overrides[row.uid] || {}
      const subject = (override.reimbursementSubject ?? row.reimbursement_subject ?? '').trim()
      const subjectInfo = subjectMap.get(subject)
      let amount = 0
      try {
        amount = selectInstallmentAmount(row, override.amount)
      } catch (err) {
        errors.push(`第 ${index + 1} 行（#${row.seq_no}）：${err instanceof Error ? err.message : String(err)}`)
      }
      const summary = (override.summary ?? row.summary ?? subjectInfo?.default_summary ?? defaultSubjectSummary(subject)).trim()
      const deptEcoClass = (override.deptEcoClass ?? row.dept_eco_class ?? subjectInfo?.dept_eco_class ?? '').trim()
      const payeeName = displayActualPayee(row)

      let payeeBank = (row.payee_bank || '').trim()
      let payeeAccount = (row.payee_account || '').trim()
      if (payeeName && (!payeeBank || !payeeAccount)) {
        const matched = findBanksByPayeeName(schoolUid, payeeName)
        if (matched.length === 1) {
          payeeBank = payeeBank || matched[0].payee_bank
          payeeAccount = payeeAccount || matched[0].payee_account
        }
      }

      const item: ReimbursementPackageDetailRow = {
        seq: index + 1,
        uid: row.uid,
        seqNo: row.seq_no,
        invoiceNo: row.invoice_no || '',
        payeeName,
        reimbursementSubject: subject,
        amount,
        summary,
        remark: row.remark || '',
        notes: row.notes || '',
        payeeBank,
        payeeAccount,
        deptEcoClass,
        sourceType: 'invoice',
        sourceUid: row.uid,
        sourceNo: row.invoice_no || `#${row.seq_no}`,
      }

      const prefix = `第 ${index + 1} 行（#${row.seq_no} ${payeeName || row.seller_name || row.invoice_no || ''}）`
      if (!item.payeeName) errors.push(`${prefix}：缺少收款人`)
      if (!item.reimbursementSubject) errors.push(`${prefix}：缺少记账科目`)
      if (!item.amount || item.amount <= 0) errors.push(`${prefix}：缺少有效本次报账金额`)
      if (!item.summary) errors.push(`${prefix}：缺少摘要`)
      if (!item.payeeBank) errors.push(`${prefix}：缺少收款人开户行`)
      if (!item.payeeAccount) errors.push(`${prefix}：缺少收款人银行账号`)
      if (!item.deptEcoClass) errors.push(`${prefix}：所选记账科目缺少部门经济分类编码`)
      if (row.payee_match_status === 'bank_conflict' || (row.notes || '').includes('[银行账号需核对]')) {
        errors.push(`${prefix}：存在银行账号不一致提醒，请先点开该发票核实保存后再生成报账表`)
      }
      return item
    })

    return assemblePackage({
      batchNo,
      date: dateStr,
      sourceKind: 'invoice',
      unit,
      detailRows,
      errors,
      lookupDeptEcoClass: name => subjectMap.get(name)?.dept_eco_class ?? '',
    })
  }

  function previewInvoicePackage(
    schoolUid: string,
    input: { invoiceUids: string[]; date: string; overrides?: Record<string, ReimbursementOverride> },
  ): ReimbursementPackageData {
    ensureSchoolInitialized(schoolUid)
    const batchNo = nextBatchNo(schoolUid, input.date)
    const pkg = buildInvoicePackageInternal(schoolUid, input.invoiceUids, input.date, batchNo, input.overrides)
    if (pkg.errors.length) {
      throw new Error(pkg.errors.join('；'))
    }
    return pkg
  }

  function confirmInvoiceBatch(
    schoolUid: string,
    accountUid: string | null,
    input: {
      invoiceUids: string[]
      date: string
      batchNo: string
      expectedFingerprint: string
      overrides?: Record<string, ReimbursementOverride>
    },
  ): ReimbursementPackageData {
    ensureSchoolInitialized(schoolUid)
    if (db.prepare('SELECT 1 FROM fin_reimburse_batches WHERE school_uid = ? AND batch_no = ?').get(schoolUid, input.batchNo)) {
      throw new Error(`批次号 ${input.batchNo} 已被占用，请重新点击「生成报账表」获取最新批次号`)
    }
    const pkg = buildInvoicePackageInternal(schoolUid, input.invoiceUids, input.date, input.batchNo, input.overrides)
    if (pkg.errors.length) throw new Error(pkg.errors.join('；'))
    if (pkg.reportFingerprint !== input.expectedFingerprint) {
      throw new Error('发票明细或金额在生成后发生了变动，请重新生成报账表后再确认入库')
    }

    const stamp = localText(now())
    const reportToStore = {
      ...pkg,
      detailRows: pkg.detailRows.map(({ notes: _notes, ...rest }) => rest),
    }

    db.transaction(() => {
      for (const detail of pkg.detailRows) {
        const inv = db.prepare<[string, string], InvoiceRow>(
          'SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
        ).get(schoolUid, detail.uid)
        if (!inv || inv.status !== '待报销') throw new Error('发票状态已改变，请刷新后重新生成报账表')
        const progress = invoiceProgress(inv)
        const cents = moneyCents(detail.amount)
        if (cents <= 0 || cents > progress.remaining) throw new Error(`发票 #${inv.seq_no} 本次报账金额超过剩余可报额度`)
        if (progress.entries.some(e => e.batchNo === input.batchNo)) throw new Error(`发票 #${inv.seq_no} 已包含在此批次中`)

        progress.entries.push({
          batchNo: input.batchNo,
          date: input.date,
          cents,
          snapshot: {
            invoiceNo: detail.invoiceNo,
            payeeName: detail.payeeName,
            payeeBank: detail.payeeBank,
            payeeAccount: detail.payeeAccount,
            reimbursementSubject: detail.reimbursementSubject,
            summary: detail.summary,
            deptEcoClass: detail.deptEcoClass,
            remark: detail.remark,
          },
        })
        const finished = cents === progress.remaining
        db.prepare(`
          UPDATE fin_reimburse_invoices SET
            reimbursement_entries = ?,
            status = ?,
            archived = ?,
            reimbursement_date = ?,
            batch_no = ?,
            reimbursement_subject = ?,
            summary = ?,
            dept_eco_class = ?,
            payee_bank = ?,
            payee_account = ?,
            updated_at = ?
          WHERE uid = ? AND school_uid = ?
        `).run(
          JSON.stringify(progress.entries),
          finished ? '已报销' : '待报销',
          finished ? 1 : 0,
          finished ? input.date : null,
          finished ? input.batchNo : null,
          detail.reimbursementSubject,
          detail.summary,
          detail.deptEcoClass,
          detail.payeeBank,
          detail.payeeAccount,
          stamp,
          detail.uid,
          schoolUid,
        )
      }

      db.prepare(`
        INSERT INTO fin_reimburse_batches (
          uid, school_uid, batch_no, reimbursement_date, source_kind, item_count, total_amount,
          report_fingerprint, report_json, cancelled, created_by_account_uid, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'invoice', ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        randomUUID(),
        schoolUid,
        input.batchNo,
        input.date,
        pkg.count,
        pkg.totalAmount,
        pkg.reportFingerprint,
        JSON.stringify(reportToStore),
        accountUid,
        stamp,
        stamp,
      )
    }).immediate()

    return pkg
  }

  // ---- Travel Batch Reimbursement ----
  interface TravelDbRow {
    uid: string
    application_no: string
    school_uid: string | null
    unit_name: string
    applicant_name: string
    status: string
    total_amount: number
    remark: string | null
    batch_no: string | null
    deleted_at: string | null
  }

  function buildTravelPackageInternal(
    schoolUid: string,
    applicationUids: ReadonlyArray<string>,
    dateStr: string,
    batchNo: string,
    subjectSelections: Record<string, string> = {},
    requirePreliminaryCheck = false,
  ): ReimbursementPackageData {
    if (!applicationUids.length) throw new Error('请先勾选需要报账的差旅登记')
    const unit = requireSchoolReimbursementUnit(schoolUid)
    const subjects = listSubjects(schoolUid)
    const subjectMap = new Map(subjects.map(s => [s.name.trim(), s]))

    const defaultTravelSubject = db.prepare<[string], string>(
      "SELECT value FROM travel_school_settings WHERE school_uid = ? AND key = 'reimbursementSubject'",
    ).pluck().get(schoolUid)?.trim() || '差旅费'

    const placeholders = applicationUids.map(() => '?').join(',')
    const fetched = db.prepare<unknown[], TravelDbRow>(
      `SELECT uid, application_no, school_uid, unit_name, applicant_name, status, total_amount, remark, batch_no, deleted_at
       FROM travel_applications
       WHERE school_uid = ? AND deleted_at IS NULL AND uid IN (${placeholders})`,
    ).all(schoolUid, ...applicationUids)
    const byUid = new Map(fetched.map(r => [r.uid, r]))
    const apps = applicationUids.map(uid => byUid.get(uid)).filter((r): r is TravelDbRow => Boolean(r))
    if (apps.length !== applicationUids.length) {
      throw new Error('部分所选差旅登记不存在或已被删除，请刷新列表后重试')
    }

    const errors: string[] = []
    const missingBanks: NonNullable<ReimbursementPackageData['missingBanks']> = []
    const activeSourceStmt = db.prepare<[string, string], { batch_no: string }>(
      "SELECT batch_no FROM fin_reimburse_source_items WHERE school_uid = ? AND source_type = 'travel' AND source_uid = ? AND cancelled = 0 LIMIT 1",
    )

    const detailRows: ReimbursementPackageDetailRow[] = apps.map((app, index) => {
      const activeHit = activeSourceStmt.get(schoolUid, app.uid)
      if (activeHit || app.batch_no || app.status === 'reimbursed') {
        errors.push(`差旅登记 ${app.application_no} 已进入批次 ${activeHit?.batch_no || app.batch_no || '已报账'}，请取消勾选`)
      } else if (requirePreliminaryCheck && app.status !== 'checked' && app.status !== 'approved') {
        errors.push(`差旅登记 ${app.application_no}（${app.applicant_name}）尚未经现金岗初审通过，请先由现金岗核对初审后再执行报账`)
      } else if (!['registered', 'checked', 'approved'].includes(app.status)) {
        errors.push(`差旅登记 ${app.application_no} 当前状态不可报账`)
      }

      const subject = (subjectSelections[app.uid] || defaultTravelSubject).trim()
      const subjectInfo = subjectMap.get(subject)
      const { payeeName, companions } = splitTravelPayee(app.applicant_name)

      let bank: BankAccountRow | null = null
      if (payeeName) {
        const banks = findBanksByPayeeName(schoolUid, payeeName)
        const distinct = new Map(banks.map(b => [`${b.payee_account.trim()}|${b.payee_bank.trim()}`, b]))
        if (distinct.size > 1) {
          errors.push(`收款人「${payeeName}」在银行账号库中有多条不同卡号，请先在「银行账号」页面核对保留唯一账号后再报账`)
        } else if (banks.length) {
          bank = banks[0]
        }
      }

      const amount = Math.round(Number(app.total_amount || 0) * 100) / 100
      const remark = [companions.length ? `同行：${companions.join('、')}` : '', (app.remark || '').trim()]
        .filter(Boolean)
        .join('；')
      const summary = (subjectInfo?.default_summary || defaultSubjectSummary(subject) || '支付差旅费').trim()
      const deptEcoClass = (subjectInfo?.dept_eco_class || '').trim()
      const payeeBank = (bank?.payee_bank || '').trim()
      const payeeAccount = (bank?.payee_account || '').trim()

      const prefix = `第 ${index + 1} 行（${app.application_no} ${payeeName || ''}）`
      if (!payeeName) errors.push(`${prefix}：缺少出差人姓名`)
      if (!amount || amount <= 0) errors.push(`${prefix}：差旅金额必须大于 0`)
      if (payeeName && (!bank || !payeeBank || !payeeAccount)) {
        if (!missingBanks.some(one => one.payeeName === payeeName)) {
          missingBanks.push({
            payeeName,
            payeeBank,
            payeeAccount,
            bankAccountUid: bank?.uid,
          })
        }
      }
      if (!isTravelReimbursementSubject(subject)) {
        errors.push(`${prefix}：${TRAVEL_SUBJECT_ERROR}`)
      }
      if (subject && !subjectInfo) {
        errors.push(`${prefix}：记账科目「${subject}」不在本校记账科目表中`)
      }
      if (!deptEcoClass) {
        errors.push(`${prefix}：科目「${subject}」缺少部门经济分类编码`)
      }

      return {
        seq: index + 1,
        uid: app.uid,
        invoiceNo: app.application_no,
        payeeName,
        reimbursementSubject: subject,
        amount,
        summary,
        remark,
        payeeBank,
        payeeAccount,
        deptEcoClass,
        sourceType: 'travel',
        sourceUid: app.uid,
        sourceNo: app.application_no,
      }
    })

    return assemblePackage({
      batchNo,
      date: dateStr,
      sourceKind: 'travel',
      unit,
      detailRows,
      errors,
      lookupDeptEcoClass: name => subjectMap.get(name)?.dept_eco_class ?? '',
      missingBanks,
    })
  }

  function previewTravelPackage(
    schoolUid: string,
    input: { applicationUids: string[]; date: string; subjectSelections?: Record<string, string>; requirePreliminaryCheck?: boolean },
  ): ReimbursementPackageData {
    ensureSchoolInitialized(schoolUid)
    const batchNo = nextBatchNo(schoolUid, input.date)
    const pkg = buildTravelPackageInternal(
      schoolUid,
      input.applicationUids,
      input.date,
      batchNo,
      input.subjectSelections,
      input.requirePreliminaryCheck === true,
    )
    if (pkg.errors.length) {
      throw new Error(pkg.errors.join('；'))
    }
    return pkg
  }

  function confirmTravelBatch(
    schoolUid: string,
    accountUid: string | null,
    accountName: string,
    input: {
      applicationUids: string[]
      date: string
      batchNo: string
      expectedFingerprint: string
      subjectSelections?: Record<string, string>
      requirePreliminaryCheck?: boolean
    },
  ): ReimbursementPackageData {
    ensureSchoolInitialized(schoolUid)
    if (db.prepare('SELECT 1 FROM fin_reimburse_batches WHERE school_uid = ? AND batch_no = ?').get(schoolUid, input.batchNo)) {
      throw new Error(`批次号 ${input.batchNo} 已被占用，请重新点击「生成报账表」`)
    }
    const pkg = buildTravelPackageInternal(
      schoolUid,
      input.applicationUids,
      input.date,
      input.batchNo,
      input.subjectSelections,
      input.requirePreliminaryCheck === true,
    )
    if (pkg.errors.length) throw new Error(pkg.errors.join('；'))
    if (pkg.missingBanks?.length) {
      throw new Error(`以下收款人缺少银行账号信息：${pkg.missingBanks.map(b => b.payeeName).join('、')}`)
    }
    if (pkg.reportFingerprint !== input.expectedFingerprint) {
      throw new Error('差旅明细或收款账号在生成后发生了变动，请重新生成报账表后再确认入库')
    }

    const stamp = localText(now())
    db.transaction(() => {
      for (const detail of pkg.detailRows) {
        db.prepare(`
          INSERT INTO fin_reimburse_source_items (
            uid, school_uid, batch_no, reimbursement_date, source_type, source_uid, source_no,
            payee_name, amount, payee_bank, payee_account, reimbursement_subject, summary, dept_eco_class,
            remark, cancelled, created_at
          ) VALUES (?, ?, ?, ?, 'travel', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `).run(
          randomUUID(),
          schoolUid,
          input.batchNo,
          input.date,
          detail.sourceUid,
          detail.sourceNo,
          detail.payeeName,
          detail.amount,
          detail.payeeBank,
          detail.payeeAccount,
          detail.reimbursementSubject,
          detail.summary,
          detail.deptEcoClass,
          detail.remark,
          stamp,
        )

        const updated = db.prepare(`
          UPDATE travel_applications
          SET status = 'reimbursed', batch_no = ?, archived_at = ?, updated_at = ?
          WHERE uid = ? AND school_uid = ? AND deleted_at IS NULL
        `).run(input.batchNo, stamp, stamp, detail.sourceUid, schoolUid)
        if (!updated.changes) throw new Error(`差旅登记 ${detail.sourceNo} 状态更新失败`)

        db.prepare(`
          INSERT INTO travel_approval_logs (uid, application_uid, step_name, approver_name, decision, comment, created_at)
          VALUES (?, ?, '报账归档', ?, 'reimburse', ?, ?)
        `).run(randomUUID(), detail.sourceUid, accountName || '财务', `生成报账批次 ${input.batchNo}`, stamp)
      }

      db.prepare(`
        INSERT INTO fin_reimburse_batches (
          uid, school_uid, batch_no, reimbursement_date, source_kind, item_count, total_amount,
          report_fingerprint, report_json, cancelled, created_by_account_uid, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'travel', ?, ?, ?, ?, 0, ?, ?, ?)
      `).run(
        randomUUID(),
        schoolUid,
        input.batchNo,
        input.date,
        pkg.count,
        pkg.totalAmount,
        pkg.reportFingerprint,
        JSON.stringify(pkg),
        accountUid,
        stamp,
        stamp,
      )
    }).immediate()

    return pkg
  }

  // ---- Archived Batches & Atomic Revert ----
  interface BatchDbRow {
    uid: string
    school_uid: string
    batch_no: string
    reimbursement_date: string
    source_kind: 'invoice' | 'travel'
    item_count: number
    total_amount: number
    report_fingerprint: string
    report_json: string
    cancelled: number
    created_at: string
    updated_at: string
  }

  function listBatches(schoolUid: string, filter: { year?: string; month?: string; keyword?: string; readOnly?: boolean } = {}) {
    if (!filter.readOnly) ensureSchoolInitialized(schoolUid)
    const clauses = ['school_uid = ?', 'cancelled = 0']
    const params: unknown[] = [schoolUid]
    if (filter.month?.trim()) {
      clauses.push('substr(reimbursement_date, 1, 7) = ?')
      params.push(filter.month.trim())
    } else if (filter.year?.trim()) {
      clauses.push('substr(reimbursement_date, 1, 4) = ?')
      params.push(filter.year.trim())
    }
    if (filter.keyword?.trim()) {
      const kw = `%${filter.keyword.trim()}%`
      clauses.push('(batch_no LIKE ? OR report_json LIKE ?)')
      params.push(kw, kw)
    }

    const rows = db.prepare<unknown[], BatchDbRow>(
      `SELECT * FROM fin_reimburse_batches WHERE ${clauses.join(' AND ')} ORDER BY batch_no DESC`,
    ).all(...params)

    return rows.map(r => ({
      uid: r.uid,
      batchNo: r.batch_no,
      date: r.reimbursement_date,
      sourceKind: r.source_kind,
      count: r.item_count,
      totalAmount: r.total_amount,
      createdAt: r.created_at,
    }))
  }

  function getBatchReport(schoolUid: string, batchNo: string): ReimbursementPackageData | null {
    const row = db.prepare<[string, string], BatchDbRow>(
      'SELECT * FROM fin_reimburse_batches WHERE school_uid = ? AND batch_no = ? AND cancelled = 0',
    ).get(schoolUid, batchNo)
    if (!row) return null
    const parsed = JSON.parse(row.report_json) as ReimbursementPackageData
    // Re-attach live manual notes on invoice detail rows for display (never mutating report_json)
    const noteStmt = db.prepare<[string, string], string | null>(
      'SELECT notes FROM fin_reimburse_invoices WHERE school_uid = ? AND uid = ?',
    ).pluck()
    parsed.detailRows = (parsed.detailRows || []).map(d => ({
      ...d,
      ...(d.sourceType === 'invoice' ? { notes: noteStmt.get(schoolUid, d.sourceUid || d.uid) ?? '' } : {}),
    }))
    return parsed
  }

  function revertBatch(schoolUid: string, batchNo: string, accountName: string): { revertedCount: number; sourceKind: 'invoice' | 'travel' } {
    const batch = db.prepare<[string, string], BatchDbRow>(
      'SELECT * FROM fin_reimburse_batches WHERE school_uid = ? AND batch_no = ? AND cancelled = 0',
    ).get(schoolUid, batchNo)
    if (!batch) throw new Error(`未找到有效报账批次 ${batchNo}（可能已被撤销）`)

    const stamp = localText(now())
    let revertedCount = 0

    db.transaction(() => {
      // 1. Revert invoice installments
      const invoicesWithEntries = db.prepare<[string], InvoiceRow>(
        "SELECT * FROM fin_reimburse_invoices WHERE school_uid = ? AND reimbursement_entries <> '[]'",
      ).all(schoolUid)

      for (const inv of invoicesWithEntries) {
        const entries = invoiceInstallments(inv)
        const target = entries.find(e => !e.cancelled && e.batchNo === batchNo)
        if (!target) continue
        target.cancelled = true
        db.prepare(`
          UPDATE fin_reimburse_invoices
          SET reimbursement_entries = ?, status = '待报销', archived = 0, reimbursement_date = NULL, batch_no = NULL, updated_at = ?
          WHERE uid = ? AND school_uid = ?
        `).run(JSON.stringify(entries), stamp, inv.uid, schoolUid)
        revertedCount += 1
      }

      // 2. Revert travel source items
      const sourceItems = db.prepare<[string, string], { uid: string; source_type: string; source_uid: string }>(
        'SELECT uid, source_type, source_uid FROM fin_reimburse_source_items WHERE school_uid = ? AND batch_no = ? AND cancelled = 0',
      ).all(schoolUid, batchNo)

      for (const item of sourceItems) {
        db.prepare('UPDATE fin_reimburse_source_items SET cancelled = 1, cancelled_at = ? WHERE uid = ?').run(stamp, item.uid)
        if (item.source_type === 'travel') {
          db.prepare(`
            UPDATE travel_applications
            SET status = CASE WHEN approved_at IS NOT NULL THEN 'checked' ELSE 'registered' END,
                batch_no = NULL, archived_at = NULL, updated_at = ?
            WHERE uid = ? AND school_uid = ?
          `).run(stamp, item.source_uid, schoolUid)
          db.prepare(`
            INSERT INTO travel_approval_logs (uid, application_uid, step_name, approver_name, decision, comment, created_at)
            VALUES (?, ?, '撤销报账', ?, 'revert', ?, ?)
          `).run(randomUUID(), item.source_uid, accountName || '财务', `撤销报账批次 ${batchNo}，退回待报账`, stamp)
        }
        revertedCount += 1
      }

      db.prepare(`
        UPDATE fin_reimburse_batches
        SET cancelled = 1, cancelled_at = ?, updated_at = ?
        WHERE uid = ? AND school_uid = ?
      `).run(stamp, stamp, batch.uid, schoolUid)
    }).immediate()

    return { revertedCount, sourceKind: batch.source_kind }
  }

  // ---- Print & Layout Settings ----
  function getSettings(schoolUid: string): Record<string, string> {
    const rows = db.prepare<[string], { key: string; value: string }>(
      "SELECT key, value FROM fin_reimburse_settings WHERE school_uid = ? AND key NOT LIKE 'invoice-registration-counter:%'",
    ).all(schoolUid)
    return Object.fromEntries(rows.map(r => [r.key, r.value]))
  }

  function saveSettings(schoolUid: string, patch: Record<string, unknown>): Record<string, string> {
    const allowedKeys = new Set([
      'detailReportLayout',
      'importReportLayout',
      'voucherPrintLayout',
      'voucherFieldTemplate',
    ])
    const stamp = localText(now())
    const upsert = db.prepare(`
      INSERT INTO fin_reimburse_settings (uid, school_uid, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    db.transaction(() => {
      for (const [key, val] of Object.entries(patch)) {
        if (!allowedKeys.has(key)) continue
        const text = String(val ?? '')
        if (key === 'voucherFieldTemplate' && text.length > 2_200_000) {
          throw new Error('凭证模板数据过大，请压缩参考底图后重试')
        }
        upsert.run(randomUUID(), schoolUid, key, text, stamp)
      }
    }).immediate()
    return getSettings(schoolUid)
  }

  // ---- Official Fiscal Import Blank Template (.xlsx) ----
  const TEMPLATE_SETTING_KEY = 'fiscalImportTemplateMeta'
  const TEMPLATE_FILE_NAME = 'fiscal-import-template.xlsx'

  function getFiscalImportTemplateInfo(schoolUid: string): {
    configured: boolean
    fileName?: string
    sheetName?: string
    uploadedAt?: string
  } {
    const dir = resolveSchoolStorageRoot(schoolUid)
    if (!dir) return { configured: false }
    const filePath = resolve(dir, TEMPLATE_FILE_NAME)
    if (!existsSync(filePath)) return { configured: false }
    const raw = db.prepare<[string, string], string>(
      'SELECT value FROM fin_reimburse_settings WHERE school_uid = ? AND key = ?',
    ).pluck().get(schoolUid, TEMPLATE_SETTING_KEY)
    if (raw) {
      try {
        const meta = JSON.parse(raw) as { fileName?: string; sheetName?: string; uploadedAt?: string }
        return { configured: true, ...meta }
      } catch {
        // fall through
      }
    }
    return { configured: true, fileName: TEMPLATE_FILE_NAME }
  }

  function readBuiltinFiscalImportTemplateBuffer(): Buffer | null {
    const candidates = [
      join(__dirname, '..', '..', '..', 'vendor', 'reimbursement', TEMPLATE_FILE_NAME),
      join(process.cwd(), 'vendor', 'reimbursement', TEMPLATE_FILE_NAME),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return readFileSync(candidate)
    }
    return null
  }

  function readFiscalImportTemplateBuffer(schoolUid: string): Buffer | null {
    const dir = resolveSchoolStorageRoot(schoolUid)
    if (dir) {
      const filePath = resolve(dir, TEMPLATE_FILE_NAME)
      if (existsSync(filePath)) return readFileSync(filePath)
    }
    return readBuiltinFiscalImportTemplateBuffer()
  }

  function saveFiscalImportTemplate(
    schoolUid: string,
    fileName: string,
    sheetName: string,
    data: Buffer,
  ) {
    const dir = resolveSchoolStorageRoot(schoolUid)
    if (!dir) throw new Error('服务未配置附件存储目录，无法保存导入模板')
    const filePath = resolve(dir, TEMPLATE_FILE_NAME)
    writeFileSync(filePath, data)
    const stamp = localText(now())
    const meta = { fileName, sheetName, uploadedAt: stamp }
    db.prepare(`
      INSERT INTO fin_reimburse_settings (uid, school_uid, key, value, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (school_uid, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(randomUUID(), schoolUid, TEMPLATE_SETTING_KEY, JSON.stringify(meta), stamp)
    return { configured: true, ...meta }
  }

  function deleteFiscalImportTemplate(schoolUid: string): void {
    const dir = resolveSchoolStorageRoot(schoolUid)
    if (dir) {
      const filePath = resolve(dir, TEMPLATE_FILE_NAME)
      if (existsSync(filePath)) unlinkSync(filePath)
    }
    db.prepare('DELETE FROM fin_reimburse_settings WHERE school_uid = ? AND key = ?').run(schoolUid, TEMPLATE_SETTING_KEY)
  }

  return {
    syncFromLegacyInvoiceDb,
    listBankAccounts,
    createBankAccount,
    updateBankAccount,
    deleteBankAccount,
    importBankAccounts,
    batchSaveMissingBanks,
    listSubjects,
    createSubject,
    updateSubject,
    deleteSubject,
    importSubjects,
    listInvoices,
    getInvoice,
    createInvoice,
    batchCreateInvoices,
    updateInvoice,
    deleteInvoice,
    attachInvoiceFile,
    uploadAndProcessInvoiceFile,
    readInvoiceAttachment,
    listSoftDuplicates,
    previewInvoicePackage,
    confirmInvoiceBatch,
    previewTravelPackage,
    confirmTravelBatch,
    listBatches,
    getBatchReport,
    revertBatch,
    getSettings,
    saveSettings,
    getFiscalImportTemplateInfo,
    readFiscalImportTemplateBuffer,
    saveFiscalImportTemplate,
    deleteFiscalImportTemplate,
  }
}

export type ReimbursementService = ReturnType<typeof createReimbursementService>
