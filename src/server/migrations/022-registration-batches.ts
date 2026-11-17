export const registrationBatchesMigration = {
  version: 22,
  name: 'registration-batches',
  sql: `
CREATE TABLE hr_registration_batches (
  batch_uid TEXT PRIMARY KEY CHECK (length(trim(batch_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  form TEXT NOT NULL CHECK (length(trim(form)) > 0),
  file_name TEXT NOT NULL CHECK (length(trim(file_name)) > 0),
  file_sha256 TEXT NOT NULL CHECK (length(file_sha256) = 64 AND file_sha256 NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'applied', 'rejected')),
  total_count INTEGER NOT NULL CHECK (total_count >= 0),
  applied_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;

CREATE TABLE hr_registration_batch_rows (
  batch_row_uid TEXT PRIMARY KEY CHECK (length(trim(batch_row_uid)) > 0),
  batch_uid TEXT NOT NULL REFERENCES hr_registration_batches (batch_uid),
  row_no INTEGER NOT NULL CHECK (row_no > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  person_uid TEXT REFERENCES people_persons (person_uid),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object'),
  outcome TEXT NOT NULL CHECK (outcome IN ('new', 'matched', 'applied', 'rejected')),
  issues_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(issues_json) AND json_type(issues_json) = 'array'),
  UNIQUE (batch_uid, row_no)
) STRICT;

CREATE INDEX hr_registration_batches_by_school ON hr_registration_batches (school_uid, created_at);
CREATE INDEX hr_registration_batch_rows_by_batch ON hr_registration_batch_rows (batch_uid, row_no);
`,
}
