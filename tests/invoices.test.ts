import assert from 'node:assert/strict'
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://invoices-fixture.invalid'
const regionUid = 'invoices'
const day = 86_400_000
const desktopToken = 'desktop-token-for-tests-0000001'
const secrets = { sessionSecret: 's'.repeat(40), desktopToken, webBridgeSecret: 'b'.repeat(40) }
const values = JSON.parse(readFileSync(join(process.cwd(), 'tests', 'fixtures', 'invoice-registration.json'), 'utf8').replace(/^﻿/, '')) as Record<string, unknown>
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext, options: { enforcement?: boolean } = {}) {
  const db = openPlatformDatabase(':memory:', 15)
  const invoiceDb = new Database(':memory:')
  const attachments = mkdtempSync(join(tmpdir(), 'invoice-attachments-'))
  t.after(() => { db.close(); invoiceDb.close(); rmSync(attachments, { recursive: true, force: true }) })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['fin1', 'school_finance', '1'], ['admin1', 'school_admin', '1'], ['hr1', 'school_hr', '1'], ['teacher1', 'teacher', '1'], ['admin2', 'school_admin', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, licenseEnforcement: options.enforcement === true,
    invoices: { db: invoiceDb as never, ...secrets, attachmentDir: attachments } })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { app, invoiceDb, login }
}

test('the vendored invoice module is byte-identical to the one recorded from production', () => {
  const dir = join(process.cwd(), 'vendor', 'invoice-legacy')
  const lines = readFileSync(join(dir, 'SHA256SUMS'), 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 6)
  for (const line of lines) {
    const [hash, name] = line.split('  ')
    assert.equal(createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'), hash, name)
  }
})

test('the module refuses development defaults and short secrets', async t => {
  const db = openPlatformDatabase(':memory:', 15)
  const invoiceDb = new Database(':memory:')
  t.after(() => { db.close(); invoiceDb.close() })
  const attempt = (override: Record<string, unknown>) => () => createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 1000, invoices: { db: invoiceDb as never, ...secrets, attachmentDir: tmpdir(), ...override } })
  assert.throws(attempt({ sessionSecret: 'dev-session-secret' }), /session secret/)
  assert.throws(attempt({ sessionSecret: 'short' }), /session secret/)
  assert.throws(attempt({ desktopToken: 'dev-desktop-token' }), /desktop token/)
  assert.throws(attempt({ webBridgeSecret: 'x'.repeat(31) }), /web bridge secret/)
  assert.throws(attempt({ attachmentDir: ' ' }), /attachment directory/)
})

test('browser access is decided by the platform session: school, role and licence, never by a client-supplied token', async t => {
  const { app, invoiceDb, login } = await setup(t)
  const [fin, hr, teacher, other] = await Promise.all(['fin1', 'hr1', 'teacher1', 'admin2'].map(login))
  const get = (headers: Record<string, string>, path = '/api/fpgl/web/context') => request(app, 'GET', path, headers)
  assert.equal((await get({ 'X-School-Uid': 's1' })).status, 401)
  assert.equal((await get(fin)).status, 400)
  assert.equal((await get({ ...teacher, 'X-School-Uid': 's1' })).status, 403)
  assert.equal((await get({ ...other, 'X-School-Uid': 's1' })).status, 403)
  const context = await get({ ...fin, 'X-School-Uid': 's1' })
  assert.deepEqual([context.status, context.body.schoolCode, context.body.role], [200, '100001', 'finance'])
  assert.equal((await get({ ...hr, 'X-School-Uid': 's1' })).body.role, 'registrar')
  assert.equal(invoiceDb.prepare<[], { n: number }>("SELECT count(*) AS n FROM fpgl_units WHERE code = '100001'").get()?.n, 1)
  // A forged bridge-style bearer naming another school changes nothing: the header is discarded and the session decides.
  const forged = 'Bearer ' + Buffer.from('{"kind":"invoice-web"}').toString('base64url') + '.forged'
  const stillOwn = await get({ ...fin, 'X-School-Uid': 's1', Authorization: forged })
  assert.equal(stillOwn.body.schoolCode, '100001')
  assert.equal((await get({ ...other, 'X-School-Uid': 's2' })).body.schoolCode, '100002')
  assert.equal(invoiceDb.prepare<[], { n: number }>('SELECT count(*) AS n FROM fpgl_units').get()?.n, 3)
})

test('registering an invoice works through the browser path with the legacy rules and is isolated per school', async t => {
  const { app, invoiceDb, login } = await setup(t)
  const [fin, hr, other] = await Promise.all(['fin1', 'hr1', 'admin2'].map(login))
  const school1 = { ...fin, 'X-School-Uid': 's1' }
  await request(app, 'GET', '/api/fpgl/web/context', school1)
  const unitId = invoiceDb.prepare<[], string>("SELECT id FROM fpgl_units WHERE code = '100001'").pluck().get() as string
  const push = await request(app, 'POST', '/api/fpgl/desktop/payee-directory', { Authorization: 'Bearer ' + desktopToken, 'Content-Type': 'application/json', 'x-tenant-id': unitId },
    body({ protocol: 2, items: [{ source_uid: 'fixture-1', payee_name: values.payee_name, payee_bank: values.payee_bank, payee_account: values.payee_account }] }))
  assert.equal(push.status, 200, JSON.stringify(push.body))
  const post = (headers: Record<string, string>, requestId: string, payload: Record<string, unknown> = values) =>
    request(app, 'POST', '/api/fpgl/web/invoices', { ...headers, ...json }, body({ requestId, values: payload }))
  assert.equal((await request(app, 'POST', '/api/fpgl/web/invoices', { ...school1, 'Content-Type': 'application/json' }, body({ requestId: 'r0', values }))).status, 403)
  assert.equal((await post(school1, 'invalid', { ...values, pay_amount: 0 })).status, 400)
  const created = await post(school1, 'new-registration')
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.deepEqual([created.body.pay_amount, created.body.total_amount, created.body.payee_account], [80, 100, '001234567890'])
  assert.equal((await post(school1, 'new-registration')).body.id, created.body.id)
  assert.equal((await post(school1, 'new-registration', { ...values, pay_amount: 81 })).status, 409)
  assert.equal((await post({ ...hr, 'X-School-Uid': 's1' }, 'by-registrar')).status, 201)
  const own = await request(app, 'GET', '/api/fpgl/web/invoices', school1)
  assert.deepEqual([own.status, own.body.total], [200, 2])
  const foreign = await request(app, 'GET', '/api/fpgl/web/invoices', { ...other, 'X-School-Uid': 's2' })
  assert.deepEqual([foreign.status, foreign.body.total], [200, 0])
  assert.equal((await request(app, 'GET', `/api/fpgl/web/invoices/${created.body.id}`, { ...other, 'X-School-Uid': 's2' })).status, 404)
})

test('the desktop and mini-program endpoints keep their own authentication and are served by the platform', async t => {
  const { app } = await setup(t)
  assert.equal((await request(app, 'GET', '/api/fpgl/health')).status, 200)
  assert.equal((await request(app, 'GET', '/api/fpgl/desktop/invoice-captures/pull')).status, 401)
  assert.equal((await request(app, 'GET', '/api/fpgl/desktop/invoice-captures/pull', { Authorization: 'Bearer wrong' })).status, 401)
  const pulled = await request(app, 'GET', '/api/fpgl/desktop/invoice-captures/pull', { Authorization: 'Bearer ' + desktopToken })
  assert.deepEqual([pulled.status, Array.isArray(pulled.body.items)], [200, true])
  const mini = await request(app, 'POST', '/api/fpgl/mp/session', { 'Content-Type': 'application/json' }, body({ username: 'nobody', password: 'wrong' }))
  assert.ok(mini.status >= 400 && mini.status < 500 && mini.status !== 404, String(mini.status))
})

test('with licence enforcement the invoice module must be licensed for the school', async t => {
  const { app, login } = await setup(t, { enforcement: true })
  const denied = await request(app, 'GET', '/api/fpgl/web/context', { ...(await login('fin1')), 'X-School-Uid': 's1' })
  assert.deepEqual([denied.status, denied.body.error], [403, 'module_inactive'])
})

test('D-38: the browser registers, processes, finalizes and attaches files through the module rules', async t => {
  const { app, login } = await setup(t)
  const [fin, hr] = await Promise.all(['fin1', 'hr1'].map(login))
  const finance = { ...fin, 'X-School-Uid': 's1' }
  const registrar = { ...hr, 'X-School-Uid': 's1' }
  await request(app, 'GET', '/api/fpgl/web/context', finance)
  const created = await request(app, 'POST', '/api/fpgl/web/invoices', { ...registrar, ...json }, body({ requestId: 'd38-new', values }))
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const id = created.body.id as string
  const workflow = (headers: Record<string, string>, payload: Record<string, unknown>) =>
    request(app, 'POST', `/api/fpgl/web/invoices/${id}/workflow`, { ...headers, ...json }, body(payload))
  const view = async () => (await request(app, 'GET', `/api/fpgl/web/invoices/${id}`, finance)).body
  // The registrar may correct its own registration while it is still only registered.
  const corrected = await workflow(registrar, { requestId: 'd38-reg', baseVersion: (await view()).version, operation: 'registration-save', values: { summary: '更正后的虚构摘要' } })
  assert.equal(corrected.status, 200, JSON.stringify(corrected.body))
  assert.equal((await workflow(registrar, { requestId: 'd38-fin-by-hr', baseVersion: (await view()).version, operation: 'finance-save', values: { notes: 'x' } })).status, 403)
  const processed = await workflow(finance, { requestId: 'd38-fin', baseVersion: (await view()).version, operation: 'finance-save', values: { account_subject: '办公费', summary: '财务摘要', pay_amount: 80, notes: '虚构财务备注' } })
  assert.equal(processed.status, 200, JSON.stringify(processed.body))
  assert.equal((await view()).stage, 'finance_processing')
  assert.equal((await workflow(registrar, { requestId: 'd38-reg-late', baseVersion: (await view()).version, operation: 'registration-save', values: { summary: '迟到的更正' } })).status, 409)

  const boundary = 'fixture-boundary'
  const pdf = Buffer.from('%PDF-1.4 fictional invoice attachment')
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="baseVersion"\r\n\r\n${(await view()).version}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="requestId"\r\n\r\nd38-file\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="invoice.pdf"\r\nContent-Type: application/pdf\r\n\r\n`), pdf,
    Buffer.from(`\r\n--${boundary}--\r\n`)])
  const uploaded = await request(app, 'POST', `/api/fpgl/web/invoices/${id}/attachments`, { ...finance, Origin: origin, 'Content-Type': 'multipart/form-data; boundary=' + boundary }, multipart)
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body))
  const files = await request(app, 'GET', `/api/fpgl/web/invoices/${id}/attachments`, finance)
  assert.deepEqual(files.body.map((file: { file_name: string }) => file.file_name), ['invoice.pdf'])

  const finalized = await workflow(finance, { requestId: 'd38-final', baseVersion: (await view()).version, operation: 'finance-finalize', values: { summary: '终审摘要' } })
  assert.equal(finalized.status, 200, JSON.stringify(finalized.body))
  assert.equal((await view()).stage, 'finalized')
  assert.equal((await workflow(finance, { requestId: 'd38-after', baseVersion: (await view()).version, operation: 'finance-save', values: { notes: '终审后' } })).status, 409)
  const history = await request(app, 'GET', `/api/fpgl/web/invoices/${id}/history`, finance)
  assert.ok(history.body.some((entry: { operation: string }) => entry.operation === 'finance-finalize'))
})

test('migration 029 preserves legacy numeric travel user IDs as invoice actor numbers and keeps them stable across VACUUM', async t => {
  const db = openPlatformDatabase(':memory:', 29)
  const invoiceDb = new Database(':memory:')
  const attachments = mkdtempSync(join(tmpdir(), 'invoice-actor-'))
  t.after(() => { db.close(); invoiceDb.close(); rmSync(attachments, { recursive: true, force: true }) })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校1', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [
    { source: { system: 'travel', table: 'users', id: '42' }, loginName: 'hr42', displayName: 'hr42', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_hr' }] },
  ] })
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, invoices: { db: invoiceDb as never, ...secrets, attachmentDir: attachments } })
  const session = await startSession(db, 'hr42', password, current, 3650 * day)
  assert.ok(session)
  const headers = { Cookie: '__Host-platform_session=' + session.token, 'X-School-Uid': 's1' }
  const ctx1 = await request(app, 'GET', '/api/fpgl/web/context', headers)
  assert.equal(ctx1.status, 200)
  assert.equal(db.prepare<[], number>('SELECT actor_no FROM auth_invoice_actors').pluck().get(), 42)
  db.exec('VACUUM')
  const ctx2 = await request(app, 'GET', '/api/fpgl/web/context', headers)
  assert.equal(ctx2.status, 200)
  assert.equal(db.prepare<[], number>('SELECT actor_no FROM auth_invoice_actors').pluck().get(), 42)
})

test('dual-DB school rename+recode syncs fpgl_units, web-first + desktop-second aligns tenant IDs, and finance_code is strictly validated', async t => {
  const db = openPlatformDatabase(':memory:', 30)
  const invoiceDb = new Database(':memory:')
  const attachments = mkdtempSync(join(tmpdir(), 'invoice-sync-'))
  t.after(() => { db.close(); invoiceDb.close(); rmSync(attachments, { recursive: true, force: true }) })
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'school_id_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校1', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }, { scheme: 'school_id_code', value: 'SCH-001' }] })
  registerSchool(db, { uid: 's2', name: '虚构学校2', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }, { scheme: 'school_id_code', value: 'SCH-002' }] })
  registerSchool(db, { uid: 's3', name: '无财政码民办校', sources: [school('3')], identifiers: [{ scheme: 'school_id_code', value: 'SCH-003' }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      { source: { system: 'travel', table: 'users', id: 'vendor' }, loginName: 'vendor', displayName: 'vendor', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'platform', role: 'platform_admin' }] },
      { source: { system: 'travel', table: 'users', id: 'fin1' }, loginName: 'fin1', displayName: 'fin1', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_finance' }] },
      { source: { system: 'travel', table: 'users', id: 'fin2' }, loginName: 'fin2', displayName: 'fin2', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('2'), role: 'school_finance' }] },
      { source: { system: 'travel', table: 'users', id: 'fin3' }, loginName: 'fin3', displayName: 'fin3', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: school('3'), role: 'school_finance' }] },
    ],
  })
  const current = Date.parse('2026-11-19T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, invoices: { db: invoiceDb as never, ...secrets, attachmentDir: attachments } })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  const [vendor, fin1, fin2, fin3] = await Promise.all(['vendor', 'fin1', 'fin2', 'fin3'].map(login))

  // 1. preferredSchoolScheme='school_id_code' still uses 6-digit finance_code, and refuses missing finance_code cleanly
  const ctx3 = await request(app, 'GET', '/api/fpgl/web/context', { ...fin3, 'X-School-Uid': 's3' })
  assert.deepEqual([ctx3.status, ctx3.body.error], [400, 'finance_code_required'])
  assert.equal(invoiceDb.prepare<[], number>("SELECT count(*) FROM fpgl_units WHERE name = '无财政码民办校'").pluck().get(), 0)

  const ctx1 = await request(app, 'GET', '/api/fpgl/web/context', { ...fin1, 'X-School-Uid': 's1' })
  assert.deepEqual([ctx1.status, ctx1.body.schoolCode], [200, '100001'])
  const s1UnitBefore = invoiceDb.prepare<[], { id: string; code: string; name: string }>("SELECT id, code, name FROM fpgl_units WHERE code = '100001'").get()
  assert.ok(s1UnitBefore)

  // 2. Dual-DB sync: renaming school + changing finance_code in one PUT updates fpgl_units in invoiceDb
  const renamed = await request(app, 'PUT', '/api/platform/accounts/schools/s1', { ...vendor, ...json }, body({ name: '虚构实验一校', codes: { finance_code: '100099' } }))
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
  const s1UnitAfter = invoiceDb.prepare<[string], { id: string; code: string; name: string }>('SELECT id, code, name FROM fpgl_units WHERE id = ?').get(s1UnitBefore.id)
  assert.deepEqual(s1UnitAfter, { id: s1UnitBefore.id, code: '100099', name: '虚构实验一校' })
  const ctx1After = await request(app, 'GET', '/api/fpgl/web/context', { ...fin1, 'X-School-Uid': 's1' })
  assert.deepEqual([ctx1After.status, ctx1After.body.schoolCode], [200, '100099'])
  assert.equal(invoiceDb.prepare<[], number>("SELECT count(*) FROM fpgl_units WHERE code = '100099'").pluck().get(), 1)

  // 3. Web-first then desktop-second with custom x-tenant-id aligns to the single active unit and keeps web working
  const ctx2 = await request(app, 'GET', '/api/fpgl/web/context', { ...fin2, 'X-School-Uid': 's2' })
  assert.deepEqual([ctx2.status, ctx2.body.schoolCode], [200, '100002'])
  const desktopPush = await request(app, 'POST', '/api/fpgl/desktop/payee-directory', {
    Authorization: 'Bearer ' + desktopToken,
    'Content-Type': 'application/json',
    'x-tenant-id': 'desktop-custom-s2',
    'x-tenant-code': '100002',
    'x-tenant-name': '虚构学校2',
  }, body({ protocol: 2, items: [{ source_uid: 'sync-1', payee_name: values.payee_name, payee_bank: values.payee_bank, payee_account: values.payee_account }] }))
  assert.equal(desktopPush.status, 200, JSON.stringify(desktopPush.body))
  assert.equal(invoiceDb.prepare<[], number>("SELECT count(*) FROM fpgl_units WHERE code = '100002' AND status = 'active'").pluck().get(), 1, 'no duplicate active unit created')
  const ctx2Again = await request(app, 'GET', '/api/fpgl/web/context', { ...fin2, 'X-School-Uid': 's2' })
  assert.equal(ctx2Again.status, 200, 'subsequent web request must not 403 due to duplicate active unit')
})

test('P2-4: invoice /mp/session is rate-limited and /desktop enforces invoice module licence for linked schools', async t => {
  const { app } = await setup(t, { enforcement: true })
  const deniedDesktop = await request(app, 'POST', '/api/fpgl/desktop/payee-directory', {
    Authorization: 'Bearer ' + desktopToken,
    'Content-Type': 'application/json',
    'x-tenant-code': '100001',
    'x-tenant-name': '虚构学校1',
  }, body({ protocol: 2, items: [] }))
  assert.deepEqual([deniedDesktop.status, deniedDesktop.body.error], [403, 'module_inactive'])

  const wrongToken = await request(app, 'POST', '/api/fpgl/desktop/payee-directory', {
    Authorization: 'Bearer wrong-token-0000000000000000',
    'Content-Type': 'application/json',
    'x-tenant-code': '100001',
  }, body({ protocol: 2, items: [] }))
  assert.equal(wrongToken.status, 401)

  let rateLimited = 0
  for (let i = 0; i < 12; i += 1) {
    const res = await request(app, 'POST', '/api/fpgl/mp/session', { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' }, body({ account: 'acct-rl', password: 'wrong' }))
    if (res.status === 429) { rateLimited = res.status; break }
  }
  assert.equal(rateLimited, 429)
})

test('desktop-synced invoices are locked read-only on web while keeping read and desktop endpoints working', async t => {
  const { app, invoiceDb, login } = await setup(t)
  const [fin, hr] = await Promise.all(['fin1', 'hr1'].map(login))
  const finance = { ...fin, 'X-School-Uid': 's1' }
  const registrar = { ...hr, 'X-School-Uid': 's1' }
  await request(app, 'GET', '/api/fpgl/web/context', finance)
  const unitId = invoiceDb.prepare<[], string>("SELECT id FROM fpgl_units WHERE code = '100001'").pluck().get() as string

  const created = await request(app, 'POST', '/api/fpgl/web/invoices', { ...registrar, ...json }, body({ requestId: 'lock-new', values }))
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const id = created.body.id as string
  const before = (await request(app, 'GET', `/api/fpgl/web/invoices/${id}`, finance)).body

  // Desktop acknowledges and imports the invoice.
  const ack = await request(app, 'POST', `/api/fpgl/desktop/invoice-captures/${id}/ack`, {
    Authorization: 'Bearer ' + desktopToken,
    'Content-Type': 'application/json',
    'x-tenant-id': unitId,
    'x-tenant-code': '100001',
  }, body({ status: 'imported', version: before.version, desktop_invoice_id: 'desk-inv-9001', request_id: 'ack-lock-1' }))
  assert.equal(ack.status, 200, JSON.stringify(ack.body))

  const after = (await request(app, 'GET', `/api/fpgl/web/invoices/${id}`, finance)).body
  assert.equal(after.registration.status, 'imported')
  assert.equal(after.registration.desktop_invoice_id, 'desk-inv-9001')

  // Web edits (registrar save, finance save, finance finalize, attachment upload, excel-apply) are all blocked with 409.
  const regAttempt = await request(app, 'POST', `/api/fpgl/web/invoices/${id}/workflow`, { ...registrar, ...json },
    body({ requestId: 'lock-reg', baseVersion: after.version, operation: 'registration-save', values: { summary: '导入后尝试更正' } }))
  assert.deepEqual([regAttempt.status, regAttempt.body.code], [409, 'desktop_synced_locked'])

  const finAttempt = await request(app, 'POST', `/api/fpgl/web/invoices/${id}/workflow`, { ...finance, ...json },
    body({ requestId: 'lock-fin', baseVersion: after.version, operation: 'finance-save', values: { summary: '导入后尝试财务改' } }))
  assert.deepEqual([finAttempt.status, finAttempt.body.code], [409, 'desktop_synced_locked'])

  const finalAttempt = await request(app, 'POST', `/api/fpgl/web/invoices/${id}/workflow`, { ...finance, ...json },
    body({ requestId: 'lock-final', baseVersion: after.version, operation: 'finance-finalize', values: { summary: '导入后尝试终审' } }))
  assert.deepEqual([finalAttempt.status, finalAttempt.body.code], [409, 'desktop_synced_locked'])

  const boundary = 'lock-boundary'
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="baseVersion"\r\n\r\n${after.version}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="requestId"\r\n\r\nlock-file\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="after.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.4\r\n--${boundary}--\r\n`),
  ])
  const attAttempt = await request(app, 'POST', `/api/fpgl/web/invoices/${id}/attachments`, { ...finance, Origin: origin, 'Content-Type': 'multipart/form-data; boundary=' + boundary }, multipart)
  assert.deepEqual([attAttempt.status, attAttempt.body.code], [409, 'desktop_synced_locked'])

  const excelAttempt = await request(app, 'POST', '/api/fpgl/web/invoices/excel-apply', { ...finance, ...json },
    body({ schoolCode: '100001', rows: [{ id, requestId: 'lock-xlsx', baseVersion: after.version, values: { summary: '批量尝试' } }] }))
  assert.deepEqual([excelAttempt.status, excelAttempt.body.code], [409, 'desktop_synced_locked'])

  // Read endpoints on web still work.
  assert.equal((await request(app, 'GET', `/api/fpgl/web/invoices/${id}`, finance)).status, 200)
  assert.equal((await request(app, 'GET', `/api/fpgl/web/invoices/${id}/history`, finance)).status, 200)
  assert.equal((await request(app, 'GET', `/api/fpgl/web/invoices/${id}/attachments`, finance)).status, 200)
})
