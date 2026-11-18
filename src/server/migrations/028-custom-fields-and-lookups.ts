// 2026-11-18, doc/人事档案对照表与导入导出方案-20261118.md:
// - A10: 公办 / 民办 is a property of the school.
// - A9, A11, Q13: the region's own HR fields (自定义字段), added by the platform or bureau administrator to one record
//   kind; values are kept in the records like the built-in fields. 工作性质 under 编制与在岗 is the first one.
// - Q7: 对照表, editable by the same administrators. A value map (标准值 ↔ 写法) is used when a form is exported or
//   imported; a reference table (for example the 工资报账 desktop's 岗位工资对照) is kept as data. Every change is logged
//   in core_lookup_events, which cannot be changed or removed.
export const customFieldsAndLookupsMigration = {
  version: 28,
  name: 'custom-fields-and-lookups',
  sql: `
ALTER TABLE org_schools ADD COLUMN ownership TEXT CHECK (ownership IS NULL OR ownership IN ('公办', '民办'));

CREATE TABLE hr_custom_fields (
  field_uid TEXT PRIMARY KEY CHECK (length(trim(field_uid)) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('basic', 'education', 'credential', 'registration', 'employment', 'title', 'appointment', 'teaching', 'experience')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 30),
  type TEXT NOT NULL CHECK (type IN ('text', 'number', 'date', 'select')),
  options_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(options_json) AND json_type(options_json) = 'array'),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 100000),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  notes TEXT,
  created_by_name TEXT NOT NULL CHECK (length(trim(created_by_name)) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_by_name TEXT NOT NULL CHECK (length(trim(updated_by_name)) > 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
  UNIQUE (kind, name)
) STRICT;
INSERT INTO hr_custom_fields (field_uid, kind, name, type, options_json, sort_order, active, notes, created_by_name, created_at, updated_by_name, updated_at)
  VALUES ('custom-work-nature', 'employment', '工作性质', 'text', '[]', 10, 1, '如国干、工人；年度考核结果登记表的“工作性质”列', '系统', 0, '系统', 0);

CREATE TABLE core_lookup_tables (
  table_uid TEXT PRIMARY KEY CHECK (length(trim(table_uid)) > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0 AND length(name) <= 40),
  kind TEXT NOT NULL CHECK (kind IN ('value_map', 'reference')),
  columns_json TEXT NOT NULL CHECK (json_valid(columns_json) AND json_type(columns_json) = 'array' AND json_array_length(columns_json) > 0),
  description TEXT,
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
) STRICT;
CREATE TABLE core_lookup_rows (
  row_uid TEXT PRIMARY KEY CHECK (length(trim(row_uid)) > 0),
  table_uid TEXT NOT NULL REFERENCES core_lookup_tables (table_uid),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  values_json TEXT NOT NULL CHECK (json_valid(values_json) AND json_type(values_json) = 'object')
) STRICT;
CREATE INDEX core_lookup_rows_by_table ON core_lookup_rows (table_uid, sort_order);
CREATE TABLE core_lookup_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_uid TEXT NOT NULL CHECK (length(trim(table_uid)) > 0),
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object'),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;
CREATE TRIGGER core_lookup_events_no_update BEFORE UPDATE ON core_lookup_events BEGIN SELECT RAISE(ABORT, 'Lookup events are immutable'); END;
CREATE TRIGGER core_lookup_events_no_delete BEFORE DELETE ON core_lookup_events BEGIN SELECT RAISE(ABORT, 'Lookup events are immutable'); END;

-- Starting value maps (Q7). Editable afterwards; the standard value is what the HR file keeps.
INSERT INTO core_lookup_tables (table_uid, name, kind, columns_json, description, created_at, updated_at) VALUES
  ('map-ethnicity', '民族', 'value_map', '["标准值","写法"]', '人事档案存“汉族”，表格写“汉”', 0, 0),
  ('map-putonghua', '普通话等级', 'value_map', '["标准值","写法"]', '人事档案存全称，表格写简称', 0, 0),
  ('map-title', '职称简称', 'value_map', '["标准值","写法"]', '年度考核结果登记表“何年何职称”里用的简称', 0, 0);
INSERT INTO core_lookup_rows (row_uid, table_uid, sort_order, values_json) VALUES
  ('map-ethnicity-1', 'map-ethnicity', 1, '{"标准值":"汉族","写法":"汉"}'),
  ('map-putonghua-1', 'map-putonghua', 1, '{"标准值":"一级甲等","写法":"一甲"}'),
  ('map-putonghua-2', 'map-putonghua', 2, '{"标准值":"一级乙等","写法":"一乙"}'),
  ('map-putonghua-3', 'map-putonghua', 3, '{"标准值":"二级甲等","写法":"二甲"}'),
  ('map-putonghua-4', 'map-putonghua', 4, '{"标准值":"二级乙等","写法":"二乙"}'),
  ('map-putonghua-5', 'map-putonghua', 5, '{"标准值":"三级甲等","写法":"三甲"}'),
  ('map-putonghua-6', 'map-putonghua', 6, '{"标准值":"三级乙等","写法":"三乙"}'),
  ('map-title-1', 'map-title', 1, '{"标准值":"正高级教师","写法":"正高"}'),
  ('map-title-2', 'map-title', 2, '{"标准值":"高级教师","写法":"高级"}'),
  ('map-title-3', 'map-title', 3, '{"标准值":"一级教师","写法":"一级"}'),
  ('map-title-4', 'map-title', 4, '{"标准值":"二级教师","写法":"二级"}'),
  ('map-title-5', 'map-title', 5, '{"标准值":"三级教师","写法":"三级"}');
`,
}
