// 2026-11-19: Teacher self-service query link per school and pending HR profile change requests (requires HR confirmation).
export const hrSelfServiceMigration = {
  version: 31,
  name: 'hr-self-service',
  sql: `
CREATE TABLE hr_self_service_links (
  school_uid TEXT PRIMARY KEY REFERENCES org_schools (school_uid),
  slug TEXT NOT NULL UNIQUE CHECK (length(trim(slug)) >= 16),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;

CREATE TABLE hr_change_requests (
  request_uid TEXT PRIMARY KEY CHECK (length(trim(request_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  person_name TEXT NOT NULL CHECK (length(trim(person_name)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('basic', 'education', 'title', 'credential', 'registration', 'experience')),
  target_record_uid TEXT,
  base_revision INTEGER NOT NULL DEFAULT 0 CHECK (base_revision >= 0),
  before_json TEXT CHECK (before_json IS NULL OR (json_valid(before_json) AND json_type(before_json) = 'object')),
  after_json TEXT NOT NULL CHECK (json_valid(after_json) AND json_type(after_json) = 'object'),
  valid_from TEXT,
  valid_to TEXT,
  date_precision TEXT NOT NULL DEFAULT 'unknown' CHECK (date_precision IN ('day', 'month', 'year', 'unknown')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  submitted_at TEXT NOT NULL CHECK (length(trim(submitted_at)) > 0),
  reviewed_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  reviewed_by_name TEXT,
  reviewed_at TEXT,
  review_note TEXT
) STRICT;

CREATE INDEX idx_hr_change_requests_school_status ON hr_change_requests (school_uid, status, submitted_at DESC);
CREATE INDEX idx_hr_change_requests_person ON hr_change_requests (person_uid, submitted_at DESC);
`,
}
