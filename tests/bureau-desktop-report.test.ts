import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { openPlatformDatabase, type PlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const base = '/api/school-report'
const trustedOrigin = 'https://desktop-report-fixture.invalid'
const regionUid = 'fictional-desktop-region'
const firstKey = 'fictional-key-for-school-alpha'
const keyDigest = (key: string) => createHash('sha256').update(key).digest('hex')
const bindings = [
  { schoolUid: 'alpha', schoolCode: '000001', keyDigest: keyDigest(firstKey), reportMode: 'api' },
  { schoolUid: 'beta', schoolCode: '000002', keyDigest: keyDigest('fictional-key-for-school-beta'), reportMode: 'form' },
] as const
const json = { 'Content-Type': 'application/json' }
const headers = { ...json, 'X-API-Key': firstKey }
const initial = Date.UTC(2026, 10, 15, 8)
const payload = {
  school_code: '000001', school_name: '虚构客户端校名', month: '2026-10', submitted_at: '2026-11-01T00:00:00Z',
  expense_detail: { current: { rows: [{ key: 'sample', amount: '007.50', student: 0 }] } },
  income_expense: {}, meal_fee: {}, balance_sheet: [],
}

function seed(db: PlatformDatabase) {
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(db, { uid: 'alpha', name: '虚构已登记校名', identifiers: [{ scheme: 'bureau_code', value: '000001' }], sources: [] })
  registerSchool(db, { uid: 'beta', name: '虚构单独填报学校', identifiers: [{ scheme: 'bureau_code', value: '000002' }], sources: [] })
}

function historic(db: PlatformDatabase, source: 'api' | 'form') {
  const archived = { ...payload, sourceId: 'historical-fixture', school_name: '虚构已登记校名',
    period_status: 'open', report_source: source, received_at: '2026-11-02 16:00:00.000 +08:00' }
  importBureauReports(db, { regionUid, rows: [archived] }, 'archived-batch')
  return '2026-11-02T08:00:00.000Z'
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 4)
  t.after(() => db.close())
  seed(db)
  let time = initial
  const options = { db, trustedOrigin, sessionTtlMs: 60000, now: () => time }
  const app = createPlatformApp({ ...options, bureauDesktopReportBindings: bindings })
  return { db, app, options, advance: (ms: number) => { time += ms } }
}

function versionCount(db: PlatformDatabase) {
  return db.prepare('SELECT count(*) FROM bureau_desktop_report_versions').pluck().get()
}

test('desktop receiver requires explicit enablement and migration 004', async t => {
  const db = openPlatformDatabase(':memory:', 3)
  t.after(() => db.close())
  const options = { db, trustedOrigin, sessionTtlMs: 60000 }
  assert.throws(() => createPlatformApp({ ...options, bureauDesktopReportBindings: bindings }), /004/)
  const disabled = createPlatformApp(options)
  assert.equal((await request(disabled, 'POST', base, headers, JSON.stringify(payload))).status, 404)
  const local = setup(t)
  assert.throws(() => createPlatformApp({ ...local.options, bureauDesktopReportBindings: [bindings[0], bindings[0]] }), /duplicate/i)
  assert.throws(() => createPlatformApp({
    ...local.options, bureauDesktopReportBindings: [bindings[0], { ...bindings[1], schoolUid: 'alpha' }],
  }), /conflicting report modes/i)
  assert.equal((await request(local.app, 'POST', base + '/register', headers, JSON.stringify(payload))).status, 404)
})

test('desktop receiver uses API Key bindings and rejects cross-school, inactive and malformed submissions', async t => {
  const { app, db } = setup(t)
  const send = (body: object, withHeaders: Record<string, string>) => request(app, 'POST', base, withHeaders, JSON.stringify(body))
  assert.equal((await send(payload, json)).status, 401)
  assert.equal((await send(payload, { ...json, 'X-API-Key': 'fictional-invalid' })).status, 401)
  const crossSchool = await send({ ...payload, school_code: '000002' }, headers)
  assert.equal(crossSchool.status, 403)
  assert.match(crossSchool.body.error, /school_code 与 API Key 不匹配/)
  assert.equal((await send({ ...payload, month: '2026-13' }, headers)).status, 400)
  assert.equal((await send({ ...payload, income_expense: null }, headers)).status, 400)
  assert.equal((await request(app, 'POST', base, headers, '{"bad"')).status, 400)
  const nonFinite = JSON.stringify(payload).replace('"income_expense":{}', '"income_expense":{"invalid":1e400}')
  assert.equal((await request(app, 'POST', base, headers, nonFinite)).status, 400)
  assert.equal((await request(app, 'POST', base, headers, ' '.repeat(20 * 1024 * 1024 + 1))).status, 413)
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = 'alpha'").run()
  assert.equal((await send(payload, headers)).status, 401)
  db.prepare("UPDATE org_school_identifiers SET school_uid = 'beta' WHERE scheme = 'bureau_code' AND value = '000001'").run()
  assert.equal((await send(payload, headers)).status, 401)
  assert.equal(versionCount(db), 0)
})

test('repeat submissions preserve the legacy receipt and distinct desktop content is append-only', async t => {
  const { app, db, advance } = setup(t)
  const send = (body: object) => request(app, 'POST', base, headers, JSON.stringify(body))
  const receivedAt = new Date(initial).toISOString()
  const first = await send({ ...payload, ignore_this_field: 'ignored' })
  assert.equal(first.status, 200)
  assert.deepEqual(first.body, { success: true, received_at: receivedAt })
  assert.equal(first.headers.get('cache-control'), 'no-store')
  advance(60_000)
  const retry = await send({ ...payload, school_name: '虚构客户端别名', period_status: 'open',
    expense_detail: { current: { rows: [{ student: 0, amount: '007.50', key: 'sample' }] } } })
  assert.deepEqual(retry.body, first.body)
  assert.equal(versionCount(db), 1)
  const concurrent = await Promise.all([send({ ...payload, period_status: 'closed' }), send({ ...payload, period_status: 'closed' })])
  for (const revision of concurrent) {
    assert.equal(revision.status, 200)
    assert.deepEqual(revision.body, first.body)
  }
  const versions = db.prepare<[], { revision: number; payload: string; recorded_at: string; received_at: string }>(
    'SELECT revision, payload, recorded_at, received_at FROM bureau_desktop_report_versions ORDER BY revision',
  ).all()
  assert.deepEqual(versions.map(row => row.revision), [1, 2])
  assert.deepEqual(versions.map(row => row.received_at), [receivedAt, receivedAt])
  assert.equal(versions[1].recorded_at, new Date(initial + 60_000).toISOString())
  const original = JSON.parse(versions[0].payload)
  assert.equal(original.school_code, '000001')
  assert.equal(original.school_name, '虚构已登记校名')
  assert.equal(original.report_source, 'api')
  assert.equal(original.expense_detail.current.rows[0].amount, '007.50')
  assert.equal(original.ignore_this_field, undefined)
  assert.equal(original.period_status, 'open')
  assert.equal(JSON.parse(versions[1].payload).period_status, 'closed')
  assert.throws(() => db.prepare('DELETE FROM bureau_desktop_report_versions').run(), /immutable/)
  assert.throws(() => db.prepare('UPDATE bureau_desktop_report_versions SET revision = 9 WHERE revision = 1').run(), /immutable/)
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO bureau_desktop_report_versions SELECT * FROM bureau_desktop_report_versions').run(), /immutable/)
})

test('maintained overwrite rules protect form history and desktop history keeps the original receipt', async t => {
  const form = setup(t)
  historic(form.db, 'form')
  const locked = await request(form.app, 'POST', base, headers, JSON.stringify(payload))
  assert.equal(locked.status, 409)
  assert.match(locked.body.error, /不能由软件上报覆盖/)
  const webOnly = await request(form.app, 'POST', base, { ...json, 'X-API-Key': 'fictional-key-for-school-beta' },
    JSON.stringify({ ...payload, school_code: '000002' }))
  assert.equal(webOnly.status, 409)
  assert.equal(versionCount(form.db), 0)
  const archived = setup(t)
  const oldReceipt = historic(archived.db, 'api')
  const replay = await request(archived.app, 'POST', base, headers, JSON.stringify(payload))
  assert.deepEqual(replay.body, { success: true, received_at: oldReceipt })
  assert.equal(versionCount(archived.db), 0)
  const changed = await request(archived.app, 'POST', base, headers, JSON.stringify({ ...payload, period_status: 'closed' }))
  assert.deepEqual(changed.body, { success: true, received_at: oldReceipt })
  assert.equal(versionCount(archived.db), 1)
  assert.equal(archived.db.prepare("SELECT json_extract(original_payload, '$.period_status') FROM bureau_report_imports").pluck().get(), 'open')
  assert.equal(archived.db.prepare("SELECT json_extract(original_payload, '$.received_at') FROM bureau_report_imports").pluck().get(), '2026-11-02 16:00:00.000 +08:00')
})

test('a 003 WAL backup can reopen after an isolated 004 upgrade and first accepted write', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bureau-desktop-upgrade-'))
  const target = join(root, 'fixture.db')
  const backup = join(root, 'pre-004.db')
  try {
    const before = openPlatformDatabase(target, 3)
    try {
      before.pragma('wal_autocheckpoint = 0')
      seed(before)
      historic(before, 'api')
      await before.backup(backup)
    } finally { before.close() }
    const upgraded = openPlatformDatabase(target, 4)
    try {
      const app = createPlatformApp({ db: upgraded, trustedOrigin, sessionTtlMs: 60000, bureauDesktopReportBindings: bindings })
      assert.equal((await request(app, 'POST', base, headers, JSON.stringify({ ...payload, period_status: 'closed' }))).status, 200)
      assert.equal(versionCount(upgraded), 1)
      assert.equal(upgraded.pragma('quick_check', { simple: true }), 'ok')
      assert.deepEqual(upgraded.pragma('foreign_key_check'), [])
    } finally { upgraded.close() }
    const restored = new Database(backup, { readonly: true, fileMustExist: true })
    try {
      assert.equal(restored.pragma('quick_check', { simple: true }), 'ok')
      assert.equal(restored.prepare('SELECT max(version) FROM migration_schema_migrations').pluck().get(), 3)
      assert.equal(restored.prepare('SELECT count(*) FROM bureau_report_imports').pluck().get(), 1)
      assert.equal(restored.prepare("SELECT name FROM sqlite_schema WHERE name = 'bureau_desktop_report_versions'").get(), undefined)
    } finally { restored.close() }
  } finally {
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  }
})
