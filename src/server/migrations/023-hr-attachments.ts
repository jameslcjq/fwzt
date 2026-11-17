export const hrAttachmentsMigration = {
  version: 23,
  name: 'hr-attachments',
  sql: `
CREATE TABLE file_objects (
  file_uid TEXT PRIMARY KEY CHECK (length(trim(file_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  original_name TEXT NOT NULL CHECK (length(trim(original_name)) > 0),
  mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  file_size INTEGER NOT NULL CHECK (file_size > 0 AND file_size <= 5242880),
  sha256 TEXT NOT NULL UNIQUE CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  storage_key TEXT NOT NULL UNIQUE CHECK (length(trim(storage_key)) > 0),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0)
) STRICT;

CREATE TABLE file_links (
  link_uid TEXT PRIMARY KEY CHECK (length(trim(link_uid)) > 0),
  owner_type TEXT NOT NULL CHECK (owner_type = 'hr_record'),
  owner_uid TEXT NOT NULL REFERENCES hr_records (record_uid),
  file_uid TEXT NOT NULL REFERENCES file_objects (file_uid),
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  UNIQUE (owner_type, owner_uid, file_uid)
) STRICT;

CREATE INDEX file_links_by_owner ON file_links (owner_type, owner_uid);
CREATE INDEX file_objects_by_school ON file_objects (school_uid, created_at);
`,
}
