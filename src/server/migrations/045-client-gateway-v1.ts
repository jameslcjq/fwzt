// 2026-12-15 (user decision: desktop client gateway v1):
// - auth_client_instances: desktop client installations registered per school and app ('payroll' | 'canteen' | 'fund').
// - auth_client_tokens: opaque high-entropy Bearer tokens stored ONLY as SHA-256 hex digests; supports Tier A
//   ('instance', long-lived device token) and Tier B ('user', short-lived user session token bound to an instance
//   and the user's current credential_version so password changes/resets immediately invalidate active user tokens).
// - core_client_idempotency: stores idempotency keys and canonical request hashes per (school, app) for safe retries.
export const clientGatewayV1Migration = {
  version: 45,
  name: 'client-gateway-v1',
  sql: `
CREATE TABLE auth_client_instances (
  instance_uid TEXT PRIMARY KEY CHECK (length(trim(instance_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  app_code TEXT NOT NULL CHECK (app_code IN ('payroll', 'canteen', 'fund')),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0 AND length(label) <= 80),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_seen_at INTEGER CHECK (last_seen_at IS NULL OR last_seen_at >= 0),
  last_client_version TEXT CHECK (last_client_version IS NULL OR length(last_client_version) <= 40),
  created_by_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  created_by_name TEXT NOT NULL CHECK (length(trim(created_by_name)) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= 0),
  revoked_by_account_uid TEXT REFERENCES auth_accounts (account_uid),
  revoked_by_name TEXT
) STRICT;

CREATE INDEX idx_auth_client_instances_school
  ON auth_client_instances (school_uid, app_code, status, created_at DESC);

CREATE TABLE auth_client_tokens (
  token_uid TEXT PRIMARY KEY CHECK (length(trim(token_uid)) > 0),
  instance_uid TEXT NOT NULL REFERENCES auth_client_instances (instance_uid) ON DELETE CASCADE,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  app_code TEXT NOT NULL CHECK (app_code IN ('payroll', 'canteen', 'fund')),
  tier TEXT NOT NULL CHECK (tier IN ('instance', 'user')),
  account_uid TEXT REFERENCES auth_accounts (account_uid),
  credential_version INTEGER CHECK (credential_version IS NULL OR credential_version >= 1),
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64),
  expires_at INTEGER CHECK (expires_at IS NULL OR expires_at > created_at),
  revoked_at INTEGER CHECK (revoked_at IS NULL OR revoked_at >= 0),
  last_used_at INTEGER CHECK (last_used_at IS NULL OR last_used_at >= 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  CHECK (
    (tier = 'instance' AND account_uid IS NULL AND credential_version IS NULL)
    OR (tier = 'user' AND account_uid IS NOT NULL AND credential_version IS NOT NULL AND expires_at IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_auth_client_tokens_instance
  ON auth_client_tokens (instance_uid, tier, revoked_at);

CREATE INDEX idx_auth_client_tokens_account
  ON auth_client_tokens (account_uid, revoked_at);

CREATE TABLE core_client_idempotency (
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  app_code TEXT NOT NULL CHECK (app_code IN ('payroll', 'canteen', 'fund')),
  idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) > 0 AND length(idempotency_key) <= 128),
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  status_code INTEGER NOT NULL CHECK (status_code >= 200 AND status_code < 600),
  response_json TEXT NOT NULL CHECK (json_valid(response_json)),
  created_at INTEGER NOT NULL CHECK (created_at >= 0),
  PRIMARY KEY (school_uid, app_code, idempotency_key)
) STRICT;

CREATE INDEX idx_core_client_idempotency_created
  ON core_client_idempotency (created_at);
`,
}
