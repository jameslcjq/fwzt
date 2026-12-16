// 2026-12-15: Versioned policy standard lookup tables (effective_from / effective_to / policy_doc)
// so historical payroll reconciliation and desktop clients can query standards as of any date.
export const policyStandardVersionsMigration = {
  version: 44,
  name: 'policy-standard-versions',
  sql: `
CREATE TABLE core_lookup_versions (
  version_uid TEXT PRIMARY KEY CHECK (length(trim(version_uid)) > 0),
  table_uid TEXT NOT NULL REFERENCES core_lookup_tables (table_uid) ON DELETE CASCADE,
  effective_from TEXT NOT NULL CHECK (effective_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  effective_to TEXT CHECK (effective_to IS NULL OR (effective_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND effective_to >= effective_from)),
  policy_doc TEXT NOT NULL DEFAULT '',
  rows_json TEXT NOT NULL CHECK (json_valid(rows_json) AND json_type(rows_json) = 'array'),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (table_uid, effective_from)
) STRICT;

CREATE INDEX idx_core_lookup_versions_table
  ON core_lookup_versions (table_uid, effective_from DESC);
`,
}
