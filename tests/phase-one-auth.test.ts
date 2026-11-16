import assert from 'node:assert/strict'
import { createHash, pbkdf2Sync } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import bcrypt from 'bcryptjs'
import Database from 'better-sqlite3'
import { openPlatformDatabase } from '../src/server/database.js'
import { initializeRegion, readRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { buildAccountImportPreview, importAccounts, type LegacyAccountInput } from '../src/server/auth/account-preview.js'
import { replaceAccountCredential, setAccountDisabled } from '../src/server/auth/accounts.js'
import { canUseSessionGrant, readSession, revokeSession, startSession } from '../src/server/auth/sessions.js'

const region = { uid: 'test-region', name: '虚构地区', administrativeCode: '000001', preferredSchoolScheme: 'finance_code' as const }
const schoolSource = (id: string) => ({ system: 'fixture-travel', table: 'schools', id })
const oldPassword = 'fixture-original-password'
const matchSchoolA = { scope: 'school', schoolUid: 'school-a', role: 'approver' } as const
const now = 1000
const ttlMs = 500

function legacyHash(password = oldPassword) {
  const salt = '0123456789abcdef0123456789abcdef'
  return salt + ':' + pbkdf2Sync(password, salt, 120000, 32, 'sha256').toString('hex')
}

function account(overrides: Partial<LegacyAccountInput> = {}): LegacyAccountInput {
  return {
    source: { system: 'fixture-travel', table: 'users', id: '001' }, loginName: 'fixture-user',
    displayName: '虚构账号', passwordHash: legacyHash(), disabled: false, mustChangePassword: false,
    grants: [{ scope: 'school', role: 'approver', schoolSource: schoolSource('001') }], ...overrides,
  }
}

function pack(rows: LegacyAccountInput[]) {
  return { regionUid: region.uid, rows }
}

function setup(t: TestContext, profile = region) {
  const db = openPlatformDatabase(':memory:', 2)
  t.after(() => db.close())
  initializeRegion(db, profile)
  for (const [id, uid] of [['001', 'school-a'], ['002', 'school-b']]) {
    registerSchool(db, { uid, name: '虚构学校 ' + id, identifiers: [], sources: [schoolSource(id)] })
  }
  return db
}

test('both legacy credentials verify the original password and preserve account IDs across imports', async t => {
  const db = setup(t)
  const rows = [account(), account({
    loginName: 'bureau-operator', source: { system: 'fixture-bureau', table: 'users', id: '002' },
    passwordHash: bcrypt.hashSync(oldPassword, 10), grants: [{ scope: 'region', role: 'bureau_operator' }],
  })]
  assert.deepEqual(importAccounts(db, pack(rows)), { inserted: 2, alreadyPresent: 0 })
  const initial = buildAccountImportPreview(db, pack(rows)).records.map(row => row.accountUid)
  assert.ok(initial.every(Boolean))
  assert.deepEqual(importAccounts(db, pack(rows)), { inserted: 0, alreadyPresent: 2 })
  assert.deepEqual(buildAccountImportPreview(db, pack(rows)).records.map(row => row.accountUid), initial)
  assert.notEqual(initial[0], initial[1])
  for (const row of rows) {
    assert.ok(await startSession(db, row.loginName, oldPassword, now, ttlMs))
    assert.equal(await startSession(db, row.loginName, 'fictional-wrong-password', now, ttlMs), null)
  }
})

test('account preview reports ambiguous inputs without storing or returning credentials', t => {
  const db = setup(t)
  const base = account()
  const rows = [base, base, account({ source: { ...base.source, id: '002' } }), account({
    source: { ...base.source, id: '003' }, loginName: 'unresolved', passwordHash: 'unrecognized-fixture',
    grants: [{ scope: 'school', role: 'approver', schoolSource: schoolSource('009') }, { scope: 'region', role: null }],
  })]
  const countWrites = () => db.prepare('SELECT total_changes()').pluck().get()
  const changes = countWrites()
  const preview = buildAccountImportPreview(db, pack(rows))
  assert.equal(preview.duplicateRows, 1)
  assert.deepEqual(preview.records[0].rowNumbers, [1, 2])
  assert.deepEqual(preview.records.slice(0, 2).map(row => row.issues[0].code), ['login-name-conflict', 'login-name-conflict'])
  assert.deepEqual(preview.records[2].issues.map(issue => issue.code), ['unsupported-password-format', 'unknown-school', 'unknown-role'])
  assert.ok(!JSON.stringify(preview).includes(base.passwordHash))
  assert.ok(!JSON.stringify(preview).includes('unrecognized-fixture'))
  assert.throws(() => importAccounts(db, pack(rows)), /review/i)
  assert.throws(() => buildAccountImportPreview(db, { ...pack(rows), regionUid: 'other-test-region' }), /region/i)
  assert.equal(countWrites(), changes)
})

test('preview deduplicates reordered grants and strips incidental source fields', t => {
  const db = setup(t)
  const base = account({ grants: [
    { scope: 'region', role: 'bureau_operator' },
    { scope: 'school', role: 'approver', schoolSource: schoolSource('001') },
  ] })
  const sourceWithExtra = { ...base.source, ignored: base.passwordHash }
  const preview = buildAccountImportPreview(db, pack([base, {
    ...base, source: sourceWithExtra, grants: [...base.grants].reverse(),
  }]))
  assert.equal(preview.duplicateRows, 1)
  assert.deepEqual(preview.records[0].issues, [])
  assert.ok(!JSON.stringify(preview).includes(base.passwordHash))
  const contradictory = { scope: 'region', role: 'bureau_admin', schoolSource: schoolSource('001') } as const
  const review = buildAccountImportPreview(db, pack([account({ grants: [contradictory] })]))
  assert.equal(review.records[0].issues[0].code, 'invalid-grant-scope')
})

test('repeated source changes and existing names never overwrite a reviewed account', t => {
  const db = setup(t)
  const base = account()
  importAccounts(db, pack([base]))
  const variant = { ...base, displayName: '另一条虚构记录' }
  const found = buildAccountImportPreview(db, pack([base, variant]))
  assert.ok(found.records.every(row => row.issues.some(issue => issue.code === 'source-conflict')))
  assert.ok(found.records[1].issues.some(issue => issue.code === 'existing-account-differs'))
  assert.throws(() => importAccounts(db, pack([variant])), /review/i)
  const nameCollision = { ...base, source: { ...base.source, id: '002' } }
  assert.equal(buildAccountImportPreview(db, pack([nameCollision])).records[0].issues[0].code, 'login-name-conflict')
  assert.equal(db.prepare('SELECT count(*) FROM auth_accounts').pluck().get(), 1)
})

test('school grants are bounded by school, role and dates and never inferred from platform admin', async t => {
  const db = setup(t)
  const row = account({ grants: [
    { scope: 'platform', role: 'platform_admin' },
    { scope: 'school', role: 'approver', schoolSource: schoolSource('001'), validFrom: now, validUntil: now + 25 },
    { scope: 'school', role: 'school_finance', schoolSource: schoolSource('001') },
  ] })
  importAccounts(db, pack([row]))
  const session = await startSession(db, row.loginName, oldPassword, now, ttlMs)
  assert.ok(session)
  assert.equal(canUseSessionGrant(db, session.token, matchSchoolA, now), true)
  assert.equal(canUseSessionGrant(db, session.token, { ...matchSchoolA, role: 'school_finance' }, now), true)
  assert.equal(canUseSessionGrant(db, session.token, { ...matchSchoolA, schoolUid: 'school-b' }, now), false)
  assert.equal(canUseSessionGrant(db, session.token, { ...matchSchoolA, role: 'school_admin' }, now), false)
  assert.equal(canUseSessionGrant(db, session.token, matchSchoolA, now + 25), false)
  db.prepare("UPDATE org_schools SET status = 'inactive' WHERE school_uid = ?").run('school-a')
  assert.equal(canUseSessionGrant(db, session.token, { ...matchSchoolA, role: 'school_finance' }, now), false)
})

test('session tokens are stored as digests and expire or revoke immediately', async t => {
  const db = setup(t)
  importAccounts(db, pack([account()]))
  const session = await startSession(db, 'fixture-user', oldPassword, now, ttlMs)
  assert.ok(session)
  assert.notEqual(db.prepare('SELECT token_hash FROM auth_sessions').pluck().get(), session.token)
  assert.equal(db.prepare('SELECT token_hash FROM auth_sessions').pluck().get(),
    createHash('sha256').update(session.token).digest('hex'))
  assert.equal(readSession(db, session.token, now - 1), null)
  assert.equal(readSession(db, session.token, now + ttlMs), null)
  assert.ok(readSession(db, session.token, now + ttlMs - 1))
  assert.equal(revokeSession(db, session.token, now + 10), true)
  assert.equal(revokeSession(db, session.token, now + 11), false)
  assert.equal(readSession(db, session.token, now + 11), null)
})

test('a session cannot cross regional databases with identical legacy IDs and usernames', async t => {
  const first = setup(t)
  const secondRegion = { ...region, uid: 'other-test-region' }
  const second = setup(t, secondRegion)
  const input = pack([account()])
  importAccounts(first, input)
  assert.throws(() => importAccounts(second, input), /region/i)
  importAccounts(second, { ...input, regionUid: secondRegion.uid })

  const firstSession = await startSession(first, 'fixture-user', oldPassword, now, ttlMs)
  const secondSession = await startSession(second, 'fixture-user', oldPassword, now, ttlMs)
  assert.ok(firstSession && secondSession)
  assert.ok(readSession(first, firstSession.token, now))
  assert.ok(readSession(second, secondSession.token, now))
  assert.notEqual(readSession(first, firstSession.token, now)?.accountUid,
    readSession(second, secondSession.token, now)?.accountUid)

  assert.equal(readSession(second, firstSession.token, now), null)
  assert.equal(readSession(first, secondSession.token, now), null)
  assert.equal(canUseSessionGrant(second, firstSession.token, matchSchoolA, now), false)
})

test('password-change sessions cannot use grants and older sessions cannot revive', async t => {
  const db = setup(t)
  const input = pack([account({ mustChangePassword: true })])
  importAccounts(db, input)
  const uid = buildAccountImportPreview(db, input).records[0].accountUid
  assert.ok(uid)
  const first = await startSession(db, 'fixture-user', oldPassword, now, ttlMs)
  assert.ok(first)
  assert.equal(readSession(db, first.token, now)?.state, 'password-change-required')
  assert.deepEqual(readSession(db, first.token, now)?.grants, [])
  assert.equal(canUseSessionGrant(db, first.token, matchSchoolA, now), false)
  const concurrent = startSession(db, 'fixture-user', oldPassword, now, ttlMs)
  replaceAccountCredential(db, uid, legacyHash('fixture-replacement'))
  assert.equal(await concurrent, null)
  assert.equal(readSession(db, first.token, now), null)
  assert.equal(await startSession(db, 'fixture-user', oldPassword, now, ttlMs), null)
  const second = await startSession(db, 'fixture-user', 'fixture-replacement', now, ttlMs)
  assert.ok(second)
  assert.equal(canUseSessionGrant(db, second.token, matchSchoolA, now), true)
  setAccountDisabled(db, uid, true)
  assert.equal(await startSession(db, 'fixture-user', 'fixture-replacement', now, ttlMs), null)
  setAccountDisabled(db, uid, false)
  assert.equal(readSession(db, second.token, now), null)
})

test('a pre-002 backup restores the original school mapping and survives a separate upgrade', async () => {
  const root = mkdtempSync(join(tmpdir(), 'platform-002-restore-'))
  const originalPath = join(root, 'fixture.db')
  const backupPath = join(root, 'backup.db')
  try {
    const original = openPlatformDatabase(originalPath)
    try {
      initializeRegion(original, region)
      registerSchool(original, { uid: 'school-a', name: '虚构学校', identifiers: [], sources: [schoolSource('001')] })
      await original.backup(backupPath)
    } finally { original.close() }
    const upgraded = openPlatformDatabase(originalPath, 2)
    try {
      assert.deepEqual(readRegion(upgraded), region)
      assert.deepEqual(importAccounts(upgraded, pack([account()])), { inserted: 1, alreadyPresent: 0 })
    } finally { upgraded.close() }
    const reopened = openPlatformDatabase(originalPath)
    try {
      assert.equal(reopened.prepare('SELECT max(version) FROM migration_schema_migrations').pluck().get(), 2)
      assert.equal(reopened.prepare('SELECT count(*) FROM auth_accounts').pluck().get(), 1)
    } finally { reopened.close() }
    const restored = new Database(backupPath, { readonly: true, fileMustExist: true })
    try {
      assert.equal(restored.pragma('quick_check', { simple: true }), 'ok')
      assert.equal(restored.prepare('SELECT max(version) FROM migration_schema_migrations').pluck().get(), 1)
      assert.equal(restored.prepare("SELECT target_uid FROM migration_school_id_map WHERE source_id='001'").pluck().get(), 'school-a')
      assert.equal(restored.prepare("SELECT name FROM sqlite_schema WHERE name='auth_accounts'").get(), undefined)
    } finally { restored.close() }
  } finally {
    for (const name of readdirSync(root)) rmSync(join(root, name))
    rmdirSync(root)
  }
})
