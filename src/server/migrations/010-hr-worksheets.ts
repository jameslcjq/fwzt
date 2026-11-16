export const hrWorksheetsMigration = {
  version: 10,
  name: 'hr-worksheets',
  sql: `
CREATE TABLE migration_row_map (
  source_system TEXT NOT NULL CHECK (length(trim(source_system)) > 0),
  source_table TEXT NOT NULL CHECK (length(trim(source_table)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_table TEXT NOT NULL CHECK (length(trim(target_table)) > 0),
  target_uid TEXT NOT NULL CHECK (length(trim(target_uid)) > 0),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (source_system, source_table, source_id)
) STRICT;

CREATE INDEX migration_row_map_by_target ON migration_row_map (target_table, target_uid);

CREATE TABLE hr_worksheet_rows (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  table_name TEXT NOT NULL CHECK (length(trim(table_name)) > 0),
  row_uid TEXT NOT NULL CHECK (length(trim(row_uid)) > 0),
  base_json TEXT CHECK (base_json IS NULL OR json_valid(base_json)),
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json)),
  UNIQUE (school_uid, table_name, row_uid)
) STRICT;

CREATE TABLE hr_worksheet_imports (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  package_json TEXT NOT NULL CHECK (json_valid(package_json)),
  expected_json TEXT NOT NULL CHECK (json_valid(expected_json)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  applied_at TEXT,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE TABLE hr_events (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  submission_ref TEXT,
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE TABLE hr_roles (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  role TEXT NOT NULL CHECK (role IN ('hr', 'finance', 'hr_finance', 'none')),
  created_by TEXT NOT NULL CHECK (length(trim(created_by)) > 0),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (account_uid, school_uid)
) STRICT;

CREATE TABLE hr_profile_roles (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  role TEXT NOT NULL CHECK (length(trim(role)) > 0),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  UNIQUE (school_uid, account_uid, role)
) STRICT;

CREATE TABLE hr_profile_cutovers (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL UNIQUE REFERENCES org_schools (school_uid),
  source_hash TEXT NOT NULL CHECK (length(trim(source_hash)) > 0),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE TABLE payroll_web_publications (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  period TEXT NOT NULL CHECK (length(trim(period)) > 0),
  source_hash TEXT NOT NULL CHECK (length(trim(source_hash)) > 0),
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (school_uid, source_hash)
) STRICT;

CREATE TRIGGER hr_events_no_update BEFORE UPDATE ON hr_events BEGIN SELECT RAISE(ABORT, 'HR events are immutable'); END;
CREATE TRIGGER hr_events_no_delete BEFORE DELETE ON hr_events BEGIN SELECT RAISE(ABORT, 'HR events are immutable'); END;
CREATE TRIGGER payroll_web_publications_no_update BEFORE UPDATE ON payroll_web_publications BEGIN SELECT RAISE(ABORT, 'Payroll publications are immutable'); END;
CREATE TRIGGER payroll_web_publications_no_delete BEFORE DELETE ON payroll_web_publications BEGIN SELECT RAISE(ABORT, 'Payroll publications are immutable'); END;
`,
}
