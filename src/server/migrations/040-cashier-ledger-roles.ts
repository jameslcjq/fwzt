// 2026-12-08 (user: "财务分成 现金岗 总账岗：现金负责登记发票、初审差旅，总账负责执行报账动作；cw是总账，xj是现金；默认现金总账是一个人，学校管理员点击一个开关区分"):
// - Expands auth_memberships school roles with school_cashier (现金岗) and school_ledger (总账岗).
// - Smoothly upgrades existing school finance / invoice / travel memberships so existing cw accounts hold
//   both school_ledger + school_cashier (defaulting every school to single-person combined mode without disruption),
//   and removes the retired school_invoice / school_travel grants.
export const cashierLedgerRolesMigration = {
  version: 40,
  name: 'cashier-ledger-roles',
  sql: `
CREATE TABLE auth_memberships_v4 (
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  scope TEXT NOT NULL,
  school_uid TEXT REFERENCES org_schools (school_uid),
  district_uid TEXT REFERENCES org_districts (district_uid),
  role TEXT NOT NULL,
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER CHECK (valid_until > valid_from),
  CHECK (
    (scope = 'school' AND school_uid IS NOT NULL AND district_uid IS NULL AND
      role IN ('school_admin', 'approver', 'school_hr', 'school_academic', 'school_finance', 'school_travel', 'school_invoice', 'school_cashier', 'school_ledger', 'teacher'))
    OR (scope = 'region' AND school_uid IS NULL AND district_uid IS NULL AND
      role IN ('bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator', 'bureau_viewer'))
    OR (scope = 'district' AND school_uid IS NULL AND district_uid IS NOT NULL AND role = 'district_viewer')
    OR (scope = 'platform' AND school_uid IS NULL AND district_uid IS NULL AND role = 'platform_admin')
  )
) STRICT;

INSERT INTO auth_memberships_v4 (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, scope, school_uid, district_uid, role, valid_from, valid_until FROM auth_memberships;

DROP INDEX auth_membership_school_role;
DROP INDEX auth_membership_district_role;
DROP INDEX auth_membership_nonschool_role;
DROP TABLE auth_memberships;
ALTER TABLE auth_memberships_v4 RENAME TO auth_memberships;

CREATE UNIQUE INDEX auth_membership_school_role ON auth_memberships (account_uid, school_uid, role) WHERE scope = 'school';
CREATE UNIQUE INDEX auth_membership_district_role ON auth_memberships (account_uid, district_uid, role) WHERE scope = 'district';
CREATE UNIQUE INDEX auth_membership_nonschool_role ON auth_memberships (account_uid, scope, role) WHERE scope IN ('region', 'platform');

INSERT OR IGNORE INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, 'school', school_uid, NULL, 'school_ledger', MIN(valid_from), NULL
  FROM auth_memberships
  WHERE scope = 'school' AND role IN ('school_finance', 'school_invoice', 'school_travel')
  GROUP BY account_uid, school_uid;

INSERT OR IGNORE INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT account_uid, 'school', school_uid, NULL, 'school_cashier', MIN(valid_from), NULL
  FROM auth_memberships
  WHERE scope = 'school' AND role IN ('school_finance', 'school_invoice', 'school_travel')
  GROUP BY account_uid, school_uid;

DELETE FROM auth_memberships
  WHERE scope = 'school' AND role IN ('school_invoice', 'school_travel');
`,
}
