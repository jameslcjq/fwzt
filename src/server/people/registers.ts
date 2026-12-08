import ExcelJS from 'exceljs'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createLookups } from '../admin/lookups.js'
import { definitions, degreeRanks, enumerations, ethnicGroups, type RecordKind } from '../../shared/profile-fields.js'
import { createCustomFields, type CustomField } from './custom-fields.js'
import type { ProfileRecord } from './profile-records.js'
import { chineseDate, styleRegisterSheet } from './register-style.js'
import { formatNumericCell, readXlsWorkbook, type SheetCellInfo, type XlsSheet } from './xls-reader.js'
import { normalizeJobLevelForDisplay } from '../stats/normalize.js'
import { readRegion } from '../regions.js'
import { computeEffectiveWorkingYears, cstYear, parseYearPrefix } from './payroll-settings.js'

// The bureau's registers as views of the HR master file (doc/人事档案对照表与导入导出方案-20261118.md §3–§4):
// 附件1《在编教职工基本信息登记表》 and 附件4《年度考核结果登记表》. Each column says how it is read from the person's
// records for export (written forms, date layouts and multi-line cells as on the bureau's template) and, where the column
// can be imported, how a cell turns back into standard values. The HR file keeps only standard values; value maps live in
// the 对照表 (core_lookup_*).

export type RegisterForm = 'master' | 'basicInfo' | 'staffInfo' | 'payrollRoster' | 'assessment'
export interface PersonFile {
  personUid: string
  name: string
  schoolName: string
  ownership: string | null
  records: ProfileRecord[]
  grade?: string | null
  activeTerm?: { termUid: string; startDate: string | null; endDate: string | null } | null
}
// One change an import makes to a person's file. `key` finds the record to update among the person's records of that kind
// (A6: matched → update, not matched → new, others untouched). A single-record kind (basic, current employment) has no key.
export interface ImportChange {
  column: string
  kind: RecordKind
  key?: Record<string, string>
  values: Record<string, string | number>
  period?: { validFrom: string | null; validTo: string | null; precision: 'day' | 'month' | 'year' | 'unknown' }
  // Records that need a value the register does not hold are kept as drafts for HR to complete.
  draft?: boolean
  link?: { field: string; toColumnChange: number }
}
export interface ImportIssue { column: string; message: string; warning?: boolean }
export interface Ctx { lookups: ReturnType<typeof createLookups>; customFields: CustomField[]; fileName: string; now?: () => number }
export interface RegisterColumn {
  id: string
  header: string[]                 // header path, top to bottom, as on the template
  width?: number
  read: (person: PersonFile, ctx: Ctx) => string
  // Turns the cell back into changes; absent when the column is only exported (A8, computed columns).
  write?: (cell: string, person: PersonDraft, ctx: Ctx) => { changes: ImportChange[]; issues: ImportIssue[] }
  // A column that identifies the person rather than describing them.
  identity?: 'name' | 'identity'
}
export interface NumericCellMeta { raw: number; numFmt?: string }
// What the importer knows about the row's person while turning cells into changes.
export interface PersonDraft {
  schoolName: string
  activeTerm: PersonFile['activeTerm']
  columns: Record<string, string>
  numericCells?: Record<string, NumericCellMeta>
  chosen?: ReadonlySet<string>
  handled?: Set<string>
}

// ---------- helpers ----------
const text = (value: unknown) => value === null || value === undefined ? '' : String(value)
const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const fixedTwoDecimals = /(?:^|;)[^;"]*0\.00(?![0#])/
// Excel stores 1990.10 entered into a General numeric cell as the float 1990.1, losing the trailing zero so it becomes
// indistinguishable from 1990.1 (January). Reject such ambiguous numeric dates unless formatted with two decimal places.
function ambiguousNumericYearMonthError(label: string, meta?: NumericCellMeta): string | null {
  if (!meta) return null
  if (meta.numFmt && fixedTwoDecimals.test(meta.numFmt)) return null
  if (meta.raw >= 1900 && meta.raw < 2100 && Math.abs(meta.raw - (Math.floor(meta.raw) + 0.1)) < 1e-9) {
    const yr = Math.floor(meta.raw)
    return `${label}为数值格式 ${meta.raw}（无法区分 1 月与 10 月），请设为文本格式如 ${yr}-10 或 ${yr}.10`
  }
  return null
}
// Records of a kind in a fixed order (start, then the dates and numbers they carry), so one file always exports the same way.
const orderKey = (record: ProfileRecord) => [text(record.validFrom), text(record.values.毕业日期), text(record.values.获得日期), text(record.values.证书号码), text(record.values.班级), text(record.values.学科)].join('|')
const live = (person: PersonFile, kind: RecordKind) => person.records.filter(record => record.kind === kind && record.status !== 'voided')
  .sort((a, b) => orderKey(a).localeCompare(orderKey(b), 'zh', { numeric: true }))
const basic = (person: PersonFile) => live(person, 'basic')[0]?.values ?? {}
const latest = (list: readonly ProfileRecord[]) =>
  [...list].sort((a, b) =>
    (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)
    || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0)
    || String(b.validFrom ?? b.values.获得日期 ?? '').localeCompare(String(a.validFrom ?? a.values.获得日期 ?? ''))
    || b.revision - a.revision,
  )[0]
const current = (person: PersonFile, kind: RecordKind) => latest(live(person, kind))
const readEffectiveWorkingYears = (person: PersonFile, ctx?: Ctx): string => {
  const b = basic(person)
  const raw = text(b.工作年限)
  if (!raw) return ''
  const emp = current(person, 'employment')
  const computed = computeEffectiveWorkingYears({
    rawYears: raw,
    baseYear: b.工作年限核定年份,
    targetYear: cstYear(ctx?.now ? ctx.now() : Date.now()),
    status: emp?.values.人员状态,
    inactiveYear: parseYearPrefix(emp?.validFrom),
  })
  return computed == null ? raw : String(computed)
}
const rank = (value: unknown) => degreeRanks[text(value)] ?? 0

// Dates are stored as 2024-09-01 / 2024-09 / 2024. The templates write 20240901 (YYYYMMDD), 202409 (YYYYMM) or 2024.09 (YYYY.MM).
type DateLayout = 'YYYYMMDD' | 'YYYYMM' | 'YYYY.MM'
export function writeDate(value: unknown, layout: DateLayout) {
  const stored = text(value)
  if (!stored) return ''
  const digits = stored.replace(/-/g, '')
  if (layout === 'YYYY.MM') return digits.length >= 6 ? `${digits.slice(0, 4)}.${digits.slice(4, 6)}` : stored
  return layout === 'YYYYMM' ? digits.slice(0, 6) : digits
}
// Reads 20240901, 202409, 2024, 2024-09-01, 2024.9.1, 2024年9月1日 (and Excel numbers such as 197102). null when unreadable.
export function readDate(cell: string): { value: string; precision: 'day' | 'month' | 'year' } | null {
  const raw = cell.trim().replace(/\.0$/, '')
  if (/^\d{8}$/.test(raw)) {
    const iso = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`
    if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) return null
    return { value: iso, precision: 'day' }
  }
  if (/^\d{6}$/.test(raw)) {
    const m = Number(raw.slice(4, 6))
    if (m < 1 || m > 12) return null
    return { value: `${raw.slice(0, 4)}-${raw.slice(4, 6)}`, precision: 'month' }
  }
  if (/^(19|20)\d{2}[1-9]$/.test(raw)) {
    return { value: `${raw.slice(0, 4)}-0${raw.slice(4, 5)}`, precision: 'month' }
  }
  if (/^(19|20)\d{5}$/.test(raw)) {
    const m2 = Number(raw.slice(4, 6))
    if (m2 >= 1 && m2 <= 12) return { value: `${raw.slice(0, 4)}-${raw.slice(4, 6)}`, precision: 'month' }
    const iso7 = `${raw.slice(0, 4)}-0${raw.slice(4, 5)}-${raw.slice(5, 7)}`
    if (Number.isFinite(Date.parse(iso7)) && new Date(iso7).toISOString().slice(0, 10) === iso7) {
      return { value: iso7, precision: 'day' }
    }
  }
  if (/^\d{4}$/.test(raw)) return { value: raw, precision: 'year' }
  const yearPrefix = /^((?:19|20)\d{2})\s*年[^\d]*$/.exec(raw)
  if (yearPrefix) return { value: yearPrefix[1], precision: 'year' }
  const match = /^(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?\s*月?$/.exec(raw)
  if (!match) return null
  const [, year, month, day] = match
  const m = Number(month)
  if (m < 1 || m > 12) return null
  if (day) {
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
    if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) return null
    return { value: iso, precision: 'day' }
  }
  return { value: `${year}-${month.padStart(2, '0')}`, precision: 'month' }
}
const lines = (cell: string) => cell.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
// Keeps internal blank lines for positional 4-line blocks (Q2: 缺的留空), trimming only trailing empty lines.
const positionalLines = (cell: string) => {
  const split = cell.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n').map(line => line.trim())
  while (split.length && split.at(-1) === '') split.pop()
  return split
}
const one = (column: string, kind: RecordKind, values: Record<string, string | number>): { changes: ImportChange[]; issues: ImportIssue[] } =>
  ({ changes: Object.values(values).some(value => value !== '') ? [{ column, kind, values }] : [], issues: [] })

function allowedStandardValues(kind: RecordKind, field: string, ctx: Ctx): readonly string[] | undefined {
  if (enumerations[field]) return enumerations[field]
  if (field === '性别') return ['男', '女']
  if (field === '民族') return ethnicGroups
  const custom = ctx.customFields.find(item => item.kind === kind && item.name === field)
  if (custom?.type === 'select') return custom.options
  return undefined
}

export const plain = (
  id: string,
  header: string[],
  kind: RecordKind,
  field: string,
  options: { map?: string; importMap?: string; date?: DateLayout; join?: boolean; width?: number } = {},
): RegisterColumn => ({
  id, header, width: options.width,
  read: (person, ctx) => {
    const value = kind === 'basic' ? basic(person)[field] : current(person, kind)?.values[field]
    if (options.date) return writeDate(value, options.date)
    return options.map ? ctx.lookups.valueMap(options.map).written(text(value)) : text(value)
  },
  write: (cell, person, ctx) => {
    let value = options.join ? lines(cell).join('') : cell.trim()
    if (!value) return { changes: [], issues: [] }
    if (id !== 'identity' && id !== 'credentialNumber' && suspectedIdentity.test(value)) {
      return { changes: [], issues: [{ column: id, message: header.at(-1) + '中不能包含疑似身份证号码' }] }
    }
    if (options.date) {
      const ambiguous = ambiguousNumericYearMonthError(header.at(-1) ?? id, person.numericCells?.[id])
      if (ambiguous) return { changes: [], issues: [{ column: id, message: ambiguous }] }
      const date = readDate(value)
      if (!date) return { changes: [], issues: [{ column: id, message: header.at(-1) + '日期认不出：' + value.slice(0, 20) }] }
      value = date.value
    } else {
      if (field === '岗位类别') {
        if (value === '教学' || value === '教师' || value === '教辅') value = '教学岗'
        else if (value === '行政' || value === '管理') value = '行政岗'
        else if (value === '工勤' || value === '后勤') value = '工勤岗'
      }
      const mapName = options.map ?? options.importMap
      const mapped = mapName ? ctx.lookups.valueMap(mapName).standard(value) : undefined
      const allowed = allowedStandardValues(kind, field, ctx)
      if (mapped !== undefined) {
        value = mapped
      } else if (allowed && !allowed.includes(value)) {
        return { changes: [], issues: [{ column: id, message: header.at(-1) + '“' + value.slice(0, 12) + '”不在' + (mapName ? '对照表或' : '') + '标准选项里' }] }
      }
    }
    const custom = ctx.customFields.find(item => item.kind === kind && item.name === field)
    if (custom?.type === 'number') {
      const num = Number(value)
      if (!Number.isFinite(num)) return { changes: [], issues: [{ column: id, message: header.at(-1) + '须为数字' }] }
      return one(id, kind, { [field]: num })
    }
    return one(id, kind, { [field]: value })
  },
})

// ---------- 学历及专业: four lines per education (毕业年月 / 学历 / 毕业院校 / 专业, Q2) ----------
function educationRead(person: PersonFile, which: 'fulltime' | 'highest') {
  const list = live(person, 'education')
  const chosen = which === 'fulltime' ? list.filter(record => record.values.学习形式 === '全日制').sort((a, b) => rank(b.values.学历) - rank(a.values.学历)).slice(0, 1)
    : list.filter(record => rank(record.values.学历) === Math.max(0, ...list.map(item => rank(item.values.学历)))).slice(0, 2)
  return chosen.map(record => [writeDate(record.values.毕业日期, 'YYYYMM'), text(record.values.学历), text(record.values.毕业院校), text(record.values.专业)].join('\n')).join('\n')
}
function normalizeEducationSignature(group: string[], ctx: Ctx) {
  const date = group[0] ? (readDate(group[0])?.value.slice(0, 7) ?? group[0]) : ''
  const rawDegree = group[1] ?? ''
  const level = ctx.lookups.valueMap('学历').standard(rawDegree) ?? rawDegree
  const r = degreeRanks[level] ?? 0
  return [date, r ? String(r) : level, group[2] ?? '', group[3] ?? ''].join('|')
}
function educationWrite(id: string, which: 'fulltime' | 'highest') {
  return (cell: string, person: PersonDraft, ctx: Ctx) => {
    const parts = positionalLines(cell)
    if (!parts.length) return { changes: [], issues: [] }
    if (suspectedIdentity.test(cell)) return { changes: [], issues: [{ column: id, message: '学历及专业中不能包含疑似身份证号码' }] }
    const changes: ImportChange[] = []
    const issues: ImportIssue[] = []
    const fulltimeParts = positionalLines(person.columns.fulltimeEducation ?? '')
    const fulltimeSignatures = new Set<string>()
    for (let s = 0; s < fulltimeParts.length; s += 4) {
      fulltimeSignatures.add(normalizeEducationSignature(fulltimeParts.slice(s, s + 4), ctx))
    }
    const seenLevels = new Set<string>()
    for (let start = 0; start < parts.length; start += 4) {
      const group = parts.slice(start, start + 4)
      if (group.every(item => !item)) continue
      // The highest education repeats the full-time one when they are the same; it is not stored twice (Q3).
      if (which === 'highest' && fulltimeSignatures.has(normalizeEducationSignature(group, ctx))) continue
      let [graduated, degree, school, major] = [group[0] ?? '', group[1] ?? '', group[2] ?? '', group[3] ?? '']
      const date = graduated ? readDate(graduated) : null
      if (graduated && !date) { issues.push({ column: id, message: '学历毕业年月认不出：' + graduated.slice(0, 20) }); continue }
      let level = ctx.lookups.valueMap('学历').standard(degree) ?? degree
      if (!degreeRanks[level] && school) {
        const swapped = ctx.lookups.valueMap('学历').standard(school) ?? school
        if (degreeRanks[swapped]) {
          ;[degree, school] = [school, degree]
          level = swapped
        }
      }
      if (!degreeRanks[level]) { issues.push({ column: id, message: '学历“' + degree.slice(0, 10) + '”不在学历层次里，请在对照表“学历”里补上' }); continue }
      const studyMode = which === 'fulltime' ? '全日制' : '非全日制'
      const levelKey = `${studyMode}:${level}`
      const duplicateLevelInCell = seenLevels.has(levelKey)
      seenLevels.add(levelKey)
      const key: Record<string, string> = duplicateLevelInCell
        ? { 学习形式: studyMode, 学历: level, ...(school ? { 毕业院校: school } : {}), ...(major ? { 专业: major } : {}) }
        : { 学习形式: studyMode, 学历: level }
      changes.push({ column: id, kind: 'education', key,
        values: { 学习形式: studyMode, 学历: level, ...(date ? { 毕业日期: date.value } : {}), ...(school ? { 毕业院校: school } : {}), ...(major ? { 专业: major } : {}), 取得状态: '已取得', 核实状态: '待核实' } })
    }
    return { changes, issues }
  }
}

// ---------- 教师资格证: 学段 / 学科 / 证书号码 / 注册有效期 aligned by line (several certificates allowed) ----------
const credentialColumns = { stage: 'credentialStage', subject: 'credentialSubject', number: 'credentialNumber', registration: 'credentialRegistration' }
function credentialRead(person: PersonFile, field: '学段' | '学科' | '证书号码' | 'registration') {
  const credentials = live(person, 'credential')
  return credentials.map(record => {
    if (field !== 'registration') return text(record.values[field])
    const registration = latest(live(person, 'registration').filter(item => item.values.资格记录号 === record.recordUid))
    if (!registration) return ''
    if (registration.validFrom) return writeDate(registration.validFrom, 'YYYYMMDD') + '-' + (registration.validTo ? writeDate(dayBefore(registration.validTo), 'YYYYMMDD') : '至今')
    return text(registration.values.注册结论)
  }).join('\n')
}
function dayBefore(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  const date = new Date(value + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() - 1)
  return date.toISOString().slice(0, 10)
}
function dayAfter(value: string) {
  const date = new Date(value + 'T00:00:00Z')
  date.setUTCDate(date.getUTCDate() + 1)
  return date.toISOString().slice(0, 10)
}
// The four certificate columns are imported together whenever any of them is chosen.
function credentialWrite(_cell: string, person: PersonDraft) {
  person.handled ??= new Set()
  if (person.handled.has('credential')) return { changes: [], issues: [] }
  person.handled.add('credential')
  const numbers = lines(person.columns[credentialColumns.number] ?? '')
  const stages = lines(person.columns[credentialColumns.stage] ?? '')
  const subjects = lines(person.columns[credentialColumns.subject] ?? '')
  const periods = lines(person.columns[credentialColumns.registration] ?? '')
  for (const col of [credentialColumns.stage, credentialColumns.subject, credentialColumns.registration]) {
    if (suspectedIdentity.test(person.columns[col] ?? '')) {
      return { changes: [], issues: [{ column: col, message: '教师资格非证书号列不能包含疑似身份证号码' }] }
    }
  }
  if (!numbers.length) {
    if (stages.length || subjects.length || periods.length) {
      return { changes: [], issues: [{ column: credentialColumns.number, message: '填写了教师资格或定期注册信息，但缺少证书号码，教师资格未导入', warning: true }] }
    }
    return { changes: [], issues: [] }
  }
  const chosen = person.chosen
  const includeCert = !chosen || chosen.has(credentialColumns.number) || chosen.has(credentialColumns.stage) || chosen.has(credentialColumns.subject)
  const includeReg = !chosen || chosen.has(credentialColumns.registration) || chosen.has(credentialColumns.number)
  const changes: ImportChange[] = []
  const issues: ImportIssue[] = []
  numbers.forEach((number, index) => {
    const stage = stages[index] ?? stages[0] ?? ''
    const subject = subjects[index] ?? subjects[0] ?? ''
    if (!stage || !subject) { issues.push({ column: credentialColumns.number, message: '第 ' + (index + 1) + ' 本教师资格证缺学段或学科' }); return }
    changes.push({ column: credentialColumns.number, kind: 'credential', key: { 证书号码: number },
      values: includeCert ? { 学段: stage, 学科: subject, 证书号码: number, 证书状态: '待确认', 核实状态: '待核实' } : { 证书号码: number } })
    const period = periods[index]
    if (!period || !includeReg) return
    const closedRange = /^(\d{8})\s*[-—~至]\s*(\d{8})$/.exec(period)
    const openRange = /^(\d{8})\s*[-—~至]\s*(?:至今|今)?$/.exec(period)
    const at = changes.length - 1
    if (closedRange) {
      const from = readDate(closedRange[1])
      const to = readDate(closedRange[2])
      if (!from || !to) { issues.push({ column: credentialColumns.registration, message: '第 ' + (index + 1) + ' 本教师资格证注册起止日期无效' }); return }
      const validTo = to.value > from.value ? dayAfter(to.value) : null
      changes.push({ column: credentialColumns.registration, kind: 'registration', key: { 资格记录号: '@' + at }, values: { 注册结论: '已注册' },
        period: { validFrom: from.value, validTo, precision: 'day' }, link: { field: '资格记录号', toColumnChange: at } })
    } else if (openRange) {
      const from = readDate(openRange[1])
      if (!from) { issues.push({ column: credentialColumns.registration, message: '第 ' + (index + 1) + ' 本教师资格证注册起始日期无效' }); return }
      changes.push({ column: credentialColumns.registration, kind: 'registration', key: { 资格记录号: '@' + at }, values: { 注册结论: '已注册' },
        period: { validFrom: from.value, validTo: null, precision: 'day' }, link: { field: '资格记录号', toColumnChange: at } })
    } else {
      // A written conclusion such as 未注册 (Q12): kept as the conclusion, without a period.
      changes.push({ column: credentialColumns.registration, kind: 'registration', key: { 资格记录号: '@' + at }, values: { 注册结论: period.slice(0, 20) }, link: { field: '资格记录号', toColumnChange: at } })
    }
  })
  return { changes, issues }
}

// ---------- 职务 / 岗位聘任 (columns 20–23 of 附件1, columns of 工资花名册, and extended columns of 人事档案总表) ----------
const appointmentColumnIds = ['postCategory', 'appointment', 'postLevel', 'postLevelSince', 'salaryGrade', 'jobAndSince', 'appointingUnit', 'approvalNumber', 'isConcurrent', 'postSince'] as const
function inferPostCategory(post: string, postType: string): string {
  if (postType === '行政岗' || /校长|书记|主任|科长|主席|园长/.test(post)) return '行政管理'
  if (postType === '工勤岗') return '工勤技能'
  return '专业技术'
}
export function parseJobAndSince(raw: string): { post: string; since: { value: string; precision: 'day' | 'month' | 'year' } | null } {
  const cleaned = raw.replace(/[\r\n\s]+/g, '')
  if (!cleaned) return { post: '', since: null }
  const match = /^(.+?)(\d{4}(?:[.-]\d{1,2}(?:[.-]\d{1,2})?|\d{2}(?:\d{2})?))$/.exec(cleaned)
  if (match) {
    const parsed = readDate(match[2])
    if (parsed) return { post: match[1].trim(), since: parsed }
  }
  return { post: cleaned, since: null }
}
const appointmentDefaults = (ctx: Ctx, values: Record<string, string>, postType = '') => ({
  职务类别: values.职务类别 || inferPostCategory(values.岗位职务 ?? '', postType),
  是否兼任: values.是否兼任 || '否',
  依据: values.批复文号 || '导入：' + ctx.fileName + '（待核实）',
})
function appointmentWrite(_cell: string, person: PersonDraft, ctx: Ctx): { changes: ImportChange[]; issues: ImportIssue[] } {
  person.handled ??= new Set()
  if (person.handled.has('appointment')) return { changes: [], issues: [] }
  person.handled.add('appointment')
  for (const col of appointmentColumnIds) {
    if (suspectedIdentity.test(person.columns[col] ?? '')) {
      return { changes: [], issues: [{ column: col, message: '职务聘任列不能包含疑似身份证号码' }] }
    }
  }
  const chosen = person.chosen
  const has = (id: string) => !chosen || chosen.has(id)
  const category = has('postCategory') ? (person.columns.postCategory ?? '').trim() : ''
  const rawJobAndSince = has('jobAndSince') ? (person.columns.jobAndSince ?? '').trim() : ''
  const parsedJob = parseJobAndSince(rawJobAndSince)
  const explicitPost = (has('appointment') ? (person.columns.appointment ?? '').trim() : '') || parsedJob.post
  const rawLevel = has('postLevel') ? (person.columns.postLevel ?? '').trim() : ''
  const level = rawLevel ? normalizeJobLevelForDisplay(rawLevel, rawLevel) : ''
  const rawLevelSinceRaw = has('postLevelSince') ? (person.columns.postLevelSince ?? '').trim() : ''
  const rawLevelSince = !rawLevelSinceRaw || rawLevelSinceRaw === '.' || rawLevelSinceRaw === '-' || rawLevelSinceRaw === '--' || rawLevelSinceRaw === '—' ? '' : rawLevelSinceRaw
  const salaryGrade = has('salaryGrade') ? (person.columns.salaryGrade ?? '').trim() : ''
  const unit = has('appointingUnit') ? (person.columns.appointingUnit ?? '').trim() : ''
  const approval = has('approvalNumber') ? (person.columns.approvalNumber ?? '').trim() : ''
  const concurrent = has('isConcurrent') ? (person.columns.isConcurrent ?? '').trim() : ''
  const rawSince = has('postSince') ? (person.columns.postSince ?? '').trim() : ''
  if (!category && !explicitPost && !level && !rawLevelSince && !salaryGrade && !unit && !approval && !concurrent && !rawSince && !rawJobAndSince) {
    return { changes: [], issues: [] }
  }
  if (!explicitPost && (unit || approval || rawSince)) {
    return { changes: [], issues: [{ column: 'appointment', message: '填写了任命单位、批复文号或任现职时间，但缺少岗位职务' }] }
  }
  if (concurrent && concurrent !== '是' && concurrent !== '否') {
    return { changes: [], issues: [{ column: 'isConcurrent', message: '是否兼任须填“是”或“否”' }] }
  }
  if (rawSince) {
    const ambiguous = ambiguousNumericYearMonthError('在现单位任现职时间', person.numericCells?.postSince)
    if (ambiguous) return { changes: [], issues: [{ column: 'postSince', message: ambiguous }] }
  }
  const since = (rawSince ? readDate(rawSince) : null) ?? parsedJob.since
  if (rawSince && !readDate(rawSince)) {
    return { changes: [], issues: [{ column: 'postSince', message: '在现单位任现职时间日期认不出：' + rawSince.slice(0, 20) }] }
  }
  if (rawLevelSince) {
    const ambiguous = ambiguousNumericYearMonthError('现岗位等级聘用时间', person.numericCells?.postLevelSince)
    if (ambiguous) return { changes: [], issues: [{ column: 'postLevelSince', message: ambiguous }] }
  }
  const levelSince = rawLevelSince ? readDate(rawLevelSince) : null
  if (rawLevelSince && !levelSince) {
    return { changes: [], issues: [{ column: 'postLevelSince', message: '现岗位等级聘用时间日期认不出：' + rawLevelSince.slice(0, 20) }] }
  }
  const post = explicitPost || '教师'
  const postType = (person.columns.postType ?? '').trim()
  const values: Record<string, string> = {
    ...(has('postCategory') && category ? { 职务类别: category } : {}),
    ...(explicitPost ? { 岗位职务: explicitPost } : {}),
    ...(level ? { 岗位等级: level } : {}),
    ...(levelSince ? { 岗位等级聘用时间: levelSince.value } : {}),
    ...(salaryGrade ? { 薪级: salaryGrade } : {}),
    ...(has('appointingUnit') && unit ? { 任命单位: unit } : {}),
    ...(has('approvalNumber') && approval ? { 批复文号: approval } : {}),
    ...(has('isConcurrent') && concurrent ? { 是否兼任: concurrent } : {}),
  }
  return {
    changes: [{
      column: explicitPost ? 'appointment' : 'postLevel',
      kind: 'appointment',
      ...(explicitPost ? { key: { 岗位职务: explicitPost } } : {}),
      values: { ...appointmentDefaults(ctx, { ...values, 岗位职务: post, 批复文号: approval }, postType), 岗位职务: post, ...values },
      period: since ? { validFrom: since.value, validTo: null, precision: since.precision } : undefined,
      draft: false,
    }],
    issues: [],
  }
}

// ---------- 附件2 拆分列学历（全日制学历 + 全日制学历所学专业 / 最高学历 + 最高学历所学专业） ----------
function resolveDegreeOrSchool(rawDegree: string, ctx: Ctx): { level: string; school?: string } | null {
  const mapped = ctx.lookups.valueMap('学历').standard(rawDegree) ?? rawDegree
  if (degreeRanks[mapped]) return { level: mapped }
  if (/(师范|卫校|技校|中专)$/.test(rawDegree)) return { level: '中专', school: rawDegree }
  return null
}
function staffEducationWrite(_cell: string, person: PersonDraft, ctx: Ctx): { changes: ImportChange[]; issues: ImportIssue[] } {
  person.handled ??= new Set()
  if (person.handled.has('staffEducation')) return { changes: [], issues: [] }
  person.handled.add('staffEducation')
  const chosen = person.chosen
  const has = (id: string) => !chosen || chosen.has(id)
  for (const col of ['fulltimeDegree', 'fulltimeMajor', 'highestDegree', 'highestMajor']) {
    if (suspectedIdentity.test(person.columns[col] ?? '')) {
      return { changes: [], issues: [{ column: col, message: '学历及专业列不能包含疑似身份证号码' }] }
    }
  }
  const changes: ImportChange[] = []
  const issues: ImportIssue[] = []
  const ftDegRaw = has('fulltimeDegree') || has('fulltimeMajor') ? (person.columns.fulltimeDegree ?? '').trim() : ''
  const ftMajRaw = has('fulltimeDegree') || has('fulltimeMajor') ? (person.columns.fulltimeMajor ?? '').trim() : ''
  let ftResolved: { level: string; school?: string } | null = null
  if (ftDegRaw) {
    ftResolved = resolveDegreeOrSchool(ftDegRaw, ctx)
    if (!ftResolved) {
      issues.push({ column: 'fulltimeDegree', message: '全日制学历“' + ftDegRaw.slice(0, 10) + '”不在学历层次里，请在对照表“学历”里补上' })
    } else {
      changes.push({
        column: 'fulltimeDegree',
        kind: 'education',
        key: { 学习形式: '全日制', 学历: ftResolved.level },
        values: {
          学习形式: '全日制',
          学历: ftResolved.level,
          ...(ftResolved.school ? { 毕业院校: ftResolved.school } : {}),
          ...(ftMajRaw ? { 专业: ftMajRaw } : {}),
          取得状态: '已取得',
          核实状态: '待核实',
        },
      })
    }
  }
  const hiDegRaw = has('highestDegree') || has('highestMajor') ? (person.columns.highestDegree ?? '').trim() : ''
  const hiMajRaw = has('highestDegree') || has('highestMajor') ? (person.columns.highestMajor ?? '').trim() : ''
  if (hiDegRaw) {
    const hiResolved = resolveDegreeOrSchool(hiDegRaw, ctx)
    if (!hiResolved) {
      issues.push({ column: 'highestDegree', message: '最高学历“' + hiDegRaw.slice(0, 10) + '”不在学历层次里，请在对照表“学历”里补上' })
    } else {
      const sameAsFulltime = ftResolved && hiResolved.level === ftResolved.level && (hiMajRaw || '') === (ftMajRaw || '')
      if (!sameAsFulltime) {
        changes.push({
          column: 'highestDegree',
          kind: 'education',
          key: { 学习形式: '非全日制', 学历: hiResolved.level },
          values: {
            学习形式: '非全日制',
            学历: hiResolved.level,
            ...(hiResolved.school ? { 毕业院校: hiResolved.school } : {}),
            ...(hiMajRaw ? { 专业: hiMajRaw } : {}),
            取得状态: '已取得',
            核实状态: '待核实',
          },
        })
      }
    }
  }
  return { changes, issues }
}

// ---------- 任教班级、学科、节数 (Q1): one line per class and subject, e.g. 一年级2班数学6节 / 32道法2 / 71-73心理1 / 大班1音乐2 ----------
const gradeWords = ['一', '二', '三', '四', '五', '六', '七', '八', '九']
export function parseTeachingLine(line: string): { 年级: string; 班级: string; 学科: string; 周课时: number } | null {
  const compact = line.replace(/\s+/g, '')
  const kg = /^(大班|中班|小班)(\d{1,2})?班?([^\d()（）]+?)(\d{1,2})节?$/.exec(compact)
  if (kg) {
    return { 年级: kg[1], 班级: kg[2] ? `${kg[2]}班` : '全年级', 学科: kg[3], 周课时: Number(kg[4]) }
  }
  const rangeCompact = /^([1-9])(\d{1,2})[-~至]\1?(\d{1,2})班?([^\d()（）-]+?)(\d{1,2})节?$/.exec(compact)
  if (rangeCompact) {
    const grade = gradeWords[Number(rangeCompact[1]) - 1] + '年级'
    return { 年级: grade, 班级: `${rangeCompact[2]}-${rangeCompact[3]}班`, 学科: rangeCompact[4], 周课时: Number(rangeCompact[5]) }
  }
  const twoDigit = /^([1-9])(\d)([^\d()（）-]+?)(\d{1,2})节?$/.exec(compact)
  if (twoDigit) {
    const grade = gradeWords[Number(twoDigit[1]) - 1] + '年级'
    return { 年级: grade, 班级: `${twoDigit[2]}班`, 学科: twoDigit[3], 周课时: Number(twoDigit[4]) }
  }
  const match = /^(?:年级)?(高[一二三]|初[一二三]|[一二三四五六七八九]|\d{1,2})(?:年级)?(?:班级)?[(（-]?(\d{1,2})[)）]?班?([^\d()（）]+?)(\d{1,2})节?$/.exec(compact)
  if (!match) return null
  const rawGrade = match[1]
  const grade = /^(高|初)[一二三]$/.test(rawGrade)
    ? rawGrade
    : (/^\d+$/.test(rawGrade) ? (gradeWords[Number(rawGrade) - 1] ?? rawGrade) : rawGrade) + '年级'
  return { 年级: grade, 班级: match[2] + '班', 学科: match[3], 周课时: Number(match[4]) }
}
function teachingRead(person: PersonFile) {
  // In class order, so the same arrangement always reads the same.
  return live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid)
    .sort((a, b) => (text(a.values.班级) + ' ' + text(a.values.学科)).localeCompare(text(b.values.班级) + ' ' + text(b.values.学科), 'zh', { numeric: true }))
    .map(record => text(record.values.年级) + text(record.values.班级).replace(text(record.values.年级), '') + text(record.values.学科) + text(record.values.周课时) + '节').join('\n')
}
function teachingWrite(_cell: string, person: PersonDraft) {
  person.handled ??= new Set()
  if (person.handled.has('teaching')) return { changes: [], issues: [] }
  person.handled.add('teaching')
  // When only headTeacher was selected in column-selective update mode, leave teaching rows untouched so
  // register-import updates 是否班主任 on existing active-term teaching records instead of overwriting classes.
  if (person.chosen && !person.chosen.has('teaching')) return { changes: [], issues: [] }
  const rawTeaching = person.columns.teaching ?? ''
  const rawHead = (person.columns.headTeacher ?? '').trim()
  if (suspectedIdentity.test(rawTeaching) || suspectedIdentity.test(rawHead)) {
    return { changes: [], issues: [{ column: 'teaching', message: '任教安排中不能包含疑似身份证号码' }] }
  }
  if (rawHead && rawHead !== '是' && rawHead !== '否') {
    return { changes: [], issues: [{ column: 'headTeacher', message: '是否任班主任须填“是”或“否”' }] }
  }
  const teachingLines = lines(rawTeaching).flatMap(line => line.split(/\s{2,}/).map(part => part.trim()).filter(Boolean))
  if (!teachingLines.length) return { changes: [], issues: [] }
  if (!person.activeTerm) return { changes: [], issues: [{ column: 'teaching', message: '还没有设置学期，任教安排没有导入（请区县管理员先在“人事设置”里设学期，Q6）', warning: true }] }
  const headTeacher = rawHead === '是' ? '是' : '否'
  const changes: ImportChange[] = []
  const issues: ImportIssue[] = []
  teachingLines.forEach((line, index) => {
    const parsed = parseTeachingLine(line)
    if (!parsed) { issues.push({ column: 'teaching', message: '任教这一行写法认不出：' + line.slice(0, 20) }); return }
    const term = person.activeTerm!
    // When a teacher teaches multiple classes and 是否任班主任 is 是, only the first class is marked 是 by default so the
    // teacher is not made head teacher of every class at once.
    const isHead = headTeacher === '是' ? (index === 0 ? '是' : '否') : '否'
    changes.push({ column: 'teaching', kind: 'teaching', key: { 学期编号: term.termUid, 班级: parsed.年级 + parsed.班级, 学科: parsed.学科 },
      values: { 学期编号: term.termUid, 任教学校: person.schoolName, 年级: parsed.年级, 班级: parsed.年级 + parsed.班级, 学科: parsed.学科, 周课时: parsed.周课时, 是否班主任: isHead, 核实状态: '待核实' },
      period: term.startDate ? { validFrom: term.startDate, validTo: term.endDate ? dayAfter(term.endDate) : null, precision: 'day' } : undefined,
      draft: !term.startDate })
  })
  return { changes, issues }
}

// ---------- 工作履历: one line per period, "202009 单位名称"; the period ends where the next begins ----------
function experienceRead(person: PersonFile) {
  return live(person, 'experience').sort((a, b) => String(a.validFrom ?? '').localeCompare(String(b.validFrom ?? '')))
    .map(record => writeDate(record.validFrom, 'YYYYMM') + ' ' + text(record.values.工作单位)).join('\n')
}
function experienceWrite(cell: string) {
  if (suspectedIdentity.test(cell)) return { changes: [], issues: [{ column: 'experience', message: '工作履历中不能包含疑似身份证号码' }] }
  const parsed = lines(cell).map(line => /^(\d{6}|\d{8})\s*(.+)$/.exec(line.replace(/^[（(]+|[）)]+$/g, '').trim()))
  const issues: ImportIssue[] = parsed.flatMap((match, index) => match && readDate(match[1]) ? [] : [{ column: 'experience', message: '工作履历第 ' + (index + 1) + ' 行认不出' }])
  if (issues.length) return { changes: [], issues }
  const periods = parsed.filter((match): match is RegExpExecArray => Boolean(match)).map(match => ({ start: readDate(match[1])!, unit: match[2].trim() }))
  const changes: ImportChange[] = periods.map((period, index) => {
    const next = periods[index + 1]
    const fromMonth = period.start.value.slice(0, 7)
    const toMonth = next ? next.start.value.slice(0, 7) : null
    const validTo = toMonth && toMonth > fromMonth ? toMonth : null
    return { column: 'experience', kind: 'experience' as const, key: { 工作单位: period.unit, '@开始': period.start.value }, values: { 工作单位: period.unit, 核实状态: '待核实' },
      period: { validFrom: fromMonth, validTo, precision: 'month' as const } }
  })
  return { changes, issues }
}

// ---------- the three registers (人事档案总表, 附件1, 附件4) ----------
export const registerForms: Record<RegisterForm, { title: (school: string, year: number) => string; headerRows: number; columns: RegisterColumn[] }> = {
  master: {
    title: school => school + ' 人事档案总表',
    headerRows: 2,
    columns: [
      { id: 'seq', header: ['序号'], width: 5, read: () => '' },
      { id: 'school', header: ['单位名称'], width: 16, read: person => text(basic(person).单位名称) || person.schoolName },
      { ...plain('name', ['姓名'], 'basic', '姓名', { width: 8 }), identity: 'name' },
      { ...plain('identity', ['身份证号码'], 'basic', '身份证号码', { width: 20 }), identity: 'identity' },
      plain('formerName', ['基本资料', '曾用名'], 'basic', '曾用名', { width: 8 }),
      plain('financeUnitCode', ['基本资料', '财政单位编码'], 'basic', '财政单位编码', { width: 10 }),
      plain('gender', ['基本资料', '性别'], 'basic', '性别', { width: 5 }),
      plain('birth', ['基本资料', '出生日期'], 'basic', '出生日期', { date: 'YYYYMMDD', width: 10 }),
      plain('ethnicity', ['基本资料', '民族'], 'basic', '民族', { importMap: '民族', width: 6 }),
      plain('nativePlace', ['基本资料', '籍贯'], 'basic', '籍贯', { join: true, width: 10 }),
      plain('political', ['基本资料', '政治面貌'], 'basic', '政治面貌', { width: 8 }),
      plain('partyJoined', ['基本资料', '入党时间'], 'basic', '入党时间', { date: 'YYYYMMDD', width: 10 }),
      plain('putonghua', ['基本资料', '普通话等级'], 'basic', '普通话等级', { importMap: '普通话等级', width: 9 }),
      plain('workStart', ['基本资料', '参加工作时间'], 'basic', '参加工作时间', { date: 'YYYYMMDD', width: 10 }),
      { ...plain('workingYears', ['基本资料', '工作年限'], 'basic', '工作年限', { width: 7 }), read: readEffectiveWorkingYears },
      plain('schoolingYears', ['基本资料', '应计学龄'], 'basic', '应计学龄', { width: 8 }),
      plain('teachingStart', ['基本资料', '进入教师行业时间'], 'basic', '进入教师行业时间', { date: 'YYYYMMDD', width: 10 }),
      plain('countyEstablished', ['基本资料', '本县入编时间'], 'basic', '本县入编时间', { date: 'YYYYMM', width: 9 }),
      plain('unitJoined', ['基本资料', '进本单位时间'], 'basic', '进本单位时间', { date: 'YYYYMM', width: 9 }),
      plain('phone', ['基本资料', '联系电话'], 'basic', '联系电话', { width: 13 }),
      plain('address', ['基本资料', '现住址'], 'basic', '现住址', { join: true, width: 16 }),
      plain('remark', ['基本资料', '备注'], 'basic', '备注', { width: 10 }),
      plain('personStatus', ['编制与在岗', '人员状态'], 'employment', '人员状态', { width: 7 }),
      plain('staffingNature', ['编制与在岗', '人员性质'], 'employment', '人员性质', { width: 8 }),
      plain('establishmentCategory', ['编制与在岗', '编制类别'], 'employment', '编制类别', { width: 8 }),
      plain('inEstablishment', ['编制与在岗', '是否在编'], 'employment', '是否在编', { width: 6 }),
      plain('establishedSchool', ['编制与在岗', '编制单位'], 'employment', '编制单位', { width: 14 }),
      plain('actualUnit', ['编制与在岗', '实际工作单位'], 'employment', '实际工作单位', { width: 14 }),
      plain('onDuty', ['编制与在岗', '是否在岗'], 'employment', '是否在岗', { width: 6 }),
      plain('postType', ['编制与在岗', '岗位类别'], 'employment', '岗位类别', { width: 7 }),
      plain('workNature', ['编制与在岗', '工作性质'], 'employment', '工作性质', { width: 8 }),
      plain('contractPeriod', ['编制与在岗', '聘期内合同起止时间'], 'employment', '聘期内合同起止时间', { width: 16 }),
      plain('offDutyReason', ['编制与在岗', '不在岗原因'], 'employment', '不在岗原因', { width: 8 }),
      {
        id: 'offDutySince',
        header: ['编制与在岗', '不在岗起始时间'],
        width: 10,
        read: person => current(person, 'employment')?.values.是否在岗 === '否' ? writeDate(current(person, 'employment')?.validFrom, 'YYYYMMDD') : '',
        write: (cell, person) => {
          const raw = cell.trim()
          if (!raw) return { changes: [], issues: [] }
          if (suspectedIdentity.test(raw)) return { changes: [], issues: [{ column: 'offDutySince', message: '不在岗起始时间不能包含疑似身份证号码' }] }
          const ambiguous = ambiguousNumericYearMonthError('不在岗起始时间', person.numericCells?.offDutySince)
          if (ambiguous) return { changes: [], issues: [{ column: 'offDutySince', message: ambiguous }] }
          const date = readDate(raw)
          if (!date) return { changes: [], issues: [{ column: 'offDutySince', message: '不在岗起始时间日期认不出：' + raw.slice(0, 20) }] }
          const validFrom = date.precision === 'day' ? date.value : date.precision === 'month' ? `${date.value}-01` : `${date.value}-01-01`
          return { changes: [{ column: 'offDutySince', kind: 'employment', values: {}, period: { validFrom, validTo: null, precision: 'day' } }], issues: [] }
        },
      },
      plain('offDutyWhere', ['编制与在岗', '现在何处'], 'employment', '现在何处', { width: 10 }),
      { id: 'fulltimeEducation', header: ['学历经历', '全日制学历及专业'], width: 14, read: person => educationRead(person, 'fulltime'), write: educationWrite('fulltimeEducation', 'fulltime') },
      { id: 'highestEducation', header: ['学历经历', '最高学历及专业'], width: 14, read: person => educationRead(person, 'highest'), write: educationWrite('highestEducation', 'highest') },
      plain('title', ['职称资格', '职称'], 'title', '职称', { importMap: '职称简称', width: 10 }),
      plain('titleSubject', ['职称资格', '学科'], 'title', '学科', { width: 8 }),
      plain('titleDate', ['职称资格', '获得日期'], 'title', '获得日期', { date: 'YYYYMMDD', width: 10 }),
      plain('titleUnit', ['职称资格', '评审单位'], 'title', '评审单位', { width: 12 }),
      { id: credentialColumns.stage, header: ['教师资格与注册', '学段'], width: 8, read: person => credentialRead(person, '学段'), write: credentialWrite },
      { id: credentialColumns.subject, header: ['教师资格与注册', '学科'], width: 8, read: person => credentialRead(person, '学科'), write: credentialWrite },
      { id: credentialColumns.number, header: ['教师资格与注册', '证书号码'], width: 20, read: person => credentialRead(person, '证书号码'), write: credentialWrite },
      { id: credentialColumns.registration, header: ['教师资格与注册', '定期注册有效期起止时间'], width: 20, read: person => credentialRead(person, 'registration'), write: credentialWrite },
      { id: 'postCategory', header: ['岗位聘任', '职务类别'], width: 9, read: person => text(current(person, 'appointment')?.values.职务类别), write: appointmentWrite },
      { id: 'appointment', header: ['岗位聘任', '岗位职务'], width: 10, read: person => text(current(person, 'appointment')?.values.岗位职务), write: appointmentWrite },
      { id: 'postLevel', header: ['岗位聘任', '岗位等级'], width: 8, read: person => text(current(person, 'appointment')?.values.岗位等级), write: appointmentWrite },
      { id: 'postLevelSince', header: ['岗位聘任', '岗位等级聘用时间'], width: 10, read: person => writeDate(current(person, 'appointment')?.values.岗位等级聘用时间, 'YYYYMM'), write: appointmentWrite },
      { id: 'salaryGrade', header: ['岗位聘任', '薪级'], width: 7, read: person => text(current(person, 'appointment')?.values.薪级), write: appointmentWrite },
      { id: 'appointingUnit', header: ['岗位聘任', '任命单位'], width: 10, read: person => text(current(person, 'appointment')?.values.任命单位), write: appointmentWrite },
      { id: 'approvalNumber', header: ['岗位聘任', '批复文号'], width: 10, read: person => text(current(person, 'appointment')?.values.批复文号), write: appointmentWrite },
      { id: 'isConcurrent', header: ['岗位聘任', '是否兼任'], width: 6, read: person => text(current(person, 'appointment')?.values.是否兼任), write: appointmentWrite },
      { id: 'postSince', header: ['岗位聘任', '聘任开始日期'], width: 10, read: person => writeDate(current(person, 'appointment')?.validFrom, 'YYYYMMDD'), write: appointmentWrite },
      { id: 'teaching', header: ['任教安排', '任教班级、学科、节数'], width: 18, read: teachingRead, write: teachingWrite },
      { id: 'weeklyHours', header: ['任教安排', '总周课时数'], width: 6, read: person => { const hours = live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid).reduce((sum, record) => sum + Number(record.values.周课时 ?? 0), 0); return hours ? String(hours) : '' } },
      { id: 'headTeacher', header: ['任教安排', '是否任班主任'], width: 6, read: person => { const list = live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid); return list.some(record => record.values.是否班主任 === '是') ? '是' : list.length ? '否' : '' }, write: teachingWrite },
      { id: 'experience', header: ['工作履历'], width: 28, read: experienceRead, write: experienceWrite },
    ],
  },
  basicInfo: {
    title: () => '在编教职工基本信息登记表',
    headerRows: 3,
    columns: [
      { id: 'seq', header: ['序号'], width: 5, read: () => '' },
      { id: 'school', header: ['单位全称'], width: 18, read: person => person.schoolName },
      { ...plain('name', ['姓名'], 'basic', '姓名', { width: 8 }), identity: 'name' },
      plain('gender', ['性别'], 'basic', '性别', { width: 5 }),
      { ...plain('identity', ['身份证号码'], 'basic', '身份证号码', { width: 20 }), identity: 'identity' },
      plain('ethnicity', ['民族'], 'basic', '民族', { map: '民族', width: 6 }),
      { ...plain('nativePlace', ['籍贯'], 'basic', '籍贯', { join: true, width: 8 }), read: person => { const value = text(basic(person).籍贯); return value.length === 4 ? value.slice(0, 2) + '\n' + value.slice(2) : value } },
      plain('political', ['政治面貌'], 'basic', '政治面貌', { width: 8 }),
      plain('partyJoined', ['入党时间'], 'basic', '入党时间', { date: 'YYYYMMDD', width: 10 }),
      plain('staffingNature', ['人员性质'], 'employment', '人员性质', { width: 8 }),
      { id: 'fulltimeEducation', header: ['学历', '全日制学历及专业'], width: 14, read: person => educationRead(person, 'fulltime'), write: educationWrite('fulltimeEducation', 'fulltime') },
      { id: 'highestEducation', header: ['学历', '最高学历及专业'], width: 14, read: person => educationRead(person, 'highest'), write: educationWrite('highestEducation', 'highest') },
      plain('countyEstablished', ['本县入编时间'], 'basic', '本县入编时间', { date: 'YYYYMM', width: 9 }),
      plain('title', ['职称', '职称'], 'title', '职称', { importMap: '职称简称', width: 10 }),
      plain('titleSubject', ['职称', '学科'], 'title', '学科', { width: 8 }),
      plain('titleDate', ['职称', '获得时间'], 'title', '获得日期', { date: 'YYYYMMDD', width: 10 }),
      { id: credentialColumns.stage, header: ['教师资格证（多本教资均需如实填写）', '学段'], width: 8, read: person => credentialRead(person, '学段'), write: credentialWrite },
      { id: credentialColumns.subject, header: ['教师资格证（多本教资均需如实填写）', '学科'], width: 8, read: person => credentialRead(person, '学科'), write: credentialWrite },
      { id: credentialColumns.number, header: ['教师资格证（多本教资均需如实填写）', '证书号码'], width: 20, read: person => credentialRead(person, '证书号码'), write: credentialWrite },
      { id: credentialColumns.registration, header: ['教师资格证（多本教资均需如实填写）', '定期注册有效期起止时间'], width: 20, read: person => credentialRead(person, 'registration'), write: credentialWrite },
      { id: 'appointment', header: ['职务', '岗位职务'], width: 10, read: person => text(current(person, 'appointment')?.values.岗位职务), write: appointmentWrite },
      { id: 'appointingUnit', header: ['职务', '任命单位'], width: 10, read: person => text(current(person, 'appointment')?.values.任命单位), write: appointmentWrite },
      { id: 'approvalNumber', header: ['职务', '批复文号'], width: 10, read: person => text(current(person, 'appointment')?.values.批复文号), write: appointmentWrite },
      { id: 'postSince', header: ['职务', '在现单位任现职时间'], width: 9, read: person => writeDate(current(person, 'appointment')?.validFrom, 'YYYYMM'), write: appointmentWrite },
      plain('onDuty', ['是否在岗'], 'employment', '是否在岗', { width: 5 }),
      plain('postType', ['在岗情况', '岗位'], 'employment', '岗位类别', { width: 7 }),
      { id: 'teaching', header: ['在岗情况', '任教班级、学科、节数'], width: 18, read: teachingRead, write: teachingWrite },
      { id: 'weeklyHours', header: ['在岗情况', '总周课时数'], width: 6, read: person => { const hours = live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid).reduce((sum, record) => sum + Number(record.values.周课时 ?? 0), 0); return hours ? String(hours) : '' } },
      { id: 'headTeacher', header: ['在岗情况', '是否任班主任'], width: 6, read: person => { const list = live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid); return list.some(record => record.values.是否班主任 === '是') ? '是' : list.length ? '否' : '' }, write: teachingWrite },
      plain('offDutyReason', ['不在岗情况', '原因'], 'employment', '不在岗原因', { width: 8 }),
      {
        id: 'offDutySince',
        header: ['不在岗情况', '起始时间'],
        width: 9,
        read: person => current(person, 'employment')?.values.是否在岗 === '否' ? writeDate(current(person, 'employment')?.validFrom, 'YYYYMM') : '',
        write: (cell, person) => {
          const raw = cell.trim()
          if (!raw) return { changes: [], issues: [] }
          if (suspectedIdentity.test(raw)) return { changes: [], issues: [{ column: 'offDutySince', message: '不在岗起始时间不能包含疑似身份证号码' }] }
          const ambiguous = ambiguousNumericYearMonthError('不在岗起始时间', person.numericCells?.offDutySince)
          if (ambiguous) return { changes: [], issues: [{ column: 'offDutySince', message: ambiguous }] }
          const date = readDate(raw)
          if (!date) return { changes: [], issues: [{ column: 'offDutySince', message: '不在岗起始时间日期认不出：' + raw.slice(0, 20) }] }
          const validFrom = date.precision === 'day' ? date.value : date.precision === 'month' ? `${date.value}-01` : `${date.value}-01-01`
          return { changes: [{ column: 'offDutySince', kind: 'employment', values: {}, period: { validFrom, validTo: null, precision: 'day' } }], issues: [] }
        },
      },
      plain('offDutyWhere', ['不在岗情况', '现在何处'], 'employment', '现在何处', { width: 10 }),
      plain('address', ['现住址'], 'basic', '现住址', { join: true, width: 16 }),
      plain('phone', ['联系电话'], 'basic', '联系电话', { width: 13 }),
      { id: 'experience', header: ['工作履历（从进入教师行业时间算起）（所有单位名称均使用全称）'], width: 28, read: experienceRead, write: experienceWrite },
      plain('remark', ['备注'], 'basic', '备注', { width: 10 }),
    ],
  },
  staffInfo: {
    title: () => '事业单位工作人员信息表',
    headerRows: 1,
    columns: [
      { id: 'seq', header: ['序号'], width: 5, read: () => '' },
      { id: 'school', header: ['单位名称'], width: 14, read: person => person.schoolName },
      { id: 'name', header: ['姓名'], width: 8, identity: 'name', read: person => text(basic(person).姓名) },
      { id: 'identity', header: ['身份证号码'], width: 20, identity: 'identity', read: person => text(basic(person).身份证号码) },
      { id: 'nativePlace', header: ['籍贯'], width: 8, read: person => text(basic(person).籍贯) },
      { id: 'workStart', header: ['参加工作年月'], width: 10, read: person => writeDate(basic(person).参加工作时间, 'YYYY.MM') },
      { id: 'political', header: ['政治面貌'], width: 8, read: person => text(basic(person).政治面貌) },
      { id: 'postLevel', header: ['现聘岗位等级'], width: 10, read: person => text(current(person, 'appointment')?.values.岗位等级) },
      { id: 'postLevelSince', header: ['现岗位等级聘用时间'], width: 12, read: person => writeDate(current(person, 'appointment')?.values.岗位等级聘用时间, 'YYYY.MM') },
      {
        id: 'jobAndSince',
        header: ['现任职务及任职年月'],
        width: 14,
        read: person => {
          const app = current(person, 'appointment')
          const post = text(app?.values.岗位职务)
          if (!post || post === '教师') return ''
          return post + writeDate(app?.validFrom, 'YYYYMM')
        },
      },
      { id: 'title', header: ['职称（职业资格）'], width: 11, read: person => text(current(person, 'title')?.values.职称) },
      { id: 'establishmentCategory', header: ['编制类别'], width: 8, read: person => text(current(person, 'employment')?.values.编制类别) },
      {
        id: 'fulltimeDegree',
        header: ['全日制学历'],
        width: 9,
        read: person => {
          const ft = live(person, 'education').filter(r => r.values.学习形式 === '全日制').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
          return text(ft?.values.学历)
        },
      },
      {
        id: 'fulltimeMajor',
        header: ['全日制学历所学专业'],
        width: 14,
        read: person => {
          const ft = live(person, 'education').filter(r => r.values.学习形式 === '全日制').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
          return text(ft?.values.专业)
        },
      },
      {
        id: 'highestDegree',
        header: ['最高学历'],
        width: 9,
        read: person => {
          const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
          return text(best?.values.学历)
        },
      },
      {
        id: 'highestMajor',
        header: ['最高学历所学专业'],
        width: 14,
        read: person => {
          const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
          return text(best?.values.专业)
        },
      },
      { id: 'unitJoined', header: ['进本单位时间'], width: 10, read: person => writeDate(basic(person).进本单位时间, 'YYYY.MM') },
      { id: 'contractPeriod', header: ['聘期内合同起止时间'], width: 16, read: person => text(current(person, 'employment')?.values.聘期内合同起止时间) },
      { id: 'disciplinary', header: ['党政纪处分情况（时间及类别）'], width: 16, read: () => '' },
    ],
  },
  payrollRoster: {
    title: school => school + ' 在职人员工资花名册',
    headerRows: 1,
    columns: [
      { id: 'seq', header: ['序号'], width: 5, read: () => '' },
      { id: 'school', header: ['单位名称'], width: 16, read: person => person.schoolName },
      { ...plain('name', ['姓名'], 'basic', '姓名', { width: 8 }), identity: 'name' },
      plain('workStart', ['工作时间'], 'basic', '参加工作时间', { date: 'YYYY.MM', width: 10 }),
      {
        id: 'workingYears',
        header: ['工作年限'],
        width: 8,
        read: readEffectiveWorkingYears,
        write: cell => {
          const raw = cell.trim().replace(/\.0$/, '')
          if (!raw || raw === '--' || raw === '—') return { changes: [], issues: [] }
          if (suspectedIdentity.test(raw)) return { changes: [], issues: [{ column: 'workingYears', message: '工作年限中不能包含疑似身份证号码' }] }
          return one('workingYears', 'basic', { 工作年限: raw })
        },
      },
      {
        id: 'schoolingYears',
        header: ['应计学龄'],
        width: 8,
        read: person => text(basic(person).应计学龄) || '--',
        write: cell => {
          const raw = cell.trim()
          if (!raw || raw === '--' || raw === '—' || raw === '-') return { changes: [], issues: [] }
          if (suspectedIdentity.test(raw)) return { changes: [], issues: [{ column: 'schoolingYears', message: '应计学龄中不能包含疑似身份证号码' }] }
          return one('schoolingYears', 'basic', { 应计学龄: raw })
        },
      },
      { id: 'postLevel', header: ['工资职级'], width: 10, read: person => text(current(person, 'appointment')?.values.岗位等级), write: appointmentWrite },
      { id: 'postLevelSince', header: ['任职时间'], width: 10, read: person => writeDate(current(person, 'appointment')?.values.岗位等级聘用时间, 'YYYY.MM'), write: appointmentWrite },
      { id: 'salaryGrade', header: ['级别档次'], width: 9, read: person => text(current(person, 'appointment')?.values.薪级), write: appointmentWrite },
      // Read-only hints used solely for secondary duplicate-name disambiguation during multi-table batch onboarding:
      { id: 'gender', header: ['性别'], width: 5, read: person => text(basic(person).性别) },
      { id: 'birth', header: ['出生年月'], width: 8, read: person => writeDate(basic(person).出生日期, 'YYYY.MM') },
    ],
  },
  assessment: {
    title: (school, year) => school + ' ' + year + ' 年度考核结果登记表',
    headerRows: 1,
    columns: [
      { id: 'seq', header: ['本校序号'], width: 6, read: () => '' },
      { id: 'school', header: ['学校名称'], width: 14, read: person => person.schoolName },
      { ...plain('name', ['姓名'], 'basic', '姓名', { width: 8 }), identity: 'name' },
      {
        id: 'job',
        header: ['职务、岗位'],
        width: 10,
        read: person => text(current(person, 'appointment')?.values.岗位职务),
        write: (cell, _person, ctx) => {
          const post = cell.trim()
          if (!post) return { changes: [], issues: [] }
          if (suspectedIdentity.test(post)) return { changes: [], issues: [{ column: 'job', message: '职务、岗位中不能包含疑似身份证号码' }] }
          return {
            changes: [{
              column: 'job',
              kind: 'appointment',
              key: { 岗位职务: post },
              values: { 岗位职务: post, ...appointmentDefaults(ctx, { 岗位职务: post }) },
              draft: false,
            }],
            issues: [],
          }
        },
      },
      { id: 'grade', header: ['考核等次'], width: 8, read: person => text(person.grade) },
      plain('gender', ['性别'], 'basic', '性别', { width: 5 }),
      plain('ethnicity', ['民族'], 'basic', '民族', { map: '民族', width: 6 }),
      plain('birth', ['出生年月'], 'basic', '出生日期', { date: 'YYYYMM', width: 8 }),
      plain('workStart', ['工作年月'], 'basic', '参加工作时间', { date: 'YYYYMM', width: 8 }),
      plain('workNature', ['工作性质'], 'employment', '工作性质', { width: 8 }),
      { id: 'ownership', header: ['公、民办'], width: 6, read: person => text(person.ownership) },
      { id: 'degreeLevel', header: ['最高学历的层次'], width: 8, read: person => { const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]; return text(best?.values.学历) } },
      { id: 'graduation', header: ['何年、何校、何专业、何形式毕业'], width: 24, read: (person, ctx) => {
        const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
        if (!best) return ''
        const mode = text(best.values.学习形式)
        const writtenMode = mode ? ctx.lookups.valueMap('学习形式').written(mode) : ''
        return writeDate(best.values.毕业日期, 'YYYYMM').slice(0, 4) + text(best.values.毕业院校) + text(best.values.专业) + writtenMode
      } },
      { id: 'titleYear', header: ['何年何职称'], width: 9, read: (person, ctx) => {
        const title = current(person, 'title')
        return title ? writeDate(title.values.获得日期, 'YYYYMM').slice(2, 4) + ctx.lookups.valueMap('职称简称').written(text(title.values.职称)) : ''
      } },
      { id: 'credential', header: ['教师证'], width: 6, read: person => text(live(person, 'credential')[0]?.values.学段) },
      plain('putonghua', ['普通话'], 'basic', '普通话等级', { map: '普通话等级', width: 6 }),
      plain('partyJoined', ['入党年月'], 'basic', '入党时间', { date: 'YYYYMM', width: 8 }),
      plain('establishedSchool', ['编制所在学校'], 'employment', '编制单位', { width: 12 }),
      // Q5: this column holds the mobile number.
      plain('remark', ['备注'], 'basic', '联系电话', { width: 13 }),
    ],
  },
}

const lookupRowIndexCache = new WeakMap<Ctx, Map<string, Map<string, Record<string, string>>>>()

function lookupRowFor(ctx: Ctx, tableUid: string, keyColumn: string, keyValue: string): Record<string, string> | undefined {
  if (!keyValue) return undefined
  let byTable = lookupRowIndexCache.get(ctx)
  if (!byTable) {
    byTable = new Map()
    lookupRowIndexCache.set(ctx, byTable)
  }
  const cacheKey = tableUid + '\0' + keyColumn
  let index = byTable.get(cacheKey)
  if (!index) {
    index = new Map()
    for (const row of ctx.lookups.rows(tableUid)) {
      const k = (row.values[keyColumn] ?? '').trim()
      if (k && !index.has(k)) index.set(k, row.values)
    }
    byTable.set(cacheKey, index)
  }
  return index.get(keyValue)
}

function lookupDerivedColumn(field: CustomField, exportCol: string, leafTitle: string): RegisterColumn {
  return {
    id: `custom_${field.fieldUid}__lookup_${exportCol}`,
    header: [definitions[field.kind].label, leafTitle],
    width: 12,
    read: (person, ctx) => {
      const raw = field.kind === 'basic' ? basic(person)[field.name] : current(person, field.kind)?.values[field.name]
      const keyValue = text(raw).trim()
      if (!keyValue || !field.lookupTableUid || !field.lookupKeyColumn) return ''
      return lookupRowFor(ctx, field.lookupTableUid, field.lookupKeyColumn, keyValue)?.[exportCol] ?? ''
    },
  }
}

// Resolves a register's columns with any region-level overrides or custom columns saved in form_fields (migration 018),
// and automatically includes any active region custom fields from hr_custom_fields (migration 028) plus any lookup-table
// columns configured to be exported alongside a linked custom field (migration 036) in master/basicInfo/staffInfo/assessment.
export function resolveRegisterColumns(db: PlatformDatabase | undefined, form: RegisterForm, now: () => number = Date.now): RegisterColumn[] {
  const base = registerForms[form].columns
  if (!db) return base
  const customList = createCustomFields(db, now).list().filter(item => item.active)
  let withCustoms: RegisterColumn[] = base
  if (form === 'master' || form === 'basicInfo' || form === 'staffInfo' || form === 'assessment') {
    const usedLeafs = new Set(base.map(col => col.header.at(-1) ?? ''))
    const appended: RegisterColumn[] = []
    for (const field of customList) {
      if (!base.some(col => col.header.at(-1) === field.name)) {
        usedLeafs.add(field.name)
        const header = form === 'master' ? [definitions[field.kind].label, field.name] : [field.name]
        appended.push(plain('custom_' + field.fieldUid, header, field.kind, field.name, {
          ...(field.type === 'date' ? { date: 'YYYYMMDD' as const } : {}),
          width: 10,
        }))
      }
      if (field.lookupTableUid && field.lookupKeyColumn && field.lookupExportColumns.length) {
        for (const exportCol of field.lookupExportColumns) {
          const leaf = usedLeafs.has(exportCol) ? `${field.name}·${exportCol}` : exportCol
          usedLeafs.add(leaf)
          const derived = lookupDerivedColumn(field, exportCol, leaf)
          appended.push(form === 'master' ? derived : { ...derived, header: [leaf] })
        }
      }
    }
    withCustoms = [...base, ...appended]
  }
  if (!hasPlatformMigration(db, 18)) return withCustoms
  const region = readRegion(db)
  if (!region) return withCustoms
  const rows = db.prepare<[string, string], { field: string; label: string; source: string; type: string; active: number; sort_order: number }>(
    'SELECT field, label, source, type, active, sort_order FROM form_fields WHERE region_uid = ? AND form = ? ORDER BY sort_order, field',
  ).all(region.uid, form)
  if (!rows.length) return withCustoms
  const byId = new Map(rows.map(row => [row.field, row]))
  const resolved: RegisterColumn[] = []
  for (const col of withCustoms) {
    const ov = byId.get(col.id)
    if (!ov) { resolved.push(col); continue }
    byId.delete(col.id)
    if (ov.active === 0 && !col.identity) continue
    const nextHeader = [...col.header.slice(0, -1), ov.label]
    resolved.push({ ...col, header: nextHeader })
  }
  for (const extra of byId.values()) {
    if (extra.active === 0) continue
    const parsed = resolveFieldSource(extra.source, customList)
    if (!parsed) continue
    resolved.push(plain(extra.field, [extra.label], parsed.kind, parsed.field, {
      ...(extra.type === 'dateMonth' ? { date: 'YYYYMM' as const } : extra.type === 'date' ? { date: 'YYYYMMDD' as const } : {}),
    }))
  }
  return resolved
}

function resolveFieldSource(source: string, customList: CustomField[]): { kind: RecordKind; field: string } | null {
  const dot = source.indexOf('.')
  if (dot > 0) {
    const kind = source.slice(0, dot) as RecordKind
    const field = source.slice(dot + 1)
    if (definitions[kind]?.fields.includes(field) || customList.some(item => item.kind === kind && item.name === field)) return { kind, field }
    return null
  }
  for (const [kind, def] of Object.entries(definitions) as [RecordKind, (typeof definitions)[RecordKind]][]) {
    if (def.fields.includes(source)) return { kind, field: source }
  }
  const custom = customList.find(item => item.name === source)
  return custom ? { kind: custom.kind, field: custom.name } : null
}

// ---------- view & export ----------
function masterAtomicViewColumns(db: PlatformDatabase, now: () => number): RegisterColumn[] {
  const ftEdu = (p: PersonFile) => live(p, 'education').filter(r => r.values.学习形式 === '全日制').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
  const hiEdu = (p: PersonFile) => live(p, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
  const cred = (p: PersonFile) => live(p, 'credential')[0]
  const reg = (p: PersonFile) => {
    const c = cred(p)
    return c ? latest(live(p, 'registration').filter(r => r.values.资格记录号 === c.recordUid)) : latest(live(p, 'registration'))
  }
  const col = (id: string, header: string[], width: number, read: (p: PersonFile) => string): RegisterColumn => ({ id, header, width, read })
  const base: RegisterColumn[] = [
    col('seq', ['序号'], 5, () => ''),
    col('school', ['单位名称'], 16, p => text(basic(p).单位名称) || p.schoolName),
    col('name', ['姓名'], 8, p => text(basic(p).姓名)),
    col('identity', ['身份证号码'], 20, p => text(basic(p).身份证号码)),
    col('formerName', ['基本资料', '曾用名'], 8, p => text(basic(p).曾用名)),
    col('gender', ['基本资料', '性别'], 5, p => text(basic(p).性别)),
    col('birth', ['基本资料', '出生日期'], 10, p => text(basic(p).出生日期)),
    col('ethnicity', ['基本资料', '民族'], 6, p => text(basic(p).民族)),
    col('nativePlace', ['基本资料', '籍贯'], 10, p => text(basic(p).籍贯)),
    col('political', ['基本资料', '政治面貌'], 8, p => text(basic(p).政治面貌)),
    col('partyJoined', ['基本资料', '入党时间'], 10, p => text(basic(p).入党时间)),
    col('putonghua', ['基本资料', '普通话等级'], 9, p => text(basic(p).普通话等级)),
    col('workStart', ['基本资料', '参加工作时间'], 10, p => text(basic(p).参加工作时间)),
    col('workingYears', ['基本资料', '工作年限'], 7, p => readEffectiveWorkingYears(p, { now } as Ctx)),
    col('schoolingYears', ['基本资料', '应计学龄'], 8, p => text(basic(p).应计学龄)),
    col('countyEstablished', ['基本资料', '本县入编时间'], 10, p => text(basic(p).本县入编时间)),
    col('unitJoined', ['基本资料', '进本单位时间'], 10, p => text(basic(p).进本单位时间)),
    col('phone', ['基本资料', '联系电话'], 13, p => text(basic(p).联系电话)),
    col('address', ['基本资料', '现住址'], 16, p => text(basic(p).现住址)),
    col('remark', ['基本资料', '备注'], 10, p => text(basic(p).备注)),
    col('personStatus', ['编制与在岗', '人员状态'], 7, p => text(current(p, 'employment')?.values.人员状态)),
    col('staffingNature', ['编制与在岗', '人员性质'], 8, p => text(current(p, 'employment')?.values.人员性质)),
    col('establishmentCategory', ['编制与在岗', '编制类别'], 8, p => text(current(p, 'employment')?.values.编制类别)),
    col('inEstablishment', ['编制与在岗', '是否在编'], 6, p => text(current(p, 'employment')?.values.是否在编)),
    col('establishedSchool', ['编制与在岗', '编制单位'], 14, p => text(current(p, 'employment')?.values.编制单位)),
    col('actualUnit', ['编制与在岗', '实际工作单位'], 14, p => text(current(p, 'employment')?.values.实际工作单位)),
    col('onDuty', ['编制与在岗', '是否在岗'], 6, p => text(current(p, 'employment')?.values.是否在岗)),
    col('postType', ['编制与在岗', '岗位类别'], 8, p => text(current(p, 'employment')?.values.岗位类别)),
    col('workNature', ['编制与在岗', '工作性质'], 8, p => text(current(p, 'employment')?.values.工作性质)),
    col('contractPeriod', ['编制与在岗', '聘期内合同起止时间'], 14, p => text(current(p, 'employment')?.values.聘期内合同起止时间)),
    col('offDutyReason', ['编制与在岗', '不在岗原因'], 9, p => text(current(p, 'employment')?.values.不在岗原因)),
    col('offDutySince', ['编制与在岗', '不在岗起始时间'], 10, p => current(p, 'employment')?.values.是否在岗 === '否' ? text(current(p, 'employment')?.validFrom) : ''),
    col('offDutyWhere', ['编制与在岗', '现在何处'], 10, p => text(current(p, 'employment')?.values.现在何处)),
    col('fulltimeGradDate', ['学历经历', '全日制毕业日期'], 10, p => text(ftEdu(p)?.values.毕业日期)),
    col('fulltimeDegree', ['学历经历', '全日制学历'], 8, p => text(ftEdu(p)?.values.学历)),
    col('fulltimeSchool', ['学历经历', '全日制毕业院校'], 14, p => text(ftEdu(p)?.values.毕业院校)),
    col('fulltimeMajor', ['学历经历', '全日制专业'], 12, p => text(ftEdu(p)?.values.专业)),
    col('highestStudyMode', ['学历经历', '最高学历学习形式'], 10, p => text(hiEdu(p)?.values.学习形式)),
    col('highestGradDate', ['学历经历', '最高学历毕业日期'], 10, p => text(hiEdu(p)?.values.毕业日期)),
    col('highestDegree', ['学历经历', '最高学历'], 8, p => text(hiEdu(p)?.values.学历)),
    col('highestSchool', ['学历经历', '最高学历毕业院校'], 14, p => text(hiEdu(p)?.values.毕业院校)),
    col('highestMajor', ['学历经历', '最高学历专业'], 12, p => text(hiEdu(p)?.values.专业)),
    col('title', ['职称资格', '职称'], 10, p => text(current(p, 'title')?.values.职称)),
    col('titleSubject', ['职称资格', '职称学科'], 8, p => text(current(p, 'title')?.values.学科)),
    col('titleDate', ['职称资格', '职称获得日期'], 10, p => text(current(p, 'title')?.values.获得日期)),
    col('titleUnit', ['职称资格', '职称评审单位'], 12, p => text(current(p, 'title')?.values.评审单位)),
    col('credentialStage', ['教师资格与注册', '教师资格学段'], 9, p => text(cred(p)?.values.学段)),
    col('credentialSubject', ['教师资格与注册', '教师资格学科'], 9, p => text(cred(p)?.values.学科)),
    col('credentialNumber', ['教师资格与注册', '教师资格证书号码'], 18, p => text(cred(p)?.values.证书号码)),
    col('registrationResult', ['教师资格与注册', '定期注册结论'], 9, p => text(reg(p)?.values.注册结论)),
    col('registrationFrom', ['教师资格与注册', '定期注册生效日期'], 11, p => text(reg(p)?.validFrom)),
    col('registrationTo', ['教师资格与注册', '定期注册截止日期'], 11, p => reg(p)?.validTo ? dayBefore(text(reg(p)?.validTo)) : ''),
    col('postCategory', ['岗位聘任', '职务类别'], 9, p => text(current(p, 'appointment')?.values.职务类别)),
    col('appointment', ['岗位聘任', '岗位职务'], 10, p => text(current(p, 'appointment')?.values.岗位职务)),
    col('postLevel', ['岗位聘任', '岗位等级'], 9, p => text(current(p, 'appointment')?.values.岗位等级)),
    col('postLevelSince', ['岗位聘任', '岗位等级聘用时间'], 11, p => text(current(p, 'appointment')?.values.岗位等级聘用时间)),
    col('salaryGrade', ['岗位聘任', '薪级'], 7, p => text(current(p, 'appointment')?.values.薪级)),
    col('appointingUnit', ['岗位聘任', '任命单位'], 10, p => text(current(p, 'appointment')?.values.任命单位)),
    col('approvalNumber', ['岗位聘任', '批复文号'], 10, p => text(current(p, 'appointment')?.values.批复文号)),
    col('isConcurrent', ['岗位聘任', '是否兼任'], 7, p => text(current(p, 'appointment')?.values.是否兼任)),
    col('postSince', ['岗位聘任', '聘任开始日期'], 10, p => text(current(p, 'appointment')?.validFrom)),
  ]
  const customList = createCustomFields(db, now).list().filter(item => item.active)
  for (const field of customList) {
    if (!base.some(c => c.header.at(-1) === field.name)) {
      base.push(col('custom_' + field.fieldUid, [definitions[field.kind].label, field.name], 10, p => text(current(p, field.kind)?.values[field.name])))
    }
  }
  return base
}

export function buildRegisterView(form: RegisterForm, people: PersonFile[], schoolName: string, year: number, db: PlatformDatabase, now: () => number) {
  const spec = registerForms[form]
  const columns = form === 'master' ? masterAtomicViewColumns(db, now) : resolveRegisterColumns(db, form, now)
  const ctx: Ctx = { lookups: createLookups(db, now), customFields: createCustomFields(db, now).list().filter(item => item.active), fileName: '' }
  return {
    title: spec.title(schoolName, year),
    columns: columns.map(column => ({
      id: column.id,
      header: column.header,
      label: column.header.join(' / '),
      width: column.width ?? 10,
    })),
    rows: people.map((person, rowIndex) => ({
      personUid: person.personUid,
      name: person.name,
      cells: Object.fromEntries(columns.map(column => [column.id, column.id === 'seq' ? String(rowIndex + 1) : column.read(person, ctx)])),
    })),
  }
}

export async function exportRegister(
  form: RegisterForm,
  people: PersonFile[],
  schoolName: string,
  year: number,
  db: PlatformDatabase,
  now: () => number,
  options?: { columns?: readonly string[] },
) {
  const spec = registerForms[form]
  const allColumns = resolveRegisterColumns(db, form, now)
  const selectedIds = options?.columns?.length ? new Set(options.columns.map(c => c.trim()).filter(Boolean)) : null
  // 2026-11-22: when exporting a custom subset of columns, 姓名 and 身份证号码 (identity columns) + 序号 are always mandatory.
  const columns = selectedIds
    ? allColumns.filter(col => col.id === 'seq' || Boolean(col.identity) || selectedIds.has(col.id))
    : allColumns
  const ctx: Ctx = { lookups: createLookups(db, now), customFields: createCustomFields(db, now).list().filter(item => item.active), fileName: '' }
  const workbook = new ExcelJS.Workbook()
  workbook.creator = '老九办公云平台'
  workbook.created = new Date(now())
  const sheet = workbook.addWorksheet(form === 'assessment' ? '年度考核结果登记表' : form === 'master' ? '人事档案总表' : form === 'staffInfo' ? '事业单位工作人员信息表' : form === 'payrollRoster' ? '在职人员工资花名册' : '在编教职工基本信息登记表')
  const width = columns.length
  if (width > 1) sheet.mergeCells(1, 1, 1, width)
  sheet.getCell(1, 1).value = spec.title(schoolName, year)
  const metaLeftEnd = width > 4 ? width - 4 : Math.max(1, width - 1)
  if (metaLeftEnd > 1) sheet.mergeCells(2, 1, 2, metaLeftEnd)
  sheet.getCell(2, 1).value = (form === 'assessment' ? '单位（盖公章）：' : form === 'staffInfo' ? '主管部门（盖章）：' : '单位名称（盖章）：') + schoolName
  if (width > 1) sheet.getCell(2, width).value = '填报日期：' + chineseDate(now())
  // Header: 3 rows (附件1) or 1 row (附件4). A one-level header spans all header rows; a two-level header merges its parent
  // across the columns sharing it and its leaf down to the last header row.
  const top = 3
  const bottom = top + spec.headerRows - 1
  columns.forEach((column, index) => {
    const col = index + 1
    if (column.header.length === 1) {
      if (bottom > top) sheet.mergeCells(top, col, bottom, col)
      sheet.getCell(top, col).value = column.header[0]
    } else {
      sheet.getCell(top + 1, col).value = column.header[1]
      if (bottom > top + 1) sheet.mergeCells(top + 1, col, bottom, col)
    }
  })
  let start = 0
  while (start < columns.length) {
    const parent = columns[start].header.length > 1 ? columns[start].header[0] : null
    let end = start
    while (parent && end + 1 < columns.length && columns[end + 1].header[0] === parent && columns[end + 1].header.length > 1) end += 1
    if (parent) { if (end > start) sheet.mergeCells(top, start + 1, top, end + 1); sheet.getCell(top, start + 1).value = parent }
    start = end + 1
  }
  people.forEach((person, rowIndex) => {
    const row = bottom + 1 + rowIndex
    columns.forEach((column, index) => {
      sheet.getCell(row, index + 1).value = column.id === 'seq' ? rowIndex + 1 : column.read(person, ctx)
    })
  })
  styleRegisterSheet(sheet, { columns: width, headerRow: bottom, lastRow: bottom + people.length, widths: columns.map(column => column.width ?? 10) })
  for (let row = top; row < bottom; row += 1) for (let col = 1; col <= width; col += 1) {
    const cell = sheet.getCell(row, col)
    cell.font = { bold: true }
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true }
    cell.border = sheet.getCell(bottom, col).border
    cell.fill = sheet.getCell(bottom, col).fill
  }
  sheet.views = [{ state: 'frozen', ySplit: bottom }]
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

// ---------- reading an uploaded register ----------
const squeeze = (value: string) => value.replace(/[\s　]+/g, '')
const MAX_SCAN_COLS = 500
const MAX_FALLBACK_ROWS = 50_000

const cellInfoFromExcelValue = (value: ExcelJS.CellValue, numFmt?: string): SheetCellInfo => {
  if (value === null || value === undefined) return { text: '', isNumeric: false }
  if (value instanceof Date) return { text: value.toISOString().slice(0, 10), isNumeric: false, ...(numFmt ? { numFmt } : {}) }
  if (typeof value === 'number') {
    return { text: formatNumericCell(value, numFmt), isNumeric: true, rawNumber: value, ...(numFmt ? { numFmt } : {}) }
  }
  if (typeof value === 'object') {
    if ('richText' in value) return { text: value.richText.map(part => part.text).join(''), isNumeric: false }
    if ('result' in value) return cellInfoFromExcelValue(value.result as ExcelJS.CellValue, numFmt)
    if ('text' in value && typeof value.text === 'string') return { text: value.text, isNumeric: false }
  }
  return { text: String(value), isNumeric: false }
}

export class RegisterReadError extends Error {}
export interface RegisterRow { rowNumber: number; cells: Record<string, string>; numericCells?: Record<string, NumericCellMeta> }

async function loadSheets(data: Buffer): Promise<XlsSheet[]> {
  const isZip = data.subarray(0, 4).toString('latin1') === 'PK\u0003\u0004'
  const isOle2 = data.length >= 8 && data.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1'
  if (isZip) {
    const workbook = new ExcelJS.Workbook()
    try { await workbook.xlsx.load(Uint8Array.from(data).buffer) } catch { throw new RegisterReadError('文件无法打开，请确认是 Excel 工作簿') }
    return workbook.worksheets.map(ws => {
      const readCell = (row: number, col: number): SheetCellInfo => {
        const found = ws.findRow(row)?.findCell(col)
        if (!found) return { text: '', isNumeric: false }
        const cell = found.isMerged ? found.master : found
        return cellInfoFromExcelValue(cell.value, typeof cell.numFmt === 'string' ? cell.numFmt : undefined)
      }
      return {
        name: ws.name,
        rowCount: ws.rowCount,
        columnCount: Math.min(ws.columnCount, MAX_SCAN_COLS),
        getCellText(row: number, col: number) {
          return readCell(row, col).text
        },
        getCellInfo(row: number, col: number) {
          return readCell(row, col)
        },
        nonEmptyRows() {
          const indices: number[] = []
          ws.eachRow({ includeEmpty: false }, row => { indices.push(row.number) })
          return indices
        },
      }
    })
  }
  if (isOle2) {
    try { return readXlsWorkbook(data) } catch (error) {
      const msg = error instanceof Error && /[一-龥]/.test(error.message) ? error.message : '文件无法打开，请确认是有效的 .xls 或 .xlsx 工作簿'
      throw new RegisterReadError(msg)
    }
  }
  throw new RegisterReadError('只能读取 .xlsx 或 .xls Excel 工作簿文件')
}

export const registerFormLabels: Record<RegisterForm, string> = {
  master: '人事档案总表',
  basicInfo: '在编教职工基本信息登记表',
  staffInfo: '事业单位工作人员信息表',
  payrollRoster: '在职人员工资花名册',
  assessment: '年度考核结果登记表',
}

export async function listWorkbookSheets(data: Buffer): Promise<{ name: string; rowCount: number }[]> {
  const sheets = await loadSheets(data)
  return sheets.map(s => ({ name: s.name, rowCount: s.rowCount }))
}

function selectTargetSheets(sheets: XlsSheet[], sheetName?: string): XlsSheet[] {
  const raw = sheetName ?? ''
  const wanted = raw.trim()
  if (!wanted) return sheets
  const matched = sheets.find(s => s.name === raw) ?? sheets.find(s => s.name.trim() === wanted)
  if (!matched) throw new RegisterReadError(`工作簿中未找到名为“${wanted}”的工作表`)
  return [matched]
}

// Identifies which register form a workbook is solely from its header cells (never from its filename).
export async function detectRegisterForm(data: Buffer, sheetName?: string): Promise<RegisterForm> {
  const sheets = selectTargetSheets(await loadSheets(data), sheetName)
  for (const sheet of sheets) {
    const maxCols = Math.min(sheet.columnCount, MAX_SCAN_COLS)
    let nameRow = 0
    for (let row = 1; row <= Math.min(sheet.rowCount, 15) && !nameRow; row += 1) {
      for (let col = 1; col <= maxCols; col += 1) {
        if (squeeze(sheet.getCellText(row, col)) === '姓名') { nameRow = row; break }
      }
    }
    if (!nameRow) continue
    const tokens = new Set<string>()
    for (let row = Math.max(1, nameRow - 1); row <= Math.min(sheet.rowCount, nameRow + 2); row += 1) {
      for (let col = 1; col <= maxCols; col += 1) {
        const val = squeeze(sheet.getCellText(row, col))
        if (val) tokens.add(val)
      }
    }
    const titleRowText = squeeze(sheet.getCellText(1, 1))
    if (titleRowText.includes('人事档案总表') || (tokens.has('基本资料') && tokens.has('编制与在岗'))) return 'master'
    if (tokens.has('现聘岗位等级') || tokens.has('党政纪处分情况（时间及类别）')) return 'staffInfo'
    if (tokens.has('身份证号码') && (tokens.has('全日制学历及专业') || tokens.has('在岗情况') || tokens.has('本县入编时间') || tokens.has('教师资格证（多本教资均需如实填写）'))) return 'basicInfo'
    if (tokens.has('考核等次') || (tokens.has('普通话') && tokens.has('编制所在学校'))) return 'assessment'
    if (tokens.has('工资职级') || tokens.has('级别档次') || (tokens.has('工作年限') && tokens.has('应计学龄'))) return 'payrollRoster'
    if (tokens.has('基本资料') && tokens.has('身份证号码')) return 'master'
  }
  throw new RegisterReadError('未能从表头内容识别表格类型，请确认上传的是《在编教职工基本信息登记表》《年度考核结果登记表》或《在职人员工资花名册》')
}

// Finds the header by the columns' titles (newlines and spaces ignored, merged parents filled in) and returns the data rows
// as { column id → cell text }. Columns the file lacks are simply absent.
export async function readRegister(form: RegisterForm, data: Buffer, columns = registerForms[form].columns, sheetName?: string): Promise<{ rows: RegisterRow[]; found: string[]; missing: string[] }> {
  const sheets = selectTargetSheets(await loadSheets(data), sheetName)
  const spec = registerForms[form]
  for (const sheet of sheets) {
    const maxCols = Math.min(sheet.columnCount, MAX_SCAN_COLS)
    let nameRow = 0
    for (let row = 1; row <= Math.min(sheet.rowCount, 15) && !nameRow; row += 1) {
      for (let col = 1; col <= maxCols; col += 1) {
        if (squeeze(sheet.getCellText(row, col)) === '姓名') { nameRow = row; break }
      }
    }
    if (!nameRow) continue
    const lastHeader = nameRow + spec.headerRows - 1
    // Header text per column, with merged cells filled from their master cell.
    const path = (col: number) => {
      const parts: string[] = []
      for (let row = nameRow; row <= lastHeader; row += 1) {
        const value = squeeze(sheet.getCellText(row, col))
        if (value && parts.at(-1) !== value) parts.push(value)
      }
      return parts
    }
    const positions = new Map<string, number>()
    for (let col = 1; col <= maxCols; col += 1) {
      const found = path(col)
      const column = columns.find(item => {
        const wanted = item.header.map(squeeze)
        return wanted.join('/') === found.join('/') || (wanted.length > 1 && found.length === 1 && wanted[1] === found.at(-1) && !positions.has(item.id))
      })
      if (column && !positions.has(column.id)) positions.set(column.id, col)
    }
    const rows: RegisterRow[] = []
    const rowNumbers = sheet.nonEmptyRows
      ? sheet.nonEmptyRows().filter(r => r > lastHeader)
      : Array.from({ length: Math.min(Math.max(0, sheet.rowCount - lastHeader), MAX_FALLBACK_ROWS) }, (_, i) => lastHeader + 1 + i)
    for (const row of rowNumbers) {
      const cells: Record<string, string> = {}
      const numericCells: Record<string, NumericCellMeta> = {}
      for (const [id, col] of positions) {
        const info = sheet.getCellInfo ? sheet.getCellInfo(row, col) : { text: sheet.getCellText(row, col), isNumeric: false }
        cells[id] = info.text.trim()
        if (info.isNumeric && info.rawNumber !== undefined) {
          numericCells[id] = { raw: info.rawNumber, ...(info.numFmt ? { numFmt: info.numFmt } : {}) }
        }
      }
      if (!cells.name) continue
      if (/^\d+$/.test(cells.name)) continue
      if (cells.seq && cells.name === cells.seq) continue
      if (/^(?:备注|说明|填表说明|填表人|审核人|制表人|单位负责人|合计|小计|总计)(?:[：:\s]|$)/.test(cells.name)) continue
      rows.push({ rowNumber: row, cells, ...(Object.keys(numericCells).length ? { numericCells } : {}) })
    }
    return { rows, found: [...positions.keys()], missing: columns.filter(column => !positions.has(column.id)).map(column => column.id) }
  }
  throw new RegisterReadError('没有找到含“姓名”的表头，请确认选的表格类型和文件一致')
}
