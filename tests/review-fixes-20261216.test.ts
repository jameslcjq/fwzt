import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import ExcelJS from 'exceljs'
import express from 'express'
import sharp from 'sharp'
import { createLookups } from '../src/server/admin/lookups.js'
import { createMaskRenderer } from '../src/server/archive-images/mask-renderer.js'
import type { ArchiveObjectStore } from '../src/server/archive-images/r2-client.js'
import { createArchiveImageService } from '../src/server/archive-images/service.js'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { createClientV1Router } from '../src/server/http/client-v1-routes.js'
import { rotateRegionKeys } from '../src/server/people/key-rotation.js'
import { createPayrollAdjustments } from '../src/server/people/payroll-adjustments.js'
import { createPayrollLedger } from '../src/server/people/payroll-ledger.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createProfileRecords } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createHrSelfService } from '../src/server/people/self-service.js'
import { initializeRegion } from '../src/server/regions.js'
import { parseOfdBuffer } from '../src/server/reimbursement/parser/ofd-parser.js'
import { createReimbursementService } from '../src/server/reimbursement/service.js'
import { registerSchool } from '../src/server/schools.js'
import { visibleSchoolPages } from '../src/web/school-pages.js'
import { request } from './support/http-fixture.js'

const origin = 'https://review-fixes-20261216.invalid'
const regionUid = 'rf-fixture'
const day = 86_400_000
const now2026 = Date.parse('2026-12-16T08:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

// Synthetic GB 11643-1999 test ID numbers
const idRegMistyped = '110101198501010017'
const idRegCorrected = '110101199002020020'
const idUnreg = '11010119880303003X'
const idDeparted = '110101199504040048'

function createMemoryR2Store(): ArchiveObjectStore {
  const objects = new Map<string, Buffer>()
  return {
    async headObject(key) {
      const buf = objects.get(key)
      return buf ? { exists: true, contentLength: buf.length } : { exists: false }
    },
    presignPut({ objectKey, contentLength, ttlSeconds, nowMs }) {
      return {
        url: `https://r2-mock.invalid/${encodeURIComponent(objectKey)}`,
        method: 'PUT' as const,
        headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(contentLength) },
        expiresAt: nowMs + ttlSeconds * 1000,
      }
    },
    signViewUrl({ objectKey, ttlSeconds, nowMs }) {
      return {
        url: `https://archive-img.yunbg.vip/archive-img?k=${encodeURIComponent(objectKey)}`,
        expiresAt: nowMs + ttlSeconds * 1000,
      }
    },
    async getObject(key) {
      const buf = objects.get(key)
      if (!buf) throw new Error('missing mock object: ' + key)
      return buf
    },
    async deleteObject(key) {
      objects.delete(key)
    },
    // Helper for seeding test JPEGs
    putMock(key: string, buf: Buffer) {
      objects.set(key, buf)
    },
  } as ArchiveObjectStore & { putMock(key: string, buf: Buffer): void }
}

test('Batch 1: /auth/license-session blocks cross-school suffix spoofing, enforces admin revocation, supports unactivated web schools, and includes supportsIdentityBinding', async t => {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's-short', name: '中心小学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880101' }] })
  registerSchool(db, { uid: 's-target', name: '红旗镇中心小学', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '880102' }] })
  registerSchool(db, { uid: 's-desktop-only', name: '纯桌面中学', sources: [schoolSrc('3')], identifiers: [{ scheme: 'finance_code', value: '880103' }] })

  const password = 'test-password-123456'
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'u', id: 'adm2' },
        loginName: 'adm2', displayName: '红旗管理员', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('2'), role: 'school_admin' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'fin2' },
        loginName: 'fin2', displayName: '红旗财务', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('2'), role: 'school_finance' }],
      },
      {
        // Pure-desktop school: never logged into Web, so mustChangePassword is still TRUE!
        source: { system: 'fixture', table: 'u', id: 'adm3' },
        loginName: 'adm3', displayName: '纯桌面内置管理员', passwordHash, disabled: false, mustChangePassword: true,
        grants: [{ scope: 'school', schoolSource: schoolSrc('3'), role: 'school_admin' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const store = createMemoryR2Store()
  const archiveImages = createArchiveImageService(db, () => now2026, { enabled: true, store, identityKeys: keys })

  let mockLicenseResponse: Record<string, unknown> = { valid: true, customer_code: '', customer_name: '中心小学' }
  const app = express()
  app.use('/api/client/v1', createClientV1Router({
    db,
    now: () => now2026,
    identityKeys: keys,
    archiveImages,
    fetchImpl: (async () => new Response(JSON.stringify(mockLicenseResponse), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch,
  }))

  const clientHeaders = {
    'X-Protocol-Version': '1',
    'X-Client-App': 'payroll',
    'X-Client-Version': '1.2.0',
    'Content-Type': 'application/json',
  }

  // 1. Suffix spoofing ("中心小学" license trying to claim "红旗镇中心小学" 880102) MUST be blocked with 403!
  const spoofRes = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880102',
    licenseKey: 'LIC-OLD-SHORT',
    deviceId: 'DEV-SPOOF-001',
    deviceName: 'OfficePC',
  }))
  assert.equal(spoofRes.status, 403)
  assert.equal(spoofRes.body.error.code, 'license_school_mismatch')

  // Both customer_code and customer_name empty MUST also be blocked!
  mockLicenseResponse = { valid: true, customer_code: '', customer_name: '' }
  const blankRes = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880102',
    licenseKey: 'LIC-BLANK',
    deviceId: 'DEV-SPOOF-001',
  }))
  assert.equal(blankRes.status, 403)
  assert.equal(blankRes.body.error.code, 'license_school_mismatch')

  // 2. Exact match on pure-desktop school (must_change_password = 1) succeeds AND issued token passes Tier B bootstrap!
  mockLicenseResponse = { valid: true, customer_code: '880103', customer_name: '纯桌面中学' }
  const pureDesktopRes = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880103',
    licenseKey: 'LIC-880103',
    deviceId: 'DEV-PURE-99887766',
    deviceName: 'PayrollPC',
  }))
  assert.equal(pureDesktopRes.status, 200, JSON.stringify(pureDesktopRes.body))
  assert.equal(pureDesktopRes.body.data.capabilities.archiveImages.supportsIdentityBinding, true)

  const bootRes = await request(app, 'GET', '/api/client/v1/bootstrap', {
    ...clientHeaders,
    'X-Client-Instance': pureDesktopRes.body.data.instanceUid as string,
    Authorization: `Bearer ${pureDesktopRes.body.data.token as string}`,
  })
  assert.equal(bootRes.status, 200, JSON.stringify(bootRes.body))
  assert.equal(bootRes.body.data.tier, 'user')

  // 3. Admin revocation in Web blocks subsequent /auth/license-session even if PC changes deviceName!
  mockLicenseResponse = { valid: true, customer_code: '880102', customer_name: '红旗镇中心小学' }
  const okSess = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880102',
    licenseKey: 'LIC-880102',
    deviceId: 'DEV-REVOKED-12345678',
    deviceName: 'OldHostName',
  }))
  assert.equal(okSess.status, 200)
  const instUid = okSess.body.data.instanceUid as string

  const platformApp = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now2026, hr: true, identityKeys: keys })
  const admSession = await startSession(db, 'adm2', password, now2026, day)
  assert.ok(admSession)
  const revokeRes = await request(
    platformApp,
    'POST',
    `/api/schools/s-target/accounts/client-instances/${instUid}/revoke`,
    { Cookie: `__Host-platform_session=${admSession.token}`, Origin: origin },
  )
  assert.equal(revokeRes.status, 200)

  const reconnectAfterRevoke = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880102',
    licenseKey: 'LIC-880102',
    deviceId: 'DEV-REVOKED-12345678',
    deviceName: 'RenamedHostName'.repeat(6),
  }))
  assert.equal(reconnectAfterRevoke.status, 403)
  assert.equal(reconnectAfterRevoke.body.error.code, 'instance_revoked')

  // 4. Admin can restore the revoked client instance cleanly so /auth/license-session works again
  const restoreRes = await request(
    platformApp,
    'POST',
    `/api/schools/s-target/accounts/client-instances/${instUid}/restore`,
    { Cookie: `__Host-platform_session=${admSession.token}`, Origin: origin },
  )
  assert.equal(restoreRes.status, 200)
  assert.equal(restoreRes.body.instance.status, 'active')

  const reconnectAfterRestore = await request(app, 'POST', '/api/client/v1/auth/license-session', clientHeaders, JSON.stringify({
    financeCode: '880102',
    licenseKey: 'LIC-880102',
    deviceId: 'DEV-REVOKED-12345678',
    deviceName: 'RestoredHostName',
  }))
  assert.equal(reconnectAfterRestore.status, 200)
  assert.equal(reconnectAfterRestore.body.data.instanceUid, instUid)
})

test('Batch 1: register exports block finance/academic roles, school-pages maps academic/verify module aliases, and OFD zip bomb is aborted safely', async t => {
  // 1. school-pages module alias check
  const pagesForAcademicLicense = visibleSchoolPages(['school_academic'], ['academic'])
  assert.ok(pagesForAcademicLicense.some(p => p.key === 'timetable'))

  // 2. OFD zip bomb check: fake header size = 128 bytes, actual deflate payload = 12 MB (> 10 MB entry cap)
  const twelveMbXml = Buffer.alloc(12 * 1024 * 1024, '<TextCode>A</TextCode>')
  const compressed = deflateRawSync(twelveMbXml)
  const zip = new AdmZip()
  zip.addFile('OFD.xml', Buffer.from('<OFD/>', 'utf8'))
  zip.addFile('Doc_0/Pages/Page_0/Content.xml', Buffer.from('<Page/>', 'utf8'))
  const rawZip = zip.toBuffer()
  const tamperedZip = new AdmZip(rawZip)
  const targetEntry = tamperedZip.getEntry('Doc_0/Pages/Page_0/Content.xml')!
  // Tamper entry in memory so header.size lies (claims 64 bytes) while getCompressedData returns 12MB deflate stream
  targetEntry.getCompressedData = () => compressed
  targetEntry.header.method = 8
  targetEntry.header.size = 64
  targetEntry.header.compressedSize = compressed.length

  // Test parseOfdBuffer against a real oversized deflate buffer built via raw ZIP header spoofing
  const realSpoofZip = new AdmZip()
  realSpoofZip.addFile('Doc_0/Content.xml', twelveMbXml)
  const realZipBuf = Buffer.from(realSpoofZip.toBuffer())
  // Overwrite declared uncompressed size (12MB = 0x00C00000 -> LE 00 00 c0 00) with 64 bytes (40 00 00 00) in local & central headers
  const targetBytes = Buffer.from([0x00, 0x00, 0xc0, 0x00])
  let idx = realZipBuf.indexOf(targetBytes)
  while (idx !== -1) {
    realZipBuf.writeUInt32LE(64, idx)
    idx = realZipBuf.indexOf(targetBytes, idx + 4)
  }
  const parsedBomb = parseOfdBuffer(realZipBuf, 'bomb.ofd')
  assert.equal(parsedBomb.confidence, 0)
  assert.match((parsedBomb.errors ?? []).join(' '), /超过安全上限/)

  // 3. Register view/export role isolation
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构一小', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880201' }] })
  const password = 'test-password-123456'
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'u', id: 'hr1' }, loginName: 'hr1', displayName: '人事', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }] },
      { source: { system: 'fixture', table: 'u', id: 'fin1' }, loginName: 'fin1', displayName: '财务', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }] },
      { source: { system: 'fixture', table: 'u', id: 'acad1' }, loginName: 'acad1', displayName: '教务', passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_academic' }] },
    ],
  })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [{ source: { system: 'fixture', table: 'p', id: 'p-acad' }, schoolSource: schoolSrc('1'), name: '张敏', identity: idRegCorrected }],
  }, keys, now2026, 'fixture')
  const acadPersonUid = db.prepare("SELECT person_uid FROM people_persons WHERE name = '张敏'").pluck().get() as string
  createProfileRecords(db, { keys }).write('s1', { accountUid: null, name: '人事' }, {
    personUid: acadPersonUid,
    baseRevision: 0,
    kind: 'basic',
    values: { 姓名: '张敏', 身份证号码: idRegCorrected, 联系电话: '13812345678', 现住址: '虚构路88号' },
    status: 'confirmed',
    basis: '测试',
  }, null, now2026)

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now2026, hr: true, identityKeys: keys })
  const login = async (u: string) => ({ Cookie: '__Host-platform_session=' + (await startSession(db, u, password, now2026, day))!.token })
  const [hrH, finH, acadH] = await Promise.all(['hr1', 'fin1', 'acad1'].map(login))

  assert.equal((await request(app, 'GET', '/api/schools/s1/registers/master/export', finH)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s1/registers/master/export', acadH)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s1/registers/master/view', finH)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s1/registers/basicInfo/view', acadH)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s1/people/basic-info-register', finH)).status, 403)
  // Pure school_academic can open master/view for teaching management, with ID/phone/address masked
  const acadMaster = await request(app, 'GET', '/api/schools/s1/registers/master/view', acadH)
  assert.equal(acadMaster.status, 200)
  const acadRow = (acadMaster.body.rows as { cells: Record<string, string> }[])[0]
  assert.ok(acadRow)
  assert.equal(acadRow.cells.identity.includes('********'), true)
  assert.equal(acadRow.cells.identity.includes(idRegCorrected), false)
  assert.equal(acadRow.cells.phone, '138****5678')
  assert.equal(acadRow.cells.address, '***')
  assert.equal((await request(app, 'GET', '/api/schools/s1/registers/master/view', hrH)).status, 200)
})

test('Batch 3: migration 049 upgrades 048 DB cleanly, rotates registered + unregistered payroll/adjustment/archive rows, and syncs correctIdentity across schools', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mig-048-to-049-'))
  const dbPath = join(dir, 'platform.db')

  // Open at 048 first to verify migration 001..048 checksums are 100% preserved, then upgrade to 049!
  const db48 = openPlatformDatabase(dbPath, 48)
  initializeRegion(db48, { uid: regionUid, name: '虚构区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db48, { uid: 's1', name: '虚构中学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880301' }] })
  registerSchool(db48, { uid: 's2', name: '虚构二中', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '880302' }] })
  const oldKeys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db48, {
    regionUid,
    rows: [{ source: { system: 'fixture', table: 'p', id: 'p1' }, schoolSource: schoolSrc('1'), name: '张老师', identity: idRegMistyped }],
  }, oldKeys, now2026, 'fixture')
  db48.close()

  const db = openPlatformDatabase(dbPath, latestMigrationVersion)
  // Close SQLite handle BEFORE deleting temp dir (required on Windows to avoid EPERM).
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(latestMigrationVersion, 49)

  const personUid = db.prepare("SELECT person_uid FROM people_persons WHERE name = '张老师'").pluck().get() as string
  const ledger = createPayrollLedger(db, { now: () => now2026, identityKeys: oldKeys })
  const adjustments = createPayrollAdjustments(db, { now: () => now2026, identityKeys: oldKeys })
  const store = createMemoryR2Store() as ArchiveObjectStore & { putMock(key: string, buf: Buffer): void }
  const archive = createArchiveImageService(db, () => now2026, { enabled: true, store, verifyR2OnRegister: false, identityKeys: oldKeys })
  // Default school settings have enabled=true and teacherSelfViewEnabled=true when no row is written, or use valid account

  // Import monthly payroll containing BOTH registered 张老师 (mistyped ID) AND unregistered 新来李老师 (person_uid IS NULL)
  const payrollCsv = Buffer.from([
    '单位编码,单位名称,工资类别编码,工资类别名称,业务年度,月份,姓名,证件号码,工资批次编码,工资批次名称,岗位工资,薪级工资,应发工资,实发合计',
    `880301,虚构中学,002,事业,2026,11,张老师,${idRegMistyped},001,工资,2600,1500,4100,4100`,
    `880301,虚构中学,002,事业,2026,11,李新师,${idUnreg},001,工资,2400,1300,3700,3700`,
  ].join('\n'), 'utf8')
  await ledger.commitImport({ schoolUid: 's1', name: '虚构中学', code: '880301' }, { accountUid: null, name: '财务' }, '2026-11.csv', payrollCsv)
  ledger.setPeriodStatus('s1', '2026-11', 'published', { accountUid: null, name: '财务' })

  // Import salary adjustment for BOTH
  const adjCsv = Buffer.from([
    '序号,姓名,身份证号码,变动类别,12月当月月增减额,本次变动总金额',
    `1,张老师,${idRegMistyped},薪级晋升,95,1140`,
    `2,李新师,${idUnreg},试用转正,120,1440`,
  ].join('\n'), 'utf8')
  const adjCommit = await adjustments.commitImport('s1', { accountUid: null, name: '财务' }, { fileName: '2026-12调资.csv', buffer: adjCsv })
  adjustments.setBatchStatus('s1', adjCommit.batchUid, 'published', { accountUid: null, name: '财务' })

  // Register archive image binding BOTH registered 张老师 (by personUid) and unregistered 李新师 (by personName + identityNumber)
  const sha = 'a'.repeat(64)
  await archive.registerPage('s1', {
    pageKind: 'collective',
    title: '2026年薪级审批花名册',
    originalSha256: sha,
    cloudSha256: sha,
    byteSize: 20480,
    width: 800,
    height: 1000,
    reviewed: true,
    maskLayout: { headerArea: { x1: 20, y1: 80, x2: 780, y2: 130 }, tableArea: { x1: 20, y1: 80, x2: 780, y2: 800 } },
    rows: [
      { personUid, bands: [{ y1: 131, y2: 180 }], summary: '张老师晋升' },
      { personName: '李新师', identityNumber: idUnreg, bands: [{ y1: 181, y2: 230 }], summary: '李新师转正' },
    ],
  }, { name: '客户端' })

  // 1. Transfer 张老师 to s2 and correct mistyped ID at s2 -> BOTH s1 historical rows and s2 rows sync to idRegCorrected!
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = ?").run(now2026 - 1000, personUid)
  db.prepare("INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from, valid_until) VALUES (?, 's2', ?, NULL)").run(personUid, now2026)
  const records = createProfileRecords(db, { keys: oldKeys })
  records.correctIdentity('s2', { accountUid: null, name: '二中人事' }, personUid, {
    name: '张老师',
    identity: idRegCorrected,
    reason: '更正录入尾号错误',
  }, now2026)

  // 2. Rotate region keys from oldKeys -> newKeys (verifies both s1 & s2 rows stay consistent)!
  const newKeys = deriveRegionKeys(randomBytes(32), regionUid)
  const rotated = rotateRegionKeys(db, oldKeys, newKeys, now2026 + 1000, 'region-admin')
  assert.equal(rotated.rotated, 1)

  // 3. Unlinked row without identity_cipher must fail rotation explicitly instead of silently drifting
  db.prepare(`
    INSERT INTO fin_payroll_rows
      (row_uid, period_uid, school_uid, period, person_uid, identity_hmac, identity_cipher, person_name,
       category_code, category_name, batch_code, batch_name, department_name, department_order,
       values_json, net_pay, updated_by_account_uid, updated_by_name, updated_at)
    SELECT 'pr-orphan', period_uid, school_uid, period, NULL, 'f'.repeat(64), NULL, '孤立旧行',
           '002', '事业', '001', '工资', '', NULL, '{}', 100, NULL, '财务', updated_at
    FROM fin_payroll_periods LIMIT 1
  `.replace("'f'.repeat(64)", `'${'f'.repeat(64)}'`)).run()
  const thirdKeys = deriveRegionKeys(randomBytes(32), regionUid)
  assert.throws(() => rotateRegionKeys(db, newKeys, thirdKeys, now2026 + 1500, 'region-admin'), /unlinked row/)
  db.prepare("DELETE FROM fin_payroll_rows WHERE row_uid = 'pr-orphan'").run()

  // 4. Verify BOTH corrected 张老师 (now at s2, with s1 historical rows rotated cleanly) AND unregistered 李新师 (at s1) under newKeys!
  const selfAfter = createHrSelfService(db, { now: () => now2026 + 2000, keys: newKeys })
  const slugS1 = selfAfter.getSettings('s1').slug
  const slugS2 = selfAfter.getSettings('s2').slug
  const ledgerAfter = createPayrollLedger(db, { now: () => now2026 + 2000, identityKeys: newKeys })
  const adjAfter = createPayrollAdjustments(db, { now: () => now2026 + 2000, identityKeys: newKeys })
  const archiveAfter = createArchiveImageService(db, () => now2026 + 2000, { enabled: true, store, verifyR2OnRegister: false, identityKeys: newKeys })

  const verifiedZhang = selfAfter.verifyTeacher(slugS2, '张老师', idRegCorrected)
  assert.equal(ledgerAfter.ownPublishedPayroll('s1', verifiedZhang.identityDigest).length, 1)
  assert.equal(adjAfter.ownPublishedAdjustments('s1', verifiedZhang.identityDigest).length, 1)
  const s1ArchiveHmac = db.prepare<[string], string>(
    "SELECT identity_hmac FROM hr_archive_page_rows WHERE school_uid = 's1' AND person_uid = ? AND status = 'active' LIMIT 1",
  ).pluck().get(personUid)
  assert.equal(s1ArchiveHmac, verifiedZhang.identityDigest)

  const verifiedLi = selfAfter.verifyTeacher(slugS1, '李新师', idUnreg)
  assert.equal(verifiedLi.payrollOnly, true)
  assert.equal(ledgerAfter.ownPublishedPayroll('s1', verifiedLi.identityDigest)[0]?.rows[0]?.netPay, 3700)
  assert.equal(adjAfter.ownPublishedAdjustments('s1', verifiedLi.identityDigest)[0]?.totalAmount, 1440)
  assert.equal(archiveAfter.listTeacherPages('s1', { personUid: null, identityDigest: verifiedLi.identityDigest }).items.length, 1)
})

test('Batch 4: sharedFormula evaluation, departed supplemental exclusion, EXIF orientation 6 masking, lookup future version guard, and reimbursement tombstones', async t => {
  // 1. Sharp EXIF Orientation 6 (stored 400x300 sideways, displayed 300x400 upright) renders upright without coordinate mismatch
  const uprightImg = await sharp({
    create: { width: 300, height: 400, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .composite([
      { input: await sharp({ create: { width: 260, height: 40, channels: 3, background: { r: 30, g: 60, b: 200 } } }).png().toBuffer(), left: 20, top: 60 }, // header
      { input: await sharp({ create: { width: 260, height: 40, channels: 3, background: { r: 220, g: 30, b: 30 } } }).png().toBuffer(), left: 20, top: 110 }, // Teacher A row
      { input: await sharp({ create: { width: 260, height: 40, channels: 3, background: { r: 20, g: 180, b: 40 } } }).png().toBuffer(), left: 20, top: 160 }, // Teacher B row
    ])
    .png()
    .toBuffer()
  // Store rotated 90 deg CCW + EXIF Orientation 6 (meaning viewer rotates 90 CW back to 300x400 upright)
  const exifRotatedJpeg = await sharp(uprightImg).rotate(270).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer()
  const renderer = createMaskRenderer()
  const masked = await renderer.render({
    imageBuffer: exifRotatedJpeg,
    pageKind: 'collective',
    maskLayout: { headerArea: { x1: 20, y1: 60, x2: 280, y2: 100 }, tableArea: { x1: 20, y1: 60, x2: 280, y2: 240 } },
    bands: [{ y1: 110, y2: 150 }],
    schoolName: '虚构学校',
    personName: '张老师',
  })
  const outMeta = await sharp(masked).metadata()
  assert.equal(outMeta.width, 300)
  assert.equal(outMeta.height, 400)

  // 2. ExcelJS sharedFormula evaluation in payroll ledger + departed staff excluded from supplemental auto-import
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构学校', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880401' }] })
  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'p1' }, schoolSource: schoolSrc('1'), name: '在职甲', identity: idRegCorrected },
      { source: { system: 'fixture', table: 'p', id: 'p2' }, schoolSource: schoolSrc('1'), name: '已调出乙', identity: idDeparted },
    ],
  }, keys, now2026, 'fixture')
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = (SELECT person_uid FROM people_persons WHERE name = '已调出乙')").run(now2026 - day)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('工资')
  ws.addRow(['单位编码', '单位名称', '业务年度', '月份', '姓名', '证件号码', '岗位工资', '薪级工资', '应发工资', '实发合计'])
  ws.addRow(['880401', '虚构学校', 2026, 11, '在职甲', idRegCorrected, 2500, 1400, { formula: 'G2+H2' }, { formula: 'I2' }])
  ws.addRow(['880401', '虚构学校', 2026, 11, '李新师', idUnreg, 2300, 1200, { sharedFormula: 'I2' }, { sharedFormula: 'J2' }])
  const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer())

  const ledger = createPayrollLedger(db, { now: () => now2026, identityKeys: keys })
  const preview = await ledger.previewImport({ schoolUid: 's1', name: '虚构学校', code: '880401' }, '2026-11.xlsx', xlsxBuf)
  assert.equal(preview.totalNetPay, 3900 + 3500)

  // Departed staff in supplemental adjustment sheet is NOT auto-imported by name
  const adjWb = new ExcelJS.Workbook()
  const pSheet = adjWb.addWorksheet('主表')
  pSheet.addRow(['序号', '姓名', '身份证号码', '变动类别', '本次变动总金额'])
  pSheet.addRow([1, '在职甲', idRegCorrected, '普调', 500])
  const sSheet = adjWb.addWorksheet('补充表')
  sSheet.addRow(['序号', '姓名', '薪级月增资', '调资总金额', '备注'])
  sSheet.addRow([1, '已调出乙', 80, 800, '调出补发'])
  const adjBuf = Buffer.from(await adjWb.xlsx.writeBuffer())
  const adjustments = createPayrollAdjustments(db, { now: () => now2026, identityKeys: keys })
  const adjPrev = await adjustments.previewImport('s1', '2026-12调资.xlsx', adjBuf)
  assert.equal(adjPrev.supplemental[0]?.matchStatus, 'matched_inactive')
  const adjCommitted = await adjustments.commitImport('s1', { accountUid: null, name: '财务' }, { fileName: '2026-12调资.xlsx', buffer: adjBuf, includeSupplemental: true })
  assert.equal(adjCommitted.supplementalCount, 0)
  assert.equal(adjCommitted.rowCount, 1)

  // 3. Future-dated lookup standard version does NOT prematurely override active 2026 standard
  const lookups = createLookups(db, () => now2026)
  const v2026 = lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2026-01-01',
    effectiveTo: '2027-06-30',
    rows: [{ '金额': '3000', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }],
  }, '管理员')
  lookups.saveVersion('ref-post-wage', {
    effectiveFrom: '2027-07-01',
    rows: [{ '金额': '9999', '级别': '专技10级', '执行基本工资对应岗位': '专技十级' }],
  }, '管理员')
  assert.equal(lookups.resolveVersion('ref-post-wage').version?.versionUid, v2026.versionUid)
  assert.equal(lookups.rows('ref-post-wage')[0]?.values['金额'], '3000')

  // 4. Reimbursement deleted legacy subject & bank account tombstones prevent resurrection on syncFromLegacyInvoiceDb
  const attDir = mkdtempSync(join(tmpdir(), 'rf-att-'))
  const legacyDb = new Database(':memory:')
  t.after(() => { legacyDb.close(); rmSync(attDir, { recursive: true, force: true }) })
  legacyDb.exec(`
    CREATE TABLE fpgl_units (id TEXT PRIMARY KEY, name TEXT, code TEXT, status TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE fpgl_account_subjects (id TEXT PRIMARY KEY, tenant_id TEXT, name TEXT, dept_eco_class TEXT, default_summary TEXT, sort_order INTEGER, is_common INTEGER);
    CREATE TABLE fpgl_payee_directory (source_uid TEXT PRIMARY KEY, tenant_id TEXT, payee_name TEXT, payee_bank TEXT, payee_account TEXT);
    CREATE TABLE fpgl_invoice_captures (id TEXT PRIMARY KEY, tenant_id TEXT, status TEXT, desktop_invoice_id TEXT, created_at TEXT);
    INSERT INTO fpgl_units VALUES ('u1', '虚构学校', '880401', 'active', '2026-01-01', '2026-01-01');
    INSERT INTO fpgl_account_subjects VALUES ('sub1', 'u1', '旧库自定义废弃科目', '30299', '测试', 50, 0);
    INSERT INTO fpgl_payee_directory VALUES ('pay1', 'u1', '旧库废弃商户', '虚构银行', '6222021234567890123');
  `)
  const reimb = createReimbursementService(db, {
    now: () => now2026,
    attachmentDir: attDir,
    legacyInvoiceDb: legacyDb as never,
  })
  const subjects1 = reimb.listSubjects('s1')
  const targetSubj = subjects1.find(s => s.name === '旧库自定义废弃科目')
  assert.ok(targetSubj)
  assert.equal(reimb.deleteSubject('s1', targetSubj.uid), true)

  const banks1 = reimb.listBankAccounts('s1')
  const targetBank = banks1.find(b => b.payee_account === '6222021234567890123')
  assert.ok(targetBank)
  assert.equal(reimb.deleteBankAccount('s1', targetBank.uid), true)

  // Explicit mobile sync must NOT resurrect deleted subject or deleted bank account
  reimb.syncFromLegacyInvoiceDb('s1')
  assert.equal(reimb.listSubjects('s1').some(s => s.name === '旧库自定义废弃科目'), false)
  assert.equal(reimb.listBankAccounts('s1').some(b => b.payee_account === '6222021234567890123'), false)

  // Re-creating explicitly clears the tombstone cleanly
  const recreated = reimb.createSubject('s1', { name: '旧库自定义废弃科目', dept_eco_class: '30299' })
  assert.equal(recreated.name, '旧库自定义废弃科目')

  // Renaming a legacy subject tombstones its old name so syncFromLegacyInvoiceDb does not resurrect it
  reimb.updateSubject('s1', recreated.uid, { name: '旧库改名后科目' })
  reimb.syncFromLegacyInvoiceDb('s1')
  assert.equal(reimb.listSubjects('s1').some(s => s.name === '旧库自定义废弃科目'), false)
  assert.equal(reimb.listSubjects('s1').some(s => s.name === '旧库改名后科目'), true)

  // New WeChat mini-program capture added AFTER initial bootstrap is still visible on listInvoices()
  assert.equal(reimb.listInvoices('s1', { status: 'pending' }).length, 0)
  legacyDb.exec(`
    INSERT INTO fpgl_invoice_captures (id, tenant_id, status, desktop_invoice_id, created_at)
    VALUES ('cap-late-1', 'u1', 'pending', NULL, '2026-12-16 10:00:00');
  `)
  const afterLateScan = reimb.listInvoices('s1', { status: 'pending' })
  assert.equal(afterLateScan.length, 1)

  // Partially reimbursed invoice (hasActiveInstallment) blocks replacing its attachment file
  const inv = reimb.createInvoice('s1', null, {
    payee_name: '虚构供应商',
    payee_bank: '虚构银行',
    payee_account: '6222029999888877771',
    invoice_date: '2026-12-15',
    reimbursement_subject: '办公费',
    pay_amount: 1000,
    total_amount: 1000,
  })
  db.prepare(`UPDATE fin_reimburse_invoices SET reimbursement_entries = ? WHERE uid = ?`)
    .run(JSON.stringify([{
      batchNo: '20261216001',
      date: '2026-12-16',
      cents: 40000,
      snapshot: {
        invoiceNo: '',
        payeeName: '虚构供应商',
        payeeBank: '虚构银行',
        payeeAccount: '6222029999888877771',
        reimbursementSubject: '办公费',
        summary: '办公费',
        deptEcoClass: '30201',
        remark: '',
      },
    }]), inv.uid)
  assert.throws(
    () => reimb.attachInvoiceFile('s1', inv.uid, 'new.pdf', Buffer.from('%PDF-1.4\nfake')),
    /已进入报账批次或已报完归档/,
  )
})
