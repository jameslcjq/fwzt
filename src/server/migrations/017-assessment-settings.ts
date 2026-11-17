export const assessmentSettingsMigration = {
  version: 17,
  name: 'assessment-settings',
  sql: `
CREATE TABLE hr_assessment_settings (
  assessment_settings_uid TEXT PRIMARY KEY CHECK (length(trim(assessment_settings_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  required_grade TEXT NOT NULL DEFAULT '合格' CHECK (length(trim(required_grade)) > 0),
  excellent_cap INTEGER NOT NULL DEFAULT 100 CHECK (excellent_cap BETWEEN 0 AND 100),
  finalized INTEGER NOT NULL DEFAULT 0 CHECK (finalized IN (0, 1)),
  finalized_by TEXT,
  finalized_at TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, year)
) STRICT;
`,
}
