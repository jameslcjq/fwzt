export const bureauSchoolRegistryMigration = {
  version: 6,
  name: 'bureau-school-registry',
  sql: `
CREATE TABLE bureau_school_registry (
  school_uid TEXT PRIMARY KEY REFERENCES org_schools (school_uid),
  report_mode TEXT NOT NULL CHECK (report_mode IN ('api', 'form')),
  contact_name TEXT CHECK (contact_name IS NULL OR length(trim(contact_name)) > 0),
  contact_phone TEXT CHECK (contact_phone IS NULL OR length(trim(contact_phone)) > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'deleted')),
  previous_status TEXT CHECK (previous_status IN ('active', 'disabled')),
  deleted_at INTEGER CHECK (deleted_at >= 0),
  key_digest TEXT NOT NULL UNIQUE CHECK (length(key_digest) = 64 AND key_digest NOT GLOB '*[^0-9a-f]*'),
  key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version > 0),
  registered_at INTEGER NOT NULL CHECK (registered_at >= 0),
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL AND previous_status IS NOT NULL)),
  CHECK (status = 'deleted' OR (deleted_at IS NULL AND previous_status IS NULL))
) STRICT;

CREATE TABLE bureau_school_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_uid TEXT NOT NULL CHECK (length(trim(school_uid)) > 0),
  school_code TEXT NOT NULL CHECK (length(trim(school_code)) > 0),
  action TEXT NOT NULL CHECK (action IN ('create', 'update', 'disable', 'enable', 'reset_key', 'trash', 'restore', 'purge')),
  actor_account_uid TEXT NOT NULL CHECK (length(trim(actor_account_uid)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  detail TEXT NOT NULL CHECK (json_valid(detail) AND json_type(detail) = 'object')
) STRICT;

CREATE TRIGGER bureau_school_audit_no_update BEFORE UPDATE ON bureau_school_audit
BEGIN
  SELECT RAISE(ABORT, 'Bureau school audit records are immutable');
END;

CREATE TRIGGER bureau_school_audit_no_delete BEFORE DELETE ON bureau_school_audit
BEGIN
  SELECT RAISE(ABORT, 'Bureau school audit records are immutable');
END;
`,
}
