export const hrEvidenceMigration = {
  version: 19,
  name: 'hr-evidence',
  sql: `
CREATE TABLE hr_evidence (
  evidence_uid TEXT PRIMARY KEY CHECK (length(trim(evidence_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  doc_number TEXT NOT NULL CHECK (length(trim(doc_number)) > 0),
  title TEXT,
  issued_by TEXT,
  issued_date TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'voided')),
  basis TEXT,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, doc_number)
) STRICT;

CREATE TABLE hr_evidence_events (
  event_uid TEXT PRIMARY KEY CHECK (length(trim(event_uid)) > 0),
  evidence_uid TEXT NOT NULL REFERENCES hr_evidence (evidence_uid),
  revision INTEGER NOT NULL CHECK (revision > 0),
  before_json TEXT CHECK (before_json IS NULL OR (json_valid(before_json) AND json_type(before_json) = 'object')),
  after_json TEXT NOT NULL CHECK (json_valid(after_json) AND json_type(after_json) = 'object'),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0),
  UNIQUE (evidence_uid, revision)
) STRICT;

CREATE TRIGGER hr_evidence_events_no_update BEFORE UPDATE ON hr_evidence_events BEGIN SELECT RAISE(ABORT, 'Evidence history is immutable'); END;
CREATE TRIGGER hr_evidence_events_no_delete BEFORE DELETE ON hr_evidence_events BEGIN SELECT RAISE(ABORT, 'Evidence history is immutable'); END;
`,
}
