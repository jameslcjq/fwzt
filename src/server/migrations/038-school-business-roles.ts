// 2026-11-23 (user: "去掉教师 / 管理员只做管理 / 6 个固定业务块：学校管理员、人事、教务、工资、差旅、发票"):
// - Expands auth_memberships school roles to include school_travel (差旅) and school_invoice (发票),
//   while school_finance represents 工资.
// - Backfills school_travel and school_invoice for every existing school_finance membership so existing
//   finance accounts seamlessly keep 工资 + 差旅 + 发票 without disruption.
export const schoolBusinessRolesMigration = {
  version: 38,
  name: 'school-business-roles',
  sql: `
CREATE TABLE auth_memberships_v3 (
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  scope TEXT NOT NULL,
  school_uid TEXT REFERENCES org_schools (school_uid),
  district_uid TEXT REFERENCES org_districts (district_uid),
  role TEXT NOT NULL,
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER CHECK (valid_until > valid_from),
  CHECK (
    (scope = 'school' AND school_uid IS NOT NULL AND district_uid IS NULL AND
      role IN ('school_admin', 'approver', 'school_hr', 'school_academic', 'school_finance', 'school_travel', 'school_invoice', 'teacher'))
    OR (scope = 'region' AND school_uid IS NULL AND district_uid IS NULL AND
      role IN ('bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer'))
    OR (scope = 'district' AND school_uid IS NULL AND district_uid IS NOT NULL AND role = 'district_viewer')
    OR (scope = 'platform' AND school_uid IS NULL AND district_uid IS NULL AND role = 'platform_admin')
  )
) STRICT;
INSERT INTO auth_memberships_v3 (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, scope, school_uid, district_uid, role, valid_from, valid_until FROM auth_memberships;
DROP INDEX auth_membership_school_role;
DROP INDEX auth_membership_district_role;
DROP INDEX auth_membership_nonschool_role;
DROP TABLE auth_memberships;
ALTER TABLE auth_memberships_v3 RENAME TO auth_memberships;
CREATE UNIQUE INDEX auth_membership_school_role ON auth_memberships (account_uid, school_uid, role) WHERE scope = 'school';
CREATE UNIQUE INDEX auth_membership_district_role ON auth_memberships (account_uid, district_uid, role) WHERE scope = 'district';
CREATE UNIQUE INDEX auth_membership_nonschool_role ON auth_memberships (account_uid, scope, role) WHERE scope IN ('region', 'platform');

INSERT OR IGNORE INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, 'school', school_uid, NULL, 'school_travel', valid_from, valid_until
  FROM auth_memberships
  WHERE scope = 'school' AND role = 'school_finance';
INSERT OR IGNORE INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, 'school', school_uid, NULL, 'school_invoice', valid_from, valid_until
  FROM auth_memberships
  WHERE scope = 'school' AND role = 'school_finance';
`,
}
