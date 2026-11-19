// 2026-11-19: Per-school HR profile completeness checklist configuration.
export const hrCompletenessConfigMigration = {
  version: 33,
  name: 'hr-completeness-config',
  sql: `
CREATE TABLE hr_completeness_configs (
  school_uid TEXT PRIMARY KEY REFERENCES org_schools (school_uid),
  field_keys_json TEXT NOT NULL CHECK (json_valid(field_keys_json) AND json_type(field_keys_json) = 'array'),
  exclude_retired INTEGER NOT NULL DEFAULT 1 CHECK (exclude_retired IN (0, 1)),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;
`,
}
