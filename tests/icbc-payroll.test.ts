import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import AdmZip from 'adm-zip'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { buildIcbcXlsBuffer, ICBC_HEADERS, ICBC_INSTRUCTION_NOTE, ICBC_SHEET_NAME } from '../src/server/people/icbc-xls-writer.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createHrSelfService } from '../src/server/people/self-service.js'
import { readXlsWorkbook } from '../src/server/people/xls-reader.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { luhnCheck, validateIcbcCardNumber, validateIcbcRemark } from '../src/shared/icbc-payroll.js'
import { request } from './support/http-fixture.js'

const origin = 'https://icbc-payroll-fixture.invalid'
const regionUid = 'icbc-fixture'
const day = 86_400_000
const now2026 = Date.parse('2026-12-19T09:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

// Helper: generates a synthetically valid 19-digit Luhn card number from an 18-digit prefix.
function makeSyntheticCard(prefix18: string): string {
  assert.equal(prefix18.length, 18)
  for (let d = 0; d <= 9; d += 1) {
    const candidate = prefix18 + String(d)
    if (luhnCheck(candidate)) return candidate
  }
  throw new Error('Could not build synthetic Luhn card')
}

// Synthetic valid 19-digit ICBC debit cards (test fixtures only).
const cardA1 = makeSyntheticCard('622202100100000001')
const cardA2 = makeSyntheticCard('622202100100000002')
const cardB1 = makeSyntheticCard('621226100100000003')
const cardC1 = makeSyntheticCard('621558100100000004')
const cardDup1 = makeSyntheticCard('622208100100000005')
const cardDup2 = makeSyntheticCard('622208100100000006')
const cardUncommonBin = makeSyntheticCard('629999100100000007')

// Synthetic valid 18-digit GB 11643-1999 test ID numbers only.
const idTeacherA = '110101198501010017'
const idContractB = '110101199002020020'
const idDup1 = '11010119880303003X'
const idDup2 = '110101199504040048'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  const attachDir = mkdtempSync(join(tmpdir(), 'icbc-payroll-test-'))
  t.after(() => {
    db.close()
    rmSync(attachDir, { recursive: true, force: true })
  })

  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构实验中学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880021' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'u', id: 'cashier1' },
        loginName: 'cashier1', displayName: '虚构现金', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_cashier' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'ledger1' },
        loginName: 'ledger1', displayName: '虚构总账', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_ledger' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'hr1' },
        loginName: 'hr1', displayName: '虚构人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'fin1' },
        loginName: 'fin1', displayName: '虚构工资', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'pA' }, schoolSource: schoolSrc('1'), name: '虚构甲', identity: idTeacherA },
      { source: { system: 'fixture', table: 'p', id: 'pD1' }, schoolSource: schoolSrc('1'), name: '重名老师', identity: idDup1 },
      { source: { system: 'fixture', table: 'p', id: 'pD2' }, schoolSource: schoolSrc('1'), name: '重名老师', identity: idDup2 },
    ],
  }, keys, now2026, 'fixture')

  const app = createPlatformApp({
    db,
    trustedOrigin: origin,
    sessionTtlMs: day,
    now: () => now2026,
    hr: true,
    travel: true,
    attachmentDir: attachDir,
    identityKeys: keys,
  })

  const headersFor = async (loginName: string) => {
    const s = await startSession(db, loginName, password, now2026, day)
    assert.ok(s)
    return { Cookie: '__Host-platform_session=' + s.token, Origin: origin, 'Content-Type': 'application/json' }
  }
  const slug = createHrSelfService(db, { now: () => now2026, keys }).getSettings('s1').slug

  return {
    db, app, keys, slug, attachDir,
    cashierHeaders: await headersFor('cashier1'),
    ledgerHeaders: await headersFor('ledger1'),
    hrHeaders: await headersFor('hr1'),
    finHeaders: await headersFor('fin1'),
  }
}

test('ICBC card validation: rejects 0-prefix e-CNY, scientific notation, numeric precision loss, bad Luhn, and checks BIN & GBK remark', () => {
  // 0-prefix digital RMB wallet rejected with exact business guidance.
  const eCny = validateIcbcCardNumber('0012345678901234567')
  assert.equal(eCny.ok, false)
  assert.match(eCny.error!, /数字人民币/)

  // Scientific notation & numeric Excel cells rejected.
  assert.equal(validateIcbcCardNumber('6.22202E+18').ok, false)
  assert.equal(validateIcbcCardNumber(cardA1, { isNumericCell: true }).ok, false)

  // Length != 19, non-62 prefix, and bad Luhn check digit rejected.
  assert.equal(validateIcbcCardNumber('622202100100000001').ok, false)
  assert.equal(validateIcbcCardNumber('4222021001000000014').ok, false)
  const badLuhn = cardA1.slice(0, 18) + String((Number(cardA1[18]) + 1) % 10)
  assert.equal(validateIcbcCardNumber(badLuhn).ok, false)

  // Valid ICBC card with spaces/dashes stripped passes cleanly without warning.
  const spaced = `${cardA1.slice(0, 4)}-${cardA1.slice(4, 8)} ${cardA1.slice(8)}`
  const ok = validateIcbcCardNumber(spaced)
  assert.equal(ok.ok, true)
  assert.equal(ok.cardNo, cardA1)
  assert.equal(ok.warning, undefined)

  // Valid Luhn card with uncommon BIN passes with warning (does not falsely block).
  const uncommon = validateIcbcCardNumber(cardUncommonBin)
  assert.equal(uncommon.ok, true)
  assert.match(uncommon.warning!, /629999/)

  // GBK remark <= 12 bytes validation.
  assert.equal(validateIcbcRemark('工作量补助').ok, true)
  assert.equal(validateIcbcRemark('工作量补助').bytes, 10)
  assert.equal(validateIcbcRemark('补助2026').bytes, 8)
  assert.equal(validateIcbcRemark('九月工作量补助').ok, false)
  assert.equal(validateIcbcRemark('补助😀').ok, false)
})

test('teacher self-service card update: auto-saves with immutable log, supports contract staff with ID, blocks card collision & role bypass', async t => {
  const { db, app, slug, cashierHeaders, hrHeaders, finHeaders } = await setup(t)

  // Non-cashier/non-ledger roles (school_hr, standalone school_finance) cannot access finance ICBC routes.
  assert.equal((await request(app, 'GET', '/api/schools/s1/icbc-payroll/cards', hrHeaders)).status, 403)
  assert.equal((await request(app, 'GET', '/api/schools/s1/icbc-payroll/cards', finHeaders)).status, 403)

  // Print forms setting defaults to false and persists toggle.
  const defSet = await request(app, 'GET', '/api/schools/s1/icbc-payroll/settings', cashierHeaders)
  assert.equal(defSet.status, 200)
  assert.equal((defSet.body as { printFormsEnabled: boolean }).printFormsEnabled, false)

  const onSet = await request(app, 'PUT', '/api/schools/s1/icbc-payroll/settings', cashierHeaders, JSON.stringify({ printFormsEnabled: true }))
  assert.equal(onSet.status, 200)
  assert.equal((onSet.body as { printFormsEnabled: boolean }).printFormsEnabled, true)

  const offSet = await request(app, 'PUT', '/api/schools/s1/icbc-payroll/settings', cashierHeaders, JSON.stringify({ printFormsEnabled: false }))
  assert.equal(offSet.status, 200)
  assert.equal((offSet.body as { printFormsEnabled: boolean }).printFormsEnabled, false)

  // HR-enrolled teacher verifies and auto-saves own card (first registration + update).
  const q1 = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '虚构甲', identity: idTeacherA }))
  assert.equal(q1.status, 200)
  assert.equal((q1.body as { bankCard: unknown }).bankCard, null)

  const badCard = await request(app, 'POST', '/api/public/hr/bank-card', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '虚构甲', identity: idTeacherA, cardNo: '0012345678901234567' }))
  assert.equal(badCard.status, 400)

  const save1 = await request(app, 'POST', '/api/public/hr/bank-card', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '虚构甲', identity: idTeacherA, cardNo: cardA1 }))
  assert.equal(save1.status, 200)
  assert.equal((save1.body as { bankCard: { cardNo: string } }).bankCard.cardNo, cardA1)

  const save2 = await request(app, 'POST', '/api/public/hr/bank-card', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '虚构甲', identity: idTeacherA, cardNo: cardA2 }))
  assert.equal(save2.status, 200)
  assert.equal((save2.body as { bankCard: { cardNo: string } }).bankCard.cardNo, cardA2)

  // Contract/temporary teacher (not in people_persons) added by cashier with 18-digit ID can also self-verify and update own card!
  const addContract = await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards', cashierHeaders, JSON.stringify({
    teacherName: '校聘乙',
    cardNo: cardB1,
    identity: idContractB,
    remark: '校聘保安',
  }))
  assert.equal(addContract.status, 200)

  const qContract = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '校聘乙', identity: idContractB }))
  assert.equal(qContract.status, 200)
  assert.equal((qContract.body as { payrollOnly: boolean; bankCard: { cardNo: string } }).payrollOnly, true)
  assert.equal((qContract.body as { bankCard: { cardNo: string } }).bankCard.cardNo, cardB1)

  // Self-service rejects using another teacher's card number (cardA2 belongs to 虚构甲).
  const collide = await request(app, 'POST', '/api/public/hr/bank-card', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '校聘乙', identity: idContractB, cardNo: cardA2 }))
  assert.equal(collide.status, 409)

  // Contract teacher updates to own new card C1 -> auto-saves!
  const contractUpdate = await request(app, 'POST', '/api/public/hr/bank-card', { 'Content-Type': 'application/json' }, JSON.stringify({ slug, name: '校聘乙', identity: idContractB, cardNo: cardC1 }))
  assert.equal(contractUpdate.status, 200)
  assert.equal((contractUpdate.body as { bankCard: { cardNo: string } }).bankCard.cardNo, cardC1)

  // Audit logs record every change with old -> new card, and DB triggers enforce immutability.
  const logsRes = await request(app, 'GET', '/api/schools/s1/icbc-payroll/cards/logs', cashierHeaders)
  assert.equal(logsRes.status, 200)
  const logs = (logsRes.body as { logs: { teacherName: string; oldCardNo: string | null; newCardNo: string; source: string }[] }).logs
  assert.equal(logs.length, 4)
  assert.equal(logs.some(l => l.teacherName === '虚构甲' && l.oldCardNo === cardA1 && l.newCardNo === cardA2 && l.source === 'teacher_self'), true)
  assert.equal(logs.some(l => l.teacherName === '校聘乙' && l.oldCardNo === cardB1 && l.newCardNo === cardC1 && l.source === 'teacher_self'), true)

  assert.throws(() => {
    db.prepare('DELETE FROM fin_teacher_bank_card_logs').run()
  }, /immutable/)
})

test('card master batch import (valid in + invalid rows export) and master export .xlsx', async t => {
  const { app, ledgerHeaders } = await setup(t)

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('银行卡主库')
  ws.addRow(['序号', '姓名', '工行卡号', '备注'])
  const r1 = ws.addRow([1, '虚构甲', cardA1, '在编'])
  r1.getCell(3).numFmt = '@'
  const r2 = ws.addRow([2, '临聘丙', cardC1, '临聘'])
  r2.getCell(3).numFmt = '@'
  // Invalid row 1: 0-prefix digital RMB wallet
  const r3 = ws.addRow([3, '数币错行', '0012345678901234567', ''])
  r3.getCell(3).numFmt = '@'
  // Invalid row 2: numeric cell (loses precision in Excel)
  ws.addRow([4, '数值丢精度', 6.222021001000001e18, ''])
  // Invalid row 3: bad Luhn
  const r5 = ws.addRow([5, '校验位错', cardB1.slice(0, 18) + String((Number(cardB1[18]) + 1) % 10), ''])
  r5.getCell(3).numFmt = '@'

  const buf = Buffer.from(await wb.xlsx.writeBuffer())
  const imported = await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards/import', ledgerHeaders, JSON.stringify({
    fileName: '银行卡主库.xlsx',
    fileBase64: buf.toString('base64'),
  }))
  assert.equal(imported.status, 200)
  const summary = imported.body as {
    insertedCount: number; updatedCount: number; invalidCount: number
    invalidRows: { teacherName: string; reason: string }[]
  }
  assert.equal(summary.insertedCount, 2)
  assert.equal(summary.invalidCount, 3)
  assert.ok(summary.invalidRows.some(r => r.teacherName === '数币错行' && /数字人民币/.test(r.reason)))
  assert.ok(summary.invalidRows.some(r => r.teacherName === '数值丢精度' && /数值|科学计数法/.test(r.reason)))
  assert.ok(summary.invalidRows.some(r => r.teacherName === '校验位错' && /校验位/.test(r.reason)))

  // Export invalid rows fix workbook and reload via ExcelJS.
  const errExport = await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards/import-errors-xlsx', ledgerHeaders, JSON.stringify({
    invalidRows: summary.invalidRows,
  }))
  assert.equal(errExport.status, 200)
  const errWb = new ExcelJS.Workbook()
  await errWb.xlsx.load(errExport.body as unknown as Parameters<typeof errWb.xlsx.load>[0])
  assert.equal(errWb.worksheets[0]!.rowCount, 4) // header + 3 invalid rows

  // Export master card workbook and confirm text "@" formatting on card column.
  const masterExport = await request(app, 'GET', '/api/schools/s1/icbc-payroll/cards/export', ledgerHeaders)
  assert.equal(masterExport.status, 200)
  const outWb = new ExcelJS.Workbook()
  await outWb.xlsx.load(masterExport.body as unknown as Parameters<typeof outWb.xlsx.load>[0])
  const outSheet = outWb.worksheets[0]!
  assert.equal(outSheet.rowCount, 3) // header + 2 valid cards
  assert.equal(outSheet.getRow(2).getCell(3).numFmt, '@')
})

test('multi-format workload recognition, merge/split/drop-zero, ambiguous name handling, BIFF8 .xls readback, and zip archive', async t => {
  const { app, cashierHeaders } = await setup(t)

  // Seed cards: 虚构甲 (cardA1), 校聘乙 (cardB1), and TWO duplicate-name teachers 重名老师 (cardDup1 & cardDup2).
  await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards', cashierHeaders, JSON.stringify({ teacherName: '虚构甲', cardNo: cardA1 }))
  await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards', cashierHeaders, JSON.stringify({ teacherName: '校聘乙', cardNo: cardB1 }))
  const d1 = await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards', cashierHeaders, JSON.stringify({ teacherName: '重名老师', cardNo: cardDup1, identity: idDup1, remark: '高一语文' }))
  await request(app, 'POST', '/api/schools/s1/icbc-payroll/cards', cashierHeaders, JSON.stringify({ teacherName: '重名老师', cardNo: cardDup2, identity: idDup2, remark: '高三数学' }))
  const dup1Uid = (d1.body as { card: { uid: string } }).card.uid

  // File 1: Main-campus monthly workload .xlsx with penalty sheet "签批格式", uncached SUM formula, and rightmost 合计 column.
  const wb1 = new ExcelJS.Workbook()
  const penaltySheet = wb1.addWorksheet('签批格式')
  penaltySheet.addRow(['姓名', '合计'])
  penaltySheet.addRow(['审批人', 999])

  const mainSheet = wb1.addWorksheet('发放明细')
  mainSheet.addRow(['2026年11月本部工作量明细表'])
  mainSheet.addRow(['序号', '姓名', '课时小计', '晚自习', '合计'])
  mainSheet.addRow([1, '虚构甲', 300.5, 200, { formula: 'SUM(C3:D3)' }]) // uncached formula -> 500.50
  mainSheet.addRow([2, '零元老师', 0, 0, 0])
  mainSheet.addRow([3, '缺卡老师', 120.25, 0, 120.25])
  mainSheet.addRow([4, '重名老师', 80, 20, 100])
  mainSheet.addRow(['合计', '', 500.75, 220, 720.75])
  mainSheet.addRow(['制表人：张三'])
  const buf1 = Buffer.from(await wb1.xlsx.writeBuffer())

  // File 2: Simple tutoring .xls (BIFF8!) containing another row for 虚构甲 + 校聘乙.
  const xls2 = buildIcbcXlsBuffer([
    { name: '虚构甲', cardNo: '', amountCents: 19950, remark: '' }, // 199.50 -> merged with 500.50 = 700.00!
    { name: '校聘乙', cardNo: '', amountCents: 30000, remark: '' }, // 300.00
  ])

  const ins1 = await request(app, 'POST', '/api/schools/s1/icbc-payroll/workloads/inspect', cashierHeaders, JSON.stringify({
    fileName: '11月本部工作量.xlsx',
    fileBase64: buf1.toString('base64'),
  }))
  assert.equal(ins1.status, 200)
  const f1 = ins1.body as { selectedSheet: string; selectedAmountCol: number; rowCount: number; totalAmount: string; entries: unknown[]; amountErrors: unknown[] }
  assert.equal(f1.selectedSheet, '发放明细')
  assert.equal(f1.selectedAmountCol, 4) // rightmost '合计'
  assert.equal(f1.rowCount, 4) // skipped 合计 & 制表人
  assert.equal(f1.totalAmount, '720.75')
  assert.equal(f1.amountErrors.length, 0)

  const ins2 = await request(app, 'POST', '/api/schools/s1/icbc-payroll/workloads/inspect', cashierHeaders, JSON.stringify({
    fileName: '早晚辅导.xls',
    fileBase64: xls2.toString('base64'),
  }))
  assert.equal(ins2.status, 200)
  const f2 = ins2.body as { selectedSheet: string; rowCount: number; totalAmount: string; entries: unknown[]; amountErrors: unknown[] }
  assert.equal(f2.selectedSheet, ICBC_SHEET_NAME)
  assert.equal(f2.rowCount, 2)
  assert.equal(f2.totalAmount, '499.50')

  const filesPayload = [
    { fileName: '11月本部工作量.xlsx', selectedSheet: f1.selectedSheet, selectedNameCol: 1, selectedAmountCol: 4, entries: f1.entries, fileBase64: buf1.toString('base64') },
    { fileName: '早晚辅导.xls', selectedSheet: f2.selectedSheet, selectedNameCol: 0, selectedAmountCol: 2, entries: f2.entries, fileBase64: xls2.toString('base64') },
  ]

  // Preview WITHOUT resolving duplicate name -> flags 重名老师 in ambiguousPeople (never silently picks card 1!).
  const pv1 = await request(app, 'POST', '/api/schools/s1/icbc-payroll/batches/preview', cashierHeaders, JSON.stringify({
    files: filesPayload,
    options: { combineFiles: true, mergeByPerson: true, dropZero: true, remark: '工作量补助' },
  }))
  assert.equal(pv1.status, 200)
  const preview1 = pv1.body as {
    totalRows: number; totalAmount: string
    droppedZeros: { teacherName: string }[]
    ambiguousPeople: { teacherName: string; candidates: unknown[] }[]
    missingPeople: { teacherName: string; reason: string }[]
  }
  assert.equal(preview1.totalRows, 4) // 虚构甲(merged 700), 缺卡老师(120.25), 重名老师(100), 校聘乙(300)
  assert.equal(preview1.totalAmount, '1220.25') // 720.75 + 499.50 exact!
  assert.equal(preview1.droppedZeros.length, 1)
  assert.equal(preview1.droppedZeros[0]!.teacherName, '零元老师')
  assert.equal(preview1.ambiguousPeople.length, 1)
  assert.equal(preview1.ambiguousPeople[0]!.teacherName, '重名老师')
  assert.equal(preview1.ambiguousPeople[0]!.candidates.length, 2)

  // Generate combined .xls WITH ambiguousChoices resolved -> read generated BIFF8 .xls back via readXlsWorkbook!
  const gen1 = await request(app, 'POST', '/api/schools/s1/icbc-payroll/batches/generate', cashierHeaders, JSON.stringify({
    files: filesPayload,
    options: {
      batchTitle: '11月工作量汇总',
      combineFiles: true,
      mergeByPerson: true,
      dropZero: true,
      remark: '工作量补助',
      ambiguousChoices: { 重名老师: dup1Uid },
    },
  }))
  assert.equal(gen1.status, 200)
  const gen1Body = gen1.body as { batch: { uid: string; missingCount: number }; downloadFileName: string; downloadBase64: string }
  assert.equal(gen1Body.batch.missingCount, 1) // only 缺卡老师 missing now
  assert.match(gen1Body.downloadFileName, /\.xls$/)

  const xlsBuf = Buffer.from(gen1Body.downloadBase64, 'base64')
  const readBackSheets = readXlsWorkbook(xlsBuf)
  assert.equal(readBackSheets.length, 1)
  const rb = readBackSheets[0]!
  assert.equal(rb.name, ICBC_SHEET_NAME)
  for (let c = 0; c < ICBC_HEADERS.length; c += 1) {
    assert.equal(rb.getCellText(1, c + 1), ICBC_HEADERS[c])
  }
  assert.equal(rb.getCellText(2, 7), ICBC_INSTRUCTION_NOTE)

  // Row 2: 虚构甲 merged amount 700.00 with exact 19-digit cardA1
  assert.equal(rb.getCellText(2, 1), '虚构甲')
  assert.equal(rb.getCellText(2, 2), cardA1)
  assert.equal(rb.getCellText(2, 3), '700.00')
  assert.equal(rb.getCellText(2, 4), '工作量补助')
  // Row 3: 缺卡老师 blank card, 120.25
  assert.equal(rb.getCellText(3, 1), '缺卡老师')
  assert.equal(rb.getCellText(3, 2), '')
  assert.equal(rb.getCellText(3, 3), '120.25')
  // Row 4: 重名老师 resolved to cardDup1, 100.00
  assert.equal(rb.getCellText(4, 1), '重名老师')
  assert.equal(rb.getCellText(4, 2), cardDup1)
  assert.equal(rb.getCellText(4, 3), '100.00')
  // Row 5: 校聘乙 cardB1, 300.00
  assert.equal(rb.getCellText(5, 1), '校聘乙')
  assert.equal(rb.getCellText(5, 2), cardB1)
  assert.equal(rb.getCellText(5, 3), '300.00')
  // Row 6: empty after last valid row (no trailing data)
  assert.equal(rb.getCellText(6, 1), '')

  // Generate split-per-file (.zip) with mergeByPerson: false and download archived file via GET /batches/:uid/download.
  const genZip = await request(app, 'POST', '/api/schools/s1/icbc-payroll/batches/generate', cashierHeaders, JSON.stringify({
    files: filesPayload,
    options: { combineFiles: false, mergeByPerson: false, dropZero: true, remark: '补助' },
  }))
  assert.equal(genZip.status, 200)
  const zipBody = genZip.body as { batch: { uid: string }; downloadFileName: string; downloadBase64: string }
  assert.match(zipBody.downloadFileName, /\.zip$/)
  const zip = new AdmZip(Buffer.from(zipBody.downloadBase64, 'base64'))
  assert.equal(zip.getEntries().length, 2)

  const dl = await request(app, 'GET', `/api/schools/s1/icbc-payroll/batches/${zipBody.batch.uid}/download`, cashierHeaders)
  assert.equal(dl.status, 200)

  // Workload file with formula error (#REF!) strictly blocks generation.
  const wbErr = new ExcelJS.Workbook()
  const wsErr = wbErr.addWorksheet('发放明细')
  wsErr.addRow(['姓名', '实发金额'])
  wsErr.addRow(['虚构甲', '#REF!'])
  const bufErr = Buffer.from(await wbErr.xlsx.writeBuffer())
  const insErr = await request(app, 'POST', '/api/schools/s1/icbc-payroll/workloads/inspect', cashierHeaders, JSON.stringify({
    fileName: '错表.xlsx',
    fileBase64: bufErr.toString('base64'),
  }))
  assert.equal(insErr.status, 200)
  assert.equal((insErr.body as { amountErrors: unknown[] }).amountErrors.length, 1)

  const blocked = await request(app, 'POST', '/api/schools/s1/icbc-payroll/batches/generate', cashierHeaders, JSON.stringify({
    files: [{
      fileName: '错表.xlsx',
      selectedSheet: '发放明细',
      selectedNameCol: 0,
      selectedAmountCol: 1,
      entries: (insErr.body as { entries: unknown[] }).entries,
      amountErrors: (insErr.body as { amountErrors: unknown[] }).amountErrors,
    }],
    options: { combineFiles: true, mergeByPerson: false, dropZero: true },
  }))
  assert.equal(blocked.status, 400)
})
