// 2026-11-20: Monthly payroll ledger (full detail rows), annual payroll reports, and region-wide HR/payroll settings
// (finance-visible HR fields and technical post-level promotion reminder rules).
export const payrollLedgerAndAnnualReportMigration = {
  version: 37,
  name: 'payroll-ledger-and-annual-report',
  sql: `
CREATE TABLE fin_payroll_periods (
  period_uid TEXT PRIMARY KEY,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL CHECK (status IN ('draft', 'published')),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('import', 'carry_forward', 'manual')),
  source_note TEXT NOT NULL DEFAULT '',
  published_at TEXT,
  published_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  published_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, period)
) STRICT;

CREATE TABLE fin_payroll_rows (
  row_uid TEXT PRIMARY KEY,
  period_uid TEXT NOT NULL REFERENCES fin_payroll_periods (period_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  person_uid TEXT REFERENCES people_persons (person_uid),
  identity_hmac TEXT NOT NULL CHECK (length(trim(identity_hmac)) > 0),
  person_name TEXT NOT NULL CHECK (length(trim(person_name)) > 0),
  category_code TEXT NOT NULL DEFAULT '',
  category_name TEXT NOT NULL DEFAULT '',
  batch_code TEXT NOT NULL DEFAULT '',
  batch_name TEXT NOT NULL DEFAULT '',
  department_name TEXT NOT NULL DEFAULT '',
  department_order REAL,
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object'),
  net_pay REAL NOT NULL DEFAULT 0,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, period, category_code, batch_code, identity_hmac)
) STRICT;

CREATE INDEX idx_fin_payroll_rows_period ON fin_payroll_rows (school_uid, period, department_order, person_name);
CREATE INDEX idx_fin_payroll_rows_identity ON fin_payroll_rows (school_uid, identity_hmac, period DESC);

CREATE TABLE fin_payroll_events (
  event_uid TEXT PRIMARY KEY,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  period TEXT,
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  data_json TEXT NOT NULL CHECK (json_valid(data_json) AND json_type(data_json) = 'object'),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE INDEX idx_fin_payroll_events_school ON fin_payroll_events (school_uid, created_at DESC);

CREATE TABLE fin_payroll_annual_reports (
  report_uid TEXT PRIMARY KEY,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  base_period TEXT NOT NULL CHECK (base_period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  total_performance REAL NOT NULL DEFAULT 0,
  total_head_teacher REAL NOT NULL DEFAULT 0,
  total_overtime REAL NOT NULL DEFAULT 0,
  default_compulsory_edu TEXT NOT NULL CHECK (default_compulsory_edu IN ('是', '否')),
  rows_json TEXT NOT NULL CHECK (json_valid(rows_json) AND json_type(rows_json) = 'array'),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, year)
) STRICT;

CREATE TABLE core_region_settings (
  setting_key TEXT PRIMARY KEY CHECK (length(trim(setting_key)) > 0),
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;
`,
}
