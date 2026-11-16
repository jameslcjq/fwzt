export const travelMigration = {
  version: 11,
  name: 'travel',
  sql: `
CREATE TABLE travel_settings (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  key TEXT NOT NULL UNIQUE CHECK (length(trim(key)) > 0),
  value TEXT NOT NULL
) STRICT;

CREATE TABLE travel_school_settings (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  key TEXT NOT NULL CHECK (length(trim(key)) > 0),
  value TEXT NOT NULL,
  UNIQUE (school_uid, key)
) STRICT;

CREATE TABLE travel_applications (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  application_no TEXT NOT NULL UNIQUE CHECK (length(trim(application_no)) > 0),
  school_uid TEXT REFERENCES org_schools (school_uid),
  unit_name TEXT NOT NULL CHECK (length(trim(unit_name)) > 0),
  applicant_name TEXT NOT NULL CHECK (length(trim(applicant_name)) > 0),
  department TEXT,
  transport TEXT,
  status TEXT NOT NULL CHECK (length(trim(status)) > 0),
  source_channel TEXT NOT NULL CHECK (length(trim(source_channel)) > 0),
  traveler_count INTEGER NOT NULL CHECK (traveler_count >= 0),
  total_days REAL NOT NULL,
  total_amount REAL NOT NULL,
  remark TEXT,
  rejection_reason TEXT,
  batch_no TEXT,
  approval_print_count INTEGER NOT NULL CHECK (approval_print_count >= 0),
  approval_printed_at TEXT,
  reimbursement_print_count INTEGER NOT NULL CHECK (reimbursement_print_count >= 0),
  reimbursement_printed_at TEXT,
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  submitted_at TEXT,
  approved_at TEXT,
  archived_at TEXT,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE INDEX travel_applications_by_school ON travel_applications (school_uid, status);

CREATE TABLE travel_trip_lines (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  application_uid TEXT NOT NULL REFERENCES travel_applications (uid),
  travel_date TEXT NOT NULL CHECK (length(trim(travel_date)) > 0),
  start_place TEXT NOT NULL,
  end_place TEXT NOT NULL,
  purpose TEXT NOT NULL,
  days REAL NOT NULL,
  allowance_standard REAL NOT NULL,
  allowance_amount REAL NOT NULL,
  transport_fee REAL NOT NULL,
  hotel_fee REAL NOT NULL,
  meal_allowance REAL NOT NULL,
  city_transport_fee REAL NOT NULL,
  insurance_fee REAL NOT NULL,
  ticket_fee REAL NOT NULL,
  line_amount REAL NOT NULL,
  sort_order INTEGER NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE INDEX travel_trip_lines_by_application ON travel_trip_lines (application_uid, sort_order);

CREATE TABLE travel_approval_logs (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  application_uid TEXT NOT NULL REFERENCES travel_applications (uid),
  step_name TEXT NOT NULL,
  approver_name TEXT NOT NULL,
  decision TEXT NOT NULL,
  comment TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE TRIGGER travel_approval_logs_no_update BEFORE UPDATE ON travel_approval_logs BEGIN SELECT RAISE(ABORT, 'Approval logs are immutable'); END;
CREATE TRIGGER travel_approval_logs_no_delete BEFORE DELETE ON travel_approval_logs BEGIN SELECT RAISE(ABORT, 'Approval logs are immutable'); END;
`,
}
