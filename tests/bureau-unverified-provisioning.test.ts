import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, pbkdf2Sync, sign } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { readBureauFinancialOverview } from '../src/server/bureau/financial-overview.js'
import { readBureauMonthlyStatus, readBureauStatusMatrix } from '../src/server/bureau/monthly-status.js'
import { createBureauArchiveReader } from '../src/server/bureau/report-archive.js'
import { importBureauReports } from '../src/server/bureau/report-import.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { applyLicenseClaim, claimSigningText, productModules, trustedKeysFrom, type ClaimPayload } from '../src/server/licensing/claims.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'

// Plan 3.3: a school opened by a claim that the region did not list stays out of bureau statistics until the vendor confirms it.
const regionUid = 'unverified-fixture'
const now = Date.parse('2026-11-17T00:00:00Z')
const day = 86_400_000
const keyPair = generateKeyPairSync('ed25519')
const trusted = trustedKeysFrom({ k1: keyPair.publicKey.export({ type: 'spki', format: 'pem' }).toString() })
const salt = randomBytes(16).toString('hex')
const passwordHash = salt + ':' + pbkdf2Sync(randomBytes(12).toString('hex'), salt, 120_000, 32, 'sha256').toString('hex')

function claim(claimUid: string, globalSchoolId: string, name: string, financeCode: string, loginName: string) {
  const payload: ClaimPayload = { v: 1, claimUid, sequence: 1, regionUid, globalSchoolId, school: { name, financeCode },
    modules: productModules.payroll.map(module => ({ module, validFrom: now, validUntil: now + 365 * day })),
    admin: { loginName, displayName: '虚构管理员', passwordHash }, issuedAt: now }
  return { keyId: 'k1', payload, signature: sign(null, Buffer.from(claimSigningText(payload)), keyPair.privateKey).toString('base64url') }
}

const report = {
  month: '2026-10', report_source: 'api', period_status: 'closed',
  submitted_at: '2026-11-01T00:00:00Z', received_at: '2026-11-01T00:10:00Z',
  expense_detail: { current: { rows: [{ key: 'grain', amount: '100' }] } },
  income_expense: {}, meal_fee: {}, balance_sheet: [],
}

function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 14)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'bureau_code' })
  registerSchool(db, { uid: 'listed', name: '虚构名单学校', sources: [],
    identifiers: [{ scheme: 'bureau_code', value: '000001' }, { scheme: 'finance_code', value: '100001' }] })
  const linked = applyLicenseClaim(db, claim('claim-listed', 'GS-0001', '虚构名单学校', '100001', 'listed-admin'), trusted, now)
  const opened = applyLicenseClaim(db, claim('claim-new', 'GS-0002', '虚构新开学校', '100002', 'new-admin'), trusted, now)
  assert.deepEqual([linked.created, opened.created], [false, true])
  // No code path gives a claim-opened school a bureau code yet; one is attached by hand so the exclusion itself is tested.
  db.prepare("INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, 'bureau_code', '000002')").run(opened.schoolUid)
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'listed-report', school_code: '000001', school_name: '虚构名单学校' },
    { ...report, sourceId: 'opened-report', school_code: '000002', school_name: '虚构新开学校' },
  ] }, 'unverified')
  const openedReport = db.prepare<[], string>("SELECT report_uid FROM bureau_report_imports WHERE source_id = 'opened-report'").pluck().get()
  assert.ok(openedReport)
  return { db, openedUid: opened.schoolUid, openedReport }
}

test('a claim-opened unverified school is left out of the bureau archive and statistics', t => {
  const { db, openedUid, openedReport } = setup(t)
  for (const view of ['archive', 'current'] as const) {
    const archive = createBureauArchiveReader(db, view)
    assert.deepEqual(archive.list('2026-10', null).reports.map(row => row.schoolCode), ['000001'])
    assert.equal(archive.read(openedReport), null)
    const monthly = readBureauMonthlyStatus(db, '2026-10', view)
    assert.deepEqual(monthly.schools.map(school => school.schoolUid), ['listed'])
    assert.equal(monthly.summary.totalSchools, 1)
    assert.equal(readBureauStatusMatrix(db, ['2026-10'], view).schools.some(school => school.schoolUid === openedUid), false)
    assert.equal(readBureauFinancialOverview(db, '2026-10', view).reportCount, 1)
  }
})

test('the same school is counted once the vendor marks it verified', t => {
  const { db, openedUid, openedReport } = setup(t)
  db.prepare("UPDATE school_provisioning SET verification = 'verified' WHERE school_uid = ?").run(openedUid)
  const archive = createBureauArchiveReader(db, 'archive')
  assert.deepEqual(archive.list('2026-10', null).reports.map(row => row.schoolCode).sort(), ['000001', '000002'])
  assert.ok(archive.read(openedReport))
  assert.equal(readBureauMonthlyStatus(db, '2026-10').summary.totalSchools, 2)
  assert.equal(readBureauFinancialOverview(db, '2026-10', 'archive').reportCount, 2)
})
