// 2026-11-18 (user: "账号管理和学校信息维护都补上…有个教育局或者片区管理员账户用来浏览统计"):
// - 片区 (districts): a named group of the region's schools; a school belongs to at most one district.
// - Two read-only posts: bureau_viewer (region scope, every school) and district_viewer (district scope, that district's
//   schools). auth_memberships is rebuilt to allow the district scope; every existing row is copied unchanged.
// - Every administrative change to accounts, schools and districts is kept in audit_admin_events, which cannot be changed
//   or removed. It never holds a password or password hash.
export const districtsAndAdminMigration = {
  version: 27,
  name: 'districts-and-admin',
  sql: `
CREATE TABLE org_districts (
  district_uid TEXT PRIMARY KEY CHECK (length(trim(district_uid)) > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0 AND length(name) <= 50),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

CREATE TABLE org_district_schools (
  district_uid TEXT NOT NULL REFERENCES org_districts (district_uid),
  school_uid TEXT NOT NULL UNIQUE REFERENCES org_schools (school_uid),
  PRIMARY KEY (district_uid, school_uid)
) STRICT;

CREATE TABLE auth_memberships_v2 (
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  scope TEXT NOT NULL,
  school_uid TEXT REFERENCES org_schools (school_uid),
  district_uid TEXT REFERENCES org_districts (district_uid),
  role TEXT NOT NULL,
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER CHECK (valid_until > valid_from),
  CHECK (
    (scope = 'school' AND school_uid IS NOT NULL AND district_uid IS NULL AND
      role IN ('school_admin', 'approver', 'school_hr', 'school_academic', 'school_finance', 'teacher'))
    OR (scope = 'region' AND school_uid IS NULL AND district_uid IS NULL AND
      role IN ('bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer'))
    OR (scope = 'district' AND school_uid IS NULL AND district_uid IS NOT NULL AND role = 'district_viewer')
    OR (scope = 'platform' AND school_uid IS NULL AND district_uid IS NULL AND role = 'platform_admin')
  )
) STRICT;
INSERT INTO auth_memberships_v2 (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, scope, school_uid, NULL, role, valid_from, valid_until FROM auth_memberships;
DROP INDEX auth_membership_school_role;
DROP INDEX auth_membership_nonschool_role;
DROP TABLE auth_memberships;
ALTER TABLE auth_memberships_v2 RENAME TO auth_memberships;
CREATE UNIQUE INDEX auth_membership_school_role ON auth_memberships (account_uid, school_uid, role) WHERE scope = 'school';
CREATE UNIQUE INDEX auth_membership_district_role ON auth_memberships (account_uid, district_uid, role) WHERE scope = 'district';
CREATE UNIQUE INDEX auth_membership_nonschool_role ON auth_memberships (account_uid, scope, role) WHERE scope IN ('region', 'platform');

CREATE TABLE audit_admin_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK (target_type IN ('account', 'school', 'district')),
  target_uid TEXT NOT NULL CHECK (length(trim(target_uid)) > 0),
  action TEXT NOT NULL CHECK (length(trim(action)) > 0),
  detail_json TEXT NOT NULL CHECK (json_valid(detail_json) AND json_type(detail_json) = 'object'),
  actor_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;
CREATE INDEX audit_admin_events_by_target ON audit_admin_events (target_type, target_uid, event_id);
CREATE TRIGGER audit_admin_events_no_update BEFORE UPDATE ON audit_admin_events BEGIN SELECT RAISE(ABORT, 'Admin events are immutable'); END;
CREATE TRIGGER audit_admin_events_no_delete BEFORE DELETE ON audit_admin_events BEGIN SELECT RAISE(ABORT, 'Admin events are immutable'); END;
`,
}
