export const peopleMigration = {
  version: 7,
  name: 'people',
  sql: `
CREATE TABLE people_persons (
  person_uid TEXT PRIMARY KEY CHECK (length(trim(person_uid)) > 0),
  identity_digest TEXT NOT NULL UNIQUE CHECK (length(identity_digest) = 64 AND identity_digest NOT GLOB '*[^0-9a-f]*'),
  identity_cipher TEXT NOT NULL CHECK (identity_cipher GLOB 'v1.*'),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

CREATE TABLE people_school_affiliations (
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER CHECK (valid_until > valid_from),
  PRIMARY KEY (person_uid, school_uid, valid_from)
) STRICT;

CREATE INDEX people_affiliations_by_school ON people_school_affiliations (school_uid, person_uid);

CREATE TABLE migration_person_id_map (
  source_system TEXT NOT NULL CHECK (length(trim(source_system)) > 0),
  source_table TEXT NOT NULL CHECK (length(trim(source_table)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  PRIMARY KEY (source_system, source_table, source_id)
) STRICT;

CREATE INDEX migration_person_id_map_by_person ON migration_person_id_map (target_uid);

CREATE TABLE people_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  action TEXT NOT NULL CHECK (action IN ('import', 'link', 'correct_identity', 'correct_name', 'affiliate', 'end_affiliation')),
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  detail TEXT NOT NULL CHECK (json_valid(detail) AND json_type(detail) = 'object')
) STRICT;

CREATE TRIGGER people_events_no_update BEFORE UPDATE ON people_events
BEGIN
  SELECT RAISE(ABORT, 'People events are immutable');
END;

CREATE TRIGGER people_events_no_delete BEFORE DELETE ON people_events
BEGIN
  SELECT RAISE(ABORT, 'People events are immutable');
END;
`,
}
