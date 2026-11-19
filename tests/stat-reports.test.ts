import assert from 'node:assert/strict'
import { test } from 'node:test'
import ExcelJS from 'exceljs'
import { exportPivotXlsx, exportStatReportXlsx } from '../src/server/stats/export.js'
import { runPivot, type PivotTable } from '../src/server/stats/pivot.js'
import {
  drillStatReport,
  runStatReport,
  statReportDefs,
  type StatInputRow,
  type StatReportOptions,
} from '../src/server/stats/stat-reports.js'
import type { PivotConfig, StatReportResult } from '../src/shared/stats.js'

const schoolA = '虚构一小'
const schoolB = '虚构二中'
// 虚构证件号，地区码 000000，仅用于验证由证件号推出生日期。
const fictionalId = '000000198501010011'

const fixture: StatInputRow[] = [
  { school: schoolA, values: { 人员状态: '在职', 单位名称: schoolA, 姓名: '虚构甲', 性别: '女', 民族: '汉族', 政治面貌: '中共党员', 出生日期: '1990-05-01', 最高学历: '大学本科', 职级: '专技十级', 职称: '中小学一级教师', 工龄: '12', 乡镇工作年限: '3', 薪级: '20级' } },
  { school: schoolA, values: { 人员状态: '在职', 单位名称: schoolA, 姓名: '虚构乙', 性别: '男', 民族: '回族', 政治面貌: '群众', 出生日期: '', 身份证号码: fictionalId, 最高学历: '', 职级: '管理七级', 职称: '', 岗位职务: '副校长', 工龄: '', 参加工作时间: '2008-09', 乡镇工作年限: '' } },
  { school: schoolA, values: { 人员状态: '在职', 单位名称: schoolA, 姓名: '虚构丙', 性别: '女', 民族: '汉', 政治面貌: '中共预备党员', 出生日期: '1960-01-01', 最高学历: '大专', 职级: '工勤技能三级', 职称: '', 工龄: '40', 乡镇工作年限: '40' } },
  { school: schoolB, values: { 人员状态: '在职', 单位名称: schoolB, 姓名: '虚构丁', 性别: '男', 民族: '汉族', 政治面貌: '群众', 出生日期: '1998-03', 最高学历: '本科', 职级: '', 职称: '中小学高级教师', 工龄: '3', 乡镇工作年限: '3' } },
  { school: schoolB, values: { 人员状态: '在职', 单位名称: schoolB, 姓名: '虚构戊', 性别: '', 民族: '', 政治面貌: '', 出生日期: '', 最高学历: '博士研究生', 职级: '', 职称: '', 工龄: '' } },
  { school: schoolB, values: { 人员状态: '在职', 单位名称: schoolB, 姓名: '虚构己', 性别: '女', 民族: '汉族', 政治面貌: '共青团员', 出生日期: '1980-07-07', 最高学历: '中师', 职级: '专技12级', 职称: '中小学二级教师', 工龄: '20', 乡镇工作年限: '8' } },
  { school: schoolB, values: { 人员状态: '退休', 单位名称: schoolB, 姓名: '虚构庚', 性别: '女', 民族: '汉族', 政治面貌: '群众', 出生日期: '1955-01-01', 最高学历: '高中', 职级: '专技十级', 职称: '中小学一级教师', 工龄: '42' } },
]

const options: StatReportOptions = {
  asOf: '2026-11-18',
  generatedAt: '2026/11/18 09:00:00',
  educationHistory: [{ identityNumber: fictionalId, education: '硕士研究生', category: '最高学历' }],
}

function byKey(result: StatReportResult, key: string) {
  const found = result.rows.find(row => row.key === key)
  assert.ok(found, `missing row ${key}`)
  return found
}

test('all 17 statistics reports run and return rows and columns', () => {
  assert.equal(statReportDefs.length, 17)
  assert.equal(statReportDefs.filter(def => def.category === '政府样表').length, 6)
  assert.equal(statReportDefs.filter(def => def.category === '自由统计').length, 11)
  for (const def of statReportDefs) {
    const result = runStatReport(def.id, fixture, options)
    assert.equal(result.id, def.id)
    assert.equal(result.name, def.name)
    assert.ok(result.columns.length > 0, def.id)
    assert.ok(result.rows.length > 0, def.id)
    assert.equal(new Set(result.rows.map(row => row.key)).size, result.rows.length, `${def.id} row keys are unique`)
    for (const bySchool of [true, false]) assert.ok(runStatReport(def.id, fixture, { ...options, bySchool }).rows.length > 0)
  }
  assert.throws(() => runStatReport('no-such-report', fixture, options), /未知统计报表/)
  assert.throws(() => runStatReport('by-age', fixture, { asOf: '2026/11/18' }), /YYYY-MM-DD/)
})

test('by-gender counts follow the desktop metric rules and leave retired staff out', () => {
  const result = runStatReport('by-gender', fixture, options)
  assert.equal(result.dataCount, 6)
  assert.deepEqual(result.rows.map(row => row.label), ['总计', '女', '男', '（未填）'])
  assert.deepEqual(byKey(result, '总计').values, { 合计: 6, 男: 2, 女: 3, 汉族: 4, 少数民族: 1, 党员: 2, 非党员: 3 })
  assert.deepEqual(byKey(result, '女').values, { 合计: 3, 男: 0, 女: 3, 汉族: 3, 少数民族: 0, 党员: 2, 非党员: 1 })
  assert.equal(byKey(result, '（未填）').values.合计, 1)
})

test('by-education normalises spellings and fills the highest education from history', () => {
  const result = runStatReport('by-education', fixture, options)
  assert.deepEqual(
    result.rows.map(row => [row.label, row.values.合计]),
    [['总计', 6], ['大学本科', 2], ['硕士', 1], ['大学专科', 1], ['博士', 1], ['中专', 1]],
  )
  const withoutHistory = runStatReport('by-education', fixture, { asOf: options.asOf })
  assert.equal(byKey(withoutHistory, '（未填）').values.合计, 1)
})

test('by-age buckets use the asOf year and report unknown birth dates', () => {
  const result = runStatReport('by-age', fixture, options)
  assert.deepEqual(
    result.rows.map(row => [row.label, row.values.合计]),
    [['总计', 6], ['30及以下', 1], ['31-35', 0], ['36-40', 1], ['41-45', 1], ['46-50', 1], ['51-55', 0], ['56-60', 0], ['60以上', 1], ['出生日期未填', 1]],
  )
  const later = runStatReport('by-age', fixture, { ...options, asOf: '2031-01-01' })
  assert.equal(byKey(later, '31-35').values.合计, 1)
  const tenure = runStatReport('by-tenure', fixture, options)
  assert.equal(byKey(tenure, '16-20年').values.合计, 2, 'tenure 18 derived from 参加工作时间 plus tenure 20')
})

test('by-post-level groups by the normalised post level', () => {
  const result = runStatReport('by-post-level', fixture, options)
  assert.deepEqual(
    result.rows.map(row => [row.label, row.values.合计]),
    [['总计', 6], ['专技十级', 1], ['管理七级', 1], ['技术工三级', 1], ['专技十二级', 1], ['（未填）', 2]],
  )
})

test('gov-2 and gov-8 classify by post category and level', () => {
  const gov2 = runStatReport('gov-2-staff-basic', fixture, options)
  assert.equal(gov2.rows.length, 33)
  assert.deepEqual(byKey(gov2, '总计').values, {
    合计: 6, 女: 3, 少数民族: 1, 党员: 2,
    博士: 1, 硕士: 1, 本科: 2, 大专: 1, 中专: 1, 高中及以下: 0,
    '30及以下': 1, '31-35': 0, '36-40': 1, '41-45': 1, '46-50': 1, '51-55': 0, '56-60': 0, '60以上': 1,
  })
  assert.equal(byKey(gov2, '管理人员').values.合计, 1)
  assert.equal(byKey(gov2, '管理人员/7').values.合计, 1)
  assert.equal(byKey(gov2, '专业技术人员').values.合计, 3)
  assert.equal(byKey(gov2, '专业技术人员/7').values.合计, 1)
  assert.equal(byKey(gov2, '专业技术人员/10').values.合计, 1)
  assert.equal(byKey(gov2, '专业技术人员/12').values.合计, 1)
  assert.equal(byKey(gov2, '专业技术人员/1').isSectionHeader, true)
  assert.equal(byKey(gov2, '工勤技能人员/3').values.合计, 1)
  assert.equal(byKey(gov2, '其他/未识别').values.合计, 1)

  const gov8 = runStatReport('gov-8-position', fixture, options)
  assert.equal(gov8.rows.length, 32)
  assert.deepEqual(byKey(gov8, '总计').values, { 合计: 6, 教育: 6 })
  assert.deepEqual(byKey(gov8, '专业技术人员').values, { 合计: 3, 教育: 3 })
  assert.equal(byKey(gov8, '专业技术人员').label, '专业技术人员 小计')
  assert.deepEqual(byKey(gov8, '管理人员/7').values, { 合计: 1, 教育: 1 })
  assert.deepEqual(byKey(gov8, '工勤技能人员/3').values, { 合计: 1, 教育: 1 })

  const gov1208 = runStatReport('gov-1208-senior-title', fixture, options)
  assert.deepEqual(gov1208.rows.map(row => row.values.合计), [0, 1])
  const gov5 = runStatReport('gov-5-tech', fixture, options)
  assert.equal(gov5.dataCount, 3)
  assert.equal(byKey(gov5, '中小学教师').values.合计, 3)
})

test('bySchool adds one column per school and the school columns sum to the totals', () => {
  for (const id of statReportDefs.filter(def => def.category === '自由统计').map(def => def.id)) {
    const result = runStatReport(id, fixture, { ...options, bySchool: true })
    const schoolColumns = result.columns.filter(column => column.key.startsWith('school:'))
    assert.deepEqual(schoolColumns.map(column => column.label).sort(), [schoolA, schoolB].sort(), id)
    for (const row of result.rows) {
      const sum = schoolColumns.reduce((total, column) => total + Number(row.values[column.key]), 0)
      assert.equal(sum, row.values.合计, `${id} ${row.label}`)
    }
  }
  const gender = runStatReport('by-gender', fixture, { ...options, bySchool: true })
  assert.equal(byKey(gender, '女').values[`school:${schoolA}`], 2)
  assert.equal(byKey(gender, '女').values[`school:${schoolB}`], 1)
  const gov = runStatReport('gov-2-staff-basic', fixture, { ...options, bySchool: true })
  assert.equal(gov.columns.some(column => column.key.startsWith('school:')), false)
})

test('drill returns the indices of the matching input rows', () => {
  assert.deepEqual(drillStatReport('by-gender', '女', '合计', fixture, options).indices, [0, 2, 5])
  assert.deepEqual(drillStatReport('by-gender', '女', '党员', fixture, options).indices, [0, 2])
  const bySchool = drillStatReport('by-gender', '女', `school:${schoolB}`, fixture, { ...options, bySchool: true })
  assert.deepEqual(bySchool.indices, [5])
  assert.equal(bySchool.filterDesc, `性别 = 女 / ${schoolB}`)
  assert.deepEqual(drillStatReport('by-age', '36-40', undefined, fixture, options).indices, [0])
  assert.deepEqual(drillStatReport('by-age', '出生日期未填', undefined, fixture, options).indices, [4])
  assert.deepEqual(drillStatReport('by-education', '硕士', undefined, fixture, options).indices, [1])
  assert.deepEqual(drillStatReport('gov-2-staff-basic', '专业技术人员', '本科', fixture, options).indices, [0, 3])
  assert.deepEqual(drillStatReport('gov-3-classification', '总计', '专技12', fixture, options).indices, [5])
  assert.deepEqual(drillStatReport('gov-2-staff-basic', '专业技术人员/7', undefined, fixture, options).indices, [3])
  assert.deepEqual(drillStatReport('gov-8-position', '管理人员/7', '合计', fixture, options).indices, [1])
  assert.deepEqual(drillStatReport('gov-5-tech', '中小学教师', undefined, fixture, options).indices, [0, 3, 5])
  assert.deepEqual(drillStatReport('gov-1208-senior-title', 1, undefined, fixture, options).indices, [3])
  assert.throws(() => drillStatReport('by-gender', '不存在', undefined, fixture, options), /没有行/)
})

const pivotTables: Record<string, PivotTable> = {
  hr: {
    name: '人事信息',
    fields: ['单位名称', '工龄', '身份证号码'],
    rows: [
      { 单位名称: schoolA, 工龄: '12', 身份证号码: 'P-1' },
      { 单位名称: schoolA, 工龄: '5年', 身份证号码: null },
      { 单位名称: schoolB, 工龄: 3, 身份证号码: 'P-3' },
      { 单位名称: null, 工龄: null, 身份证号码: 'P-4' },
    ],
  },
  edu: {
    name: '教职工学历',
    fields: ['身份证号码', '学历'],
    rows: [{ 身份证号码: 'P-1', 学历: '大学本科' }, { 身份证号码: 'P-3', 学历: '硕士研究生' }],
  },
}

function pivotConfig(overrides: Partial<PivotConfig>): PivotConfig {
  return {
    name: '虚构透视', primaryWorksheetId: 'hr', joins: [], rows: [], columns: [], values: [], filters: [],
    showRowSubtotal: false, showRowGrandTotal: true, showColumnGrandTotal: true, ...overrides,
  }
}

test('pivot sums and counts per group in SQLite order', () => {
  const result = runPivot(pivotConfig({
    rows: [{ worksheetId: 'hr', fieldName: '单位名称' }],
    values: [
      { worksheetId: 'hr', fieldName: '工龄', agg: 'sum', alias: '工龄合计' },
      { worksheetId: 'hr', fieldName: '身份证号码', agg: 'count' },
    ],
  }), pivotTables)
  assert.deepEqual(result.valueAliases, ['工龄合计', 'count_身份证号码_1'])
  assert.deepEqual(result.rows, [
    { 单位名称: null, 工龄合计: 0, count_身份证号码_1: 1 },
    { 单位名称: schoolA, 工龄合计: 17, count_身份证号码_1: 1 },
    { 单位名称: schoolB, 工龄合计: 3, count_身份证号码_1: 1 },
  ])

  const joined = runPivot(pivotConfig({
    joins: [{ worksheetId: 'edu', joinType: 'inner' }],
    rows: [{ worksheetId: 'edu', fieldName: '学历' }],
    values: [{ worksheetId: 'hr', fieldName: '身份证号码', agg: 'count', alias: '人数' }],
    filters: [{ worksheetId: 'hr', fieldName: '单位名称', op: 'not_null', values: [] }],
  }), pivotTables)
  assert.deepEqual(joined.rows, [{ 学历: '大学本科', 人数: 1 }, { 学历: '硕士研究生', 人数: 1 }])
  assert.throws(() => runPivot(pivotConfig({ rows: [{ worksheetId: 'hr', fieldName: '不存在' }] }), pivotTables), /字段不存在/)
})

test('exports build workbooks that ExcelJS reloads with the expected header', async () => {
  const report = runStatReport('by-gender', fixture, options)
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(await exportStatReportXlsx(report)).buffer)
  const sheet = workbook.worksheets[0]
  assert.equal(sheet.name, '按性别统计')
  assert.equal(sheet.getCell('A1').value, '按性别统计')
  const header = (sheet.getRow(4).values as unknown[]).slice(1)
  assert.deepEqual(header, ['项目', '合计', '男', '女', '汉族', '少数民族', '党员', '非党员', '筛选条件'])
  assert.deepEqual((sheet.getRow(5).values as unknown[]).slice(1, 3), ['总计', 6])

  const pivot = runPivot(pivotConfig({
    rows: [{ worksheetId: 'hr', fieldName: '单位名称' }],
    values: [{ worksheetId: 'hr', fieldName: '工龄', agg: 'sum', alias: '工龄合计' }],
  }), pivotTables)
  const pivotBook = new ExcelJS.Workbook()
  await pivotBook.xlsx.load(Uint8Array.from(await exportPivotXlsx(pivot, '虚构透视')).buffer)
  const pivotSheet = pivotBook.getWorksheet('透视结果')
  assert.ok(pivotSheet)
  assert.equal(pivotSheet.getCell('A1').value, '虚构透视')
  assert.deepEqual((pivotSheet.getRow(2).values as unknown[]).slice(1), ['单位名称', '工龄合计'])
  assert.deepEqual((pivotSheet.getRow(4).values as unknown[]).slice(1), [schoolA, 17])
})

test('schools with 人员状态 exclude retired staff without zeroing out unmigrated schools lacking 人员状态', () => {
  const mixed: StatInputRow[] = [
    { school: schoolA, values: { 人员状态: '在职', 单位名称: schoolA, 姓名: '虚构甲', 性别: '女' } },
    { school: schoolA, values: { 人员状态: '退休', 单位名称: schoolA, 姓名: '虚构乙', 性别: '女' } },
    { school: schoolB, values: { 单位名称: schoolB, 姓名: '虚构丙', 性别: '男' } },
    { school: schoolB, values: { 单位名称: schoolB, 姓名: '虚构丁', 性别: '女' } },
  ]
  const result = runStatReport('by-gender', mixed, { asOf: '2026-11-19', bySchool: true })
  assert.equal(result.dataCount, 3, 'schoolA active (1) + schoolB unmigrated (2)')
  assert.equal(byKey(result, '总计').values[`school:${schoolA}`], 1)
  assert.equal(byKey(result, '总计').values[`school:${schoolB}`], 2)
  assert.deepEqual(drillStatReport('by-gender', '女', undefined, mixed, { asOf: '2026-11-19' }).indices, [0, 3])
})

test('P2-14: democratic party members are not counted as CPC members, and gov-5-tech counts blank-ID same-name teachers', () => {
  const rows: StatInputRow[] = [
    { school: schoolA, values: { 单位名称: schoolA, 姓名: '虚构甲', 性别: '女', 政治面貌: '民革党员', 人员状态: '在职', 岗位类别: '专业技术岗位', 岗位等级: '专技十级', 职称: '一级教师' } },
    { school: schoolA, values: { 单位名称: schoolA, 姓名: '虚构同名', 性别: '男', 政治面貌: '中共党员', 人员状态: '在职', 岗位类别: '专业技术岗位', 岗位等级: '专技十级', 职称: '一级教师' } },
    { school: schoolA, values: { 单位名称: schoolA, 姓名: '虚构同名', 性别: '女', 政治面貌: '农工党党员', 人员状态: '在职', 岗位类别: '专业技术岗位', 岗位等级: '专技十一级', 职称: '二级教师' } },
  ]
  const gender = runStatReport('by-gender', rows, { asOf: '2026-11-19' })
  assert.equal(byKey(gender, '总计').values.党员, 1, 'only 中共党员 is counted, not 民革党员 or 农工党党员')
  assert.equal(byKey(gender, '总计').values.非党员, 2)

  const gov5 = runStatReport('gov-5-tech', rows, { asOf: '2026-11-19' })
  assert.equal(gov5.dataCount, 3, 'both blank-ID same-name teachers and the first teacher are counted')
  assert.equal(byKey(gov5, '中小学教师').values.合计, 3)
})
