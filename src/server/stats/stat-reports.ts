// 统计分析报表，自工资报账桌面版 services/statReports.ts 移植。
// 桌面版直接读 SQLite「人事信息」表；这里改为对调用方给出的内存行计算，计数口径保持不变。
// 与桌面版的差别：
// - 「现在」不读时钟，由 asOf 给出（年龄、按参加工作时间推算工龄均只取年份，与桌面一致）。
// - 子表「教职工学历」补最高学历改由 options.educationHistory 提供。
// - 表(5) 钻取原用库内 id，这里用输入行下标（字段名 STAT_ROW_INDEX_FIELD）。
// - 自由统计可加 bySchool，为每所学校增加一列人数。
import {
  educationRank,
  isEducationBucket,
  normalizeEducationForCompare,
  normalizeJobLevelForDisplay,
  normalizeSalaryGradeForDisplay,
} from './normalize.js'
import type {
  StatReportColumn,
  StatReportDef,
  StatReportDrillMatch,
  StatReportFilterClause,
  StatReportResult,
  StatReportRow,
} from '../../shared/stats.js'

export const STAT_SOURCE_TABLE = '人事信息'
const HR_TABLE = STAT_SOURCE_TABLE

/** 表(5) 钻取与学校列钻取使用的内部字段。 */
export const STAT_ROW_INDEX_FIELD = '@行号'
export const STAT_SCHOOL_FIELD = '@学校'
export const SCHOOL_COLUMN_PREFIX = 'school:'

export const statReportDefs: StatReportDef[] = [
  { id: 'gov-2-staff-basic', name: '表(2) 事业单位工作人员基本情况', category: '政府样表', description: '按岗位类别、职级、学历、年龄、党员、性别、民族统计', sourceTable: HR_TABLE },
  { id: 'gov-3-classification', name: '表(3) 事业单位工作人员分类情况', category: '政府样表', description: '按管理、专技、工勤各岗位等级横向展开', sourceTable: HR_TABLE },
  { id: 'gov-5-tech', name: '表(5) 专业技术人员分类情况', category: '政府样表', description: '专业技术人员按职称类别统计', sourceTable: HR_TABLE },
  { id: 'gov-8-position', name: '表(8) 岗位设置实施情况', category: '政府样表', description: '按岗位类别和等级统计实有人数', sourceTable: HR_TABLE },
  { id: 'gov-1201-skilled', name: '表(1201) 机关工勤技能人员基本情况', category: '政府样表', description: '工勤技能人员按等级、学历、年龄统计', sourceTable: HR_TABLE },
  { id: 'gov-1208-senior-title', name: '表(1208) 取得高级职称工作人员情况', category: '政府样表', description: '正高、副高职称人数统计', sourceTable: HR_TABLE },
  { id: 'by-unit', name: '按单位统计', category: '自由统计', description: '按人事信息中的单位名称分组', sourceTable: HR_TABLE },
  { id: 'by-post-level', name: '按职级统计', category: '自由统计', description: '按人事信息中的职级分组', sourceTable: HR_TABLE },
  { id: 'by-title', name: '按职称统计', category: '自由统计', description: '按人事信息中的职称分组', sourceTable: HR_TABLE },
  { id: 'by-salary-grade', name: '按薪级统计', category: '自由统计', description: '按人事信息中的薪级分组', sourceTable: HR_TABLE },
  { id: 'by-education', name: '按学历统计', category: '自由统计', description: '按人事信息中的最高学历分组', sourceTable: HR_TABLE },
  { id: 'by-political', name: '按政治面貌统计', category: '自由统计', description: '按人事信息中的政治面貌分组', sourceTable: HR_TABLE },
  { id: 'by-gender', name: '按性别统计', category: '自由统计', description: '按人事信息中的性别分组', sourceTable: HR_TABLE },
  { id: 'by-ethnic', name: '按民族统计', category: '自由统计', description: '按人事信息中的民族分组', sourceTable: HR_TABLE },
  { id: 'by-age', name: '按年龄段统计', category: '自由统计', description: '按人事信息中的出生日期推算年龄段', sourceTable: HR_TABLE },
  { id: 'by-tenure', name: '按工龄段统计', category: '自由统计', description: '按人事信息中的工龄分段', sourceTable: HR_TABLE },
  { id: 'by-township-years', name: '按乡镇工作年限统计', category: '自由统计', description: '按人事信息中的乡镇工作年限分段', sourceTable: HR_TABLE },
]

/** 报表读取的「人事信息」列（调用方据此映射平台数据）。 */
export const STAT_INPUT_FIELDS = [
  '人员状态',
  '单位名称',
  '姓名',
  '性别',
  '身份证号码',
  '民族',
  '政治面貌',
  '出生日期',
  '最高学历',
  '参加工作时间',
  '工龄',
  '乡镇工作年限',
  '职称',
  '职级',
  '薪级',
  '岗位职务',
] as const

/** 桌面版钻取明细展示的字段（MASTER_FIELDS），含敏感字段，展示前由调用方取舍。 */
export const STAT_DRILL_FIELDS = [
  '序号', '单位名称', '姓名', '性别', '身份证号码', '民族', '籍贯', '政治面貌', '入党时间', '出生日期',
  '联系电话', '现住址', '最高学历', '参加工作时间', '工龄', '乡镇工作年限', '本县入编时间', '职称', '职级',
  '职称学科', '职称获得时间', '薪级', '岗位职务', '任命单位', '批复文号', '在现单位任现职时间', '备注',
] as const

export type StatInputRow = { school: string; values: Record<string, unknown> }

/** 对应桌面子表「教职工学历」的一条记录。 */
export type StatEducationRecord = { identityNumber: string; education: string; category?: string }

export type StatReportOptions = {
  /** 统计基准日 YYYY-MM-DD，替代桌面版的当前时间；只取年份。 */
  asOf: string
  /** 仅对自由统计生效：为每所学校增加一列人数。 */
  bySchool?: boolean
  /** 桌面版在表含「人员状态」列时只统计「在职」。默认 true；行里没有该字段时不过滤。 */
  activeOnly?: boolean
  educationHistory?: StatEducationRecord[]
  /** 结果的 generatedAt，缺省时取调用时刻（仅作展示）。 */
  generatedAt?: string
}

type RawValue = string | number | null
type RawRow = Record<string, RawValue>
type PostCategory = '管理人员' | '专业技术人员' | '工勤技能人员' | '其他'

type Context = { asOfYear: number; rows: RawRow[]; schools: string[]; bySchool: boolean }

const LEVEL_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二', '十三']
const PARTY_KEYWORDS = ['中共党员', '中共预备党员', '党员']

const METRIC_COLUMNS: StatReportColumn[] = [
  { key: '合计', label: '合计', width: 70 },
  { key: '男', label: '男', width: 60 },
  { key: '女', label: '女', width: 60 },
  { key: '汉族', label: '汉族', width: 70 },
  { key: '少数民族', label: '少数民族', width: 80 },
  { key: '党员', label: '党员', width: 70 },
  { key: '非党员', label: '非党员', width: 70 },
]

const EDU_BUCKETS = ['博士', '硕士', '本科', '大专', '中专', '高中及以下'].map(key => ({
  key,
  match: (value: string): boolean => isEducationBucket(value, key),
}))

type Bucket = { key: string; lo: number | null; hi: number | null }

const AGE_BUCKETS: Bucket[] = [
  { key: '30及以下', lo: null, hi: 30 },
  { key: '31-35', lo: 31, hi: 35 },
  { key: '36-40', lo: 36, hi: 40 },
  { key: '41-45', lo: 41, hi: 45 },
  { key: '46-50', lo: 46, hi: 50 },
  { key: '51-55', lo: 51, hi: 55 },
  { key: '56-60', lo: 56, hi: 60 },
  { key: '60以上', lo: 61, hi: null },
]

const YEARS_BUCKETS: Bucket[] = [
  { key: '5年及以下', lo: null, hi: 5 },
  { key: '6-10年', lo: 6, hi: 10 },
  { key: '11-15年', lo: 11, hi: 15 },
  { key: '16-20年', lo: 16, hi: 20 },
  { key: '21-25年', lo: 21, hi: 25 },
  { key: '26-30年', lo: 26, hi: 30 },
  { key: '31年及以上', lo: 31, hi: null },
]

const GOV_COLUMNS: StatReportColumn[] = [
  { key: '合计', label: '合计', width: 60 },
  { key: '女', label: '女', width: 50 },
  { key: '少数民族', label: '少数民族', width: 75 },
  { key: '党员', label: '中共党员', width: 75 },
  ...EDU_BUCKETS.map(bucket => ({ key: bucket.key, label: bucket.key, width: bucket.key === '高中及以下' ? 85 : 55 })),
  ...AGE_BUCKETS.map(bucket => ({ key: bucket.key, label: bucket.key, width: bucket.key === '30及以下' ? 75 : bucket.key === '60以上' ? 65 : 60 })),
]

// ---- 输入整理（对应桌面 loadHrRows / enrichHrRowsForStats） ----

function cellValue(value: unknown): RawValue {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value
  if (typeof value === 'string') return value
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10)
  return String(value)
}

function parseAsOfYear(asOf: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(asOf)
  if (!match) throw new Error(`统计基准日格式应为 YYYY-MM-DD：${asOf}`)
  return Number(match[1])
}

function prepare(input: StatInputRow[], options: StatReportOptions): Context {
  const asOfYear = parseAsOfYear(options.asOf)
  const activeOnly = options.activeOnly ?? true
  // 按学校判断是否含“人员状态”列：多校合并统计时，不能因为甲校已建档带“人员状态”就把未迁完的乙校整校过滤归零。
  const schoolsWithStatus = new Set(
    input
      .filter(item => Object.prototype.hasOwnProperty.call(item.values, '人员状态') && String(item.values['人员状态'] ?? '').trim() !== '')
      .map(item => item.school),
  )
  const rows: RawRow[] = []
  input.forEach((item, index) => {
    const row: RawRow = {}
    for (const [key, value] of Object.entries(item.values)) row[key] = cellValue(value)
    if (activeOnly && schoolsWithStatus.has(item.school)) {
      const status = text(row, '人员状态')
      if (status && status !== '在职') return
      if (!status && Object.prototype.hasOwnProperty.call(item.values, '人员状态')) return
    }
    row[STAT_ROW_INDEX_FIELD] = index
    row[STAT_SCHOOL_FIELD] = item.school
    if (!text(row, '出生日期')) {
      const birthday = birthdayFromIdCard(text(row, '身份证号码'))
      if (birthday) row['出生日期'] = birthday
    }
    if (!text(row, '工龄')) {
      const startYear = extractYear(row['参加工作时间'])
      if (startYear) row['工龄'] = Math.max(0, asOfYear - startYear)
    }
    rows.push(row)
  })
  enrichEducation(rows, options.educationHistory ?? [])
  const schools = [...new Set(input.map(item => item.school))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  return { asOfYear, rows, schools, bySchool: Boolean(options.bySchool) }
}

function enrichEducation(rows: RawRow[], history: StatEducationRecord[]): void {
  if (history.length === 0) return
  const bestByIdCard = new Map<string, string>()
  for (const child of history) {
    const idCard = normalizeIdCard(String(child.identityNumber ?? '').trim())
    const education = String(child.education ?? '').trim()
    if (!idCard || !education) continue
    const category = String(child.category ?? '').trim()
    const current = bestByIdCard.get(idCard) ?? ''
    if (category.includes('最高') || educationRank(education) > educationRank(current)) {
      bestByIdCard.set(idCard, education)
    }
  }
  for (const row of rows) {
    if (text(row, '最高学历')) continue
    const education = bestByIdCard.get(normalizeIdCard(text(row, '身份证号码')))
    if (education) row['最高学历'] = education
  }
}

// ---- 口径辅助（与桌面一致） ----

function text(row: RawRow, field: string): string {
  return String(row[field] ?? '').trim()
}

function extractYear(value: RawValue | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const raw = String(value).replace(/[^\d]/g, '')
  if (raw.length < 4) return null
  const year = Number(raw.slice(0, 4))
  return year >= 1900 && year <= 2100 ? year : null
}

function numberOf(value: RawValue | undefined): number | null {
  if (value === null || value === undefined || value === '') return null
  const match = String(value).match(/\d+(\.\d+)?/)
  if (!match) return null
  const parsed = Number(match[0])
  return Number.isFinite(parsed) ? parsed : null
}

function normalizeIdCard(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase()
}

function birthdayFromIdCard(value: string): string | null {
  const idCard = normalizeIdCard(value)
  const match18 = idCard.match(/^\d{6}(\d{4})(\d{2})(\d{2})\d{3}[\dX]$/)
  if (match18) return `${match18[1]}-${match18[2]}-${match18[3]}`
  // 桌面版兼容 15 位；平台只收 18 位，此分支保留以免改变口径。
  const match15 = idCard.match(/^\d{6}(\d{2})(\d{2})(\d{2})\d{3}$/)
  if (match15) return `19${match15[1]}-${match15[2]}-${match15[3]}`
  return null
}

function isFemale(row: RawRow): boolean {
  const value = text(row, '性别')
  return value === '女' || value.toUpperCase() === 'F'
}

function isMinority(row: RawRow): boolean {
  const value = text(row, '民族')
  return value.length > 0 && value !== '汉' && value !== '汉族'
}

function isPartyMember(row: RawRow): boolean {
  const value = text(row, '政治面貌')
  return /^(?:中共.*党员|党员|预备党员)$/.test(value)
}

function ageOf(row: RawRow, asOfYear: number): number | null {
  const year = extractYear(row['出生日期'])
  return year === null ? null : asOfYear - year
}

function tenureOf(row: RawRow): number | null {
  return numberOf(row['工龄'])
}

function townshipYearsOf(row: RawRow): number | null {
  return numberOf(row['乡镇工作年限'])
}

function inRange(value: number | null, lo: number | null, hi: number | null): boolean {
  if (value === null) return false
  if (lo !== null && value < lo) return false
  if (hi !== null && value > hi) return false
  return true
}

export function parsePostLevel(values: Record<string, unknown>): { category: PostCategory; level: number | null } {
  const raw = String(values['职级'] ?? '').trim()
  const title = String(values['职称'] ?? '').trim()
  const post = String(values['岗位职务'] ?? '').trim()
  let category: PostCategory = '其他'
  if (/^管理|^管|管理岗位/.test(raw)) category = '管理人员'
  else if (/^专技|^专业技术|专业技术岗位/.test(raw)) category = '专业技术人员'
  else if (/^工勤|工人|普通工|工勤技能/.test(raw)) category = '工勤技能人员'
  else if (/教师|中小学|正高|副高|高级|一级|二级|三级|中级|初级/.test(title)) category = '专业技术人员'
  else if (/教师/.test(post)) category = '专业技术人员'
  else if (/校长|书记|主任|负责人|会计|出纳/.test(post)) category = '管理人员'

  let level: number | null = null
  const cn = raw.match(/(十三|十二|十一|十|九|八|七|六|五|四|三|二|一)级/)
  if (cn) level = LEVEL_NUM.indexOf(cn[1]) + 1
  const digit = raw.match(/(\d{1,2})级/)
  if (level === null && digit) level = Number(digit[1])
  if (level === null && category === '专业技术人员') {
    if (/正高级|正高/.test(title)) level = 4
    else if (/高级|副高/.test(title)) level = 7
    else if (/一级|中级/.test(title)) level = 10
    else if (/二级|初级/.test(title)) level = 12
    else if (/三级/.test(title)) level = 13
  }
  return { category, level }
}

function seniorTitleKind(row: RawRow): '正高' | '副高' | '' {
  const title = text(row, '职称')
  if (/正高|教授|研究员/.test(title) && !/副/.test(title)) return '正高'
  if (/副高|副教授|副研究员|高级/.test(title) && !/正高/.test(title)) return '副高'
  return ''
}

function makeMetrics(rows: RawRow[], ctx: Context): Record<string, number> {
  const values: Record<string, number> = {
    合计: rows.length,
    男: rows.filter(row => text(row, '性别') !== '' && !isFemale(row)).length,
    女: rows.filter(isFemale).length,
    汉族: rows.filter(row => ['汉', '汉族'].includes(text(row, '民族'))).length,
    少数民族: rows.filter(isMinority).length,
    党员: rows.filter(isPartyMember).length,
    非党员: rows.filter(row => text(row, '政治面貌') !== '' && !isPartyMember(row)).length,
  }
  if (ctx.bySchool) {
    for (const school of ctx.schools) {
      values[SCHOOL_COLUMN_PREFIX + school] = rows.filter(row => row[STAT_SCHOOL_FIELD] === school).length
    }
  }
  return values
}

function makeGovMetrics(rows: RawRow[], ctx: Context): Record<string, number> {
  const values: Record<string, number> = {
    合计: rows.length,
    女: rows.filter(isFemale).length,
    少数民族: rows.filter(isMinority).length,
    党员: rows.filter(isPartyMember).length,
  }
  for (const bucket of EDU_BUCKETS) values[bucket.key] = rows.filter(row => bucket.match(text(row, '最高学历'))).length
  for (const bucket of AGE_BUCKETS) values[bucket.key] = rows.filter(row => inRange(ageOf(row, ctx.asOfYear), bucket.lo, bucket.hi)).length
  return values
}

function freeColumns(ctx: Context): StatReportColumn[] {
  if (!ctx.bySchool) return METRIC_COLUMNS
  return [...METRIC_COLUMNS, ...ctx.schools.map(school => ({ key: SCHOOL_COLUMN_PREFIX + school, label: school, width: 90 }))]
}

function row(label: string, values: Record<string, number>, options: Partial<StatReportRow> = {}): StatReportRow {
  return {
    key: options.key ?? label.trim(),
    label,
    indent: options.indent ?? 0,
    isTotal: Boolean(options.isTotal),
    isSectionHeader: Boolean(options.isSectionHeader),
    values,
    filter: options.filter ?? [],
    filterDesc: options.filterDesc ?? label.trim(),
  }
}

function postCategoryFilter(category: PostCategory): StatReportFilterClause {
  return { field: '职级', op: 'computed', computedKind: 'postCategory', values: [category] }
}

function postLevelFilter(category: PostCategory, level: number): StatReportFilterClause[] {
  return [postCategoryFilter(category), { field: '职级', op: 'computed', computedKind: 'postLevel', values: [String(level)] }]
}

function rowsByPost(rows: RawRow[], category: PostCategory, level?: number): RawRow[] {
  return rows.filter(item => {
    const parsed = parsePostLevel(item)
    if (parsed.category !== category) return false
    return level === undefined ? true : parsed.level === level
  })
}

const totalDesc = `来源：${HR_TABLE} 在职记录`

// ---- 政府样表 ----

function runGov2StaffBasic(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const { rows } = ctx
  const reportRows: StatReportRow[] = [row('总计', makeGovMetrics(rows, ctx), { isTotal: true, filterDesc: totalDesc })]
  const appendCategory = (category: PostCategory, maxLevel: number): void => {
    reportRows.push(row(category, makeGovMetrics(rowsByPost(rows, category), ctx), {
      indent: 1,
      filter: [postCategoryFilter(category)],
      filterDesc: `职级识别为${category}`,
    }))
    for (let level = 1; level <= maxLevel; level += 1) {
      const subset = rowsByPost(rows, category, level)
      reportRows.push(row(`${LEVEL_NUM[level - 1]}级`, makeGovMetrics(subset, ctx), {
        key: `${category}/${level}`,
        indent: 2,
        isSectionHeader: subset.length === 0,
        filter: postLevelFilter(category, level),
        filterDesc: `${category}${LEVEL_NUM[level - 1]}级`,
      }))
    }
  }
  appendCategory('管理人员', 10)
  appendCategory('专业技术人员', 13)
  appendCategory('工勤技能人员', 5)
  const otherRows = rowsByPost(rows, '其他')
  if (otherRows.length > 0) {
    reportRows.push(row('其他/未识别', makeGovMetrics(otherRows, ctx), {
      indent: 1,
      filter: [postCategoryFilter('其他')],
      filterDesc: '职级为空或无法识别',
    }))
  }
  return { columns: GOV_COLUMNS, rows: reportRows, dataCount: rows.length }
}

function runGov3Classification(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const { rows } = ctx
  const columns: StatReportColumn[] = [{ key: '合计', label: '合计', width: 60 }]
  for (let level = 1; level <= 10; level += 1) columns.push({ key: `管理${level}`, label: `管理${LEVEL_NUM[level - 1]}级`, width: 78 })
  for (let level = 1; level <= 13; level += 1) columns.push({ key: `专技${level}`, label: `专技${LEVEL_NUM[level - 1]}级`, width: 78 })
  for (let level = 1; level <= 5; level += 1) columns.push({ key: `工勤${level}`, label: `工勤${LEVEL_NUM[level - 1]}级`, width: 78 })
  const values: Record<string, number> = { 合计: rows.length }
  for (let level = 1; level <= 10; level += 1) values[`管理${level}`] = rowsByPost(rows, '管理人员', level).length
  for (let level = 1; level <= 13; level += 1) values[`专技${level}`] = rowsByPost(rows, '专业技术人员', level).length
  for (let level = 1; level <= 5; level += 1) values[`工勤${level}`] = rowsByPost(rows, '工勤技能人员', level).length
  return {
    columns,
    rows: [
      row('总计', values, { isTotal: true, filterDesc: totalDesc }),
      row('教育', { ...values }, { indent: 1, filterDesc: '教育行业，人事信息全体人员' }),
    ],
    dataCount: rows.length,
  }
}

function runGov5Tech(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const professionalRows = rowsByPost(ctx.rows, '专业技术人员')
  const categories = [
    { label: '中小学教师', values: ['教师', '中小学', '中学', '小学', '幼儿园'] },
    { label: '高级职称', values: ['高级', '副高', '正高'] },
    { label: '中级职称', values: ['一级', '中级'] },
    { label: '初级职称', values: ['二级', '三级', '初级'] },
  ]
  const reportRows: StatReportRow[] = [row('总计', makeGovMetrics(professionalRows, ctx), {
    isTotal: true,
    filter: [postCategoryFilter('专业技术人员')],
    filterDesc: '职级识别为专业技术人员',
  })]
  const indexFilter = (subset: RawRow[]): StatReportFilterClause => ({
    field: STAT_ROW_INDEX_FIELD,
    op: 'eq',
    values: subset.map(candidate => String(candidate[STAT_ROW_INDEX_FIELD])),
  })
  const used = new Set<string>()
  const dedupKey = (candidate: RawRow) => text(candidate, '身份证号码') || ('__row_' + String(candidate[STAT_ROW_INDEX_FIELD]))
  for (const item of categories) {
    const subset = professionalRows.filter(candidate => {
      const key = dedupKey(candidate)
      if (used.has(key)) return false
      const matched = item.values.some(value => text(candidate, '职称').includes(value))
      if (matched) used.add(key)
      return matched
    })
    reportRows.push(row(item.label, makeGovMetrics(subset, ctx), {
      indent: 1,
      // 钻取沿用本次统计真正入组的记录，保留类别优先级和既有身份去重。
      filter: [postCategoryFilter('专业技术人员'), indexFilter(subset)],
      filterDesc: `专业技术人员，职称包含：${item.values.join('、')}`,
    }))
  }
  const other = professionalRows.filter(candidate => !used.has(dedupKey(candidate)))
  if (other.length > 0) {
    reportRows.push(row('其他/未识别', makeGovMetrics(other, ctx), {
      indent: 1,
      filter: [postCategoryFilter('专业技术人员'), indexFilter(other)],
      filterDesc: '专业技术人员中未归入上述职称类别',
    }))
  }
  return { columns: GOV_COLUMNS, rows: reportRows, dataCount: professionalRows.length }
}

function runGov8Position(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const { rows } = ctx
  const columns: StatReportColumn[] = [
    { key: '合计', label: '实有人数', width: 85 },
    { key: '教育', label: '教育行业', width: 85 },
  ]
  const reportRows: StatReportRow[] = [row('总计', { 合计: rows.length, 教育: rows.length }, { isTotal: true, filterDesc: totalDesc })]
  const appendCategory = (category: PostCategory, maxLevel: number): void => {
    const categoryRows = rowsByPost(rows, category)
    reportRows.push(row(`${category} 小计`, { 合计: categoryRows.length, 教育: categoryRows.length }, {
      key: category,
      indent: 1,
      filter: [postCategoryFilter(category)],
      filterDesc: `职级识别为${category}`,
    }))
    for (let level = 1; level <= maxLevel; level += 1) {
      const subset = rowsByPost(rows, category, level)
      reportRows.push(row(`${LEVEL_NUM[level - 1]}级`, { 合计: subset.length, 教育: subset.length }, {
        key: `${category}/${level}`,
        indent: 2,
        isSectionHeader: subset.length === 0,
        filter: postLevelFilter(category, level),
        filterDesc: `${category}${LEVEL_NUM[level - 1]}级`,
      }))
    }
  }
  appendCategory('管理人员', 10)
  appendCategory('专业技术人员', 13)
  appendCategory('工勤技能人员', 5)
  return { columns, rows: reportRows, dataCount: rows.length }
}

function runGov1201Skilled(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const skilled = rowsByPost(ctx.rows, '工勤技能人员')
  const reportRows: StatReportRow[] = [row('总计', makeGovMetrics(skilled, ctx), {
    isTotal: true,
    filter: [postCategoryFilter('工勤技能人员')],
    filterDesc: '职级识别为工勤技能人员',
  })]
  for (let level = 1; level <= 5; level += 1) {
    const subset = rowsByPost(ctx.rows, '工勤技能人员', level)
    reportRows.push(row(`${LEVEL_NUM[level - 1]}级`, makeGovMetrics(subset, ctx), {
      key: `工勤技能人员/${level}`,
      indent: 1,
      isSectionHeader: subset.length === 0,
      filter: postLevelFilter('工勤技能人员', level),
      filterDesc: `工勤技能人员${LEVEL_NUM[level - 1]}级`,
    }))
  }
  return { columns: GOV_COLUMNS, rows: reportRows, dataCount: skilled.length }
}

function runGov1208SeniorTitle(ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> {
  const { rows } = ctx
  const zhenggao = rows.filter(item => seniorTitleKind(item) === '正高')
  const fugao = rows.filter(item => seniorTitleKind(item) === '副高')
  return {
    columns: [{ key: '合计', label: '合计', width: 80 }],
    rows: [
      row('正高职称', { 合计: zhenggao.length }, {
        filter: [{ field: '职称', op: 'computed', computedKind: 'seniorTitle', values: ['正高'] }],
        filterDesc: '职称识别为正高',
      }),
      row('副高职称', { 合计: fugao.length }, {
        filter: [{ field: '职称', op: 'computed', computedKind: 'seniorTitle', values: ['副高'] }],
        filterDesc: '职称识别为副高',
      }),
    ],
    dataCount: rows.length,
  }
}

// ---- 自由统计 ----

function groupByField(rows: RawRow[], field: string): Map<string, RawRow[]> {
  const groups = new Map<string, RawRow[]>()
  for (const item of rows) {
    const value = normalizeReportFieldValue(field, text(item, field)) || '（未填）'
    const group = groups.get(value)
    if (group) group.push(item)
    else groups.set(value, [item])
  }
  return groups
}

function buildSimpleReport(field: string) {
  return (ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> => {
    const groups = [...groupByField(ctx.rows, field).entries()].sort((left, right) => {
      if (left[0] === '（未填）') return 1
      if (right[0] === '（未填）') return -1
      return right[1].length - left[1].length
    })
    const reportRows: StatReportRow[] = [row('总计', makeMetrics(ctx.rows, ctx), { isTotal: true, filterDesc: totalDesc })]
    for (const [value, subset] of groups) {
      const empty = value === '（未填）'
      reportRows.push(row(value, makeMetrics(subset, ctx), {
        indent: 1,
        filter: [empty ? { field, op: 'is_null' } : { field, op: 'eq', values: [value] }],
        filterDesc: empty ? `${field}为空` : `${field} = ${value}`,
      }))
    }
    return { columns: freeColumns(ctx), rows: reportRows, dataCount: ctx.rows.length }
  }
}

function buildBucketReport(
  field: string,
  buckets: Bucket[],
  getter: (row: RawRow, ctx: Context) => number | null,
  computedKind: 'age' | 'tenure' | 'townshipYears',
) {
  return (ctx: Context): Omit<StatReportResult, 'id' | 'name' | 'generatedAt'> => {
    const { rows } = ctx
    const reportRows: StatReportRow[] = [row('总计', makeMetrics(rows, ctx), { isTotal: true, filterDesc: totalDesc })]
    for (const bucket of buckets) {
      const subset = rows.filter(item => inRange(getter(item, ctx), bucket.lo, bucket.hi))
      reportRows.push(row(bucket.key, makeMetrics(subset, ctx), {
        indent: 1,
        filter: [{ field, op: 'computed', computedKind, computedRange: [bucket.lo, bucket.hi] }],
        filterDesc: `${field}：${bucket.key}`,
      }))
    }
    const unknown = rows.filter(item => getter(item, ctx) === null)
    if (unknown.length > 0) {
      reportRows.push(row(`${field}未填`, makeMetrics(unknown, ctx), {
        indent: 1,
        filter: [{ field, op: 'is_null' }],
        filterDesc: `${field}为空`,
      }))
    }
    return { columns: freeColumns(ctx), rows: reportRows, dataCount: rows.length }
  }
}

const RUNNERS: Record<string, (ctx: Context) => Omit<StatReportResult, 'id' | 'name' | 'generatedAt'>> = {
  'gov-2-staff-basic': runGov2StaffBasic,
  'gov-3-classification': runGov3Classification,
  'gov-5-tech': runGov5Tech,
  'gov-8-position': runGov8Position,
  'gov-1201-skilled': runGov1201Skilled,
  'gov-1208-senior-title': runGov1208SeniorTitle,
  'by-unit': buildSimpleReport('单位名称'),
  'by-post-level': buildSimpleReport('职级'),
  'by-title': buildSimpleReport('职称'),
  'by-salary-grade': buildSimpleReport('薪级'),
  'by-education': buildSimpleReport('最高学历'),
  'by-political': buildSimpleReport('政治面貌'),
  'by-gender': buildSimpleReport('性别'),
  'by-ethnic': buildSimpleReport('民族'),
  'by-age': buildBucketReport('出生日期', AGE_BUCKETS, (item, ctx) => ageOf(item, ctx.asOfYear), 'age'),
  'by-tenure': buildBucketReport('工龄', YEARS_BUCKETS, item => tenureOf(item), 'tenure'),
  'by-township-years': buildBucketReport('乡镇工作年限', YEARS_BUCKETS, item => townshipYearsOf(item), 'townshipYears'),
}

export const CUSTOM_REPORT_PREFIX = 'by-custom:'

function findDef(id: string): StatReportDef {
  if (id.startsWith(CUSTOM_REPORT_PREFIX)) {
    const field = id.slice(CUSTOM_REPORT_PREFIX.length).trim()
    if (field) {
      return {
        id,
        name: `按${field}统计`,
        category: '自由统计',
        description: `按人事档案自定义字段“${field}”分组`,
        sourceTable: HR_TABLE,
      }
    }
  }
  const def = statReportDefs.find(item => item.id === id)
  if (!def) throw new Error(`未知统计报表：${id}`)
  return def
}

function compute(id: string, input: StatInputRow[], options: StatReportOptions): { result: StatReportResult; ctx: Context } {
  const def = findDef(id)
  const runner = id.startsWith(CUSTOM_REPORT_PREFIX)
    ? buildSimpleReport(id.slice(CUSTOM_REPORT_PREFIX.length).trim())
    : RUNNERS[id]
  if (!runner) throw new Error(`未知统计报表：${id}`)
  const ctx = prepare(input, options)
  if (def.category === '政府样表') ctx.bySchool = false
  const body = runner(ctx)
  return {
    ctx,
    result: {
      id,
      name: def.name,
      ...body,
      generatedAt: options.generatedAt ?? new Date().toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }),
    },
  }
}

export function runStatReport(id: string, rows: StatInputRow[], options: StatReportOptions): StatReportResult {
  return compute(id, rows, options).result
}

/**
 * 钻取：按报表行键（StatReportRow.key，或结果行序号）和列键取出命中的输入行下标。
 * 行条件与列条件沿用桌面版 drillStatReport / columnKeyToFilter。
 */
export function drillStatReport(
  id: string,
  rowKey: string | number,
  columnKey: string | undefined,
  rows: StatInputRow[],
  options: StatReportOptions,
): StatReportDrillMatch {
  const { result, ctx } = compute(id, rows, options)
  const target = typeof rowKey === 'number' ? result.rows[rowKey] : result.rows.find(item => item.key === rowKey)
  if (!target) throw new Error(`统计报表 ${id} 没有行：${String(rowKey)}`)
  const column = columnKey ? result.columns.find(item => item.key === columnKey) : undefined
  if (columnKey && !column) throw new Error(`统计报表 ${id} 没有列：${columnKey}`)
  const filters = [...(target.filter ?? []), ...(columnKey ? columnKeyToFilter(columnKey) : [])]
  const matched = ctx.rows.filter(item => filters.every(filter => matchesFilter(item, filter, ctx.asOfYear)))
  const filterDesc = target.filterDesc ?? target.label
  return {
    filterDesc: column ? `${filterDesc} / ${column.label}` : filterDesc,
    indices: matched.map(item => Number(item[STAT_ROW_INDEX_FIELD])),
    totalRows: matched.length,
  }
}

function columnKeyToFilter(key: string): StatReportFilterClause[] {
  if (!key || key === '合计' || key === '教育') return []
  if (key.startsWith(SCHOOL_COLUMN_PREFIX)) {
    return [{ field: STAT_SCHOOL_FIELD, op: 'eq', values: [key.slice(SCHOOL_COLUMN_PREFIX.length)] }]
  }
  if (key === '男' || key === '女') return [{ field: '性别', op: 'eq', values: [key] }]
  if (key === '汉族') return [{ field: '民族', op: 'in', values: ['汉', '汉族'] }]
  if (key === '少数民族') {
    return [
      { field: '民族', op: 'not_null' },
      { field: '民族', op: 'not_in', values: ['汉', '汉族'] },
    ]
  }
  if (key === '党员' || key === '中共党员') return [{ field: '政治面貌', op: 'contains', values: PARTY_KEYWORDS }]
  if (key === '非党员') {
    return [
      { field: '政治面貌', op: 'not_null' },
      { field: '政治面貌', op: 'not_in', values: PARTY_KEYWORDS },
    ]
  }
  const edu = EDU_BUCKETS.find(bucket => bucket.key === key)
  if (edu) {
    const valuesByKey: Record<string, string[]> = {
      博士: ['博士', '博士后'],
      硕士: ['硕士', '研究生'],
      本科: ['大学本科', '大学肄业'],
      大专: ['大学专科', '专科肄业'],
      中专: ['中专'],
      高中及以下: ['高中', '初中', '小学', '文盲或半文盲'],
    }
    return [{ field: '最高学历', op: 'in', values: valuesByKey[key] ?? [key] }]
  }
  const age = AGE_BUCKETS.find(bucket => bucket.key === key)
  if (age) return [{ field: '出生日期', op: 'computed', computedKind: 'age', computedRange: [age.lo, age.hi] }]
  const years = YEARS_BUCKETS.find(bucket => bucket.key === key)
  if (years) return [{ field: '工龄', op: 'computed', computedKind: 'tenure', computedRange: [years.lo, years.hi] }]
  const postMatch = key.match(/^(管理|专技|工勤)(\d+)$/)
  if (postMatch) {
    const category: PostCategory = postMatch[1] === '管理' ? '管理人员' : postMatch[1] === '专技' ? '专业技术人员' : '工勤技能人员'
    return postLevelFilter(category, Number(postMatch[2]))
  }
  return []
}

function matchesFilter(row: RawRow, filter: StatReportFilterClause, asOfYear: number): boolean {
  const value = normalizeReportFieldValue(filter.field, text(row, filter.field))
  const values = (filter.values ?? []).map(item => normalizeReportFieldValue(filter.field, item))
  if (filter.op === 'eq') return values.includes(value)
  if (filter.op === 'in') return values.some(item => value === item || value.includes(item))
  if (filter.op === 'not_in') return !values.some(item => value === item || value.includes(item))
  if (filter.op === 'contains') return values.some(item => value.includes(item))
  if (filter.op === 'is_null') return value === ''
  if (filter.op === 'not_null') return value !== ''
  if (filter.op !== 'computed') return true

  // 与桌面版的差别：桌面对计算条件的取值也按「职级」显示口径归一，'7' 会变成 '七级'，
  // 导致按岗位等级钻取永远为空。计算条件的取值是内部生成的类别名和数字，这里按原值比较。
  const rawValues = filter.values ?? []
  const [lo, hi] = filter.computedRange ?? [null, null]
  if (filter.computedKind === 'age') return inRange(ageOf(row, asOfYear), lo, hi)
  if (filter.computedKind === 'tenure') return inRange(tenureOf(row), lo, hi)
  if (filter.computedKind === 'townshipYears') return inRange(townshipYearsOf(row), lo, hi)
  if (filter.computedKind === 'postCategory') return rawValues.includes(parsePostLevel(row).category)
  if (filter.computedKind === 'postLevel') return rawValues.includes(String(parsePostLevel(row).level ?? ''))
  if (filter.computedKind === 'seniorTitle') return rawValues.includes(seniorTitleKind(row))
  return true
}

function normalizeReportFieldValue(field: string, value: unknown): string {
  if (field === '最高学历') return normalizeEducationForCompare(value)
  if (field === '职级') return normalizeJobLevelForDisplay(value)
  if (field === '薪级') return normalizeSalaryGradeForDisplay(value)
  return String(value ?? '').trim()
}
