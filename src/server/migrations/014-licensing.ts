export const licensingMigration = {
  version: 14,
  name: 'licensing',
  sql: `
CREATE TABLE license_claims (
  claim_uid TEXT PRIMARY KEY CHECK (length(trim(claim_uid)) > 0),
  global_school_id TEXT NOT NULL CHECK (length(trim(global_school_id)) > 0),
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  key_id TEXT NOT NULL CHECK (length(trim(key_id)) > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  signature TEXT NOT NULL CHECK (length(trim(signature)) > 0),
  applied_at INTEGER NOT NULL CHECK (applied_at >= 0),
  UNIQUE (global_school_id, sequence)
) STRICT;

CREATE TABLE school_modules (
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  module TEXT NOT NULL CHECK (module IN ('hr', 'academic', 'verify', 'travel', 'invoice', 'bureau_report', 'fund')),
  valid_from INTEGER NOT NULL CHECK (valid_from >= 0),
  valid_until INTEGER NOT NULL CHECK (valid_until > valid_from),
  claim_uid TEXT NOT NULL REFERENCES license_claims (claim_uid),
  PRIMARY KEY (school_uid, module)
) STRICT;

CREATE TABLE school_provisioning (
  school_uid TEXT PRIMARY KEY REFERENCES org_schools (school_uid),
  verification TEXT NOT NULL CHECK (verification IN ('verified', 'unverified')),
  first_admin_account_uid TEXT REFERENCES auth_accounts (account_uid),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

CREATE TABLE license_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  claim_uid TEXT NOT NULL REFERENCES license_claims (claim_uid),
  action TEXT NOT NULL CHECK (action IN ('school_created', 'school_linked', 'module_set', 'admin_created')),
  detail TEXT NOT NULL CHECK (json_valid(detail) AND json_type(detail) = 'object'),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0)
) STRICT;

CREATE TRIGGER license_claims_no_update BEFORE UPDATE ON license_claims BEGIN SELECT RAISE(ABORT, 'License claims are immutable'); END;
CREATE TRIGGER license_claims_no_delete BEFORE DELETE ON license_claims BEGIN SELECT RAISE(ABORT, 'License claims are immutable'); END;
CREATE TRIGGER license_events_no_update BEFORE UPDATE ON license_events BEGIN SELECT RAISE(ABORT, 'License events are immutable'); END;
CREATE TRIGGER license_events_no_delete BEFORE DELETE ON license_events BEGIN SELECT RAISE(ABORT, 'License events are immutable'); END;
`,
}
