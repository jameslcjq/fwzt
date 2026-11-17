export const hrAssessmentsMigration = {
  version: 16,
  name: 'hr-assessments',
  sql: `
CREATE TABLE hr_assessments (
  assessment_uid TEXT PRIMARY KEY CHECK (length(trim(assessment_uid)) > 0),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  grade TEXT NOT NULL CHECK (length(trim(grade)) > 0),
  remark TEXT,
  revision INTEGER NOT NULL CHECK (revision > 0),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (person_uid, year)
) STRICT;

CREATE INDEX hr_assessments_by_school_year ON hr_assessments (school_uid, year);

CREATE TABLE hr_assessment_events (
  event_uid TEXT PRIMARY KEY CHECK (length(trim(event_uid)) > 0),
  assessment_uid TEXT NOT NULL REFERENCES hr_assessments (assessment_uid),
  revision INTEGER NOT NULL CHECK (revision > 0),
  before_json TEXT CHECK (before_json IS NULL OR (json_valid(before_json) AND json_type(before_json) = 'object')),
  after_json TEXT NOT NULL CHECK (json_valid(after_json) AND json_type(after_json) = 'object'),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0),
  UNIQUE (assessment_uid, revision)
) STRICT;

CREATE TRIGGER hr_assessment_events_no_update BEFORE UPDATE ON hr_assessment_events BEGIN SELECT RAISE(ABORT, 'Assessment history is immutable'); END;
CREATE TRIGGER hr_assessment_events_no_delete BEFORE DELETE ON hr_assessment_events BEGIN SELECT RAISE(ABORT, 'Assessment history is immutable'); END;
`,
}
