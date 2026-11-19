// 2026-11-19:
// - Scope hr_records_one_basic_per_person to (school_uid, person_uid) so a teacher transferred out of School A
//   (valid_until closed) can be imported or created with a basic profile record at School B without hitting a global
//   UNIQUE constraint on person_uid.
// - Rebuild hr_assessments with UNIQUE (school_uid, person_uid, year) instead of UNIQUE (person_uid, year) so a
//   cross-school transfer or dual-affiliated staff member cannot cause a 409 deadlock or overwrite another school's
//   finalized assessment record. Existing rows and hr_assessment_events history are preserved unchanged.
export const crossSchoolHrAndAssessmentsMigration = {
  version: 35,
  name: 'cross-school-hr-and-assessments',
  disableForeignKeys: true,
  sql: `
DROP INDEX hr_records_one_basic_per_person;
CREATE UNIQUE INDEX hr_records_one_basic_per_person ON hr_records (school_uid, person_uid) WHERE kind = 'basic';

CREATE TABLE hr_assessments_v2 (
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
  UNIQUE (school_uid, person_uid, year)
) STRICT;

INSERT INTO hr_assessments_v2 (
  assessment_uid, person_uid, school_uid, year, grade, remark, revision,
  source, updated_by_account_uid, updated_by_name, updated_at
)
SELECT
  assessment_uid, person_uid, school_uid, year, grade, remark, revision,
  source, updated_by_account_uid, updated_by_name, updated_at
FROM hr_assessments;

DROP INDEX hr_assessments_by_school_year;
DROP TABLE hr_assessments;
ALTER TABLE hr_assessments_v2 RENAME TO hr_assessments;
CREATE INDEX hr_assessments_by_school_year ON hr_assessments (school_uid, year);
`,
}
