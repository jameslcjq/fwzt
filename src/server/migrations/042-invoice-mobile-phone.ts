export const invoiceMobilePhoneMigration = {
  version: 42,
  name: 'invoice-mobile-phone',
  sql: `
CREATE TABLE auth_invoice_mobile_phones (
  account_uid TEXT PRIMARY KEY REFERENCES auth_accounts(account_uid),
  school_uid TEXT NOT NULL REFERENCES org_schools(school_uid),
  phone TEXT NOT NULL UNIQUE CHECK (phone GLOB '1[3-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]')
) STRICT;
`,
}
