// 2026-11-19: School-level subject specialty teachers (1 specialty subject per teacher per school).
export const subjectSpecialtiesMigration = {
  version: 34,
  name: 'subject-specialties',
  sql: `
CREATE TABLE acad_subject_specialties (
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  subject_name TEXT NOT NULL CHECK (length(trim(subject_name)) > 0),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  PRIMARY KEY (school_uid, person_uid)
) STRICT;

CREATE INDEX idx_acad_subject_specialties_school_subject ON acad_subject_specialties (school_uid, subject_name);
`,
}
