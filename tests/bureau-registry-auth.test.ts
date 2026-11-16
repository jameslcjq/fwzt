import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { desktopReportDigest } from '../src/server/bureau/desktop-report.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://registry-auth-fixture.invalid'
const now = Date.parse('2026-11-15T00:00:00Z')
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const schools = '/api/platform/bureau/schools'
const form = { simplified_report: { total_income: 80, personnel_expense: 60.1, operating_expense: 30.25 } }
const desktopReport = (code: string) => body({
  school_code: code, school_name: 'x', month: '2026-10', period_status: 'closed', submitted_at: new Date(now).toISOString(),
  expense_detail: {}, income_expense: {}, meal_fee: {}, balance_sheet: [],
})

async function prepare(t: TestContext, extra: Record<string, unknown> = {}) {
  const db = openPlatformDatabase(':memory:', 6)
  t.after(() => db.close())
  initializeRegion(db, { uid: 'registry-auth', name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid: 'registry-auth', rows: [{
    source: { system: 'fixture', table: 'users', id: 'admin' }, loginName: 'admin', displayName: 'admin', passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'region', role: 'bureau_admin' }],
  }] })
  const session = await startSession(db, 'admin', password, now, 60000)
  assert.ok(session)
  const admin = { Cookie: '__Host-platform_session=' + session.token }
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now, bureauSchools: true,
    bureauRegistryAuth: true, bureauCollect: true, ...extra })
  async function create(code: string, mode: 'api' | 'form', name = '虚构学校 ' + code) {
    const created = await request(app, 'POST', schools, { ...admin, ...json }, body({ school_code: code, school_name: name, report_mode: mode }))
    assert.equal(created.status, 201)
    return created.body.api_key as string
  }
  const act = (method: string, path: string) => request(app, method, schools + path, { ...admin, Origin: origin })
  const submit = (code: string, key?: string) => request(app, 'PUT', `/api/public-form/${code}/2026-10`,
    { ...json, ...(key ? { 'X-API-Key': key } : {}) }, body(form))
  const upload = (code: string, key?: string) => request(app, 'POST', '/api/school-report',
    { ...json, ...(key ? { 'X-API-Key': key } : {}) }, desktopReport(code))
  return { db, app, admin, create, act, submit, upload }
}

test('a key from the school registry authenticates public form entry and its effects follow the registry', async t => {
  const { app, create, act, submit } = await prepare(t)
  const key = await create('710001', 'form')
  assert.equal((await request(app, 'GET', '/api/public-form/school/710001')).status, 200)
  assert.equal((await submit('710001')).status, 401)
  assert.equal((await submit('710001', 'f'.repeat(48))).status, 401)
  assert.equal((await submit('710001', key)).status, 200)
  const other = await create('710002', 'form')
  assert.equal((await submit('710001', other)).status, 403)

  const reset = (await act('POST', '/710001/reset-key')).body.api_key
  assert.equal((await submit('710001', key)).status, 401)
  assert.equal((await submit('710001', reset)).status, 200)

  assert.equal((await act('DELETE', '/710001')).status, 200)
  assert.equal((await submit('710001', reset)).status, 401)
  assert.equal((await request(app, 'GET', '/api/public-form/school/710001')).status, 404)
})

test('a software key reports through the desktop interface and cannot fill the web form', async t => {
  const { app, create, act, upload, submit } = await prepare(t)
  const key = await create('720001', 'api')
  assert.equal((await upload('720001')).status, 401)
  assert.equal((await upload('720001', key)).status, 200)
  assert.equal((await upload('720002', key)).status, 403)
  assert.equal((await submit('720001', key)).status, 401)
  assert.equal((await request(app, 'GET', '/api/public-form/school/720001')).status, 404)

  const reset = (await act('POST', '/720001/reset-key')).body.api_key
  assert.equal((await upload('720001', key)).status, 401)
  assert.equal((await upload('720001', reset)).status, 200)
  await act('POST', '/720001/trash')
  assert.equal((await upload('720001', reset)).status, 401)
  await act('POST', '/720001/restore')
  assert.equal((await upload('720001', reset)).status, 200)

  const formKey = await create('720003', 'form')
  const web = await upload('720003', formKey)
  assert.deepEqual([web.status, web.body.error], [409, '该学校已设置为单独填报，不能通过软件上报'])
})

test('a registered school stops accepting its startup-configured key while unregistered schools keep theirs', async t => {
  const prepared = await prepare(t, {})
  const { db, admin, create } = prepared
  registerSchool(db, { uid: 'legacy-uid', name: '虚构旧学校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '730001' }] })
  registerSchool(db, { uid: 'plain-uid', name: '虚构配置学校', sources: [], identifiers: [{ scheme: 'bureau_code', value: '730002' }] })
  const oldKey = randomBytes(24).toString('hex')
  const plainKey = randomBytes(24).toString('hex')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 60000, now: () => now, bureauSchools: true, bureauRegistryAuth: true,
    bureauDesktopReportBindings: [
      { schoolUid: 'legacy-uid', schoolCode: '730001', keyDigest: desktopReportDigest(oldKey), reportMode: 'api' },
      { schoolUid: 'plain-uid', schoolCode: '730002', keyDigest: desktopReportDigest(plainKey), reportMode: 'api' },
    ] })
  const send = (code: string, key: string) => request(app, 'POST', '/api/school-report', { ...json, 'X-API-Key': key }, desktopReport(code))
  assert.equal((await send('730001', oldKey)).status, 200)
  const adopted = await request(app, 'POST', schools, { ...admin, ...json }, body({ school_code: '730001', school_name: '虚构旧学校', report_mode: 'api' }))
  assert.equal(adopted.status, 201)
  assert.equal((await send('730001', oldKey)).status, 401)
  assert.equal((await send('730001', adopted.body.api_key)).status, 200)
  assert.equal((await send('730002', plainKey)).status, 200)
  assert.ok(await create('730003', 'api'))
})

test('the supervision list and report mode follow the registry', async t => {
  const { app, admin, create, act } = await prepare(t)
  await create('740001', 'form')
  await create('740002', 'api')
  const formSchools = async () => (await request(app, 'GET', '/api/collect/form-schools/list', admin)).body
    .map((school: { school_code: string }) => school.school_code)
  assert.deepEqual(await formSchools(), ['740001'])
  const switched = await request(app, 'PUT', schools + '/740002', { ...admin, ...json }, body({ report_mode: 'form' }))
  assert.equal(switched.status, 200)
  assert.deepEqual(await formSchools(), ['740001', '740002'])
  await act('POST', '/740001/trash')
  assert.deepEqual(await formSchools(), ['740002'])
  assert.equal((await request(app, 'GET', '/api/collect/740001/2026-10', admin)).status, 404)
})

test('registry key authentication needs a writable database with migrations 004 to 006', async t => {
  const old = openPlatformDatabase(':memory:', 5)
  t.after(() => old.close())
  assert.throws(() => createPlatformApp({ db: old, trustedOrigin: origin, sessionTtlMs: 60000, bureauRegistryAuth: true }), /migrations 004, 005 and 006/)
  const { app } = await prepare(t)
  assert.equal((await request(app, 'POST', '/api/school-report', json, desktopReport('000000'))).status, 401)
})
