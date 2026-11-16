export const bureauReportImportsMigration = {
  version: 3,
  name: 'bureau-report-imports',
  sql: `
CREATE TABLE bureau_report_imports (
  report_uid TEXT PRIMARY KEY CHECK (length(trim(report_uid)) > 0),
  source_id TEXT NOT NULL UNIQUE CHECK (length(trim(source_id)) > 0),
  source_hash TEXT NOT NULL CHECK (length(source_hash) = 64 AND source_hash NOT GLOB '*[^0-9a-f]*'),
  batch_uid TEXT NOT NULL CHECK (length(trim(batch_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  month TEXT NOT NULL CHECK (
    month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(month, 6, 2) BETWEEN '01' AND '12'
  ),
  report_source TEXT NOT NULL CHECK (report_source IN ('api', 'form')),
  original_payload TEXT NOT NULL CHECK (json_valid(original_payload) AND json_type(original_payload) = 'object'),
  UNIQUE (school_uid, month)
) STRICT;

CREATE TRIGGER bureau_report_imports_no_replacement BEFORE INSERT ON bureau_report_imports
WHEN EXISTS (
  SELECT 1 FROM bureau_report_imports
  WHERE report_uid = NEW.report_uid OR source_id = NEW.source_id
     OR (school_uid = NEW.school_uid AND month = NEW.month)
)
BEGIN
  SELECT RAISE(ABORT, 'Bureau report import history is immutable');
END;

CREATE TRIGGER bureau_report_imports_no_update BEFORE UPDATE ON bureau_report_imports
BEGIN
  SELECT RAISE(ABORT, 'Bureau report import history is immutable');
END;

CREATE TRIGGER bureau_report_imports_no_delete BEFORE DELETE ON bureau_report_imports
BEGIN
  SELECT RAISE(ABORT, 'Bureau report import history is immutable');
END;
`,
}
