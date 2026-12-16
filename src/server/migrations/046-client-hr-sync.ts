// 2026-12-15 (user decision: desktop client gateway v1 Template B — HR sync & event acks):
// - hr_client_event_acks: immutable audit trail of desktop client acknowledgements for HR change events
//   (hr_record_versions.event_uid). Clients advance their integer cursor (hr_record_versions.rowid) after
//   local commit and submit idempotent acks here without ever mutating historical HR records.
export const clientHrSyncMigration = {
  version: 46,
  name: 'client-hr-sync',
  sql: `
CREATE TABLE hr_client_event_acks (
  ack_uid TEXT PRIMARY KEY CHECK (length(trim(ack_uid)) > 0),
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  app_code TEXT NOT NULL CHECK (app_code IN ('payroll', 'canteen', 'fund')),
  instance_uid TEXT NOT NULL REFERENCES auth_client_instances (instance_uid),
  event_uid TEXT NOT NULL REFERENCES hr_record_versions (event_uid),
  event_version INTEGER NOT NULL CHECK (event_version > 0),
  status TEXT NOT NULL CHECK (status IN ('handled', 'not_applicable', 'pending_material', 'needs_review')),
  handled_at INTEGER NOT NULL CHECK (handled_at >= 0),
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  local_ref_no TEXT NOT NULL DEFAULT '' CHECK (length(local_ref_no) <= 100),
  actor_account_uid TEXT NOT NULL REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  created_at INTEGER NOT NULL CHECK (created_at >= 0)
) STRICT;

CREATE INDEX idx_hr_client_event_acks_event
  ON hr_client_event_acks (school_uid, event_uid, created_at DESC);

CREATE TRIGGER hr_client_event_acks_no_update BEFORE UPDATE ON hr_client_event_acks
BEGIN
  SELECT RAISE(ABORT, 'Client event acknowledgements are immutable');
END;

CREATE TRIGGER hr_client_event_acks_no_delete BEFORE DELETE ON hr_client_event_acks
BEGIN
  SELECT RAISE(ABORT, 'Client event acknowledgements are immutable');
END;
`,
}
