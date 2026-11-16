export const peopleKeyStateMigration = {
  version: 8,
  name: 'people-key-state',
  sql: `
CREATE TABLE people_key_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  key_id TEXT NOT NULL CHECK (length(key_id) = 8 AND key_id NOT GLOB '*[^0-9a-f]*'),
  changed_at INTEGER NOT NULL CHECK (changed_at >= 0)
) STRICT;

CREATE TABLE people_key_rotations (
  rotation_id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_key_id TEXT NOT NULL CHECK (length(from_key_id) = 8 AND from_key_id NOT GLOB '*[^0-9a-f]*'),
  to_key_id TEXT NOT NULL CHECK (length(to_key_id) = 8 AND to_key_id NOT GLOB '*[^0-9a-f]*'),
  person_count INTEGER NOT NULL CHECK (person_count >= 0),
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  rotated_at INTEGER NOT NULL CHECK (rotated_at >= 0),
  CHECK (from_key_id <> to_key_id)
) STRICT;

CREATE TRIGGER people_key_rotations_no_update BEFORE UPDATE ON people_key_rotations
BEGIN
  SELECT RAISE(ABORT, 'People key rotations are immutable');
END;

CREATE TRIGGER people_key_rotations_no_delete BEFORE DELETE ON people_key_rotations
BEGIN
  SELECT RAISE(ABORT, 'People key rotations are immutable');
END;
`,
}
