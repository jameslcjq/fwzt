import assert from 'node:assert/strict'
import { generateKeyPairSync, pbkdf2Sync, randomBytes, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { fundSpecs, travelSpecs } from '../src/server/legacy/specs.js'
import { importTables, type TableSpec } from '../src/server/legacy/table-import.js'
import { claimSigningText, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

// Whole-system rehearsal on invented data: every module mounted in one process with licence enforcement on, legacy rows
// imported the way the real migration will, then read back through the public interfaces each client uses.
const origin = 'https://whole-fixture.invalid'
const regionUid = 'whole'
const day = 86_400_000
const apiToken = 'whole-fund-operator-token-000001'
const integrationToken = 'whole-travel-integration-token-01'
const desktopToken = 'whole-invoice-desktop-token-0001'
const pair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const source = (system: string, table: string, id: string) => ({ system, table, id })
const spec = (list: TableSpec[], id: string) => list.find(item => item.id === id) as TableSpec

async function build(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 15)
  const invoiceDb = new Database(':memory:')
  t.after(() => { db.close(); invoiceDb.close() })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [source('travel', 'schools', '1'), source('fund', 'schools', '虚构学校一')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校二', sources: [source('travel', 'schools', '2'), source('fund', 'schools', '虚构学校二')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const grants = (schoolId: string, role: string) => [{ scope: 'school' as const, schoolSource: source('travel', 'schools', schoolId), role: role as 'school_admin' }]
  importAccounts(db, { regionUid, rows: [
    { source: source('travel', 'users', '7'), loginName: 'admin1', displayName: 'admin1', passwordHash, disabled: false, mustChangePassword: false, grants: grants('1', 'school_admin') },
    { source: source('travel', 'users', '8'), loginName: 'admin2', displayName: 'admin2', passwordHash, disabled: false, mustChangePassword: false, grants: grants('2', 'school_admin') },
    { source: source('travel', 'users', '9'), loginName: 'bureau', displayName: 'bureau', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'region' as const, role: 'bureau_admin' as const }] },
  ] })
  let current = Date.parse('2026-11-17T04:00:00Z')
  const now = () => current
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now, hr: true, travel: true, travelIntegrationToken: integrationToken, licenseClaims: trusted, licenseEnforcement: true,
    fund: { apiToken }, invoices: { db: invoiceDb as never, sessionSecret: 's'.repeat(40), desktopToken, webBridgeSecret: 'b'.repeat(40), attachmentDir: process.cwd() },
    bureauSchools: true, bureauArchive: true, bureauCollect: true, identityKeys: undefined })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  let sequence = 0
  const claim = (financeCode: string, modules: ClaimPayload['modules']) => {
    sequence += 1
    const payload: ClaimPayload = { v: 1, claimUid: 'c' + sequence, sequence, regionUid, globalSchoolId: 'GS-' + financeCode, school: { name: 'x', financeCode }, modules, issuedAt: current }
    return body({ keyId: 'k1', payload, signature: sign(null, Buffer.from(claimSigningText(payload)), pair.privateKey).toString('base64url') })
  }
  return { db, app, login, claim, advance: (ms: number) => { current += ms } }
}

const travelRows = () => [
  { spec: spec(travelSpecs, 'travel_applications'), rows: [{ id: 1, application_no: 'T20261', school_id: 1, unit_name: '虚构学校一', applicant_name: '虚构申请人', department: '教务处', transport: '汽车',
    status: 'approved', source_channel: 'web', traveler_count: 1, total_days: 2, total_amount: 300.5, remark: null, rejection_reason: null, batch_no: null, approval_print_count: 0,
    approval_printed_at: null, reimbursement_print_count: 1, reimbursement_printed_at: '2026-10-02 08:00:00', created_by: 7, created_at: '2026-10-01 08:00:00', updated_at: '2026-10-02 08:00:00',
    submitted_at: null, approved_at: null, archived_at: null }] },
  { spec: spec(travelSpecs, 'travel_trip_lines'), rows: [{ id: 1, application_id: 1, travel_date: '2026-10-01', start_place: '虚构甲地', end_place: '虚构乙地', purpose: '培训', days: 2,
    allowance_standard: 100, allowance_amount: 200, transport_fee: 50, hotel_fee: 0, meal_allowance: 0, city_transport_fee: 50.5, insurance_fee: 0, ticket_fee: 0, line_amount: 300.5, sort_order: 1 }] },
]

const fundRows = () => [
  { spec: spec(fundSpecs, 'fund_schools'), rows: [
    { id: 1, year: 2025, unit_name: '虚构学校一', fill_code: 'a'.repeat(32), school_code: '100001', stage: '幼儿园', merge_center: null, is_center: 0, contact: null, staff_count: 10, active: 1, collect_enabled: 1, collect_scope: 'full', created_at: '2026-07-01 08:00:00' },
    { id: 2, year: 2025, unit_name: '虚构学校二', fill_code: 'b'.repeat(32), school_code: '100002', stage: '幼儿园', merge_center: null, is_center: 0, contact: null, staff_count: 8, active: 1, collect_enabled: 0, collect_scope: 'full', created_at: '2026-07-01 08:00:00' },
  ] },
  { spec: spec(fundSpecs, 'fund_submissions'), rows: [{ id: 1, school_id: 1, year: 2025, payload_json: JSON.stringify({ staffCount: 10, wageTotal: 1234.56, schoolStage: '幼儿园' }), filler_name: '虚构', filler_phone: '13800000000', note: null, source: 'web', version: 1, created_at: '2026-07-02 08:00:00' }] },
]

test('every module runs in one process; imported legacy rows are served through the clients\' interfaces', async t => {
  const { db, app, login, claim } = await build(t)
  const report = importTables(db, { regionUid, tables: [...travelRows(), ...fundRows()] })
  assert.equal(report.inserted, 5)
  const [admin1, admin2, bureau] = await Promise.all(['admin1', 'admin2', 'bureau'].map(login))

  // Before any licence claim nothing is open for either school.
  assert.equal((await request(app, 'GET', '/api/schools/s1/travel/applications', admin1)).body.error, 'module_inactive')
  const until = Date.parse('2027-06-01')
  const open = await request(app, 'POST', '/api/platform/license/claims', json, claim('100001', ['travel', 'fund', 'invoice', 'hr'].map(module => ({ module: module as 'hr', validFrom: 0, validUntil: until }))))
  assert.equal(open.status, 200)

  // Travel: the school sees its imported registration; the other school sees nothing of it and has no licence.
  const list = await request(app, 'GET', '/api/schools/s1/travel/applications', admin1)
  assert.deepEqual([list.status, list.body.length, list.body[0].applicationNo, list.body[0].totalAmount], [200, 1, 'T20261', 300.5])
  const detail = await request(app, 'GET', `/api/schools/s1/travel/applications/${list.body[0].uid}`, admin1)
  assert.deepEqual([detail.body.lines.length, detail.body.lines[0].start_place], [1, '虚构甲地'])
  assert.equal((await request(app, 'GET', `/api/schools/s1/travel/applications/${list.body[0].uid}`, admin2)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s2/travel/applications', admin2)).body.error, 'module_inactive')
  const integration = await request(app, 'GET', '/api/integration/applications', { Authorization: 'Bearer ' + integrationToken })
  assert.deepEqual([integration.status, integration.body.data.applications.length, integration.body.data.applications[0].school_id], [200, 1, '100001'])

  // Fund: the imported roster and submission are what the desktop pulls; only the switched-on school is in the public list.
  const pulled = await request(app, 'GET', '/api/v1/submissions', { Authorization: 'Bearer ' + apiToken })
  assert.deepEqual([pulled.body.year, pulled.body.count, pulled.body.submissions[0].unitName, pulled.body.submissions[0].controls.wageTotal], [2025, 1, '虚构学校一', 1234.56])
  const form = await request(app, 'GET', '/api/public/fund/form')
  assert.deepEqual(form.body.schools.map((school: { unitName: string }) => school.unitName), ['虚构学校一'])
  const adminView = await request(app, 'GET', '/api/platform/fund/schools', bureau)
  assert.deepEqual([adminView.body.total, adminView.body.filled, adminView.body.schools.length], [1, 1, 2])

  // Invoices: the browser path works for the licensed school only; the desktop and mobile paths keep their own tokens.
  assert.equal((await request(app, 'GET', '/api/fpgl/web/context', { ...admin1, 'X-School-Uid': 's1' })).body.schoolCode, '100001')
  assert.equal((await request(app, 'GET', '/api/fpgl/web/context', { ...admin2, 'X-School-Uid': 's2' })).body.error, 'module_inactive')
  assert.equal((await request(app, 'GET', '/api/fpgl/desktop/invoice-captures/pull', { Authorization: 'Bearer ' + desktopToken })).status, 200)

  // HR and the other school-scoped routers share the prefix with travel without colliding.
  assert.equal((await request(app, 'GET', '/api/schools/s1/people', admin1)).status, 200)
  assert.equal((await request(app, 'GET', '/api/platform/auth/session', admin1)).status, 200)

  // The workspace lists only what is licensed.
  const workspace = await request(app, 'GET', '/api/platform/auth/workspace', admin1)
  assert.deepEqual([...(workspace.body.schools[0].modules ?? [])].sort(), ['fund', 'hr', 'invoice', 'travel'])
})

test('when a licence expires (after the grace) the modules turn read-only, the data stays, and renewing brings everything back', async t => {
  const { db, app, login, claim, advance } = await build(t)
  importTables(db, { regionUid, tables: [...travelRows(), ...fundRows()] })
  const admin1 = await login('admin1')
  const until = Date.parse('2027-01-01')
  await request(app, 'POST', '/api/platform/license/claims', json, claim('100001', [{ module: 'travel', validFrom: 0, validUntil: until }, { module: 'fund', validFrom: 0, validUntil: until }]))
  assert.equal((await request(app, 'GET', '/api/schools/s1/travel/applications', admin1)).body.length, 1)
  const counts = () => ['travel_applications', 'travel_trip_lines', 'fund_schools', 'fund_submissions'].map(table => db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n)
  const before = counts()

  // D-13: 2027-01-01 plus the 30-day grace has passed; the school still reads its registrations but cannot add one.
  advance(90 * day)
  assert.equal((await request(app, 'GET', '/api/schools/s1/travel/applications', admin1)).body.length, 1)
  const write = await request(app, 'POST', '/api/schools/s1/travel/applications', { ...admin1, ...json }, '{}')
  assert.deepEqual([write.status, write.body.error], [403, 'module_expired'])
  const form = await request(app, 'GET', '/api/public/fund/form')
  assert.equal(form.body.schools.length, 0)
  assert.deepEqual(counts(), before)

  await request(app, 'POST', '/api/platform/license/claims', json, claim('100001', [{ module: 'travel', validFrom: 0, validUntil: Date.parse('2028-01-01') }]))
  assert.equal((await request(app, 'GET', '/api/schools/s1/travel/applications', admin1)).body.length, 1)
  assert.deepEqual(counts(), before)
})
