// Native reimbursement workbench tables (ported from the desktop reimbursement module, scoped per school_uid).
// Lives in platform.db alongside travel_applications so invoice batches, installment reimbursements, travel batches,
// bank account quick-add and batch reverts commit atomically in a single SQLite transaction.
export const reimbursementWorkbenchMigration = {
  version: 39,
  name: 'reimbursement-workbench',
  sql: `
CREATE TABLE fin_bank_accounts (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  payee_name TEXT NOT NULL CHECK (length(trim(payee_name)) > 0),
  payee_bank TEXT NOT NULL DEFAULT '',
  payee_account TEXT NOT NULL CHECK (length(trim(payee_account)) > 0),
  source_uid TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, payee_account)
) STRICT;

CREATE INDEX fin_bank_accounts_by_payee ON fin_bank_accounts (school_uid, payee_name);
CREATE UNIQUE INDEX fin_bank_accounts_by_source ON fin_bank_accounts (school_uid, source_uid) WHERE source_uid IS NOT NULL;

CREATE TABLE fin_reimburse_subjects (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  dept_eco_class TEXT NOT NULL DEFAULT '',
  default_summary TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 1,
  is_common INTEGER NOT NULL DEFAULT 0 CHECK (is_common IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, name)
) STRICT;

CREATE INDEX fin_reimburse_subjects_order ON fin_reimburse_subjects (school_uid, is_common DESC, sort_order ASC, name ASC);

CREATE TABLE fin_reimburse_invoices (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  seq_no INTEGER NOT NULL CHECK (seq_no > 0),
  invoice_code TEXT,
  invoice_no TEXT,
  invoice_date TEXT,
  check_code TEXT,
  amount REAL,
  tax_amount REAL,
  total_amount REAL,
  seller_name TEXT,
  seller_tax_no TEXT,
  buyer_name TEXT,
  buyer_tax_no TEXT,
  invoice_type TEXT NOT NULL DEFAULT '普通发票',
  status TEXT NOT NULL DEFAULT '待报销' CHECK (status IN ('待报销', '已报销')),
  remark TEXT,
  notes TEXT,
  file_storage_key TEXT,
  file_name TEXT,
  file_mime_type TEXT,
  file_size INTEGER,
  file_hash TEXT,
  dup_warning_uid TEXT,
  payee_name TEXT,
  payee_type TEXT NOT NULL DEFAULT 'vendor' CHECK (payee_type IN ('vendor', 'advance', 'personal')),
  reimburser_name TEXT,
  pay_amount REAL,
  payee_account TEXT,
  payee_bank TEXT,
  reimbursement_subject TEXT,
  dept_eco_class TEXT,
  gov_eco_class TEXT,
  budget_project TEXT,
  indicator_source TEXT,
  summary TEXT,
  qr_raw TEXT,
  drawer TEXT,
  verify_status TEXT,
  verify_source TEXT,
  amount_source TEXT,
  amount_kind TEXT,
  payee_match_status TEXT,
  import_status TEXT,
  mismatch_fields TEXT,
  confidence REAL,
  ocr_raw TEXT CHECK (ocr_raw IS NULL OR json_valid(ocr_raw)),
  mp_capture_id TEXT,
  reimbursement_date TEXT,
  batch_no TEXT,
  reimbursement_entries TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(reimbursement_entries)),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, seq_no)
) STRICT;

CREATE UNIQUE INDEX fin_reimburse_invoices_no_uniq
  ON fin_reimburse_invoices (school_uid, coalesce(invoice_code, ''), invoice_no)
  WHERE invoice_no IS NOT NULL;

CREATE UNIQUE INDEX fin_reimburse_invoices_qr_uniq
  ON fin_reimburse_invoices (school_uid, qr_raw)
  WHERE qr_raw IS NOT NULL;

CREATE UNIQUE INDEX fin_reimburse_invoices_hash_uniq
  ON fin_reimburse_invoices (school_uid, file_hash)
  WHERE file_hash IS NOT NULL;

CREATE UNIQUE INDEX fin_reimburse_invoices_mp_uniq
  ON fin_reimburse_invoices (school_uid, mp_capture_id)
  WHERE mp_capture_id IS NOT NULL;

CREATE INDEX fin_reimburse_invoices_soft_dup
  ON fin_reimburse_invoices (school_uid, payee_name, invoice_date, pay_amount);

CREATE INDEX fin_reimburse_invoices_status
  ON fin_reimburse_invoices (school_uid, status, seq_no DESC);

CREATE INDEX fin_reimburse_invoices_batch
  ON fin_reimburse_invoices (school_uid, batch_no);

CREATE TABLE fin_reimburse_batches (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  batch_no TEXT NOT NULL CHECK (length(trim(batch_no)) > 0),
  reimbursement_date TEXT NOT NULL CHECK (length(trim(reimbursement_date)) > 0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('invoice', 'travel')),
  item_count INTEGER NOT NULL CHECK (item_count > 0),
  total_amount REAL NOT NULL CHECK (total_amount >= 0),
  report_fingerprint TEXT NOT NULL CHECK (length(trim(report_fingerprint)) > 0),
  report_json TEXT NOT NULL CHECK (json_valid(report_json)),
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  cancelled_at TEXT,
  UNIQUE (school_uid, batch_no)
) STRICT;

CREATE INDEX fin_reimburse_batches_active
  ON fin_reimburse_batches (school_uid, cancelled, batch_no DESC);

CREATE TABLE fin_reimburse_source_items (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  batch_no TEXT NOT NULL CHECK (length(trim(batch_no)) > 0),
  reimbursement_date TEXT NOT NULL CHECK (length(trim(reimbursement_date)) > 0),
  source_type TEXT NOT NULL CHECK (source_type IN ('travel')),
  source_uid TEXT NOT NULL CHECK (length(trim(source_uid)) > 0),
  source_no TEXT NOT NULL DEFAULT '',
  payee_name TEXT NOT NULL CHECK (length(trim(payee_name)) > 0),
  amount REAL NOT NULL CHECK (amount > 0),
  payee_bank TEXT NOT NULL CHECK (length(trim(payee_bank)) > 0),
  payee_account TEXT NOT NULL CHECK (length(trim(payee_account)) > 0),
  reimbursement_subject TEXT NOT NULL CHECK (length(trim(reimbursement_subject)) > 0),
  summary TEXT NOT NULL CHECK (length(trim(summary)) > 0),
  dept_eco_class TEXT NOT NULL CHECK (length(trim(dept_eco_class)) > 0),
  remark TEXT NOT NULL DEFAULT '',
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK (cancelled IN (0, 1)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  cancelled_at TEXT
) STRICT;

CREATE UNIQUE INDEX fin_reimburse_source_active
  ON fin_reimburse_source_items (school_uid, source_type, source_uid)
  WHERE cancelled = 0;

CREATE INDEX fin_reimburse_source_batch
  ON fin_reimburse_source_items (school_uid, batch_no, cancelled);

CREATE TABLE fin_reimburse_settings (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  key TEXT NOT NULL CHECK (length(trim(key)) > 0),
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, key)
) STRICT;
`,
}
