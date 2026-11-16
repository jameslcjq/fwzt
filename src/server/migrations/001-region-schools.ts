export const regionSchoolsMigration = {
  version: 1,
  name: 'region-schools',
  sql: `
CREATE TABLE migration_schema_migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL UNIQUE CHECK (length(trim(name)) > 0),
  checksum TEXT NOT NULL CHECK (length(checksum) = 64 AND checksum NOT GLOB '*[^0-9a-f]*')
) STRICT;

CREATE TABLE region_profile (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  region_uid TEXT NOT NULL UNIQUE CHECK (length(trim(region_uid)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  administrative_code TEXT NOT NULL CHECK (length(trim(administrative_code)) > 0)
) STRICT;

CREATE TABLE region_settings (
  region_uid TEXT PRIMARY KEY REFERENCES region_profile (region_uid),
  preferred_school_scheme TEXT NOT NULL CHECK (
    preferred_school_scheme IN (
      'finance_code', 'school_id_code', 'license_customer', 'license_school_uid',
      'bureau_code', 'fpgl_tenant', 'fund_fill_code'
    )
  )
) STRICT;

CREATE TABLE org_schools (
  school_uid TEXT PRIMARY KEY CHECK (length(trim(school_uid)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'unverified')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0)
) STRICT;

CREATE TABLE org_school_identifiers (
  school_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  scheme TEXT NOT NULL CHECK (
    scheme IN (
      'finance_code', 'school_id_code', 'license_customer', 'license_school_uid',
      'bureau_code', 'fpgl_tenant', 'fund_fill_code'
    )
  ),
  value TEXT NOT NULL CHECK (length(trim(value)) > 0),
  PRIMARY KEY (scheme, value)
) STRICT;

CREATE INDEX org_school_identifiers_by_school ON org_school_identifiers (school_uid, scheme);

CREATE TABLE migration_school_id_map (
  source_system TEXT NOT NULL CHECK (length(trim(source_system)) > 0),
  source_table TEXT NOT NULL CHECK (length(trim(source_table)) > 0),
  source_id TEXT NOT NULL CHECK (length(trim(source_id)) > 0),
  target_uid TEXT NOT NULL REFERENCES org_schools (school_uid),
  PRIMARY KEY (source_system, source_table, source_id)
) STRICT;

CREATE INDEX migration_school_id_map_by_school ON migration_school_id_map (target_uid);
`,
}
