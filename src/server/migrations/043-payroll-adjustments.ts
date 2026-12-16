// 2026-12-15: Salary adjustment batches and per-person detail rows for finance import/publish
// and teacher self-service query (never stores plaintext identity numbers).
export const payrollAdjustmentsMigration = {
  version: 43,
  name: 'payroll-adjustments',
  sql: `
CREATE TABLE fin_payroll_adjustment_batches (
  batch_uid TEXT PRIMARY KEY,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  effective_period TEXT NOT NULL DEFAULT '' CHECK (effective_period = '' OR effective_period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('draft', 'published')),
  columns_json TEXT NOT NULL CHECK (json_valid(columns_json) AND json_type(columns_json) = 'array'),
  source_file_name TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  published_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  published_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;

CREATE INDEX idx_fin_payroll_adj_batches_school
  ON fin_payroll_adjustment_batches (school_uid, effective_period DESC, created_at DESC);

CREATE TABLE fin_payroll_adjustment_rows (
  row_uid TEXT PRIMARY KEY,
  batch_uid TEXT NOT NULL REFERENCES fin_payroll_adjustment_batches (batch_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT REFERENCES people_persons (person_uid),
  identity_hmac TEXT NOT NULL CHECK (length(trim(identity_hmac)) > 0),
  person_name TEXT NOT NULL CHECK (length(trim(person_name)) > 0),
  sheet_name TEXT NOT NULL DEFAULT '',
  change_category TEXT NOT NULL DEFAULT '',
  monthly_delta REAL,
  retroactive_amount REAL,
  total_amount REAL,
  remark TEXT NOT NULL DEFAULT '',
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object'),
  row_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (batch_uid, sheet_name, identity_hmac)
) STRICT;

CREATE INDEX idx_fin_payroll_adj_rows_batch
  ON fin_payroll_adjustment_rows (batch_uid, row_order, person_name);

CREATE INDEX idx_fin_payroll_adj_rows_identity
  ON fin_payroll_adjustment_rows (school_uid, identity_hmac);
`,
}
