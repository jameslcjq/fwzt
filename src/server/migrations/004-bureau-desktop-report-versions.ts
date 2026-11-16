export const bureauDesktopReportVersionsMigration = {
  version: 4,
  name: 'bureau-desktop-report-versions',
  sql: `
CREATE TABLE bureau_desktop_report_versions (
  version_uid TEXT PRIMARY KEY CHECK (length(trim(version_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  month TEXT NOT NULL CHECK (
    month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]' AND substr(month, 6, 2) BETWEEN '01' AND '12'
  ),
  revision INTEGER NOT NULL CHECK (revision > 0),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'),
  received_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  UNIQUE (school_uid, month, revision)
) STRICT;

CREATE TRIGGER bureau_desktop_report_versions_no_replacement BEFORE INSERT ON bureau_desktop_report_versions
WHEN EXISTS (
  SELECT 1 FROM bureau_desktop_report_versions
  WHERE version_uid = NEW.version_uid OR (school_uid = NEW.school_uid AND month = NEW.month AND revision = NEW.revision)
)
BEGIN
  SELECT RAISE(ABORT, 'Bureau desktop report versions are immutable');
END;

CREATE TRIGGER bureau_desktop_report_versions_no_update BEFORE UPDATE ON bureau_desktop_report_versions
BEGIN
  SELECT RAISE(ABORT, 'Bureau desktop report versions are immutable');
END;

CREATE TRIGGER bureau_desktop_report_versions_no_delete BEFORE DELETE ON bureau_desktop_report_versions
BEGIN
  SELECT RAISE(ABORT, 'Bureau desktop report versions are immutable');
END;
`,
}
