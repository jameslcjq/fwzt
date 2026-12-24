import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { regionSchoolsMigration } from './migrations/001-region-schools.js'
import { accountsMigration } from './migrations/002-accounts.js'
import { bureauReportImportsMigration } from './migrations/003-bureau-report-imports.js'
import { bureauDesktopReportVersionsMigration } from './migrations/004-bureau-desktop-report-versions.js'
import { bureauFormReportVersionsMigration } from './migrations/005-bureau-form-report-versions.js'
import { bureauSchoolRegistryMigration } from './migrations/006-bureau-school-registry.js'
import { peopleMigration } from './migrations/007-people.js'
import { peopleKeyStateMigration } from './migrations/008-people-key-state.js'
import { hrProfileMigration } from './migrations/009-hr-profile.js'
import { hrWorksheetsMigration } from './migrations/010-hr-worksheets.js'
import { travelMigration } from './migrations/011-travel.js'
import { invoicesMigration } from './migrations/012-invoices.js'
import { fundMigration } from './migrations/013-fund.js'
import { licensingMigration } from './migrations/014-licensing.js'
import { travelFieldsMigration } from './migrations/015-travel-fields.js'
import { hrAssessmentsMigration } from './migrations/016-hr-assessments.js'
import { assessmentSettingsMigration } from './migrations/017-assessment-settings.js'
import { fieldLabelsMigration } from './migrations/018-field-labels.js'
import { hrEvidenceMigration } from './migrations/019-hr-evidence.js'
import { academicTermsMigration } from './migrations/020-academic-terms.js'
import { verifyEventsMigration } from './migrations/021-verify-events.js'
import { registrationBatchesMigration } from './migrations/022-registration-batches.js'
import { hrAttachmentsMigration } from './migrations/023-hr-attachments.js'
import { registrationImportMigration } from './migrations/024-registration-import.js'
import { schoolVerificationAuditMigration } from './migrations/025-school-verification-audit.js'
import { bindingsAndAttachmentsMigration } from './migrations/026-bindings-and-attachments.js'
import { districtsAndAdminMigration } from './migrations/027-districts-and-admin.js'
import { customFieldsAndLookupsMigration } from './migrations/028-custom-fields-and-lookups.js'
import { fixesAndGuardsMigration } from './migrations/029-fixes-and-guards.js'
import { standardReferenceLookupsMigration } from './migrations/030-standard-reference-lookups.js'
import { hrSelfServiceMigration } from './migrations/031-hr-self-service.js'
import { academicTimetableMigration } from './migrations/032-academic-timetable.js'
import { hrCompletenessConfigMigration } from './migrations/033-hr-completeness-config.js'
import { subjectSpecialtiesMigration } from './migrations/034-subject-specialties.js'
import { crossSchoolHrAndAssessmentsMigration } from './migrations/035-cross-school-hr-and-assessments.js'
import { customFieldLookupLinkMigration } from './migrations/036-custom-field-lookup-link.js'
import { payrollLedgerAndAnnualReportMigration } from './migrations/037-payroll-ledger-and-annual-report.js'
import { schoolBusinessRolesMigration } from './migrations/038-school-business-roles.js'
import { reimbursementWorkbenchMigration } from './migrations/039-reimbursement-workbench.js'
import { cashierLedgerRolesMigration } from './migrations/040-cashier-ledger-roles.js'
import { academicRoleSeparationMigration } from './migrations/041-academic-role-separation.js'
import { invoiceMobilePhoneMigration } from './migrations/042-invoice-mobile-phone.js'
import { payrollAdjustmentsMigration } from './migrations/043-payroll-adjustments.js'
import { policyStandardVersionsMigration } from './migrations/044-policy-standard-versions.js'
import { clientGatewayV1Migration } from './migrations/045-client-gateway-v1.js'
import { clientHrSyncMigration } from './migrations/046-client-hr-sync.js'
import { archiveImagesMigration } from './migrations/047-archive-images.js'
import { archiveImagesIdentityBindingMigration } from './migrations/048-archive-images-identity-binding.js'
import { identityCipherOnHmacRowsMigration } from './migrations/049-identity-cipher-on-hmac-rows.js'
import { teacherBankCardsAndIcbcPayrollMigration } from './migrations/050-teacher-bank-cards-and-icbc-payroll.js'
export type PlatformDatabase = Database.Database

type MigrationRecord = { version: number; name: string; checksum: string }
type MigrationSpec = { version: number; name: string; sql: string; disableForeignKeys?: boolean }
type MigrationVersion = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20 | 21 | 22 | 23 | 24 | 25 | 26 | 27 | 28 | 29 | 30 | 31 | 32 | 33 | 34 | 35 | 36 | 37 | 38 | 39 | 40 | 41 | 42 | 43 | 44 | 45 | 46 | 47 | 48 | 49 | 50
const migrations = ([
  regionSchoolsMigration, accountsMigration, bureauReportImportsMigration, bureauDesktopReportVersionsMigration,
  bureauFormReportVersionsMigration, bureauSchoolRegistryMigration, peopleMigration,
  peopleKeyStateMigration, hrProfileMigration, hrWorksheetsMigration, travelMigration, invoicesMigration, fundMigration,
  licensingMigration, travelFieldsMigration, hrAssessmentsMigration, assessmentSettingsMigration, fieldLabelsMigration, hrEvidenceMigration, academicTermsMigration, verifyEventsMigration, registrationBatchesMigration, hrAttachmentsMigration, registrationImportMigration, schoolVerificationAuditMigration, bindingsAndAttachmentsMigration, districtsAndAdminMigration, customFieldsAndLookupsMigration, fixesAndGuardsMigration, standardReferenceLookupsMigration, hrSelfServiceMigration, academicTimetableMigration, hrCompletenessConfigMigration, subjectSpecialtiesMigration, crossSchoolHrAndAssessmentsMigration, customFieldLookupLinkMigration, payrollLedgerAndAnnualReportMigration, schoolBusinessRolesMigration, reimbursementWorkbenchMigration, cashierLedgerRolesMigration, academicRoleSeparationMigration, invoiceMobilePhoneMigration, payrollAdjustmentsMigration, policyStandardVersionsMigration, clientGatewayV1Migration, clientHrSyncMigration, archiveImagesMigration, archiveImagesIdentityBindingMigration, identityCipherOnHmacRowsMigration, teacherBankCardsAndIcbcPayrollMigration,
] as readonly MigrationSpec[]).map(migration => ({
  ...migration,
  checksum: createHash('sha256').update(migration.sql).digest('hex'),
}))

export function hasPlatformMigration(db: PlatformDatabase, version: MigrationVersion) {
  return Boolean(db.prepare('SELECT 1 FROM migration_schema_migrations WHERE version = ?').get(version))
}

function applyMigrations(db: PlatformDatabase, minimumVersion: MigrationVersion): void {
  const pending = db.transaction(() => {
    const hasHistory = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'migration_schema_migrations'",
    ).get()
    if (!hasHistory && db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get()) {
      throw new Error('Cannot migrate a nonempty database without platform migration history')
    }

    const applied = hasHistory
      ? db.prepare<[], MigrationRecord>(
        'SELECT version, name, checksum FROM migration_schema_migrations ORDER BY version',
      ).all()
      : []

    if (hasHistory && applied.length === 0) {
      throw new Error('Invalid empty platform migration history')
    }

    for (const [index, record] of applied.entries()) {
      const expected = migrations[index]
      if (!expected || record.version !== expected.version || record.name !== expected.name ||
          record.checksum !== expected.checksum) {
        throw new Error('Unexpected migration history at version ' + record.version)
      }
    }

    const toApply = migrations.slice(applied.length, minimumVersion)
    if (!toApply.some(migration => migration.disableForeignKeys)) {
      for (const migration of toApply) {
        db.exec(migration.sql)
        db.prepare('INSERT INTO migration_schema_migrations (version, name, checksum) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, migration.checksum)
      }
      return []
    }
    return toApply
  }).immediate()

  // SQLite ignores PRAGMA foreign_keys changes inside a transaction, so a migration that rebuilds a referenced table
  // must disable foreign keys outside the transaction, run inside an immediate transaction, and pass foreign_key_check
  // before committing.
  for (const migration of pending) {
    if (migration.disableForeignKeys) db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(migration.sql)
        if (migration.disableForeignKeys) {
          const violations = db.pragma('foreign_key_check') as unknown[]
          if (violations.length > 0) {
            throw new Error('Foreign key check failed after migration ' + migration.version)
          }
        }
        db.prepare('INSERT INTO migration_schema_migrations (version, name, checksum) VALUES (?, ?, ?)')
          .run(migration.version, migration.name, migration.checksum)
      }).immediate()
    } finally {
      if (migration.disableForeignKeys) db.pragma('foreign_keys = ON')
    }
  }
}

export const latestMigrationVersion = migrations.length as MigrationVersion

// Version recorded in an existing database file, read without migrating it (0 for a file without history).
export function recordedMigrationVersion(filename: string): number {
  const db = new Database(filename, { readonly: true, fileMustExist: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'migration_schema_migrations'").get()) return 0
    return db.prepare<[], { version: number | null }>('SELECT max(version) AS version FROM migration_schema_migrations').get()?.version ?? 0
  } finally {
    db.close()
  }
}

export function openPlatformDatabase(filename: string, minimumVersion: MigrationVersion = 1): PlatformDatabase {
  if (filename.trim() === '') throw new Error('A database path or :memory: is required')
  if (!migrations.some(migration => migration.version === minimumVersion)) throw new Error('Unknown platform migration version')

  const db = new Database(filename)
  try {
    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 5000')
    applyMigrations(db, minimumVersion)
    const journalMode = db.pragma('journal_mode = WAL', { simple: true })
    if (journalMode !== 'wal' && (filename !== ':memory:' || journalMode !== 'memory')) {
      throw new Error('Could not enable WAL on the platform database')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
