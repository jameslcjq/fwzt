// 2026-11-20: allow select custom fields to link to a core_lookup_tables column for dynamic dropdown options,
// and optionally carry additional columns from the matched lookup row when exporting the HR master register.
export const customFieldLookupLinkMigration = {
  version: 36,
  name: 'custom-field-lookup-link',
  sql: `
ALTER TABLE hr_custom_fields ADD COLUMN lookup_table_uid TEXT REFERENCES core_lookup_tables (table_uid);
ALTER TABLE hr_custom_fields ADD COLUMN lookup_key_column TEXT;
ALTER TABLE hr_custom_fields ADD COLUMN lookup_export_columns_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(lookup_export_columns_json) AND json_type(lookup_export_columns_json) = 'array');
`,
}
