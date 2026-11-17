export const verifyEventsMigration = {
  version: 21,
  name: 'verify-events',
  sql: `
CREATE TABLE verify_events (
  event_uid TEXT PRIMARY KEY CHECK (length(trim(event_uid)) > 0),
  record_uid TEXT NOT NULL REFERENCES hr_records (record_uid),
  person_uid TEXT NOT NULL REFERENCES people_persons (person_uid),
  revision INTEGER NOT NULL CHECK (revision > 0),
  from_status TEXT NOT NULL,
  to_status TEXT NOT NULL CHECK (to_status IN ('已核实', '待核实')),
  basis TEXT NOT NULL CHECK (length(trim(basis)) > 0),
  actor_account_uid TEXT REFERENCES auth_accounts (account_uid),
  actor_name TEXT NOT NULL CHECK (length(trim(actor_name)) > 0),
  recorded_at TEXT NOT NULL CHECK (length(trim(recorded_at)) > 0)
) STRICT;

CREATE INDEX verify_events_by_record ON verify_events (record_uid, revision);
CREATE INDEX verify_events_by_person ON verify_events (person_uid, recorded_at);

CREATE TRIGGER verify_events_no_update BEFORE UPDATE ON verify_events BEGIN SELECT RAISE(ABORT, 'Verification history is immutable'); END;
CREATE TRIGGER verify_events_no_delete BEFORE DELETE ON verify_events BEGIN SELECT RAISE(ABORT, 'Verification history is immutable'); END;
`,
}
