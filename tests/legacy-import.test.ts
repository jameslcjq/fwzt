import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { fundSpecs, hrWorksheetSpecs, invoiceSpecs, travelSpecs } from '../src/server/legacy/specs.js'
import { importTables, previewTableImport, type TablePackage, type TableSpec } from '../src/server/legacy/table-import.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

const regionUid = 'legacy-fixture'
const school = (id: string, system = 'travel', table = 'schools') => ({ system, table, id })
const alice = '11010119900101004X'

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 15)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [school('1'), school('u1', 'fpgl', 'units'), school('虚构学校一', 'fund', 'schools')],
    identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校二', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  importAccounts(db, { regionUid, rows: [7, 8].map(id => ({ source: { system: 'travel', table: 'users', id: String(id) }, loginName: 'user' + id,
    displayName: '虚构用户' + id, passwordHash: salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex'), disabled: false,
    mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school('1'), role: 'school_admin' }] })) })
  const count = (table: string) => db.prepare<[], { n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n
  return { db, count }
}

const pkg = (...tables: { spec: TableSpec; rows: Record<string, unknown>[] }[]): TablePackage => ({ regionUid, tables })
const spec = (list: TableSpec[], id: string) => list.find(item => item.id === id) as TableSpec
const issues = (report: ReturnType<typeof previewTableImport>) => report.rows.flatMap(row => row.issues)

const application = (id: number, extra: Record<string, unknown> = {}) => ({ id, application_no: 'T2026' + id, school_id: 1, unit_name: '虚构学校一',
  applicant_name: '虚构申请人', department: '教务处', transport: '汽车', status: 'approved', source_channel: 'web', traveler_count: 1, total_days: 2,
  total_amount: 300.5, remark: null, rejection_reason: null, batch_no: null, approval_print_count: 0, approval_printed_at: null,
  reimbursement_print_count: 1, reimbursement_printed_at: '2026-10-02 08:00:00', created_by: 7, created_at: '2026-10-01 08:00:00',
  updated_at: '2026-10-02 08:00:00', submitted_at: null, approved_at: null, archived_at: null, ...extra })
const line = (id: number, applicationId: number, extra: Record<string, unknown> = {}) => ({ id, application_id: applicationId, travel_date: '2026-10-01',
  start_place: '虚构甲地', end_place: '虚构乙地', purpose: '培训', days: 1, allowance_standard: 100, allowance_amount: 100, transport_fee: 50,
  hotel_fee: 0, meal_allowance: 0, city_transport_fee: 20, insurance_fee: 0, ticket_fee: 0, line_amount: 170, sort_order: id, ...extra })

function travelPackage() {
  return pkg(
    { spec: spec(travelSpecs, 'travel_settings'), rows: [{ key: 'policy', value: '{}' }] },
    { spec: spec(travelSpecs, 'travel_school_settings'), rows: [{ school_id: 1, key: 'qr', value: 'abc' }] },
    { spec: spec(travelSpecs, 'travel_applications'), rows: [application(1), application(2, { school_id: 2, created_by: 8 })] },
    { spec: spec(travelSpecs, 'travel_trip_lines'), rows: [line(1, 1, { hotel_nights: 1 }), line(2, 1), line(3, 2)] },
    { spec: spec(travelSpecs, 'travel_approval_logs'), rows: [{ id: 1, application_id: 1, step_name: '审批', approver_name: '虚构审批人', decision: 'approved', comment: null, created_at: '2026-10-02' }] },
  )
}

test('travel data keeps parents, children, unknown columns and approval history', t => {
  const { db, count } = setup(t)
  const report = importTables(db, travelPackage())
  assert.deepEqual([report.inserted, report.existing], [8, 0])
  assert.deepEqual([count('travel_applications'), count('travel_trip_lines'), count('travel_approval_logs'), count('travel_settings'), count('travel_school_settings')], [2, 3, 1, 1, 1])
  const lines = db.prepare<[], { extra_json: string | null; application_uid: string; hotel_nights: number; meeting_fee: number }>('SELECT extra_json, application_uid, hotel_nights, meeting_fee FROM travel_trip_lines ORDER BY sort_order').all()
  assert.deepEqual([lines[0].hotel_nights, lines[1].hotel_nights, lines[0].meeting_fee], [1, 0, 0])
  assert.equal(lines[0].extra_json, null)
  assert.deepEqual(db.prepare<[], { seq: number }>('SELECT seq FROM travel_applications ORDER BY seq').all().map(row => row.seq), [1, 2])
  assert.equal(lines[0].application_uid, lines[1].application_uid)
  const owner = db.prepare<[], { school_uid: string; created_by_account_uid: string }>("SELECT school_uid, created_by_account_uid FROM travel_applications WHERE application_no = 'T20262'").get()
  assert.equal(owner?.school_uid, 's2')
  assert.ok(owner?.created_by_account_uid)
  assert.throws(() => db.prepare("UPDATE travel_approval_logs SET decision = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM travel_approval_logs').run(), /immutable/)
})

test('importing again is idempotent and a changed legacy row is reported, not overwritten', t => {
  const { db, count } = setup(t)
  importTables(db, travelPackage())
  const again = importTables(db, travelPackage())
  assert.deepEqual([again.inserted, again.existing], [0, 8])
  assert.equal(count('travel_applications'), 2)
  const changed = travelPackage()
  changed.tables[2].rows[0] = application(1, { total_amount: 999 })
  const report = previewTableImport(db, changed)
  assert.deepEqual(issues(report), ['existing-differs'])
  assert.throws(() => importTables(db, changed), /requires review/)
  assert.equal(db.prepare<[], { total_amount: number }>("SELECT total_amount FROM travel_applications WHERE application_no = 'T20261'").get()?.total_amount, 300.5)
})

test('unknown schools, accounts and parents, database rejections and conflicting rows need review and write nothing', t => {
  const { db, count } = setup(t)
  const bad = pkg(
    { spec: spec(travelSpecs, 'travel_applications'), rows: [
      application(1), application(2, { school_id: 99 }), application(3, { created_by: 404 }), application(4, { application_no: 'T20261' }), application(5, { applicant_name: null }),
    ] },
    { spec: spec(travelSpecs, 'travel_trip_lines'), rows: [line(1, 1), line(2, 77)] },
  )
  const report = previewTableImport(db, bad)
  const byId = Object.fromEntries(report.rows.map(row => [row.table + row.sourceId, row.issues]))
  assert.deepEqual(byId['travel_applications1'], [])
  assert.deepEqual(byId['travel_applications2'], ['unknown-school'])
  assert.deepEqual(byId['travel_applications3'], ['unknown-account'])
  assert.deepEqual(byId['travel_applications4'], ['rejected'])
  assert.deepEqual(byId['travel_applications5'], ['missing-required'])
  assert.deepEqual(byId['travel_trip_lines2'], ['unknown-reference'])
  assert.deepEqual([count('travel_applications'), count('migration_row_map')], [0, 0])
  assert.throws(() => importTables(db, bad), /requires review/)
  assert.deepEqual([count('travel_applications'), count('travel_trip_lines'), count('migration_row_map')], [0, 0, 0])
  const conflict = pkg({ spec: spec(travelSpecs, 'travel_settings'), rows: [{ key: 'a', value: '1' }, { key: 'a', value: '2' }, { key: 'b', value: '1' }, { key: 'b', value: '1' }] })
  const result = previewTableImport(db, conflict)
  assert.equal(result.duplicateRows, 1)
  assert.ok(issues(result).includes('source-conflict'))
})

test('the report never contains row contents and package problems are refused outright', t => {
  const { db } = setup(t)
  const text = JSON.stringify(previewTableImport(db, travelPackage()))
  for (const secret of ['虚构申请人', '虚构审批人', '培训', 'abc']) assert.equal(text.includes(secret), false)
  assert.throws(() => previewTableImport(db, { regionUid: 'other', tables: [] }), /region/)
  assert.throws(() => previewTableImport(db, pkg({ spec: spec(travelSpecs, 'travel_settings'), rows: [{ value: '1' }] })), /no source key/)
})

test('hr worksheet rows and their events may carry identity numbers, other tables may not, and unknown actors become empty', t => {
  const { db, count } = setup(t)
  const rows = pkg(
    { spec: spec(hrWorksheetSpecs, 'hr_worksheet_rows'), rows: [{ school_id: 1, table_name: '人事信息', uid: 'row-1', base_json: null,
      values_json: JSON.stringify({ 姓名: '虚构张三', 身份证号码: alice, 工资卡卡号: '6222000000000000000' }), revision: 2, updated_by: '虚构', updated_at: '2026-10-01' }] },
    { spec: spec(hrWorksheetSpecs, 'hr_events'), rows: [{ id: 1, school_id: 1, submission_id: null, actor_id: 404, actor_name: '虚构', action: 'x', detail_json: '{"n":1}', created_at: '2026-10-01' }] },
    { spec: spec(hrWorksheetSpecs, 'hr_roles'), rows: [{ user_id: 7, school_id: 1, role: 'hr', created_by: '虚构', created_at: '2026-10-01' }] },
    { spec: spec(hrWorksheetSpecs, 'hr_profile_roles'), rows: [{ school_id: 1, user_id: 7, role: 'hr', active: 1 }] },
    { spec: spec(hrWorksheetSpecs, 'hr_profile_cutovers'), rows: [{ school_id: 1, source_hash: 'h', actor_id: 7, created_at: '2026-10-01' }] },
    { spec: spec(hrWorksheetSpecs, 'payroll_web_publications'), rows: [{ uid: 'pub-1', school_id: 1, period: '2026-10', source_hash: 'h1', data_json: '{"rows":[]}', actor_id: 7, created_at: '2026-10-05' }] },
  )
  assert.deepEqual(importTables(db, rows).inserted, 6)
  assert.equal(db.prepare<[], { actor_account_uid: string | null }>('SELECT actor_account_uid FROM hr_events').get()?.actor_account_uid, null)
  assert.equal(db.prepare<[], { uid: string }>('SELECT uid FROM payroll_web_publications').get()?.uid, 'pub-1')
  assert.throws(() => db.prepare("UPDATE payroll_web_publications SET period = 'x'").run(), /immutable/)
  assert.throws(() => db.prepare('DELETE FROM hr_events').run(), /immutable/)
  // Worksheet events carry the full row on purpose (D-45); every other table still refuses an identity number in its text.
  const eventWithRow = pkg({ spec: spec(hrWorksheetSpecs, 'hr_events'), rows: [{ id: 2, school_id: 1, submission_id: null, actor_id: 7, actor_name: '虚构', action: 'x', detail_json: JSON.stringify({ identity: alice }), created_at: '2026-10-01' }] })
  assert.deepEqual(issues(previewTableImport(db, eventWithRow)), [])
  const leaking = pkg({ spec: spec(hrWorksheetSpecs, 'hr_roles'), rows: [{ user_id: 8, school_id: 1, role: 'hr', created_by: alice, created_at: '2026-10-01' }] })
  assert.deepEqual(issues(previewTableImport(db, leaking)), ['identity-in-text'])
  assert.deepEqual(issues(previewTableImport(db, pkg({ spec: spec(hrWorksheetSpecs, 'hr_roles'), rows: [{ user_id: 404, school_id: 1, role: 'hr', created_by: 'x', created_at: 'x' }] }))), ['unknown-account'])
  assert.equal(count('hr_worksheet_rows'), 1)
})

test('invoice rows keep their legacy ids so mobile and desktop references stay valid', t => {
  const { db, count } = setup(t)
  const stamps = { created_at: '2026-10-01', updated_at: '2026-10-01' }
  const capture = (id: string, extra: Record<string, unknown> = {}) => ({ id, tenant_id: 'u1', created_by: 'user-1', source: 'mobile', status: 'pending', qr_raw: null,
    invoice_type: '01', invoice_code: '044001', invoice_no: '1234', issue_date: '2026-09-30', check_code: null, total_amount: 106, amount_without_tax: 100,
    tax_amount: 6, seller_name: '虚构销售方', seller_tax_no: '9132000000000000000', buyer_name: '虚构学校一', buyer_tax_no: null, remark: '账号 6222000000000000000',
    client_request_id: 'req-' + id, desktop_invoice_id: null, desktop_result: null, duplicate_reason: null, version: 1, global_invoice_id: null,
    verify_status: null, verify_provider: null, verify_message: null, verify_raw: null, verified_at: null, account_subject: null, pay_amount: 106, ...stamps, ...extra })
  const input = pkg(
    { spec: spec(invoiceSpecs, 'fin_units'), rows: [{ id: 'u1', name: '虚构学校一', code: 'D1', status: 'active', ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_users'), rows: [{ id: 'user-1', wechat_openid: 'o1', wechat_unionid: null, name: '虚构', phone: null, status: 'active', account_id: null, ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_unit_members'), rows: [{ id: 'm1', tenant_id: 'u1', user_id: 'user-1', role: 'admin', status: 'active', ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_mobile_accounts'), rows: [{ id: 'a1', username: 'mobile1', password_hash: 'pbkdf2:x', display_name: null, status: 'active', ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_mobile_account_units'), rows: [{ id: 'au1', account_id: 'a1', tenant_id: 'u1', role: 'admin', status: 'active', ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_invoice_facts'), rows: [{ id: 'f1', invoice_key: 'k1', total_amount: 106, first_capture_id: 'c1', first_tenant_id: 'u1', ...stamps }] },
    { spec: spec(invoiceSpecs, 'fin_invoice_captures'), rows: [capture('c1'), capture('c2', { client_request_id: 'req-2' })] },
    { spec: spec(invoiceSpecs, 'fin_account_subjects'), rows: [{ id: 's1', tenant_id: 'u1', name: '差旅费', dept_eco_class: null, default_summary: null, sort_order: 1, is_common: 1, updated_at: '2026-10-01' }] },
    { spec: spec(invoiceSpecs, 'fin_sync_events'), rows: [{ id: 'e1', tenant_id: 'u1', entity_type: 'capture', entity_id: 'c1', event_type: 'created', payload_json: '{}', created_at: '2026-10-01' }] },
  )
  assert.equal(importTables(db, input).inserted, 10)
  assert.deepEqual(db.prepare<[], { uid: string; unit_uid: string }>('SELECT uid, unit_uid FROM fin_invoice_captures ORDER BY uid').all().map(row => [row.uid, row.unit_uid]), [['c1', 'u1'], ['c2', 'u1']])
  assert.equal(db.prepare<[], { school_uid: string }>("SELECT school_uid FROM fin_units WHERE uid = 'u1'").get()?.school_uid, 's1')
  assert.deepEqual(JSON.parse(db.prepare<[], { extra_json: string }>("SELECT extra_json FROM fin_invoice_captures WHERE uid = 'c1'").get()?.extra_json ?? '{}'), { pay_amount: 106 })
  assert.throws(() => db.prepare("UPDATE fin_sync_events SET event_type = 'x'").run(), /immutable/)
  assert.equal(count('fin_invoice_facts'), 1)
  const missingUnit = pkg({ spec: spec(invoiceSpecs, 'fin_units'), rows: [] }, { spec: spec(invoiceSpecs, 'fin_account_subjects'), rows: [{ id: 's9', tenant_id: 'nope', name: 'x', is_common: 0, updated_at: 'x' }] })
  assert.deepEqual(issues(previewTableImport(db, missingUnit)), ['unknown-reference'])
})

test('expense report schools map to platform schools by name and submissions follow their school', t => {
  const { db, count } = setup(t)
  const school1 = { id: 1, year: 2025, unit_name: '虚构学校一', fill_code: 'fc-1', school_code: '1000000001S', stage: '小学', merge_center: null, is_center: 0,
    contact: null, staff_count: 30, active: 1, collect_enabled: 1, collect_scope: 'full', created_at: '2026-09-01' }
  const input = pkg(
    { spec: spec(fundSpecs, 'fund_schools'), rows: [school1, { ...school1, id: 2, year: 2026, fill_code: 'fc-2' }, { ...school1, id: 3, unit_name: '未登记学校', fill_code: 'fc-3' }] },
    { spec: spec(fundSpecs, 'fund_submissions'), rows: [{ id: 1, school_id: 1, year: 2025, payload_json: '{"a":1}', filler_name: null, filler_phone: null, note: null, source: 'web', version: 1, created_at: '2026-09-02' }] },
  )
  assert.equal(importTables(db, input).inserted, 4)
  assert.deepEqual(db.prepare<[], { year: number; school_uid: string | null }>('SELECT year, school_uid FROM fund_schools ORDER BY year, unit_name').all(),
    [{ year: 2025, school_uid: null }, { year: 2025, school_uid: 's1' }, { year: 2026, school_uid: 's1' }])
  assert.throws(() => db.prepare("UPDATE fund_submissions SET note = 'x'").run(), /immutable/)
  assert.equal(count('fund_submissions'), 1)
  const duplicate = pkg({ spec: spec(fundSpecs, 'fund_schools'), rows: [{ ...school1, id: 9, fill_code: 'fc-1' }] })
  assert.deepEqual(issues(previewTableImport(db, duplicate)), ['rejected'])
})

test('P1-14: 19-digit bank card and 20-digit invoice numbers are not false-flagged as identity-in-text, while real 18-digit IDs are', t => {
  const { db } = setup(t)
  const safe = pkg({ spec: spec(travelSpecs, 'travel_applications'), rows: [
    application(10, { remark: '收款卡号6222000000000000001 发票号26322000000012345678' }),
  ] })
  assert.deepEqual(issues(previewTableImport(db, safe)), [])
  const leaky = pkg({ spec: spec(travelSpecs, 'travel_applications'), rows: [
    application(11, { remark: '含身份证' + alice + '信息' }),
  ] })
  assert.deepEqual(issues(previewTableImport(db, leaky)), ['identity-in-text'])
})
