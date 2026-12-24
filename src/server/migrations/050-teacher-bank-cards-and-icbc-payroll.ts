// 2026-12-19 (user decision: teacher ICBC debit card self-service update + finance ICBC batch payroll .xls):
// - fin_teacher_bank_cards: school-scoped personal ICBC debit card master table (independent from reimbursement
//   vendor/public bank accounts), supporting both HR-linked staff (person_uid + identity_hmac + identity_cipher)
//   and contract/temporary staff (nullable person_uid / identity_hmac).
// - fin_teacher_bank_card_logs: immutable audit trail of every card creation and change (teacher_self / import / manual).
// - fin_icbc_payroll_batches: archived ICBC batch generation records with source files, totals, missing cards, and outputs.
export const teacherBankCardsAndIcbcPayrollMigration = {
  version: 50,
  name: 'teacher-bank-cards-and-icbc-payroll',
  sql: `
CREATE TABLE fin_teacher_bank_cards (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT REFERENCES people_persons (person_uid),
  identity_hmac TEXT CHECK (identity_hmac IS NULL OR (length(identity_hmac) = 64 AND identity_hmac NOT GLOB '*[^0-9a-f]*')),
  identity_cipher TEXT CHECK (identity_cipher IS NULL OR identity_cipher GLOB 'v1.*'),
  teacher_name TEXT NOT NULL CHECK (length(trim(teacher_name)) > 0 AND length(teacher_name) <= 64),
  card_no TEXT NOT NULL CHECK (length(card_no) = 19 AND card_no GLOB '62*' AND card_no NOT GLOB '*[^0-9]*'),
  source TEXT NOT NULL CHECK (source IN ('import', 'manual', 'teacher_self')),
  remark TEXT NOT NULL DEFAULT '' CHECK (length(remark) <= 200),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;

CREATE INDEX idx_fin_teacher_bank_cards_school_name
  ON fin_teacher_bank_cards (school_uid, teacher_name);

CREATE UNIQUE INDEX idx_fin_teacher_bank_cards_school_identity
  ON fin_teacher_bank_cards (school_uid, identity_hmac)
  WHERE identity_hmac IS NOT NULL;

CREATE INDEX idx_fin_teacher_bank_cards_school_card
  ON fin_teacher_bank_cards (school_uid, card_no);

CREATE TABLE fin_teacher_bank_card_logs (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  card_uid TEXT NOT NULL REFERENCES fin_teacher_bank_cards (uid),
  teacher_name TEXT NOT NULL CHECK (length(trim(teacher_name)) > 0),
  old_card_no TEXT,
  new_card_no TEXT NOT NULL CHECK (length(new_card_no) = 19 AND new_card_no GLOB '62*' AND new_card_no NOT GLOB '*[^0-9]*'),
  source TEXT NOT NULL CHECK (source IN ('import', 'manual', 'teacher_self')),
  operator TEXT NOT NULL CHECK (length(trim(operator)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE INDEX idx_fin_teacher_bank_card_logs_school_time
  ON fin_teacher_bank_card_logs (school_uid, created_at DESC, uid DESC);

CREATE TRIGGER fin_teacher_bank_card_logs_no_update BEFORE UPDATE ON fin_teacher_bank_card_logs
BEGIN
  SELECT RAISE(ABORT, 'Teacher bank card logs are immutable');
END;

CREATE TRIGGER fin_teacher_bank_card_logs_no_delete BEFORE DELETE ON fin_teacher_bank_card_logs
BEGIN
  SELECT RAISE(ABORT, 'Teacher bank card logs are immutable');
END;

CREATE TABLE fin_icbc_payroll_batches (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  batch_title TEXT NOT NULL CHECK (length(trim(batch_title)) > 0 AND length(batch_title) <= 120),
  options_json TEXT NOT NULL CHECK (json_valid(options_json) AND json_type(options_json) = 'object'),
  source_files_json TEXT NOT NULL CHECK (json_valid(source_files_json) AND json_type(source_files_json) = 'array'),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  total_amount TEXT NOT NULL CHECK (length(trim(total_amount)) > 0),
  missing_count INTEGER NOT NULL CHECK (missing_count >= 0),
  missing_json TEXT NOT NULL CHECK (json_valid(missing_json) AND json_type(missing_json) = 'array'),
  output_files_json TEXT NOT NULL CHECK (json_valid(output_files_json) AND json_type(output_files_json) = 'array'),
  output_xls_path TEXT NOT NULL DEFAULT '',
  operator TEXT NOT NULL CHECK (length(trim(operator)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE INDEX idx_fin_icbc_payroll_batches_school_time
  ON fin_icbc_payroll_batches (school_uid, created_at DESC, uid DESC);
`,
}
