// Builds a LOCAL TEST platform database from COPIES of the legacy databases (never touches the servers).
// Usage: node ops/build-local-test-db.cjs <output-folder>      (copies are read from ~/gzbz-server-backups)
// Writes into the folder: platform.db (schools, accounts, travel, HR worksheets, people, profile records, invoice rows),
// region.key (a TEST key; the identity numbers are encrypted with it), invoice.db (a copy of the licence database for the invoice module).
// The folder contains real personal data and password hashes: keep it outside any repository.
const path = require('path'); const Database = require('better-sqlite3'); const fs = require('fs'), os = require('os')
const dist = path.join(__dirname, '..', 'dist', 'src', 'server') + path.sep
const { latestMigrationVersion, openPlatformDatabase } = require(dist + 'database.js')
const { initializeRegion } = require(dist + 'regions.js')
const { registerSchool } = require(dist + 'schools.js')
const { importAccounts } = require(dist + 'auth/account-preview.js')
const { importTables, previewTableImport } = require(dist + 'legacy/table-import.js')
const { hrWorksheetSpecs, travelSpecs, invoiceSpecs } = require(dist + 'legacy/specs.js')
const { generateRegionKeyLine, parseRegionKeyLine, deriveRegionKeys } = require(dist + 'people/region-keys.js')
const { importPeople } = require(dist + 'people/person-import.js')
const { buildProfileImportPreview, importProfiles } = require(dist + 'people/profile-import.js')

const out = process.argv[2]
if (!out) { console.error('usage: build-local-test-db <output-folder>'); process.exit(2) }
fs.mkdirSync(out, { recursive: true })
const dir = path.join(os.homedir(), 'gzbz-server-backups')
const pick = prefix => path.join(dir, fs.readdirSync(dir).find(name => name.startsWith(prefix)))
const open = file => new Database(file, { readonly: true, fileMustExist: true })
const travel = open(pick('travel-')), lic = open(pick('license-')), hr = open(pick('hr-collab'))
for (const name of fs.readdirSync(out)) if (name.startsWith('platform.db')) fs.rmSync(path.join(out, name))
const regionUid = 'localtest'
const db = openPlatformDatabase(path.join(out, 'platform.db'), latestMigrationVersion)
initializeRegion(db, { uid: regionUid, name: '本地测试地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })

// D-49 (2026-11-17): schools that are not real schools are left out of the migration, together with every row that belongs to them.
const excludedCodes = new Set(['default'])
const excludedSchoolIds = new Set(travel.prepare('select id, school_code from schools').all().filter(row => excludedCodes.has(String(row.school_code))).map(row => row.id))
console.log('excluded schools', excludedSchoolIds.size)
const units = lic.prepare('select id, code from fpgl_units').all()
for (const s of travel.prepare('select * from schools').all()) {
  if (excludedSchoolIds.has(s.id)) continue
  const sources = [{ system: 'travel', table: 'schools', id: String(s.id) }]
  for (const u of units) if (u.code && u.code === s.school_code) sources.push({ system: 'fpgl', table: 'units', id: u.id })
  registerSchool(db, { uid: 'school-' + s.id, name: s.school_name, sources, identifiers: [{ scheme: 'finance_code', value: String(s.school_code) }] })
}
const grantsOf = new Map()
const addGrant = (userId, schoolId, role) => {
  if (excludedSchoolIds.has(schoolId)) return
  const list = grantsOf.get(userId) ?? []
  if (!list.some(x => x.role === role && x.schoolSource.id === String(schoolId))) list.push({ scope: 'school', schoolSource: { system: 'travel', table: 'schools', id: String(schoolId) }, role })
  grantsOf.set(userId, list)
}
const legacyRoleMap = { hr_collab: 'school_hr', admin: 'school_admin', finance: 'school_finance', hr: 'school_hr' }
for (const g of travel.prepare('select user_id, school_id, role from user_schools').all()) addGrant(g.user_id, g.school_id, legacyRoleMap[g.role] ?? g.role)
const defaultRole = { admin: 'school_admin', finance: 'school_finance', hr: 'school_hr', hr_collab: 'school_hr' }
for (const g of travel.prepare('select user_id, school_id, account_role from school_default_accounts').all()) {
  if (defaultRole[g.account_role]) addGrant(g.user_id, g.school_id, defaultRole[g.account_role])
}
const keptUsers = travel.prepare('select * from users').all().filter(u => u.role === 'superadmin' || grantsOf.has(u.id))
console.log('accounts kept', keptUsers.length, 'left out (only belonged to excluded schools)', travel.prepare('select count(*) n from users').get().n - keptUsers.length)
importAccounts(db, { regionUid, rows: keptUsers.map(u => ({
  source: { system: 'travel', table: 'users', id: String(u.id) }, loginName: u.username, displayName: u.display_name || u.username,
  passwordHash: u.password_hash, disabled: Boolean(u.disabled), mustChangePassword: Boolean(u.must_change_password),
  grants: u.role === 'superadmin' ? [{ scope: 'platform', role: 'platform_admin' }] : (grantsOf.get(u.id) ?? []) })) })

const tablesOf = (source, specs) => ({ regionUid, tables: specs
  .filter(spec => source.prepare("select 1 from sqlite_schema where type = 'table' and name = ?").get(spec.sourceTable))
  .map(spec => ({ spec, rows: source.prepare(`select * from "${spec.sourceTable}"`).all().filter(row => !('school_id' in row) || !excludedSchoolIds.has(row.school_id)) })) })
for (const [label, source, specs] of [['travel', travel, travelSpecs], ['hr worksheets', hr, hrWorksheetSpecs], ['invoice rows', lic, invoiceSpecs]]) {
  const pkg = tablesOf(source, specs)
  const review = previewTableImport(db, pkg).rows.filter(row => row.status === 'needs-review').length
  if (review) { console.log(label, 'NOT imported:', review, 'rows need review'); continue }
  const result = importTables(db, pkg)
  console.log(label, 'inserted', result.inserted, 'existing', result.existing)
}

// People and profile records for the HR pages.
const keyFile = path.join(out, 'region.key')
if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, generateRegionKeyLine(regionUid) + '\n', { flag: 'wx' })
const keys = deriveRegionKeys(parseRegionKeyLine(fs.readFileSync(keyFile, 'utf8'), regionUid).master, regionUid)
const school = id => ({ system: 'travel', table: 'schools', id: String(id) })
const person = (schoolId, personUid) => ({ system: 'hr', table: 'hr_people', id: schoolId + ':' + personUid })
const actor = id => id == null ? null : { system: 'travel', table: 'users', id: String(id) }
const peopleReport = importPeople(db, { regionUid, rows: hr.prepare('select * from hr_people').all().filter(p => !excludedSchoolIds.has(p.school_id)).map(p => ({
  source: person(p.school_id, p.person_uid), schoolSource: school(p.school_id), identity: p.current_identity, name: p.current_name })) }, keys, Date.now(), 'local-test-build')
console.log('people', JSON.stringify(Object.fromEntries(Object.entries(peopleReport).filter(([, value]) => typeof value === 'number'))))
const versions = new Map()
for (const v of hr.prepare('select * from hr_record_versions order by revision').all()) {
  const list = versions.get(v.record_uid) ?? []
  list.push({ eventUid: v.event_uid, revision: v.revision, before: v.before_json ? JSON.parse(v.before_json) : null, after: JSON.parse(v.after_json), actorSource: actor(v.actor_id),
    actorName: v.actor_name, requestUid: v.request_uid, recordedAt: v.recorded_at, payloadHash: v.payload_hash })
  versions.set(v.record_uid, list)
}
const records = hr.prepare('select * from hr_profile_records').all().map(r => ({ source: { system: 'hr', table: 'hr_profile_records', id: r.school_id + ':' + r.record_uid },
  schoolSource: school(r.school_id), personSource: person(r.school_id, r.person_uid), recordUid: r.record_uid, kind: r.kind, revision: r.revision, data: JSON.parse(r.data_json), versions: versions.get(r.record_uid) ?? [] }))
const events = hr.prepare('select * from hr_profile_events').all().map(e => ({ source: { system: 'hr', table: 'hr_profile_events', id: e.event_uid },
  schoolSource: school(e.school_id), actorSource: actor(e.actor_id), kind: e.kind, data: JSON.parse(e.data_json), createdAt: e.created_at }))
const profilePackage = { regionUid, records, events }
const preview = buildProfileImportPreview(db, profilePackage, keys)
const codes = {}
for (const item of [...preview.records, ...preview.events]) for (const issue of item.issues) codes[issue.code] = (codes[issue.code] ?? 0) + 1
console.log('profile records', records.length, 'events', events.length, 'issues', JSON.stringify(codes))
if (Object.keys(codes).length === 0) console.log('profiles', JSON.stringify(importProfiles(db, profilePackage, keys)))
else console.log('profiles NOT imported')
db.close()
fs.copyFileSync(pick('license-'), path.join(out, 'invoice.db'))
console.log('done ->', out)
