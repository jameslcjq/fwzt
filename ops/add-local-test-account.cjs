// Adds one throw-away account with a password YOU choose to a LOCAL TEST database (see build-local-test-db.cjs), with every
// school role on every school plus platform admin, so all pages can be tried without knowing the real accounts' passwords.
// Usage: node ops/add-local-test-account.cjs <folder> <login-name> <password>
const path = require('path'); const { pbkdf2Sync, randomBytes } = require('crypto')
const dist = path.join(__dirname, '..', 'dist', 'src', 'server') + path.sep
const { openPlatformDatabase } = require(dist + 'database.js')
const { importAccounts } = require(dist + 'auth/account-preview.js')
const [folder, loginName, password] = process.argv.slice(2)
if (!folder || !loginName || !password || password.length < 8) { console.error('usage: add-local-test-account <folder> <login-name> <password (8+ characters)>'); process.exit(2) }
const db = openPlatformDatabase(path.join(folder, 'platform.db'), 15)
const schools = db.prepare("select source_id from migration_school_id_map where source_system = 'travel' and source_table = 'schools'").pluck().all()
const salt = randomBytes(16).toString('hex')
const roles = ['school_admin', 'school_hr', 'school_finance']
const grants = [{ scope: 'platform', role: 'platform_admin' }, { scope: 'region', role: 'bureau_admin' }, ...schools.flatMap(id => roles.map(role => ({ scope: 'school', schoolSource: { system: 'travel', table: 'schools', id }, role })))]
console.log(importAccounts(db, { regionUid: 'localtest', rows: [{ source: { system: 'local-test', table: 'users', id: loginName }, loginName, displayName: '本地测试账号', passwordHash: salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex'),
  disabled: false, mustChangePassword: false, grants }] }))
db.close()
