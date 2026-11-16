export const accountsMigration = {
  version: 2,
  name: 'accounts',
  sql: `
CREATE TABLE auth_accounts (
  account_uid TEXT PRIMARY KEY CHECK (length(trim(account_uid)) > 0),
  login_name TEXT NOT NULL UNIQUE CHECK (length(trim(login_name)) > 0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  password_algorithm TEXT NOT NULL CHECK (password_algorithm IN ('travel-pbkdf2-sha256', 'bcrypt')),
  password_hash TEXT NOT NULL CHECK (length(password_hash) > 0),
  disabled INTEGER NOT NULL CHECK (disabled IN (0, 1)),
  must_change_password INTEGER NOT NULL CHECK (must_change_password IN (0, 1)),
  credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version > 0)
) STRICT;

CREATE TABLE migration_account_id_map (
  source_system TEXT NOT NULL CHECK (length(trim(source_system)) > 0),
  source_table TEXT NOT NULL CHECK (length(trim(source_table)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  PRIMARY KEY (source_system, source_table, source_id)
) STRICT;

CREATE TABLE auth_memberships (
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  scope TEXT NOT NULL,
  school_uid TEXT REFERENCES org_schools (school_uid),
  role TEXT NOT NULL,
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER CHECK (valid_until > valid_from),
  CHECK (
    (scope = 'school' AND school_uid IS NOT NULL AND
      role IN ('school_admin', 'approver', 'school_hr', 'school_academic', 'school_finance', 'teacher'))
    OR (scope = 'region' AND school_uid IS NULL AND
      role IN ('bureau_admin', 'bureau_operator', 'fund_admin', 'fund_operator'))
    OR (scope = 'platform' AND school_uid IS NULL AND role = 'platform_admin')
  )
) STRICT;

CREATE UNIQUE INDEX auth_membership_school_role
  ON auth_memberships (account_uid, school_uid, role) WHERE scope = 'school';
CREATE UNIQUE INDEX auth_membership_nonschool_role
  ON auth_memberships (account_uid, scope, role) WHERE scope <> 'school';

CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  credential_version INTEGER NOT NULL CHECK (credential_version > 0),
  issued_at INTEGER NOT NULL CHECK (issued_at >= 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  revoked_at INTEGER CHECK (revoked_at >= issued_at)
) STRICT;

CREATE INDEX auth_sessions_by_account ON auth_sessions (account_uid);
`,
}
