// D-17: a school account can be bound to one person of that school, so a teacher sees only their own payroll rows.
// Every bind and unbind is kept in an immutable log.
// D-06: attachments are stored per school (the same file uploaded by two schools is two objects) and can be linked to
// HR records and travel registrations. The earlier tables (migration 023) were never exposed, so they hold no rows in
// practice; they are rebuilt with their rows copied, never dropped with data.
export const bindingsAndAttachmentsMigration = {
  version: 26,
  name: 'bindings-and-attachments',
  sql: `
CREATE TABLE auth_person_bindings (
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  bound_by_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  bound_at INTEGER NOT NULL CHECK (bound_at >= 0),
  PRIMARY KEY (account_uid, school_uid),
  UNIQUE (school_uid, person_uid)
) STRICT;

CREATE TABLE audit_person_binding (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  action TEXT NOT NULL CHECK (action IN ('bind', 'unbind')),
  actor_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;

CREATE TRIGGER audit_person_binding_no_update BEFORE UPDATE ON audit_person_binding
BEGIN SELECT RAISE(ABORT, 'Person binding events are immutable'); END;
CREATE TRIGGER audit_person_binding_no_delete BEFORE DELETE ON audit_person_binding
BEGIN SELECT RAISE(ABORT, 'Person binding events are immutable'); END;

CREATE TABLE file_objects_v2 (
  file_uid TEXT PRIMARY KEY CHECK (length(trim(file_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  original_name TEXT NOT NULL CHECK (length(trim(original_name)) > 0),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  file_size INTEGER NOT NULL CHECK (file_size > 0 AND file_size <= 5242880),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  storage_key TEXT NOT NULL UNIQUE CHECK (length(trim(storage_key)) > 0),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (school_uid, sha256)
) STRICT;
INSERT INTO file_objects_v2 SELECT file_uid, school_uid, original_name, mime_type, file_size, sha256, storage_key,
  created_by_account_uid, created_by_name, created_at FROM file_objects;

CREATE TABLE file_links_v2 (
  link_uid TEXT PRIMARY KEY CHECK (length(trim(link_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('hr_record', 'travel_application')),
  owner_uid TEXT NOT NULL CHECK (length(trim(owner_uid)) > 0),
  file_uid TEXT NOT NULL REFERENCES file_objects_v2 (file_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (owner_type, owner_uid, file_uid)
) STRICT;
INSERT INTO file_links_v2 SELECT l.link_uid, r.school_uid, l.owner_type, l.owner_uid, l.file_uid, l.created_at
  FROM file_links AS l JOIN hr_records AS r ON r.record_uid = l.owner_uid;

DROP INDEX file_links_by_owner;
DROP INDEX file_objects_by_school;
DROP TABLE file_links;
DROP TABLE file_objects;
ALTER TABLE file_objects_v2 RENAME TO file_objects;
ALTER TABLE file_links_v2 RENAME TO file_links;
CREATE INDEX file_links_by_owner ON file_links (owner_type, owner_uid);
CREATE INDEX file_objects_by_school ON file_objects (school_uid, created_at);
`,
}
