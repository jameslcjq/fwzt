// 2026-12-16 (user decision: Option B — allow archive inspection images for schools/staff without HR records yet):
// Rebuilds `hr_archive_page_rows` so `person_uid` is nullable and adds `person_name` + keyed HMAC-SHA256
// `identity_hmac` (never plaintext ID numbers). Each row must bind either to an HR `person_uid` or to
// (`person_name`, `identity_hmac`), enabling both client uploads without pre-populated HR rosters and
// teacher self-service masked archive viewing in `payrollOnly` / archive-only mode.
export const archiveImagesIdentityBindingMigration = {
  version: 48,
  name: 'archive-images-identity-binding',
  disableForeignKeys: true,
  sql: `
CREATE TABLE hr_archive_page_rows_new (
  row_uid TEXT PRIMARY KEY CHECK (length(trim(row_uid)) > 0),
  page_uid TEXT NOT NULL REFERENCES hr_archive_pages (page_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT REFERENCES people_persons (person_uid),
  person_name TEXT NOT NULL DEFAULT '' CHECK (length(person_name) <= 80),
  identity_hmac TEXT CHECK (identity_hmac IS NULL OR length(identity_hmac) = 64),
  row_index INTEGER NOT NULL DEFAULT 0 CHECK (row_index >= 0),
  bands_json TEXT NOT NULL CHECK (json_valid(bands_json)),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 200),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  CHECK (person_uid IS NOT NULL OR (length(trim(person_name)) > 0 AND identity_hmac IS NOT NULL))
) STRICT;

INSERT INTO hr_archive_page_rows_new
  (row_uid, page_uid, school_uid, person_uid, person_name, identity_hmac, row_index, bands_json, summary, status, created_at, updated_at)
SELECT r.row_uid, r.page_uid, r.school_uid, r.person_uid,
       coalesce(p.name, ''), p.identity_digest,
       r.row_index, r.bands_json, r.summary, r.status, r.created_at, r.updated_at
FROM hr_archive_page_rows r
LEFT JOIN people_persons p ON p.person_uid = r.person_uid;

DROP TABLE hr_archive_page_rows;
ALTER TABLE hr_archive_page_rows_new RENAME TO hr_archive_page_rows;

CREATE INDEX idx_hr_archive_page_rows_page
  ON hr_archive_page_rows (page_uid, status, row_index ASC);

CREATE INDEX idx_hr_archive_page_rows_person
  ON hr_archive_page_rows (school_uid, person_uid, status);

CREATE INDEX idx_hr_archive_page_rows_identity
  ON hr_archive_page_rows (school_uid, identity_hmac, status);
`,
}
