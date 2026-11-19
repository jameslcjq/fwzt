// 2026-11-19: Smart school timetabling (acad_timetable_configs, acad_timetable_plans, acad_timetable_cells).
export const academicTimetableMigration = {
  version: 32,
  name: 'academic-timetable',
  sql: `
CREATE TABLE acad_timetable_configs (
  config_uid TEXT PRIMARY KEY CHECK (length(trim(config_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  term_uid TEXT NOT NULL REFERENCES acad_terms (term_uid),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  days_per_week INTEGER NOT NULL DEFAULT 5 CHECK (days_per_week BETWEEN 5 AND 7),
  week_mode TEXT NOT NULL DEFAULT 'SINGLE_WEEK' CHECK (week_mode IN ('SINGLE_WEEK', 'DOUBLE_WEEK', 'MIXED')),
  periods_json TEXT NOT NULL CHECK (json_valid(periods_json) AND json_type(periods_json) = 'array'),
  assignments_json TEXT NOT NULL CHECK (json_valid(assignments_json) AND json_type(assignments_json) = 'array'),
  subject_rules_json TEXT NOT NULL CHECK (json_valid(subject_rules_json) AND json_type(subject_rules_json) = 'array'),
  teacher_rules_json TEXT NOT NULL CHECK (json_valid(teacher_rules_json) AND json_type(teacher_rules_json) = 'object'),
  fixed_slots_json TEXT NOT NULL CHECK (json_valid(fixed_slots_json) AND json_type(fixed_slots_json) = 'array'),
  groups_json TEXT NOT NULL CHECK (json_valid(groups_json) AND json_type(groups_json) = 'object'),
  room_caps_json TEXT NOT NULL CHECK (json_valid(room_caps_json) AND json_type(room_caps_json) = 'array'),
  updated_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  updated_by_name TEXT,
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0),
  UNIQUE (school_uid, term_uid)
) STRICT;

CREATE INDEX idx_acad_timetable_configs_school_term ON acad_timetable_configs (school_uid, term_uid);

CREATE TABLE acad_timetable_plans (
  plan_uid TEXT PRIMARY KEY CHECK (length(trim(plan_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  term_uid TEXT NOT NULL REFERENCES acad_terms (term_uid),
  plan_name TEXT NOT NULL CHECK (length(trim(plan_name)) > 0),
  is_published INTEGER NOT NULL DEFAULT 0 CHECK (is_published IN (0, 1)),
  b_score INTEGER NOT NULL DEFAULT 0,
  c_score INTEGER NOT NULL DEFAULT 0,
  total_lessons INTEGER NOT NULL DEFAULT 0 CHECK (total_lessons >= 0),
  assigned_count INTEGER NOT NULL DEFAULT 0 CHECK (assigned_count >= 0),
  elapsed_ms INTEGER NOT NULL DEFAULT 0 CHECK (elapsed_ms >= 0),
  violations_json TEXT NOT NULL CHECK (json_valid(violations_json) AND json_type(violations_json) = 'array'),
  created_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_by_name TEXT,
  created_at TEXT NOT NULL CHECK (length(trim(created_at)) > 0),
  updated_at TEXT NOT NULL CHECK (length(trim(updated_at)) > 0)
) STRICT;

CREATE INDEX idx_acad_timetable_plans_school_term ON acad_timetable_plans (school_uid, term_uid, is_published DESC, updated_at DESC);

CREATE TABLE acad_timetable_cells (
  cell_uid TEXT PRIMARY KEY CHECK (length(trim(cell_uid)) > 0),
  plan_uid TEXT NOT NULL REFERENCES acad_timetable_plans (plan_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  term_uid TEXT NOT NULL REFERENCES acad_terms (term_uid),
  grade_name TEXT NOT NULL CHECK (length(trim(grade_name)) > 0),
  class_name TEXT NOT NULL CHECK (length(trim(class_name)) > 0),
  subject_name TEXT NOT NULL CHECK (length(trim(subject_name)) > 0),
  person_uid TEXT REFERENCES people_persons (person_uid),
  teacher_name TEXT NOT NULL DEFAULT '',
  day_of_week INTEGER NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  period_no INTEGER NOT NULL CHECK (period_no BETWEEN 1 AND 16),
  week_type TEXT NOT NULL DEFAULT 'SINGLE' CHECK (week_type IN ('SINGLE', 'DOUBLE', 'BOTH')),
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  remark TEXT
) STRICT;

CREATE INDEX idx_acad_timetable_cells_plan ON acad_timetable_cells (plan_uid, grade_name, class_name, day_of_week, period_no);
CREATE INDEX idx_acad_timetable_cells_teacher ON acad_timetable_cells (plan_uid, person_uid, day_of_week, period_no);
`,
}
