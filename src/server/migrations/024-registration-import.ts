export const registrationImportMigration = {
  version: 24,
  name: 'registration-import',
  sql: `
CREATE TABLE hr_registration_imports (
  import_uid TEXT PRIMARY KEY CHECK (length(trim(import_uid)) > 0),
  batch_uid TEXT NOT NULL REFERENCES hr_registration_batches (batch_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  request_uid TEXT UNIQUE,
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0)
) STRICT;

CREATE INDEX hr_registration_imports_by_batch ON hr_registration_imports (batch_uid, recorded_at);
`,
}
