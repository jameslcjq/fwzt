import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import AdmZip from 'adm-zip'
import Database from 'better-sqlite3'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { createReimbursementService } from '../src/server/reimbursement/service.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://reimburse-fixture.invalid'
const regionUid = 'reimburse-region'
const day = 86_400_000
const desktopToken = 'desktop-token-for-reimburse-0001'
const travelToken = 'travel-token-for-reimburse-00001'
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const schoolSrc = (id: string) => ({ system: 'travel', table: 'schools', id })

function makeMultipart(files: Array<{ name: string; contentType: string; data: Buffer }>, boundary = 'rb-test-boundary') {
  const parts: Buffer[] = []
  for (const f of files) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      ),
      f.data,
      Buffer.from('\r\n'),
    )
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return {
    headers: { Origin: origin, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat(parts),
  }
}

function buildSyntheticOfdBuffer(fields: {
  invoiceNo: string
  issueDate: string
  sellerName: string
  buyerName: string
  totalAmount: string
  itemName: string
}): Buffer {
  const zip = new AdmZip()
  zip.addFile(
    'OFD.xml',
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:DocBody>
    <ofd:DocInfo>
      <ofd:CustomDatas>
        <ofd:CustomDatum Name="发票号码">${fields.invoiceNo}</ofd:CustomDatum>
        <ofd:CustomDatum Name="开票日期">${fields.issueDate}</ofd:CustomDatum>
        <ofd:CustomDatum Name="销售方名称">${fields.sellerName}</ofd:CustomDatum>
        <ofd:CustomDatum Name="购买方名称">${fields.buyerName}</ofd:CustomDatum>
        <ofd:CustomDatum Name="价税合计">${fields.totalAmount}</ofd:CustomDatum>
        <ofd:CustomDatum Name="项目名称_1">${fields.itemName}</ofd:CustomDatum>
      </ofd:CustomDatas>
    </ofd:DocInfo>
  </ofd:DocBody>
</ofd:OFD>`,
      'utf8',
    ),
  )
  return zip.toBuffer()
}

async function setupReimburseEnv(t: TestContext) {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  const invoiceDb = new Database(':memory:')
  const attachmentDir = mkdtempSync(join(tmpdir(), 'reimburse-att-'))
  t.after(() => {
    db.close()
    invoiceDb.close()
    rmSync(attachmentDir, { recursive: true, force: true })
  })

  initializeRegion(db, {
    uid: regionUid,
    name: '虚构测试县',
    administrativeCode: '000000',
    preferredSchoolScheme: 'finance_code',
  })
  registerSchool(db, {
    uid: 's1',
    name: '虚构第一小学',
    sources: [schoolSrc('1')],
    identifiers: [{ scheme: 'finance_code', value: '100001' }],
  })
  registerSchool(db, {
    uid: 's2',
    name: '虚构第二小学',
    sources: [schoolSrc('2')],
    identifiers: [{ scheme: 'finance_code', value: '100002' }],
  })

  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')

  // Note: migration 038 already ran before importAccounts, so imported grants are exact as specified here:
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'travel', table: 'users', id: 'full_fin' },
        loginName: '100001cw',
        displayName: '虚构总账兼现金',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [
          { scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' },
          { scope: 'school', schoolSource: schoolSrc('1'), role: 'school_cashier' },
          { scope: 'school', schoolSource: schoolSrc('1'), role: 'school_ledger' },
        ],
      },
      {
        source: { system: 'travel', table: 'users', id: 's1_admin' },
        loginName: '100001gl',
        displayName: '虚构校管',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_admin' }],
      },
      {
        source: { system: 'travel', table: 'users', id: 'payroll_only' },
        loginName: 'payroll_only',
        displayName: '仅工资员',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }],
      },
      {
        source: { system: 'travel', table: 'users', id: 'cashier_only' },
        loginName: 'cashier_only',
        displayName: '仅现金员',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_cashier' }],
      },
      {
        source: { system: 'travel', table: 'users', id: 's2_fin' },
        loginName: '100002cw',
        displayName: '二校财务',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [
          { scope: 'school', schoolSource: schoolSrc('2'), role: 'school_finance' },
          { scope: 'school', schoolSource: schoolSrc('2'), role: 'school_cashier' },
          { scope: 'school', schoolSource: schoolSrc('2'), role: 'school_ledger' },
        ],
      },
      {
        source: { system: 'travel', table: 'users', id: 's2_admin' },
        loginName: '100002gl',
        displayName: '二校校管',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('2'), role: 'school_admin' }],
      },
    ],
  })

  const current = Date.parse('2026-11-20T03:00:00Z')
  const app = createPlatformApp({
    db,
    trustedOrigin: origin,
    sessionTtlMs: 30 * day,
    now: () => current,
    travel: true,
    travelIntegrationToken: travelToken,
    attachmentDir,
    invoices: {
      db: invoiceDb as never,
      sessionSecret: 's'.repeat(40),
      desktopToken,
      webBridgeSecret: 'b'.repeat(40),
      attachmentDir,
    },
  })

  const login = async (loginName: string, pwd = password) => {
    const resolved = loginName === 'full_fin' ? '100001cw' : loginName === 's2_fin' ? '100002cw' : loginName
    const session = await startSession(db, resolved, pwd, current, 30 * day)
    assert.ok(session)
    return { Cookie: `__Host-platform_session=${session.token}` }
  }

  return { db, invoiceDb, app, login }
}

test('invoice registration numbers roll over at the China month boundary and deleted numbers are not reused', async t => {
  const { db } = await setupReimburseEnv(t)
  let current = Date.parse('2026-09-30T15:59:59Z')
  const service = createReimbursementService(db, { now: () => current })
  db.prepare(`
    INSERT INTO fin_reimburse_invoices (uid, school_uid, seq_no, created_at, updated_at)
    VALUES ('old-invoice', 's1', 13, '2026-08-01', '2026-08-01')
  `).run()
  const payload = { payee_name: '虚构收款人', invoice_date: '2026-08-01', pay_amount: 10 }
  const first = service.createInvoice('s1', null, payload)
  assert.equal(first.seq_no, 2609001)
  assert.equal(service.deleteInvoice('s1', first.uid), true)
  assert.equal(service.createInvoice('s1', null, payload).seq_no, 2609002)
  assert.equal(service.createInvoice('s2', null, payload).seq_no, 2609001)
  current += 1000
  const next = service.createInvoice('s1', null, payload)
  assert.equal(next.seq_no, 2610001)
  assert.deepEqual(service.listInvoices('s1', { keyword: '#2610001', readOnly: true }).map(r => r.uid), [next.uid])
  assert.deepEqual(service.listInvoices('s1', { keyword: '#13', readOnly: true }).map(r => r.uid), ['old-invoice'])
  assert.deepEqual(service.getSettings('s1'), {})
})

test('subjects auto-seed 29 defaults, bank account import blocks scientific notation whole-table, and role boundaries hold', async t => {
  const { app, login } = await setupReimburseEnv(t)
  const [fin, payrollOnly, cashierOnly, s2Fin] = await Promise.all([
    login('full_fin'),
    login('payroll_only'),
    login('cashier_only'),
    login('s2_fin'),
  ])
  const base = '/api/schools/s1/reimbursement'

  // Payroll-only account cannot access reimbursement endpoints
  assert.equal((await request(app, 'GET', `${base}/subjects`, payrollOnly)).status, 403)
  // Cross-school account cannot access s1
  assert.equal((await request(app, 'GET', `${base}/subjects`, s2Fin)).status, 403)
  // Cashier-only account can read subjects and pending invoices; ledger maintains subjects
  assert.equal((await request(app, 'GET', `${base}/subjects`, cashierOnly)).status, 200)
  assert.equal((await request(app, 'GET', `${base}/invoices?status=pending`, cashierOnly)).status, 200)
  const cashierSubj = await request(app, 'POST', `${base}/subjects`, { ...cashierOnly, ...json }, body({ name: '虚构科目', is_common: 1 }))
  assert.equal(cashierSubj.status, 403)
  const ledgerSubj = await request(app, 'POST', `${base}/subjects`, { ...fin, ...json }, body({ name: '虚构科目', is_common: 1 }))
  assert.equal(ledgerSubj.status, 201)
  assert.equal((await request(app, 'DELETE', `${base}/subjects/${ledgerSubj.body.uid}`, { ...cashierOnly, Origin: origin })).status, 403)
  assert.equal((await request(app, 'DELETE', `${base}/subjects/${ledgerSubj.body.uid}`, { ...fin, Origin: origin })).status, 200)

  const subjectsRes = await request(app, 'GET', `${base}/subjects`, fin)
  assert.equal(subjectsRes.status, 200)
  assert.equal(subjectsRes.body.items.length, 29)

  // Bad bank account workbook with scientific notation is blocked whole-table
  const badWb = new ExcelJS.Workbook()
  const badWs = badWb.addWorksheet('银行账号')
  badWs.addRow(['收款人', '开户行', '账号'])
  badWs.addRow(['虚构甲供应商', '中国农业银行测试支行', '6228480011112222333'])
  badWs.addRow(['虚构乙供应商', '中国工商银行测试支行', '6.22202E+18'])
  const badMp = makeMultipart([
    {
      name: 'banks-bad.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: Buffer.from(await badWb.xlsx.writeBuffer()),
    },
  ])
  const badImport = await request(app, 'POST', `${base}/bank-accounts/import`, { ...fin, ...badMp.headers }, badMp.payload)
  assert.equal(badImport.status, 400)
  assert.match(JSON.stringify(badImport.body.errors), /科学计数法/)
  assert.equal((await request(app, 'GET', `${base}/bank-accounts`, fin)).body.items.length, 0)

  // Clean bank account workbook imports cleanly
  const goodWb = new ExcelJS.Workbook()
  const goodWs = goodWb.addWorksheet('银行账号')
  goodWs.addRow(['收款人', '开户行', '账号'])
  goodWs.addRow(['虚构科技公司', '中国建设银行虚构支行', '32001234567890123456'])
  const goodMp = makeMultipart([
    {
      name: 'banks-good.xlsx',
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: Buffer.from(await goodWb.xlsx.writeBuffer()),
    },
  ])
  const goodImport = await request(app, 'POST', `${base}/bank-accounts/import`, { ...fin, ...goodMp.headers }, goodMp.payload)
  assert.equal(goodImport.status, 200)
  assert.equal(goodImport.body.created, 1)
})

test('OFD upload auto-parses and matches bank account, 4-layer dedup blocks hard dup and flags soft dup', async t => {
  const { app, login } = await setupReimburseEnv(t)
  const fin = await login('full_fin')
  const base = '/api/schools/s1/reimbursement'

  await request(
    app,
    'POST',
    `${base}/bank-accounts`,
    { ...fin, ...json },
    body({
      payee_name: '虚构设备供应商',
      payee_bank: '中国农业银行虚构县支行',
      payee_account: '6228489900112233445',
    }),
  )

  const ofdBuf = buildSyntheticOfdBuffer({
    invoiceNo: '26322000000012345678',
    issueDate: '2026-10-18',
    sellerName: '虚构设备供应商',
    buyerName: '虚构第一小学',
    totalAmount: '1000.00',
    itemName: '建筑维修工程服务',
  })
  const upload1 = makeMultipart([{ name: 'inv1.ofd', contentType: 'application/ofd', data: ofdBuf }])
  const upRes1 = await request(app, 'POST', `${base}/invoices/upload`, { ...fin, ...upload1.headers }, upload1.payload)
  assert.equal(upRes1.status, 200)
  assert.equal(upRes1.body.results[0].kind, 'invoice-saved')
  const savedInv = upRes1.body.results[0].invoice
  assert.equal(savedInv.invoice_no, '26322000000012345678')
  assert.equal(savedInv.payee_name, '虚构设备供应商')
  assert.equal(savedInv.payee_account, '6228489900112233445')
  assert.equal(savedInv.reimbursement_subject, '维修（护）费')
  assert.equal(savedInv.pay_amount, 1000)

  // Attachment file stream works
  const fileRes = await request(app, 'GET', `${base}/invoices/${savedInv.uid}/file`, fin)
  assert.equal(fileRes.status, 200)

  // Hard duplicate (same file hash / same invoice_no) is rejected
  const upDup = await request(app, 'POST', `${base}/invoices/upload`, { ...fin, ...upload1.headers }, upload1.payload)
  assert.equal(upDup.body.results[0].kind, 'rejected')
  assert.match(upDup.body.results[0].message, /重复发票拦截/)

  const manualHardDup = await request(
    app,
    'POST',
    `${base}/invoices`,
    { ...fin, ...json },
    body({
      payee_name: '虚构设备供应商',
      payee_bank: '中国农业银行虚构县支行',
      payee_account: '6228489900112233445',
      invoice_date: '20261018',
      invoice_no: '26322000000012345678',
      pay_amount: 500,
      reimbursement_subject: '办公费',
    }),
  )
  assert.equal(manualHardDup.status, 400)

  // Soft duplicate (no invoice_no, same payee + same date + same amount) is saved with dup_warning_uid
  const softRes = await request(
    app,
    'POST',
    `${base}/invoices`,
    { ...fin, ...json },
    body({
      payee_name: '虚构设备供应商',
      payee_bank: '中国农业银行虚构县支行',
      payee_account: '6228489900112233445',
      invoice_date: '20261018',
      pay_amount: 1000,
      reimbursement_subject: '办公费',
    }),
  )
  assert.equal(softRes.status, 201)
  assert.equal(softRes.body.dup_warning_uid, savedInv.uid)
  const dupList = await request(app, 'GET', `${base}/invoices/${softRes.body.uid}/duplicates`, fin)
  assert.equal(dupList.body.matches.length, 1)
  assert.equal(dupList.body.matches[0].uid, savedInv.uid)
})

test('installment reimbursement, 办公设备购置 -> 办公费 fiscal xlsx export, and atomic batch revert work end-to-end', async t => {
  const { db, app, login } = await setupReimburseEnv(t)
  const fin = await login('full_fin')
  const base = '/api/schools/s1/reimbursement'

  const created = await request(
    app,
    'POST',
    `${base}/invoices`,
    { ...fin, ...json },
    body({
      payee_name: '虚构电脑商行',
      payee_bank: '中国工商银行虚构支行',
      payee_account: '6222028888777766665',
      invoice_date: '2026-11-01',
      invoice_no: '88880001',
      pay_amount: 1000,
      reimbursement_subject: '办公设备购置',
      summary: '购打印机一台',
    }),
  )
  assert.equal(created.status, 201)
  const invUid = created.body.uid as string

  // First installment: reimburse 400 out of 1000
  const overrides1 = {
    [invUid]: {
      amount: 400,
      reimbursementSubject: '办公设备购置',
      summary: '购打印机首付款',
      deptEcoClass: '31002',
    },
  }
  const prev1 = await request(
    app,
    'POST',
    `${base}/batches/invoice/preview`,
    { ...fin, ...json },
    body({ invoiceUids: [invUid], date: '2026-11-20', overrides: overrides1 }),
  )
  assert.equal(prev1.status, 200)
  assert.equal(prev1.body.batchNo, '20261120001')
  assert.equal(prev1.body.totalAmount, 400)
  // Detail row keeps真实科目 办公设备购置, while import row maps to 办公费 / 30201!
  assert.equal(prev1.body.detailRows[0].reimbursementSubject, '办公设备购置')
  assert.equal(prev1.body.importRows[0]['*部门经济科目名称'], '办公费')
  assert.equal(prev1.body.importRows[0]['*部门经济科目代码'], '30201')
  assert.equal(prev1.body.importRows[0]['*单位代码'], '100001')

  const conf1 = await request(
    app,
    'POST',
    `${base}/batches/invoice/confirm`,
    { ...fin, ...json },
    body({
      invoiceUids: [invUid],
      date: '2026-11-20',
      batchNo: prev1.body.batchNo,
      expectedFingerprint: prev1.body.reportFingerprint,
      overrides: overrides1,
    }),
  )
  assert.equal(conf1.status, 201)

  // Invoice stays in pending list with remaining_amount = 600
  const afterFirst = await request(app, 'GET', `${base}/invoices/${invUid}`, fin)
  assert.equal(afterFirst.body.status, '待报销')
  assert.equal(afterFirst.body.reimbursed_amount, 400)
  assert.equal(afterFirst.body.remaining_amount, 600)

  // Download 13-column fiscal import .xlsx
  const xlsxRes = await request(app, 'GET', `${base}/batches/20261120001/import-xlsx`, fin)
  assert.equal(xlsxRes.status, 200)
  assert.match(String(xlsxRes.headers.get('content-type')), /spreadsheetml/)

  // Second installment: reimburse remaining 600 -> moves to 已报销
  const overrides2 = {
    [invUid]: {
      amount: 600,
      reimbursementSubject: '办公设备购置',
      summary: '购打印机尾款',
      deptEcoClass: '31002',
    },
  }
  const prev2 = await request(
    app,
    'POST',
    `${base}/batches/invoice/preview`,
    { ...fin, ...json },
    body({ invoiceUids: [invUid], date: '2026-11-20', overrides: overrides2 }),
  )
  assert.equal(prev2.body.batchNo, '20261120002')
  const conf2 = await request(
    app,
    'POST',
    `${base}/batches/invoice/confirm`,
    { ...fin, ...json },
    body({
      invoiceUids: [invUid],
      date: '2026-11-20',
      batchNo: '20261120002',
      expectedFingerprint: prev2.body.reportFingerprint,
      overrides: overrides2,
    }),
  )
  assert.equal(conf2.status, 201)

  const afterSecond = await request(app, 'GET', `${base}/invoices/${invUid}`, fin)
  assert.equal(afterSecond.body.status, '已报销')
  assert.equal(afterSecond.body.remaining_amount, 0)
  assert.equal(afterSecond.body.batch_no, '20261120002')

  // Revert second batch -> invoice returns to 待报销 with remaining_amount = 600
  const now = Date.parse('2026-11-20T03:00:00Z')
  const licensed = createPlatformApp({ db, trustedOrigin: origin, now: () => now, sessionTtlMs: day, travel: true, licenseEnforcement: true })
  db.prepare("INSERT INTO license_claims VALUES ('fixture-claim', 's1', 1, 'fixture', '{}', 'fixture', 1)").run()
  const grantModule = db.prepare("INSERT INTO school_modules VALUES ('s1', ?, 1, ?, 'fixture-claim')")
  grantModule.run('travel', now + day)
  grantModule.run('invoice', now - 31 * day)
  const denied = await request(licensed, 'POST', `${base}/batches/20261120002/revert`, { ...fin, ...json }, body({}))
  assert.equal(denied.status, 403)
  assert.equal(denied.body.error, 'module_expired')
  db.prepare("UPDATE school_modules SET valid_until = ? WHERE school_uid = 's1' AND module = 'invoice'").run(now + day)
  const rev = await request(licensed, 'POST', `${base}/batches/20261120002/revert`, { ...fin, ...json }, body({}))
  assert.equal(rev.status, 200)
  const afterRevert = await request(app, 'GET', `${base}/invoices/${invUid}`, fin)
  assert.equal(afterRevert.body.status, '待报销')
  assert.equal(afterRevert.body.reimbursed_amount, 400)
  assert.equal(afterRevert.body.remaining_amount, 600)
})

test('travel batch reimbursement splits multi-person payee, prompts missing bank quick-fill, locks edits, and reverts cleanly', async t => {
  const { app, login } = await setupReimburseEnv(t)
  const fin = await login('full_fin')
  const base = '/api/schools/s1/reimbursement'

  // Submit a 2-person travel registration via public QR
  const qrSlug = (await request(app, 'GET', '/api/schools/s1/travel/settings', fin)).body.qrSlug as string
  const createdTravel = await request(
    app,
    'POST',
    '/api/public/travel/applications',
    { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.0.1' },
    body({
      school_slug: qrSlug,
      applicant_name: '张虚构、李同行',
      department: '教导处',
      traveler_count: 2,
      remark: '市级教研会',
      lines: [
        {
          travel_date: '2026-11-12',
          start_place: '本校',
          end_place: '市教育局',
          purpose: '参加教研培训',
          days: 2,
          transport_fee: 100,
          hotel_fee: 260,
          meal_allowance: 80,
          city_transport_fee: 40,
        },
      ],
    }),
  )
  assert.equal(createdTravel.status, 200)
  const travelUid = createdTravel.body.uid as string

  // 1. Preview detects missing bank card for first person "张虚构"
  const prevMissing = await request(
    app,
    'POST',
    `${base}/batches/travel/preview`,
    { ...fin, ...json },
    body({
      applicationUids: [travelUid],
      date: '2026-11-20',
      subjectSelections: { [travelUid]: '培训费' },
    }),
  )
  assert.equal(prevMissing.status, 200)
  assert.equal(prevMissing.body.missingBanks.length, 1)
  assert.equal(prevMissing.body.missingBanks[0].payeeName, '张虚构')
  assert.match(prevMissing.body.detailRows[0].remark, /同行：李同行/)

  // 2. Quick-fill missing bank card & retry preview -> confirm
  const quickFill = await request(
    app,
    'POST',
    `${base}/bank-accounts/quick-fill`,
    { ...fin, ...json },
    body({
      rows: [{ payeeName: '张虚构', payeeBank: '江苏银行虚构支行', payeeAccount: '6230520099887766554' }],
    }),
  )
  assert.equal(quickFill.status, 200)

  const prevReady = await request(
    app,
    'POST',
    `${base}/batches/travel/preview`,
    { ...fin, ...json },
    body({
      applicationUids: [travelUid],
      date: '2026-11-20',
      subjectSelections: { [travelUid]: '培训费' },
    }),
  )
  assert.equal(prevReady.body.missingBanks.length, 0)
  assert.equal(prevReady.body.detailRows[0].payeeAccount, '6230520099887766554')

  const confirmed = await request(
    app,
    'POST',
    `${base}/batches/travel/confirm`,
    { ...fin, ...json },
    body({
      applicationUids: [travelUid],
      date: '2026-11-20',
      batchNo: prevReady.body.batchNo,
      expectedFingerprint: prevReady.body.reportFingerprint,
      subjectSelections: { [travelUid]: '培训费' },
    }),
  )
  assert.equal(confirmed.status, 201)

  // Travel application is now locked against deletion until batch is reverted
  const delLocked = await request(app, 'DELETE', `/api/schools/s1/travel/applications/${travelUid}`, { ...fin, Origin: origin })
  assert.equal(delLocked.status, 400)
  assert.match(delLocked.body.message, /撤销该批次/)

  // Revert travel batch -> travel application returns to registered and can be edited/deleted again
  const reverted = await request(app, 'POST', `${base}/batches/${prevReady.body.batchNo}/revert`, { ...fin, ...json }, body({}))
  assert.equal(reverted.status, 200)
  const travelAfter = await request(app, 'GET', `/api/schools/s1/travel/applications/${travelUid}`, fin)
  assert.equal(travelAfter.body.status, 'registered')
  assert.equal(travelAfter.body.batchNo, '')
})

test('WeChat mini-program captures sync into workbench while desktop invoice & travel pull endpoints are retired at migration 039', async t => {
  const { app, invoiceDb, login } = await setupReimburseEnv(t)
  const fin = await login('full_fin')
  const base = '/api/schools/s1/reimbursement'

  // Seed legacy fpgl_units and two captures (one pending, one already desktop-imported)
  const nowIso = '2026-11-19T08:00:00.000Z'
  invoiceDb
    .prepare("INSERT INTO fpgl_units (id, name, code, status, created_at, updated_at) VALUES ('unt_100001', '虚构第一小学', '100001', 'active', ?, ?)")
    .run(nowIso, nowIso)
  invoiceDb
    .prepare(`
      INSERT INTO fpgl_invoice_captures (
        id, tenant_id, created_by, source, status, invoice_no, issue_date, total_amount, seller_name,
        client_request_id, desktop_invoice_id, version, created_at, updated_at
      ) VALUES
        ('cap_pending_1', 'unt_100001', 'mp_u1', 'mini_program', 'pending', '99001122', '2026-11-15', 360.5, '虚构书店', 'req_1', NULL, 1, ?, ?),
        ('cap_imported_2', 'unt_100001', 'mp_u1', 'mini_program', 'imported', '99001133', '2026-11-15', 500.0, '旧已入账书店', 'req_2', 'desk_88', 1, ?, ?)
    `)
    .run(nowIso, nowIso, nowIso, nowIso)

  const syncRes = await request(app, 'POST', `${base}/invoices/sync-mobile`, { ...fin, ...json }, body({}))
  assert.equal(syncRes.status, 200)
  assert.equal(syncRes.body.syncedInvoices, 1)

  const list = await request(app, 'GET', `${base}/invoices?status=pending`, fin)
  assert.equal(list.body.items.length, 1)
  assert.equal(list.body.items[0].invoice_no, '99001122')

  // Desktop pull endpoints are retired at migration 039 to prevent double-accounting
  const deskInvoicePull = await request(app, 'GET', '/api/fpgl/desktop/invoice-captures/pull', {
    Authorization: `Bearer ${desktopToken}`,
  })
  assert.deepEqual([deskInvoicePull.status, deskInvoicePull.body.error], [403, 'desktop_reimbursement_retired'])

  const deskTravelPull = await request(app, 'GET', '/api/integration/applications', {
    Authorization: `Bearer ${travelToken}`,
  })
  assert.equal(deskTravelPull.status, 403)
  assert.match(String(deskTravelPull.body.error), /报账业务已迁至服务中台网页端/)

  // Print layout settings persist per school
  const savedSet = await request(
    app,
    'PUT',
    `${base}/settings`,
    { ...fin, ...json },
    body({ voucherPrintLayout: JSON.stringify({ mode: 'plain-a4-continuous', offsetXmm: 1.5, offsetYmm: -2 }) }),
  )
  assert.equal(savedSet.status, 200)
  assert.match(savedSet.body.settings.voucherPrintLayout, /plain-a4-continuous/)
})

test('migration 040 one-click finance separation splits cw (ledger) and xj (cashier), enforces 2A/3A workflow, and merges back cleanly', async t => {
  const { db, app, login } = await setupReimburseEnv(t)
  const base = '/api/schools/s2/reimbursement'
  const admin = await login('100002gl')

  // Initial state: combined single-person mode on 100002cw
  const beforeAcc = await request(app, 'GET', '/api/schools/s2/accounts', admin)
  assert.equal(beforeAcc.status, 200)
  assert.equal(beforeAcc.body.financeSeparation.available, true)
  assert.equal(beforeAcc.body.financeSeparation.separated, false)
  assert.equal(beforeAcc.body.financeSeparation.ledgerLoginName, '100002cw')
  assert.equal(beforeAcc.body.financeSeparation.suggestedCashierLoginName, '100002xj')

  // 1. Admin flips switch ON -> auto-creates 100002xj (cashier) and strips school_cashier from 100002cw (pure ledger)
  const turnOn = await request(
    app,
    'PUT',
    '/api/schools/s2/accounts/finance-separation',
    { ...admin, ...json },
    body({ separated: true }),
  )
  assert.equal(turnOn.status, 200)
  assert.equal(turnOn.body.financeSeparation.separated, true)
  assert.equal(turnOn.body.financeSeparation.cashierLoginName, '100002xj')
  assert.equal(turnOn.body.issued.loginName, '100002xj')
  assert.ok(turnOn.body.issued.initialPassword)

  // Clear must_change_password for test session login on 100002xj
  db.prepare("UPDATE auth_accounts SET must_change_password = 0 WHERE login_name = '100002xj'").run()
  const xj = await login('100002xj', turnOn.body.issued.initialPassword)
  const cw = await login('100002cw')

  // 2. Cashier (xj) registers an invoice & bank card, CANNOT execute reimbursement batch
  const invCreated = await request(
    app,
    'POST',
    `${base}/invoices`,
    { ...xj, ...json },
    body({
      payee_type: 'vendor',
      payee_name: '虚构印刷厂',
      payee_bank: '工商银行虚构支行',
      payee_account: '6222020012345678901',
      invoice_date: '2026-11-18',
      reimbursement_subject: '办公费',
      pay_amount: 480,
      invoice_no: '26320000999900001111',
    }),
  )
  assert.equal(invCreated.status, 201)
  const invUid = invCreated.body.uid as string

  // Cashier cannot generate invoice reimbursement batch
  const xjBatchAttempt = await request(
    app,
    'POST',
    `${base}/batches/invoice/preview`,
    { ...xj, ...json },
    body({ invoiceUids: [invUid], date: '2026-11-20' }),
  )
  assert.equal(xjBatchAttempt.status, 403)

  // 3. Pure Ledger (cw): CANNOT create or delete raw invoice, CAN edit subject/summary (2A), and CAN execute batch
  assert.equal(
    (await request(app, 'POST', `${base}/invoices`, { ...cw, ...json }, body({ payee_name: '甲', invoice_date: '2026-11-18', reimbursement_subject: '办公费', pay_amount: 10 }))).status,
    403,
  )
  assert.equal((await request(app, 'DELETE', `${base}/invoices/${invUid}`, { ...cw, Origin: origin })).status, 403)

  const cwEdit = await request(
    app,
    'PUT',
    `${base}/invoices/${invUid}`,
    { ...cw, ...json },
    body({ reimbursement_subject: '印刷费', summary: '支付试卷印刷费' }),
  )
  assert.equal(cwEdit.status, 200)
  assert.equal(cwEdit.body.reimbursement_subject, '印刷费')

  const cwPreview = await request(
    app,
    'POST',
    `${base}/batches/invoice/preview`,
    { ...cw, ...json },
    body({ invoiceUids: [invUid], date: '2026-11-20' }),
  )
  assert.equal(cwPreview.status, 200)
  const cwConfirm = await request(
    app,
    'POST',
    `${base}/batches/invoice/confirm`,
    { ...cw, ...json },
    body({
      invoiceUids: [invUid],
      date: '2026-11-20',
      batchNo: cwPreview.body.batchNo,
      expectedFingerprint: cwPreview.body.reportFingerprint,
    }),
  )
  assert.equal(cwConfirm.status, 201)

  // Cashier can view archived batches by year read-only, but cannot revert
  const xjBatches = await request(app, 'GET', `${base}/batches?year=2026`, xj)
  assert.equal(xjBatches.status, 200)
  assert.equal(xjBatches.body.items.length, 1)
  assert.equal((await request(app, 'POST', `${base}/batches/${cwPreview.body.batchNo}/revert`, { ...xj, ...json }, body({}))).status, 403)

  // 4. Travel preliminary check (3A): pure ledger cw is blocked until cashier xj marks travel item checked
  const travelSettings = await request(app, 'GET', '/api/schools/s2/travel/settings', xj)
  const qrSlug = travelSettings.body.qrSlug as string
  const pubTravel = await request(
    app,
    'POST',
    '/api/public/travel/applications',
    json,
    body({
      school_slug: qrSlug,
      applicant_name: '王虚构',
      department: '教导处',
      transport: '汽车',
      lines: [
        {
          travel_date: '2026-11-18',
          start_place: '本校',
          end_place: '市局',
          purpose: '教研会议',
          days: 1,
          allowance_standard: 80,
          transport_fee: 40,
        },
      ],
    }),
  )
  assert.equal(pubTravel.status, 200)
  const travelUid = pubTravel.body.uid as string
  await request(
    app,
    'POST',
    `${base}/bank-accounts`,
    { ...xj, ...json },
    body({ payee_name: '王虚构', payee_bank: '农业银行虚构支行', payee_account: '6228480098765432100' }),
  )

  // Pure ledger cw attempts travel batch BEFORE cashier preliminary check -> blocked with clear message
  const beforeCheck = await request(
    app,
    'POST',
    `${base}/batches/travel/preview`,
    { ...cw, ...json },
    body({ applicationUids: [travelUid], date: '2026-11-20' }),
  )
  assert.equal(beforeCheck.status, 400)
  assert.match(beforeCheck.body.message, /初审通过/)

  // Cashier xj marks preliminary check passed -> pure ledger cw succeeds!
  const checkRes = await request(
    app,
    'POST',
    '/api/schools/s2/travel/applications/preliminary-check',
    { ...xj, ...json },
    body({ uids: [travelUid], checked: true }),
  )
  assert.equal(checkRes.status, 200)
  assert.equal(checkRes.body.updatedCount, 1)

  const editedTrip = body({ applicant_name: '王虚构', lines: [{ travel_date: '2026-11-18', start_place: '本校',
    end_place: '市局', purpose: '教研会议', days: 1, transport_fee: 120 }] })
  const tripPath = '/api/schools/s2/travel/applications'
  assert.equal((await request(app, 'PUT', tripPath + '/' + travelUid, { ...cw, ...json }, editedTrip)).status, 403)
  const edited = await request(app, 'PUT', tripPath + '/' + travelUid, { ...xj, ...json }, editedTrip)
  assert.equal(edited.status, 200)
  assert.equal(edited.body.status, 'registered')
  assert.equal(edited.body.approvedAt, null)
  assert.ok(edited.body.logs.some((log: { decision: string }) => log.decision === 'uncheck'))
  const staleApproval = await request(app, 'POST', `${base}/batches/travel/preview`, { ...cw, ...json },
    body({ applicationUids: [travelUid], date: '2026-11-20' }))
  assert.equal(staleApproval.status, 400)
  assert.match(staleApproval.body.message, /初审通过/)
  assert.equal((await request(app, 'POST', tripPath + '/preliminary-check', { ...xj, ...json },
    body({ uids: [travelUid], checked: true }))).status, 200)
  const afterCheck = await request(
    app,
    'POST',
    `${base}/batches/travel/preview`,
    { ...cw, ...json },
    body({ applicationUids: [travelUid], date: '2026-11-20' }),
  )
  assert.equal(afterCheck.status, 200)

  // 5. Admin flips switch OFF -> merges school_cashier back to 100002cw and disables 100002xj
  const turnOff = await request(
    app,
    'PUT',
    '/api/schools/s2/accounts/finance-separation',
    { ...admin, ...json },
    body({ separated: false }),
  )
  assert.equal(turnOff.status, 200)
  assert.equal(turnOff.body.financeSeparation.separated, false)
  assert.equal(turnOff.body.financeSeparation.cashierDisabled, true)
})
