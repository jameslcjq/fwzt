// 2026-12-16: Adds nullable encrypted identity_cipher (v1.*) to HMAC-indexed payroll, adjustment, and archive-image
// row tables, backfilling existing HR-linked rows from people_persons so region key rotation and HR identity
// correction keep all historical and unregistered-staff rows synchronized without altering migrations 001..048.
export const identityCipherOnHmacRowsMigration = {
  version: 49,
  name: 'identity-cipher-on-hmac-rows',
  sql: `
ALTER TABLE fin_payroll_rows
  ADD COLUMN identity_cipher TEXT CHECK (identity_cipher IS NULL OR identity_cipher GLOB 'v1.*');

ALTER TABLE fin_payroll_adjustment_rows
  ADD COLUMN identity_cipher TEXT CHECK (identity_cipher IS NULL OR identity_cipher GLOB 'v1.*');

ALTER TABLE hr_archive_page_rows
  ADD COLUMN identity_cipher TEXT CHECK (identity_cipher IS NULL OR identity_cipher GLOB 'v1.*');

UPDATE fin_payroll_rows
SET identity_cipher = COALESCE(
  (SELECT p.identity_cipher FROM people_persons p WHERE p.person_uid = fin_payroll_rows.person_uid),
  (SELECT p.identity_cipher FROM people_persons p WHERE p.identity_digest = fin_payroll_rows.identity_hmac)
)
WHERE identity_cipher IS NULL;

UPDATE fin_payroll_adjustment_rows
SET identity_cipher = COALESCE(
  (SELECT p.identity_cipher FROM people_persons p WHERE p.person_uid = fin_payroll_adjustment_rows.person_uid),
  (SELECT p.identity_cipher FROM people_persons p WHERE p.identity_digest = fin_payroll_adjustment_rows.identity_hmac)
)
WHERE identity_cipher IS NULL;

UPDATE hr_archive_page_rows
SET identity_cipher = COALESCE(
  (SELECT p.identity_cipher FROM people_persons p WHERE p.person_uid = hr_archive_page_rows.person_uid),
  (SELECT p.identity_cipher FROM people_persons p WHERE p.identity_digest = hr_archive_page_rows.identity_hmac)
)
WHERE identity_cipher IS NULL;
`,
}
