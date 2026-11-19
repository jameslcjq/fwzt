import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://form-fields-fixture.invalid'
const regionUid = 'form-fields'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校一', sources: [{ system: 'travel', table: 'schools', id: '1' }], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [
    { source: { system: 'travel', table: 'users', id: 'a' }, loginName: 'bureau', displayName: 'bureau', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'region' as const, role: 'bureau_admin' as const }] },
    { source: { system: 'travel', table: 'users', id: 'b' }, loginName: 'teacher', displayName: 'teacher', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: { system: 'travel', table: 'schools', id: '1' }, role: 'teacher' as const }] },
  ] })
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => Date.parse('2026-11-17T04:00:00Z') })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, Date.parse('2026-11-17T04:00:00Z'), 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login }
}

test('a field can be renamed, a custom field added and a field reordered without changing the baseline', async t => {
  const { app, login } = await setup(t)
  const bureau = await login('bureau')
  const initial = await request(app, 'GET', '/api/platform/forms/assessment', bureau)
  assert.equal(initial.body.columns.length, 21)
  assert.equal(initial.body.columns.find((column: { id: string }) => column.id === 'name').title, '姓名')

  const saved = await request(app, 'PUT', '/api/platform/forms/assessment', { ...bureau, ...json }, body({ entries: [
    { id: 'name', title: '教师姓名', from: '姓名', type: 'text' },
    { id: 'customScore', title: '自定义积分', from: '备注', type: 'number', required: true, sortOrder: 999 },
    { id: 'seq', title: '顺序', from: '—', type: 'number' },
  ] }))
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const listed = (await request(app, 'GET', '/api/platform/forms/assessment', bureau)).body.columns
  assert.equal(listed.find((column: { id: string }) => column.id === 'name').title, '教师姓名')
  const custom = listed.find((column: { id: string }) => column.id === 'customScore')
  assert.deepEqual([custom.title, custom.from, custom.type, custom.required, custom.custom], ['自定义积分', '备注', 'number', true, true])
  assert.equal(listed.at(-1).id, 'customScore')

  // Reverting a rename restores the baseline.
  await request(app, 'PUT', '/api/platform/forms/assessment', { ...bureau, ...json }, body({ entries: [{ id: 'name', title: '姓名', from: '姓名', type: 'text' }] }))
  assert.equal((await request(app, 'GET', '/api/platform/forms/assessment', bureau)).body.columns.find((column: { id: string }) => column.id === 'name').overridden, false)
})

test('the endpoint is region-admin only and validates fields, sources and new forms', async t => {
  const { app, login } = await setup(t)
  const bureau = await login('bureau')
  const teacher = await login('teacher')
  assert.equal((await request(app, 'GET', '/api/platform/forms/assessment', teacher)).status, 403)
  assert.equal((await request(app, 'GET', '/api/platform/forms/basicInfo', bureau)).body.columns.length > 0, true)
  assert.equal((await request(app, 'GET', '/api/platform/forms/unknown', bureau)).body.message, '未知的表格')
  const put = (entries: unknown) => request(app, 'PUT', '/api/platform/forms/assessment', { ...bureau, ...json }, body({ entries }))
  assert.equal((await put([{ id: 'bad id!', title: '甲', from: '姓名' }])).body.message, '字段编号只能由字母、数字、下划线或横线组成，且须以字母开头')
  assert.equal((await put([{ id: 'x', title: '甲', from: 'not-a-real-field' }])).body.message.includes('不是已登记'), true)
  assert.equal((await put([{ id: 'x', title: '', from: '姓名' }])).body.message.includes('不能为空'), true)
  const created = await request(app, 'POST', '/api/platform/forms/new', { ...bureau, ...json }, body({ form: 'custom', label: '自定义表', columns: [{ id: 'x', title: '甲', from: '姓名' }] }))
  assert.equal(created.status, 400)
})

test('custom fields from migration 028 are accepted as form field sources', async t => {
  const db = openPlatformDatabase(':memory:', 29)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [
    { source: { system: 'travel', table: 'users', id: 'a' }, loginName: 'bureau', displayName: 'bureau', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'region' as const, role: 'bureau_admin' as const }] },
  ] })
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => Date.parse('2026-11-17T04:00:00Z') })
  const session = await startSession(db, 'bureau', password, Date.parse('2026-11-17T04:00:00Z'), 3650 * day)
  assert.ok(session)
  const bureau = { Cookie: '__Host-platform_session=' + session.token }
  const saved = await request(app, 'PUT', '/api/platform/forms/basicInfo', { ...bureau, ...json }, body({ entries: [
    { id: 'workNatureCol', title: '工作性质', from: 'employment.工作性质', type: 'text', sortOrder: 500, active: true },
  ] }))
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  // P2-18: form field mutation is audited to immutable core_lookup_events
  const events = db.prepare<[], string>("SELECT action FROM core_lookup_events WHERE table_uid = 'form_field:basicInfo'").pluck().all()
  assert.deepEqual(events, ['save'])
})

test('P1-10: custom columns without sortOrder save cleanly, and hiding or reordering built-in columns persists', async t => {
  const { app, login } = await setup(t)
  const bureau = await login('bureau')
  const saved = await request(app, 'PUT', '/api/platform/forms/assessment', { ...bureau, ...json }, body({ entries: [
    { id: 'customNoOrder', title: '无序自定义列', from: '备注', type: 'text' },
    { id: 'name', title: '姓名', from: '姓名', type: 'text', active: false, sortOrder: 5 },
  ] }))
  assert.equal(saved.status, 200, JSON.stringify(saved.body))
  const listed = (await request(app, 'GET', '/api/platform/forms/assessment', bureau)).body.columns as { id: string; active: boolean; sortOrder: number; overridden: boolean }[]
  const custom = listed.find(c => c.id === 'customNoOrder')
  const nameCol = listed.find(c => c.id === 'name')
  assert.ok(custom && custom.sortOrder >= 0)
  assert.deepEqual([nameCol?.active, nameCol?.sortOrder, nameCol?.overridden], [false, 5, true])
})
