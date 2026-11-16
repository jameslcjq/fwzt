export const fundMigration = {
  version: 13,
  name: 'fund',
  sql: `
CREATE TABLE fund_schools (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  unit_name TEXT NOT NULL CHECK (length(trim(unit_name)) > 0),
  fill_code TEXT NOT NULL UNIQUE CHECK (length(trim(fill_code)) > 0),
  school_uid TEXT REFERENCES org_schools (school_uid),
  school_code TEXT,
  stage TEXT,
  merge_center TEXT,
  is_center INTEGER NOT NULL CHECK (is_center IN (0, 1)),
  contact TEXT,
  staff_count INTEGER CHECK (staff_count IS NULL OR staff_count >= 0),
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  collect_enabled INTEGER NOT NULL CHECK (collect_enabled IN (0, 1)),
  collect_scope TEXT NOT NULL CHECK (length(trim(collect_scope)) > 0),
  created_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json)),
  UNIQUE (year, unit_name)
) STRICT;

CREATE INDEX fund_schools_by_school ON fund_schools (school_uid, year);

CREATE TABLE fund_submissions (
  uid TEXT PRIMARY KEY CHECK (length(trim(uid)) > 0),
  fund_school_uid TEXT NOT NULL REFERENCES fund_schools (uid),
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2200),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  filler_name TEXT,
  filler_phone TEXT,
  note TEXT,
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  extra_json TEXT CHECK (extra_json IS NULL OR json_valid(extra_json))
) STRICT;

CREATE INDEX fund_submissions_by_school ON fund_submissions (fund_school_uid, year);

CREATE TRIGGER fund_submissions_no_update BEFORE UPDATE ON fund_submissions BEGIN SELECT RAISE(ABORT, 'Fund submissions are immutable'); END;
CREATE TRIGGER fund_submissions_no_delete BEFORE DELETE ON fund_submissions BEGIN SELECT RAISE(ABORT, 'Fund submissions are immutable'); END;
`,
}
