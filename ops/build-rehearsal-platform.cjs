// Rehearsal helper: builds a THROW-AWAY platform database (school register + accounts only) from COPIES of the legacy
// databases in ~/gzbz-server-backups, so the import rehearsal tool has schools and accounts to resolve against.
// Usage: node ops/build-rehearsal-platform.cjs <output.db>   (the output contains password hashes: delete it afterwards)
// Grants: school admins come from user_schools; finance and HR accounts come from school_default_accounts.
const path = require('path'); const Database = require('better-sqlite3'); const fs = require('fs'), os = require('os')
const dist = path.join(__dirname, '..', 'dist', 'src', 'server') + path.sep
const { openPlatformDatabase } = require(dist + 'database.js')
const { initializeRegion } = require(dist + 'regions.js')
const { registerSchool } = require(dist + 'schools.js')
const { importAccounts, buildAccountImportPreview } = require(dist + 'auth/account-preview.js')
const dir = path.join(os.homedir(), 'gzbz-server-backups'); const pick = p => path.join(dir, fs.readdirSync(dir).find(x => x.startsWith(p)))
const travel = new Database(pick('travel-'), { readonly: true }), lic = new Database(pick('license-'), { readonly: true })
const out = process.argv[2]; if (fs.existsSync(out)) fs.rmSync(out)
const db = openPlatformDatabase(out, 15)
initializeRegion(db, { uid: 'rehearsal', name: '预演地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
const units = lic.prepare("select id, code from fpgl_units").all()
let n = 0, matchedUnits = 0
for (const s of travel.prepare('select * from schools').all()) {
  const sources = [{ system: 'travel', table: 'schools', id: String(s.id) }]
  for (const u of units) if (u.code && u.code === s.school_code) { sources.push({ system: 'fpgl', table: 'units', id: u.id }); matchedUnits++ }
  registerSchool(db, { uid: 'school-' + s.id, name: s.school_name, sources, identifiers: [{ scheme: 'finance_code', value: String(s.school_code) }] }); n++
}
console.log('schools registered', n, 'invoice units matched', matchedUnits, 'of', units.length)
const roleMap = { school_admin: 'school_admin', hr_collab: 'school_hr' }
const grantsOf = new Map()
for (const g of travel.prepare('select user_id, school_id, role from user_schools').all()) { const l = grantsOf.get(g.user_id) ?? []; l.push({ scope: 'school', schoolSource: { system: 'travel', table: 'schools', id: String(g.school_id) }, role: roleMap[g.role] ?? g.role }); grantsOf.set(g.user_id, l) }
const sdaRole = { admin: 'school_admin', finance: 'school_finance', hr: 'school_hr' }
for (const g of travel.prepare('select user_id, school_id, account_role from school_default_accounts').all()) { const l = grantsOf.get(g.user_id) ?? []; const grant = { scope: 'school', schoolSource: { system: 'travel', table: 'schools', id: String(g.school_id) }, role: sdaRole[g.account_role] ?? g.account_role }; if (!l.some(x => x.role === grant.role && x.schoolSource.id === grant.schoolSource.id)) l.push(grant); grantsOf.set(g.user_id, l) }
const rows = travel.prepare('select * from users').all().map(u => ({ source: { system: 'travel', table: 'users', id: String(u.id) }, loginName: u.username, displayName: u.display_name || u.username,
  passwordHash: u.password_hash, disabled: Boolean(u.disabled), mustChangePassword: Boolean(u.must_change_password), grants: u.role === 'superadmin' ? [{ scope: 'platform', role: 'platform_admin' }] : (grantsOf.get(u.id) ?? []) }))
try { const pv = buildAccountImportPreview(db, { regionUid: 'rehearsal', rows }); const codes = {}; for (const row of (pv.records ?? [])) for (const i of (row.issues ?? [])) codes[i.code ?? i] = (codes[i.code ?? i] ?? 0) + 1; console.log('account issues', JSON.stringify(codes)); const r = importAccounts(db, { regionUid: 'rehearsal', rows }); console.log('accounts', JSON.stringify({ keys: Object.keys(r) }), r.inserted ?? r.created ?? '', r.rows ? r.rows.filter(x => x.issues?.length).length + ' with issues' : '') } catch (e) { console.log('account import:', e.message.slice(0, 300)) }
db.close()
