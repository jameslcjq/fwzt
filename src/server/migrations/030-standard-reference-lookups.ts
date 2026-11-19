// 2026-11-18:
// - Seed the three generic career-staff wage and township-allowance reference lookup tables from 工资报账
//   (岗位工资对照, 薪级工资对照, 乡镇工作年限对照) into core_lookup_tables / core_lookup_rows so every region instance
//   has them out of the box alongside the value maps. County-specific 学校对照表 stays region data and is never seeded here.
// - Seed the 学历 value map (大专/中师/幼师/职高/职幼 → 专科/中专) and additional 职称简称 mappings (中小学高级 → 高级教师, etc.)
//   used by 附件2《年度事业单位工作人员信息表》.
const postWageColumns = ['金额', '级别', '工资类别', '事业人员岗位工资级别', '职称类别', '岗位工资级别', '执行基本工资对应岗位', '职称'] as const

const postWageRows: readonly (readonly [string, string, string, string, string, string, string, string])[] = [
  ['1730', '技工5级', '事业技术人员工资', '工勤技能岗位普技五级', '初级工', '五级', '技术工五级', '技术工五级'],
  ['1956', '专技13级', '事业专业技术人员工资', '专业技术岗位普十三级', '员级', '十三级', '专技十三级', '中小学三级'],
  ['1830', '技工4级', '事业技术人员工资', '工勤技能岗位普技四级', '中级工', '四级', '技术工四级', '技术工四级'],
  ['1940', '技工3级', '事业技术人员工资', '工勤技能岗位普技三级', '高级工', '三级', '技术工三级', '技术工三级'],
  ['2133', '专技12级', '事业专业技术人员工资', '专业技术岗位普十二级', '助理级', '十二级', '专技十二级', '中小学二级'],
  ['2160', '专技11级', '事业专业技术人员工资', '专业技术岗位普十一级', '助理级', '十一级', '专技十一级', '中小学二级'],
  ['2420', '专技10级', '事业专业技术人员工资', '专业技术岗位普十级', '中级', '十级', '专技十级', '中小学一级'],
  ['2669', '专技9级', '事业专业技术人员工资', '专业技术岗位普九级', '中级', '九级', '专技九级', '中小学一级'],
  ['2935', '专技8级', '事业专业技术人员工资', '专业技术岗位普八级', '中级', '八级', '专技八级', '中小学一级'],
  ['3356', '专技7级', '事业专业技术人员工资', '专业技术岗位普七级', '副高级', '七级', '专技七级', '中小学高级'],
  ['3610', '专技6级', '事业专业技术人员工资', '专业技术岗位普六级', '副高级', '六级', '专技六级', '中小学高级'],
  ['4219', '专技5级', '事业专业技术人员工资', '专业技术岗位普五级', '副高级', '五级', '专技五级', '中小学高级'],
  ['5136', '专技4级', '事业专业技术人员工资', '专业技术岗位普四级', '正高级', '四级', '专技四级', '正高级'],
]

const gradeWageColumns = ['薪级级别', '薪级工资', '工资薪级', '薪级'] as const

const gradeWagePairs: readonly (readonly [number, number])[] = [
  [42, 4342], [41, 4187], [40, 4032], [39, 3894], [38, 3755], [37, 3618],
  [36, 3479], [35, 3352], [34, 3223], [33, 3096], [32, 2977], [31, 2859],
  [30, 2741], [29, 2630], [28, 2519], [27, 2408], [26, 2297], [25, 2187],
  [24, 2083], [23, 1980], [22, 1878], [21, 1774], [20, 1677], [19, 1580],
  [18, 1481], [17, 1384], [16, 1294], [15, 1203], [14, 1112], [13, 1033],
  [12, 954], [11, 889], [10, 825], [9, 766], [8, 707], [7, 660],
]

const townshipYearsColumns = ['金额', '乡镇工作年限'] as const

const townshipYearsPairs: readonly (readonly [number, number])[] = [
  [1040, 40], [980, 35], [920, 30], [860, 25], [800, 20],
  [740, 15], [680, 10], [620, 5], [560, 1],
]

const degreeMapPairs: readonly (readonly [string, string])[] = [
  ['专科', '大专'],
  ['专科', '大学专科'],
  ['本科', '大学本科'],
  ['中专', '中师'],
  ['中专', '幼师'],
  ['中专', '幼儿师范'],
  ['中专', '职高'],
  ['中专', '职幼'],
  ['中专', '中技'],
  ['硕士研究生', '硕士'],
  ['博士研究生', '博士'],
]

const extraTitleMapPairs: readonly (readonly [string, string])[] = [
  ['正高级教师', '中小学正高级'],
  ['高级教师', '中小学高级'],
  ['一级教师', '中小学一级'],
  ['二级教师', '中小学二级'],
  ['三级教师', '中小学三级'],
]

const sqlQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'"

function buildRowSelects(tableUid: string, rows: Record<string, string>[], startSort = 1) {
  return rows.map((values, index) =>
    `  SELECT ${sqlQuote(`${tableUid}-${startSort + index}`)} AS row_uid, ${sqlQuote(tableUid)} AS table_uid, ${startSort + index} AS sort_order, ${sqlQuote(JSON.stringify(values))} AS values_json`,
  )
}

const allRowSelects = [
  ...buildRowSelects(
    'ref-post-wage',
    postWageRows.map(cells => Object.fromEntries(postWageColumns.map((col, idx) => [col, cells[idx]]))),
  ),
  ...buildRowSelects(
    'ref-grade-wage',
    gradeWagePairs.map(([grade, wage]) => ({
      薪级级别: `${grade} 级`,
      薪级工资: String(wage),
      工资薪级: `${grade}档`,
      薪级: String(grade),
    })),
  ),
  ...buildRowSelects(
    'ref-township-years',
    townshipYearsPairs.map(([amount, years]) => ({
      金额: String(amount),
      乡镇工作年限: String(years),
    })),
  ),
  ...buildRowSelects(
    'map-degree',
    degreeMapPairs.map(([standard, written]) => ({ 标准值: standard, 写法: written })),
  ),
  ...buildRowSelects(
    'map-title',
    extraTitleMapPairs.map(([standard, written]) => ({ 标准值: standard, 写法: written })),
    6,
  ),
].join('\n  UNION ALL\n')

export const standardReferenceLookupsMigration = {
  version: 30,
  name: 'standard-reference-lookups',
  sql: `
INSERT OR IGNORE INTO core_lookup_tables (table_uid, name, kind, columns_json, description, created_at, updated_at) VALUES
  ('ref-post-wage', '岗位工资对照', 'reference', ${sqlQuote(JSON.stringify(postWageColumns))}, '事业人员岗位工资标准对照', 0, 0),
  ('ref-grade-wage', '薪级工资对照', 'reference', ${sqlQuote(JSON.stringify(gradeWageColumns))}, '事业人员薪级工资标准对照', 0, 0),
  ('ref-township-years', '乡镇工作年限对照', 'reference', ${sqlQuote(JSON.stringify(townshipYearsColumns))}, '乡镇工作补贴年限与金额对照', 0, 0),
  ('map-degree', '学历', 'value_map', '["标准值","写法"]', '人事档案存标准学历层次（如专科、中专），表格写大专、中师、幼师、职高等', 0, 0);

INSERT OR IGNORE INTO core_lookup_rows (row_uid, table_uid, sort_order, values_json)
SELECT v.row_uid, v.table_uid, v.sort_order, v.values_json
FROM (
${allRowSelects}
) v
WHERE EXISTS (SELECT 1 FROM core_lookup_tables t WHERE t.table_uid = v.table_uid);
`,
}
