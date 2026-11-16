export const bureauFormReportVersionsMigration = {
  version: 5,
  name: 'bureau-form-report-versions',
  sql: `
CREATE TABLE bureau_form_report_versions (
  version_uid TEXT PRIMARY KEY CHECK (length(trim(version_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  month TEXT NOT NULL CHECK (
    month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(month, 6, 2) BETWEEN '01' AND '12'
  ),
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload TEXT NOT NULL CHECK (
    json_valid(payload) AND json_type(payload) = 'object' AND
    json_extract(payload, '$.report_source') IS 'form' AND json_extract(payload, '$.month') IS month AND
    json_type(payload, '$.submitted_at') IS 'text' AND json_type(payload, '$.received_at') IS 'text'
  ),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  UNIQUE (school_uid, month, revision)
) STRICT;

CREATE TRIGGER bureau_form_report_versions_no_replacement BEFORE INSERT ON bureau_form_report_versions
WHEN EXISTS (
  SELECT 1 FROM bureau_form_report_versions
  WHERE version_uid = NEW.version_uid OR (school_uid = NEW.school_uid AND month = NEW.month AND revision = NEW.revision)
)
BEGIN
  SELECT RAISE(ABORT, 'Bureau form report versions are immutable');
END;

CREATE TRIGGER bureau_form_report_versions_no_update BEFORE UPDATE ON bureau_form_report_versions
BEGIN
  SELECT RAISE(ABORT, 'Bureau form report versions are immutable');
END;

CREATE TRIGGER bureau_form_report_versions_no_delete BEFORE DELETE ON bureau_form_report_versions
BEGIN
  SELECT RAISE(ABORT, 'Bureau form report versions are immutable');
END;
`,
}
