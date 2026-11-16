import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildBureauReportTables } from '../src/web/bureau-report-tables.js'

test('expense detail matches periods by category key and keeps archived strings and explicit zeros', () => {
  const input = {
    current: { rows: [
      { key: 'food', label: '伙食材料', amount: '001.2300', student: 0, other: '-0.010' },
      { key: 'other', label: '其他项目', amount: 0 },
    ] },
    cumulative: {
      late: { label: '仅累计', amount: '12.30' },
      food: { amount: '9,999.99', teacher: '.50' },
    },
  }
  const copy = structuredClone(input)
  const [table] = buildBureauReportTables('expense_detail', input)
  assert.equal(table.columns.length, 9)
  assert.deepEqual(table.rows, [
    ['伙食材料', '001.2300', '0', null, '-0.010', '9,999.99', null, '.50', null],
    ['其他项目', '0', null, null, null, null, null, null, null],
    ['仅累计', null, null, null, null, '12.30', null, null, null],
  ])
  assert.deepEqual(input, copy)
})

test('income detail retains category values and the private-school summary with its legacy alias', () => {
  const result = buildBureauReportTables('income_expense', {
    current: { income: { student: '1.00', teacher: 0 }, private_school: { total_income: '100', surplus: '-5.00' } },
    cumulative: { income: { student: '10.00', other: '20.000' }, simplified_report: { total_expense: '105.00' } },
  })
  assert.equal(result.length, 2)
  assert.deepEqual(result[0].rows, [
    ['运营收入 · 学生', '1.00', '10.00'], ['运营收入 · 教职工', '0', null], ['运营收入 · 其他', null, '20.000'],
  ])
  assert.deepEqual(result[1].rows, [
    ['总收入', '100', null], ['总支出', null, '105.00'], ['结余', '-5.00', null],
  ])
})

test('meal detail shows separate archived payees and the refund meal count without deriving totals', () => {
  const [table] = buildBureauReportTables('meal_fee', {
    current: { opening_balance: '0.00', payments_school: '5.00', payments_vendor: '7.50', refund_meals: 2 },
    cumulative: { payments_vendor: '20.00', closing_balance: '001.30' },
  })
  assert.deepEqual(table.rows, [
    ['期初余额', '0.00', null], ['支付学校食堂', '5.00', null], ['支付供餐单位', '7.50', '20.00'],
    ['退费餐次', '2', null], ['期末余额', null, '001.30'],
  ])
})

test('balance detail preserves leading zero codes, archived row order and explicit zero flow fields', () => {
  const [full] = buildBureauReportTables('balance_sheet', [
    { account_code: '00302', account_name: '明细', opening_debit: 0, closing_debit: '000.70' },
    { account_code: '003', account_name: '父科目', closing_credit: '-0.010' },
  ])
  assert.equal(full.columns.length, 8)
  assert.deepEqual(full.rows, [
    ['00302', '明细', '0', null, null, null, '000.70', null],
    ['003', '父科目', null, null, null, null, null, '-0.010'],
  ])
  const [closingOnly] = buildBureauReportTables('balance_sheet', [{ account_code: '001', closing_credit: '5' }])
  assert.equal(closingOnly.columns.length, 4)
  assert.deepEqual(closingOnly.rows, [['001', null, null, '5']])
})

test('ambiguous category keys, unsupported shapes and empty sections do not produce misleading tables', () => {
  assert.deepEqual(buildBureauReportTables('expense_detail', { current: { rows: [
    { key: 'duplicate', amount: 1 }, { key: 'duplicate', amount: 2 },
  ] } }), [])
  assert.deepEqual(buildBureauReportTables('expense_detail', { unfamiliar: { figure: '3.00' } }), [])
  assert.deepEqual(buildBureauReportTables('income_expense', [{ legacy_payload: 'not classified' }]), [])
  assert.deepEqual(buildBureauReportTables('meal_fee', {}), [])
  assert.deepEqual(buildBureauReportTables('balance_sheet', [1, 2]), [])
})
