export const hrProfileMigration = {
  version: 9,
  name: 'hr-profile',
  sql: `
CREATE TABLE hr_records (
  record_uid TEXT PRIMARY KEY CHECK (length(trim(record_uid)) > 0),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  kind TEXT NOT NULL CHECK (kind IN ('basic', 'education', 'credential', 'registration', 'employment', 'title', 'appointment', 'teaching', 'experience')),
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('draft', 'confirmed', 'voided')),
  date_precision TEXT NOT NULL CHECK (date_precision IN ('day', 'month', 'year', 'unknown')),
  valid_from TEXT,
  valid_to TEXT,
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object'),
  attachments_json TEXT NOT NULL CHECK (json_valid(attachments_json) AND json_type(attachments_json) = 'array'),
  basis TEXT NOT NULL CHECK (length(trim(basis)) > 0),
  source_json TEXT CHECK (source_json IS NULL OR json_valid(source_json)),
  CHECK (kind <> 'basic' OR json_extract(values_json, '$."身份证号码"') IS NULL)
) STRICT;

CREATE INDEX hr_records_by_person ON hr_records (person_uid, kind);
CREATE INDEX hr_records_by_school ON hr_records (school_uid, kind);
CREATE UNIQUE INDEX hr_records_one_basic_per_person ON hr_records (person_uid) WHERE kind = 'basic';

CREATE TABLE hr_record_versions (
  event_uid TEXT PRIMARY KEY CHECK (length(trim(event_uid)) > 0),
  record_uid TEXT NOT NULL REFERENCES hr_records (record_uid),
  revision INTEGER NOT NULL CHECK (revision > 0),
  before_json TEXT CHECK (before_json IS NULL OR (json_valid(before_json) AND json_type(before_json) = 'object')),
  after_json TEXT NOT NULL CHECK (json_valid(after_json) AND json_type(after_json) = 'object'),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  request_uid TEXT,
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  legacy_payload_hash TEXT CHECK (legacy_payload_hash IS NULL OR (length(legacy_payload_hash) = 64 AND legacy_payload_hash NOT GLOB '*[^0-9a-f]*')),
  UNIQUE (record_uid, revision)
) STRICT;

CREATE TABLE hr_profile_events (
  event_uid TEXT PRIMARY KEY CHECK (length(trim(event_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  kind TEXT NOT NULL CHECK (length(trim(kind)) > 0),
  data_json TEXT NOT NULL CHECK (json_valid(data_json)),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE TABLE migration_hr_id_map (
  source_system TEXT NOT NULL CHECK (length(trim(source_system)) > 0),
  source_table TEXT NOT NULL CHECK (length(trim(source_table)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_uid TEXT NOT NULL CHECK (length(trim(target_uid)) > 0),
  PRIMARY KEY (source_system, source_table, source_id)
) STRICT;

CREATE TRIGGER hr_record_versions_no_update BEFORE UPDATE ON hr_record_versions
BEGIN
  SELECT RAISE(ABORT, 'Profile history is immutable');
END;

CREATE TRIGGER hr_record_versions_no_delete BEFORE DELETE ON hr_record_versions
BEGIN
  SELECT RAISE(ABORT, 'Profile history is immutable');
END;

CREATE TRIGGER hr_profile_events_no_update BEFORE UPDATE ON hr_profile_events
BEGIN
  SELECT RAISE(ABORT, 'Profile history is immutable');
END;

CREATE TRIGGER hr_profile_events_no_delete BEFORE DELETE ON hr_profile_events
BEGIN
  SELECT RAISE(ABORT, 'Profile history is immutable');
END;
`,
}
