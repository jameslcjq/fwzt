export const academicTermsMigration = {
  version: 20,
  name: 'academic-terms',
  sql: `
CREATE TABLE acad_terms (
  term_uid TEXT PRIMARY KEY CHECK (length(trim(term_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  term_name TEXT NOT NULL CHECK (length(trim(term_name)) > 0),
  school_year TEXT NOT NULL CHECK (length(trim(school_year)) > 0),
  start_date TEXT,
  end_date TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, term_name),
  CHECK (start_date IS NULL OR end_date IS NULL OR (end_date > start_date))
) STRICT;

CREATE INDEX acad_terms_by_school ON acad_terms (school_uid, school_year, term_name);
`,
}
