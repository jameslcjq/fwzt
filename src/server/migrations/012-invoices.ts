// Invoice data moves out of the license database (docs: a license service must not hold business data).
// Legacy ids are stable text ids that the mobile app and desktop client already reference, so they are kept as uid.
export const invoicesMigration = {
  version: 12,
  name: 'invoices',
  sql: `
CREATE TABLE fin_units (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT REFERENCES org_schools (school_uid),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  code TEXT,
  status TEXT NOT NULL CHECK (length(trim(status)) > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE TABLE fin_users (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  wechat_openid TEXT NOT NULL UNIQUE CHECK (length(trim(wechat_openid)) > 0),
  wechat_unionid TEXT,
  name TEXT,
  phone TEXT,
  status TEXT NOT NULL CHECK (length(trim(status)) > 0),
  account_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE TABLE fin_unit_members (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  unit_uid TEXT NOT NULL REFERENCES fin_units (uid),
  user_uid TEXT NOT NULL REFERENCES fin_users (uid),
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (unit_uid, user_uid)
) STRICT;

CREATE TABLE fin_mobile_accounts (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  username TEXT NOT NULL UNIQUE CHECK (length(trim(username)) > 0),
  password_hash TEXT NOT NULL CHECK (length(trim(password_hash)) > 0),
  display_name TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE fin_mobile_account_units (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  account_uid TEXT NOT NULL REFERENCES fin_mobile_accounts (uid),
  unit_uid TEXT NOT NULL REFERENCES fin_units (uid),
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (account_uid, unit_uid)
) STRICT;

CREATE TABLE fin_invoice_facts (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  invoice_key TEXT NOT NULL UNIQUE CHECK (length(trim(invoice_key)) > 0),
  qr_raw TEXT,
  invoice_type TEXT,
  invoice_code TEXT,
  invoice_no TEXT,
  issue_date TEXT,
  check_code TEXT,
  total_amount REAL,
  amount_without_tax REAL,
  tax_amount REAL,
  seller_name TEXT,
  seller_tax_no TEXT,
  buyer_name TEXT,
  buyer_tax_no TEXT,
  remark TEXT,
  verify_status TEXT,
  verify_provider TEXT,
  verify_message TEXT,
  verify_raw TEXT,
  verified_at TEXT,
  first_capture_ref TEXT,
  first_unit_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE INDEX fin_invoice_facts_by_number ON fin_invoice_facts (invoice_no, invoice_code);

CREATE TABLE fin_invoice_captures (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  unit_uid TEXT NOT NULL REFERENCES fin_units (uid),
  created_by_ref TEXT NOT NULL CHECK (length(trim(created_by_ref)) > 0),
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  qr_raw TEXT,
  invoice_type TEXT,
  invoice_code TEXT,
  invoice_no TEXT,
  issue_date TEXT,
  check_code TEXT,
  total_amount REAL,
  amount_without_tax REAL,
  tax_amount REAL,
  seller_name TEXT,
  seller_tax_no TEXT,
  buyer_name TEXT,
  buyer_tax_no TEXT,
  remark TEXT,
  client_request_id TEXT NOT NULL CHECK (length(trim(client_request_id)) > 0),
  desktop_invoice_id TEXT,
  desktop_result TEXT,
  duplicate_reason TEXT,
  version INTEGER NOT NULL CHECK (version > 0),
  global_invoice_id TEXT,
  verify_status TEXT,
  verify_provider TEXT,
  verify_message TEXT,
  verify_raw TEXT,
  verified_at TEXT,
  account_subject TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json)),
  UNIQUE (unit_uid, client_request_id)
) STRICT;

CREATE INDEX fin_invoice_captures_by_unit ON fin_invoice_captures (unit_uid, status, updated_at);
CREATE INDEX fin_invoice_captures_by_number ON fin_invoice_captures (unit_uid, invoice_no);

CREATE TABLE fin_account_subjects (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  unit_uid TEXT NOT NULL REFERENCES fin_units (uid),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  dept_eco_class TEXT,
  default_summary TEXT,
  sort_order INTEGER,
  is_common INTEGER NOT NULL CHECK (is_common IN (0, 1)),
  updated_at TEXT NOT NULL,
  UNIQUE (unit_uid, name)
) STRICT;

CREATE TABLE fin_sync_events (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  unit_uid TEXT NOT NULL REFERENCES fin_units (uid),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX fin_sync_events_by_unit ON fin_sync_events (unit_uid, created_at);

CREATE TRIGGER fin_sync_events_no_update BEFORE UPDATE ON fin_sync_events BEGIN SELECT RAISE(ABORT, 'Sync events are immutable'); END;
CREATE TRIGGER fin_sync_events_no_delete BEFORE DELETE ON fin_sync_events BEGIN SELECT RAISE(ABORT, 'Sync events are immutable'); END;
`,
}
