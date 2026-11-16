// Columns the travel registration needs that the first travel migration left to extra_json: a numeric number the
// payroll desktop already uses to refer to an application, soft deletion, meeting fee and hotel nights per line.
export const travelFieldsMigration = {
  version: 15,
  name: 'travel-fields',
  sql: `
ALTER TABLE travel_applications ADD COLUMN seq INTEGER;
ALTER TABLE travel_applications ADD COLUMN deleted_at TEXT;
CREATE UNIQUE INDEX travel_applications_by_seq ON travel_applications (seq) WHERE seq IS NOT NULL;
ALTER TABLE travel_trip_lines ADD COLUMN meeting_fee REAL NOT NULL DEFAULT 0;
ALTER TABLE travel_trip_lines ADD COLUMN hotel_nights REAL NOT NULL DEFAULT 0;
`,
}
