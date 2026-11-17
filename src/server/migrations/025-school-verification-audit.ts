// Plan 3.3: a school opened by a licence claim without matching the region's list is "unverified" until the vendor
// confirms it. Every confirmation or withdrawal is kept here; the rows can never be changed or removed.
export const schoolVerificationAuditMigration = {
  version: 25,
  name: 'school-verification-audit',
  sql: `
CREATE TABLE audit_school_verification (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  from_state TEXT NOT NULL CHECK (from_state IN ('verified', 'unverified')),
  to_state TEXT NOT NULL CHECK (to_state IN ('verified', 'unverified')),
  actor_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0 AND length(reason) <= 200),
  occurred_at INTEGER NOT NULL CHECK (occurred_at >= 0),
  CHECK (from_state <> to_state)
) STRICT;

CREATE INDEX audit_school_verification_by_school ON audit_school_verification (school_uid, event_id);

CREATE TRIGGER audit_school_verification_no_update BEFORE UPDATE ON audit_school_verification
BEGIN SELECT RAISE(ABORT, 'School verification events are immutable'); END;
CREATE TRIGGER audit_school_verification_no_delete BEFORE DELETE ON audit_school_verification
BEGIN SELECT RAISE(ABORT, 'School verification events are immutable'); END;
`,
}
