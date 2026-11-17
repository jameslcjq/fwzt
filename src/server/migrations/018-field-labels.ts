export const fieldLabelsMigration = {
  version: 18,
  name: 'field-labels',
  sql: `
CREATE TABLE field_label_maps (
  field_label_uid TEXT PRIMARY KEY CHECK (length(trim(field_label_uid)) > 0),
  region_uid TEXT NOT NULL REFERENCES region_profile (region_uid),
  form TEXT NOT NULL CHECK (length(trim(form)) > 0),
  field TEXT NOT NULL CHECK (length(trim(field)) > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  value_map_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(value_map_json) AND json_type(value_map_json) = 'object'),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (region_uid, form, field)
) STRICT;

CREATE TABLE form_fields (
  form_field_uid TEXT PRIMARY KEY CHECK (length(trim(form_field_uid)) > 0),
  region_uid TEXT NOT NULL REFERENCES region_profile (region_uid),
  form TEXT NOT NULL CHECK (length(trim(form)) > 0),
  field TEXT NOT NULL CHECK (length(trim(field)) > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  type TEXT NOT NULL DEFAULT 'text' CHECK (type IN ('text', 'number', 'date', 'dateMonth', 'select', 'image')),
  required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
  options_json TEXT CHECK (options_json IS NULL OR json_valid(options_json)),
  minimum INTEGER,
  maximum INTEGER,
  suffix TEXT,
  unit TEXT,
  notes TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100000),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (region_uid, form, field)
) STRICT;

CREATE INDEX form_fields_by_form ON form_fields (region_uid, form, sort_order, field);

CREATE INDEX field_label_maps_by_form ON field_label_maps (region_uid, form, sort_order);
`,
}
