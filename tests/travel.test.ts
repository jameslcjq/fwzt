import assert from 'node:assert/strict'
import { generateKeyPairSync, pbkdf2Sync, randomBytes, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { claimSigningText, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { localText } from '../src/server/travel/applications.js'
import { defaultHotelNights, normalizeLine, validateApplication } from '../src/server/travel/rules.js'
import { request } from './support/http-fixture.js'

const origin = 'https://travel-fixture.invalid'
const regionUid = 'travel'
const day = 86_400_000
const token = 'integration-token-for-tests-0001'
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })
const pair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })

async function setup(t: TestContext, options: { enforcement?: boolean } = {}) {
  const db = openPlatformDatabase(':memory:', 15)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['admin1', 'school_admin', '1'], ['hr1', 'school_hr', '1'], ['fin1', 'school_finance', '1'], ['teacher1', 'teacher', '1'], ['admin2', 'school_admin', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  let current = Date.parse('2026-11-17T04:00:00Z')
  const now = () => current
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now, travel: true, travelIntegrationToken: token, licenseClaims: trusted, licenseEnforcement: options.enforcement === true })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login, advance: (ms: number) => { current += ms }, now }
}

const lines = (extra: Record<string, unknown> = {}) => [{ travel_date: '2026-11-10', start_place: '虚构甲地', end_place: '虚构乙地', purpose: '参加培训', days: 2, allowance_standard: 0,
  transport_fee: 120.5, hotel_fee: 300, meal_allowance: 80, city_transport_fee: 20, ...extra }]
const payload = (extra: Record<string, unknown> = {}) => ({ applicant_name: '虚构出差人', department: '教务处', traveler_count: 2, lines: lines(), ...extra })
const base = '/api/schools/s1/travel'

test('trip line rules: days default, explicit zero standard, hotel nights default, totals and the legacy messages', () => {
  assert.equal(defaultHotelNights({ days: 3 }), 2)
  assert.equal(defaultHotelNights({ days: 1 }), 0)
  assert.equal(defaultHotelNights({ days: 3, hotel_nights: '0' }), 0)
  assert.equal(defaultHotelNights({ days: 3, hotel_nights: -1 }), 2)
  const line = normalizeLine({ start_place: 'a', end_place: 'b', purpose: 'c', days: 2, allowance_standard: 0, hotel_fee: 100.005, transport_fee: '50' }, 0, { defaultAllowanceStandard: '30' }, '2026-11-17')
  assert.deepEqual([line.allowance_standard, line.allowance_amount, line.hotel_fee, line.line_amount, line.travel_date, line.hotel_nights], [0, 0, 100.01, 150.01, '2026-11-17', 1])
  assert.equal(normalizeLine({ days: 2 }, 0, { defaultAllowanceStandard: '30' }, 'd').allowance_amount, 60)
  const { app } = validateApplication({ ...payload(), unit_name: '虚构学校' }, {}, '2026-11-17')
  assert.deepEqual([app.total_days, app.total_amount, app.traveler_count, app.unit_name], [2, 520.5, 2, '虚构学校'])
  const fail = (input: Record<string, unknown>, message: string) => assert.throws(() => validateApplication(input, { unitName: '虚构学校' }, '2026-11-17'), new RegExp(message))
  fail(payload({ applicant_name: ' ' }), '缺少出差人')
  fail(payload({ lines: [] }), '至少填写一条出差明细')
  fail(payload({ lines: lines({ end_place: '' }) }), '第1条明细缺少讫点')
  fail(payload({ lines: lines({ purpose: '' }) }), '第1条明细缺少事由')
  fail(payload({ lines: lines({ days: -1 }) }), '第1条明细天数必须大于0')
  fail(payload({ lines: Array.from({ length: 51 }, () => lines()[0]) }), '出差明细不能超过50条')
  assert.equal(validateApplication(payload({ traveler_count: 0 }), { unitName: 'x' }, 'd').app.traveler_count, 1)
})

test('registering via QR, reading, updating and deleting follow the 2026-11-22 school roles (web create disabled, HR denied)', async t => {
  const { app, login, now } = await setup(t)
  const [admin, hr, fin, teacher, other] = await Promise.all(['admin1', 'hr1', 'fin1', 'teacher1', 'admin2'].map(login))
  const prefix = 'CL' + localText(now()).slice(0, 10).replaceAll('-', '')
  // 2026-11-22: web POST create is disabled for all roles; HR cannot access travel at all.
  const webPostAdmin = await request(app, 'POST', base + '/applications', { ...admin, ...json }, body(payload()))
  assert.deepEqual([webPostAdmin.status, webPostAdmin.body.error], [403, 'web_create_disabled'])
  const webPostFin = await request(app, 'POST', base + '/applications', { ...fin, ...json }, body(payload()))
  assert.deepEqual([webPostFin.status, webPostFin.body.error], [403, 'web_create_disabled'])
  assert.equal((await request(app, 'POST', base + '/applications', { ...hr, ...json }, body(payload()))).status, 403)
  assert.equal((await request(app, 'POST', base + '/applications', { ...teacher, ...json }, body(payload()))).status, 403)
  assert.equal((await request(app, 'POST', base + '/applications', { ...other, ...json }, body(payload()))).status, 403)
  assert.equal((await request(app, 'POST', base + '/applications', { ...admin, Origin: 'https://x.invalid', 'Content-Type': 'application/json' }, body(payload()))).status, 403)

  // Teachers submit via public QR code.
  const qr = (await request(app, 'GET', base + '/settings', fin)).body.qrSlug as string
  const qrPost = (extra: Record<string, unknown> = {}) =>
    request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.1.1' }, body({ ...payload(extra), school_slug: qr }))
  const first = await qrPost()
  assert.equal(first.status, 200)
  assert.deepEqual([first.body.applicationNo, first.body.seq, first.body.status, first.body.sourceChannel, first.body.unitName, first.body.totalAmount], [prefix + '0001', 1, 'registered', 'qr', '虚构学校1', 520.5])
  assert.equal(first.body.lines.length, 1)
  const second = await qrPost({ applicant_name: '另一位' })
  assert.deepEqual([second.body.applicationNo, second.body.seq], [prefix + '0002', 2])

  assert.equal((await request(app, 'GET', base + '/applications', fin)).body.length, 2)
  assert.equal((await request(app, 'GET', base + '/applications', hr)).status, 403)
  assert.equal((await request(app, 'GET', base + '/applications', teacher)).status, 403)
  const month = await request(app, 'GET', base + '/applications?month=2026-11', admin)
  assert.deepEqual([month.body.length, month.body[0].lineCount, month.body[0].startDate], [2, 1, '2026-11-10'])
  assert.equal((await request(app, 'GET', base + '/applications?month=2026-10', admin)).body.length, 0)
  assert.deepEqual((await request(app, 'GET', base + '/applications?keyword=' + encodeURIComponent('另一位'), fin)).body.map((item: { applicantName: string }) => item.applicantName), ['另一位'])

  const edited = await request(app, 'PUT', `${base}/applications/${first.body.uid}`, { ...fin, ...json }, body(payload({ lines: [...lines(), ...lines({ travel_date: '2026-11-12', days: 1, transport_fee: 10, hotel_fee: 0, meal_allowance: 0, city_transport_fee: 0 })] })))
  assert.deepEqual([edited.status, edited.body.lines.length, edited.body.totalDays, edited.body.totalAmount], [200, 2, 3, 530.5])
  assert.equal((await request(app, 'PUT', `${base}/applications/${first.body.uid}`, { ...hr, ...json }, body(payload()))).status, 403)
  assert.equal((await request(app, 'PUT', `${base}/applications/nope`, { ...admin, ...json }, body(payload()))).status, 404)
  assert.equal((await request(app, 'GET', `/api/schools/s2/travel/applications/${first.body.uid}`, other)).status, 404)

  assert.equal((await request(app, 'DELETE', `${base}/applications/${first.body.uid}`, { ...hr, Origin: origin })).status, 403)
  assert.equal((await request(app, 'DELETE', `${base}/applications/${first.body.uid}`, { ...fin, Origin: origin })).status, 200)
  assert.equal((await request(app, 'DELETE', `${base}/applications/${first.body.uid}`, { ...admin, Origin: origin })).status, 404)
  assert.equal((await request(app, 'GET', base + '/applications', admin)).body.length, 1)
  assert.equal((await request(app, 'GET', `${base}/applications/${first.body.uid}`, admin)).status, 404)
  const third = await qrPost()
  assert.deepEqual([third.body.applicationNo, third.body.seq], [prefix + '0003', 3])
})

test('school settings and QR reset are allowed for finance and admin, denied for HR, and applied to new QR registrations', async t => {
  const { app, login } = await setup(t)
  const [admin, fin, hr] = await Promise.all(['admin1', 'fin1', 'hr1'].map(login))
  assert.equal((await request(app, 'GET', base + '/settings', hr)).status, 403)
  const initial = await request(app, 'GET', base + '/settings', fin)
  assert.equal(initial.body.settings.unitName, '虚构学校1')
  assert.match(initial.body.qrSlug, /^[0-9a-f]{16}$/)
  assert.equal((await request(app, 'GET', base + '/settings', admin)).body.qrSlug, initial.body.qrSlug)
  assert.equal((await request(app, 'PUT', base + '/settings', { ...hr, ...json }, body({ defaultTransport: '高铁' }))).status, 403)
  const saved = await request(app, 'PUT', base + '/settings', { ...fin, ...json }, body({ defaultTransport: '高铁', defaultAllowanceStandard: '50', unknown: 'x' }))
  assert.deepEqual([saved.body.settings.defaultTransport, saved.body.settings.defaultAllowanceStandard, saved.body.settings.unknown], ['高铁', '50', undefined])
  const created = await request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.2.1' }, body({ ...payload({ lines: [{ travel_date: '2026-11-10', start_place: 'a', end_place: 'b', purpose: 'c', days: 2 }] }), school_slug: initial.body.qrSlug }))
  assert.deepEqual([created.body.transport, created.body.lines[0].allowance_amount], ['高铁', 100])
  const reset = await request(app, 'POST', base + '/qr/reset', { ...fin, Origin: origin })
  assert.notEqual(reset.body.qrSlug, initial.body.qrSlug)
  assert.equal((await request(app, 'POST', base + '/qr/reset', { ...hr, Origin: origin })).status, 403)
})

test('public QR registration needs the school slug, forces the school name, is rate limited and respects the licence', async t => {
  const { app, login, advance } = await setup(t, { enforcement: true })
  const admin = await login('admin1')
  const slug = (await request(app, 'GET', base + '/settings', admin)).body
  assert.equal(slug.error, 'module_inactive')
  const claim = (modules: ClaimPayload['modules'], sequence = 1) => {
    const p: ClaimPayload = { v: 1, claimUid: 'c' + sequence, sequence, regionUid, globalSchoolId: 'GS-1', school: { name: 'x', financeCode: '100001' }, modules, issuedAt: Date.parse('2026-11-17T04:00:00Z') }
    return body({ keyId: 'k1', payload: p, signature: sign(null, Buffer.from(claimSigningText(p)), pair.privateKey).toString('base64url') })
  }
  assert.equal((await request(app, 'POST', '/api/platform/license/claims', json, claim([{ module: 'travel', validFrom: 0, validUntil: Date.parse('2027-11-17') }]))).status, 200)
  const qr = (await request(app, 'GET', base + '/settings', admin)).body.qrSlug
  const info = await request(app, 'GET', '/api/public/travel/school?s=' + qr)
  assert.deepEqual([info.status, info.body], [200, { school_name: '虚构学校1' }])
  assert.equal((await request(app, 'GET', '/api/public/travel/school?s=nope')).status, 404)
  const post = (extra: Record<string, unknown>, forwarded = '10.0.0.1') => request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded }, body({ ...payload(), school_slug: qr, ...extra }))
  const created = await post({ unit_name: '冒名单位' })
  assert.deepEqual([created.status, created.body.sourceChannel, created.body.unitName], [200, 'qr', '虚构学校1'])
  assert.equal((await post({ school_slug: 'nope' })).status, 403)
  assert.equal((await post({ lines: [] })).body.message, '至少填写一条出差明细')
  for (let n = 0; n < 9; n += 1) await post({}, '10.0.0.2')
  assert.equal((await post({}, '10.0.0.2')).status, 200)
  assert.equal((await post({}, '10.0.0.2')).status, 429)
  assert.equal((await post({}, '10.0.0.3')).status, 200)
  advance(61_000)
  assert.equal((await post({}, '10.0.0.2')).status, 200)
  advance(400 * day)
  const expiredInfo = await request(app, 'GET', '/api/public/travel/school?s=' + qr)
  assert.deepEqual([expiredInfo.status, expiredInfo.body.error], [403, 'school_unavailable'])
  const expired = await post({}, '10.0.0.4')
  assert.deepEqual([expired.status, expired.body.error], [403, 'school_unavailable'])
})

test('the desktop integration lists with legacy field names, needs the token, and deletes only inside the named school', async t => {
  const { app, login } = await setup(t)
  const [admin, other] = await Promise.all([login('admin1'), login('admin2')])
  const qr1 = (await request(app, 'GET', base + '/settings', admin)).body.qrSlug as string
  const qr2 = (await request(app, 'GET', '/api/schools/s2/travel/settings', other)).body.qrSlug as string
  await request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.3.1' }, body({ ...payload(), school_slug: qr1 }))
  await request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.3.2' }, body({ ...payload({ applicant_name: '二校出差人' }), school_slug: qr2 }))
  const auth = { Authorization: 'Bearer ' + token }
  assert.equal((await request(app, 'GET', '/api/integration/applications')).status, 403)
  assert.equal((await request(app, 'GET', '/api/integration/applications', { Authorization: 'Bearer wrong' })).status, 403)
  assert.equal((await request(app, 'GET', '/api/integration/applications', { 'X-Integration-Token': token })).status, 200)
  const all = await request(app, 'GET', '/api/integration/applications', auth)
  const first = all.body.data.applications.find((item: { school_code: string }) => item.school_code === '100001')
  assert.deepEqual([all.body.success, all.body.data.applications.length, first.id, first.school_id, first.status, first.lines.length, first.lines[0].hotel_nights, first.lines[0].meeting_fee],
    [true, 2, 1, '100001', 'registered', 1, 1, 0])
  assert.equal(all.body.data.settingsBySchool['100001'].unitName, '虚构学校1')
  assert.equal('uid' in first, false)
  assert.equal((await request(app, 'GET', '/api/integration/applications?school_code=100002', auth)).body.data.applications.length, 1)
  assert.equal((await request(app, 'GET', '/api/integration/applications?month=2026-10', auth)).body.data.applications.length, 0)
  const reimbursed = await request(app, 'POST', '/api/integration/applications/1/reimbursed', auth, '{}')
  assert.deepEqual([reimbursed.status, reimbursed.body.error], [400, '差旅已改为登记打印模式，不再标记报销状态'])
  assert.equal((await request(app, 'DELETE', '/api/integration/applications/1', auth)).body.error, '缺少 school_code，无法确认删除范围')
  assert.equal((await request(app, 'DELETE', '/api/integration/applications/1?school_code=100002', auth)).body.error, '该差旅登记不属于本校，不能删除')
  const removed = await request(app, 'DELETE', '/api/integration/applications/1?school_code=100001', auth)
  assert.deepEqual([removed.status, removed.body.data.id, removed.body.data.applicant_name], [200, 1, '虚构出差人'])
  assert.equal((await request(app, 'DELETE', '/api/integration/applications/1?school_code=100001', auth)).body.error, '差旅登记不存在或已删除')
  assert.equal((await request(app, 'GET', '/api/integration/applications', auth)).body.data.applications.length, 1)
  const spare = openPlatformDatabase(':memory:', 15)
  assert.throws(() => createPlatformApp({ db: spare, trustedOrigin: origin, sessionTtlMs: 1000, travelIntegrationToken: 'short' }), /at least 24/)
  spare.close()
})

test('P2-17: school with two active finance_code identifiers emits one integration row and allows delete by either code', async t => {
  const { db, app, login } = await setup(t)
  const admin = await login('admin1')
  // Add a second active finance_code identifier for s1
  db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES ('s1', 'finance_code', '100099')").run()
  const qr1 = (await request(app, 'GET', base + '/settings', admin)).body.qrSlug as string
  const created = await request(app, 'POST', '/api/public/travel/applications', { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.0.4.1' }, body({ ...payload(), school_slug: qr1 }))
  assert.equal(created.status, 200)

  const auth = { Authorization: 'Bearer ' + token }
  const listed = await request(app, 'GET', '/api/integration/applications', auth)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.data.applications.length, 1, 'must not emit duplicate rows for multi-finance_code school')
  assert.equal(listed.body.data.applications[0].school_code, '100001')

  // Deleting via the secondary active finance_code also succeeds
  const deleted = await request(app, 'DELETE', '/api/integration/applications/1?school_code=100099', auth)
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
})
