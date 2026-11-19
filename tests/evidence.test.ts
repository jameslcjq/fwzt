import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { request } from './support/http-fixture.js'

const origin = 'https://evidence-fixture.invalid'
const regionUid = 'evidence'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const school = (id: string) => ({ system: 'travel', table: 'schools', id })

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 24)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  for (const [id, code] of [['1', '100001'], ['2', '100002']]) registerSchool(db, { uid: 's' + id, name: '虚构学校' + id, sources: [school(id)], identifiers: [{ scheme: 'finance_code', value: code }] })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  const accounts = [['hr1', 'school_hr', '1'], ['admin1', 'school_admin', '1'], ['fin1', 'school_finance', '1'], ['hr2', 'school_hr', '2']] as const
  importAccounts(db, { regionUid, rows: accounts.map(([name, role, id]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name, passwordHash,
    disabled: false, mustChangePassword: false, grants: [{ scope: 'school' as const, schoolSource: school(id), role }] })) })
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: 'a' }, schoolSource: school('1'), identity: '11010119900101004X', name: '虚构甲' }] }, deriveRegionKeys(randomBytes(32), regionUid), 1, 'tester')
  const personUid = () => db.prepare<[], { person_uid: string }>('SELECT person_uid FROM people_persons').get()?.person_uid as string
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, hr: true })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login, personUid }
}

test('evidence must be registered and approved before it can be used by an appointment', async t => {
  const { app, login, personUid } = await setup(t)
  const [hr, admin, fin] = await Promise.all([login('hr1'), login('admin1'), login('fin1')])
  const base = '/api/schools/s1'
  const record = (extra: object = {}) => ({ kind: 'appointment', personUid: personUid(), baseRevision: 0, values: { 职务类别: '班主任', 岗位职务: '班主任', 是否兼任: '否', 依据: '聘任文件', ...extra }, status: 'confirmed', datePrecision: 'day', validFrom: '2024-01-01', validTo: null, basis: '虚构依据' })
  assert.equal((await request(app, 'POST', base + '/records', { ...hr, ...json }, body(record({ 依据编号: 'sub-1' })))).body.message, '依据编号须先在“依据编号登记”中登记并审批')
  const created = await request(app, 'POST', base + '/evidence', { ...hr, ...json }, body({ docNumber: 'sub-1', title: '虚构聘任文件' }))
  assert.deepEqual([created.status, created.body.status], [201, 'pending'])
  assert.equal((await request(app, 'POST', base + '/evidence', { ...hr, ...json }, body({ docNumber: 'sub-1' }))).body.message, '这个依据编号已存在')
  assert.equal((await request(app, 'POST', base + '/records', { ...hr, ...json }, body(record({ 依据编号: 'sub-1' })))).body.message, '依据编号须先在“依据编号登记”中登记并审批')
  assert.equal((await request(app, 'POST', base + '/evidence', { ...fin, ...json }, body({ docNumber: 'sub-2' }))).status, 403)
  assert.equal((await request(app, 'PUT', base + '/evidence/sub-1/status', { ...admin, ...json }, body({ status: 'approved' }))).body.status, 'approved')
  const saved = await request(app, 'POST', base + '/records', { ...hr, ...json }, body(record({ 依据编号: 'sub-1' })))
  assert.equal(saved.status, 200)
  assert.equal(saved.body.values.依据编号, 'sub-1')
  assert.equal((await request(app, 'PUT', base + '/evidence/sub-1/status', { ...hr, ...json }, body({ status: 'voided' }))).body.status, 'voided')
  assert.equal((await request(app, 'POST', base + '/records', { ...hr, ...json }, body(record({ 依据编号: 'sub-1' })))).body.message, '依据编号须先在“依据编号登记”中登记并审批')
  assert.equal((await request(app, 'GET', base + '/evidence', fin)).body.length, 1)

  // P1-11: evidence rejects suspected 18-digit ID numbers
  assert.equal((await request(app, 'POST', base + '/evidence', { ...hr, ...json }, body({ docNumber: 'sub-id', title: '11010119900101004X通知' }))).status, 400)
})
