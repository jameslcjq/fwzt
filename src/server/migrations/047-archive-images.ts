// 2026-12-16 (user decision: optional R2 archive inspection images & whitelist pixel masking, spec §6):
// - hr_archive_image_settings: per-school fine-grained switch (default disabled) controlling both upload/admin viewing
//   and teacher self-service whitelist-masked viewing.
// - hr_archive_pages: metadata & masking layout for compressed full-page archive inspection JPEGs stored in private R2.
//   High-resolution originals stay on school archive machines; only one compressed page image is stored per page.
// - hr_archive_page_rows: per-person row coordinate bands ([y1, y2]) bound to a page; supports coordinate/binding
//   updates without re-uploading images, and strict per-school isolation on teacher transfers.
export const archiveImagesMigration = {
  version: 47,
  name: 'archive-images',
  sql: `
CREATE TABLE hr_archive_image_settings (
  school_uid TEXT PRIMARY KEY REFERENCES org_schools (school_uid),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  teacher_self_view_enabled INTEGER NOT NULL DEFAULT 0 CHECK (teacher_self_view_enabled IN (0, 1)),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE TABLE hr_archive_pages (
  page_uid TEXT PRIMARY KEY CHECK (length(trim(page_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  region_uid TEXT NOT NULL CHECK (length(trim(region_uid)) > 0),
  page_kind TEXT NOT NULL CHECK (page_kind IN ('collective', 'personal')),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 200),
  doc_number TEXT NOT NULL DEFAULT '' CHECK (length(doc_number) <= 100),
  effective_date TEXT CHECK (effective_date IS NULL OR length(effective_date) <= 20),
  page_no INTEGER NOT NULL DEFAULT 1 CHECK (page_no >= 1),
  local_ref_no TEXT NOT NULL DEFAULT '' CHECK (length(local_ref_no) <= 100),
  original_sha256 TEXT NOT NULL CHECK (length(original_sha256) = 64),
  cloud_sha256 TEXT NOT NULL CHECK (length(cloud_sha256) = 64),
  object_key TEXT NOT NULL CHECK (length(object_key) <= 256 AND object_key GLOB 'archive/*'),
  content_type TEXT NOT NULL DEFAULT 'image/jpeg' CHECK (content_type = 'image/jpeg'),
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  width INTEGER NOT NULL CHECK (width > 0 AND width <= 10000),
  height INTEGER NOT NULL CHECK (height > 0 AND height <= 10000),
  reviewed INTEGER NOT NULL DEFAULT 0 CHECK (reviewed IN (0, 1)),
  mask_layout_json TEXT CHECK (mask_layout_json IS NULL OR json_valid(mask_layout_json)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_reason TEXT NOT NULL DEFAULT '' CHECK (length(revoked_reason) <= 300),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= 0),
  revoked_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  revoked_by_name TEXT NOT NULL DEFAULT '',
  r2_deleted_at INTEGER CHECK (r2_deleted_at IS NULL OR r2_deleted_at >= 0),
  uploaded_by_instance_uid TEXT REFERENCES auth_client_instances (instance_uid),
  uploaded_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  uploaded_by_name TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE INDEX idx_hr_archive_pages_school_status
  ON hr_archive_pages (school_uid, status, created_at DESC);

CREATE INDEX idx_hr_archive_pages_school_sha
  ON hr_archive_pages (school_uid, cloud_sha256, status);

CREATE INDEX idx_hr_archive_pages_object_key
  ON hr_archive_pages (object_key, status);

CREATE TABLE hr_archive_page_rows (
  row_uid TEXT PRIMARY KEY CHECK (length(trim(row_uid)) > 0),
  page_uid TEXT NOT NULL REFERENCES hr_archive_pages (page_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  row_index INTEGER NOT NULL DEFAULT 0 CHECK (row_index >= 0),
  bands_json TEXT NOT NULL CHECK (json_valid(bands_json)),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 200),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;

CREATE INDEX idx_hr_archive_page_rows_page
  ON hr_archive_page_rows (page_uid, status, row_index ASC);

CREATE INDEX idx_hr_archive_page_rows_person
  ON hr_archive_page_rows (school_uid, person_uid, status);
`,
}
