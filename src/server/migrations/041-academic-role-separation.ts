// 2026-12-08 (user: "人事和教务严格区分，历史账号默认先合岗给 rs 补上教务，后续由各校管理员在「本校账号」一键分/合"):
// - Grants school_academic to active school_hr accounts in schools that do not yet have an active school_academic account,
//   so every existing school starts seamlessly in combined HR+Academic mode while strict HR vs Academic gating takes effect.
export const academicRoleSeparationMigration = {
  version: 41,
  name: 'academic-role-separation',
  sql: `
INSERT OR IGNORE INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from, valid_until)
  SELECT m.account_uid, 'school', m.school_uid, NULL, 'school_academic', MIN(m.valid_from), NULL
  FROM auth_memberships m
  JOIN auth_accounts a ON a.account_uid = m.account_uid AND a.disabled = 0
  WHERE m.scope = 'school' AND m.role = 'school_hr'
    AND NOT EXISTS (
      SELECT 1 FROM auth_memberships m2
      JOIN auth_accounts a2 ON a2.account_uid = m2.account_uid AND a2.disabled = 0
      WHERE m2.scope = 'school' AND m2.school_uid = m.school_uid AND m2.role = 'school_academic'
    )
  GROUP BY m.account_uid, m.school_uid;
`,
}
