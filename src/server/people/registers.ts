import ExcelJS from 'exceljs'
import type { PlatformDatabase } from '../database.js'
import { createLookups } from '../admin/lookups.js'
import { degreeRanks, type RecordKind } from '../../shared/profile-fields.js'
import type { ProfileRecord } from './profile-records.js'
import { chineseDate, styleRegisterSheet } from './register-style.js'

// The bureau's registers as views of the HR master file (doc/人事档案对照表与导入导出方案-20261118.md §3–§4):
// 附件1《在编教职工基本信息登记表》 and 附件4《年度考核结果登记表》. Each column says how it is read from the person's
// records for export (written forms, date layouts and multi-line cells as on the bureau's template) and, where the column
// can be imported, how a cell turns back into standard values. The HR file keeps only standard values; value maps live in
// the 对照表 (core_lookup_*).

export type RegisterForm = 'basicInfo' | 'assessment'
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
export interface ImportIssue { column: string; message: string }
interface Ctx { lookups: ReturnType<typeof createLookups>; fileName: string }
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
// What the importer knows about the row's person while turning cells into changes.
export interface PersonDraft { schoolName: string; activeTerm: PersonFile['activeTerm']; columns: Record<string, string> }

// ---------- helpers ----------
const text = (value: unknown) => value === null || value === undefined ? '' : String(value)
// Records of a kind in a fixed order (start, then the dates and numbers they carry), so one file always exports the same way.
const orderKey = (record: ProfileRecord) => [text(record.validFrom), text(record.values.毕业日期), text(record.values.获得日期), text(record.values.证书号码), text(record.values.班级), text(record.values.学科)].join('|')
const live = (person: PersonFile, kind: RecordKind) => person.records.filter(record => record.kind === kind && record.status !== 'voided')
  .sort((a, b) => orderKey(a).localeCompare(orderKey(b), 'zh', { numeric: true }))
const basic = (person: PersonFile) => live(person, 'basic')[0]?.values ?? {}
const latest = (list: ProfileRecord[]) => [...list].sort((a, b) => String(b.validFrom ?? '').localeCompare(String(a.validFrom ?? '')) || b.revision - a.revision)[0]
const current = (person: PersonFile, kind: RecordKind) => latest(live(person, kind).filter(record => !record.validTo)) ?? latest(live(person, kind))
const rank = (value: unknown) => degreeRanks[text(value)] ?? 0

// Dates are stored as 2024-09-01 / 2024-09 / 2024. The templates write 20240901 (YYYYMMDD) or 202409 (YYYYMM).
type DateLayout = 'YYYYMMDD' | 'YYYYMM'
export function writeDate(value: unknown, layout: DateLayout) {
  const stored = text(value)
  if (!stored) return ''
  const digits = stored.replace(/-/g, '')
  return layout === 'YYYYMM' ? digits.slice(0, 6) : digits
}
// Reads 20240901, 202409, 2024, 2024-09-01, 2024.9.1, 2024年9月1日 (and Excel numbers such as 197102). null when unreadable.
export function readDate(cell: string): { value: string; precision: 'day' | 'month' | 'year' } | null {
  const raw = cell.trim().replace(/\.0$/, '')
  if (/^\d{8}$/.test(raw)) return { value: `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`, precision: 'day' }
  if (/^\d{6}$/.test(raw)) return { value: `${raw.slice(0, 4)}-${raw.slice(4, 6)}`, precision: 'month' }
  if (/^\d{4}$/.test(raw)) return { value: raw, precision: 'year' }
  const match = /^(\d{4})\s*[-/.年]\s*(\d{1,2})(?:\s*[-/.月]\s*(\d{1,2})\s*日?)?\s*月?$/.exec(raw)
  if (!match) return null
  const [, year, month, day] = match
  return day ? { value: `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`, precision: 'day' } : { value: `${year}-${month.padStart(2, '0')}`, precision: 'month' }
}
const lines = (cell: string) => cell.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
const one = (column: string, kind: RecordKind, values: Record<string, string | number>): { changes: ImportChange[]; issues: ImportIssue[] } =>
  ({ changes: Object.values(values).some(value => value !== '') ? [{ column, kind, values }] : [], issues: [] })
const plain = (id: string, header: string[], kind: RecordKind, field: string, options: { map?: string; date?: DateLayout; join?: boolean; width?: number } = {}): RegisterColumn => ({
  id, header, width: options.width,
  read: (person, ctx) => {
    const value = kind === 'basic' ? basic(person)[field] : current(person, kind)?.values[field]
    if (options.date) return writeDate(value, options.date)
    return options.map ? ctx.lookups.valueMap(options.map).written(text(value)) : text(value)
  },
  write: (cell, _person, ctx) => {
    let value = options.join ? lines(cell).join('') : cell.trim()
    if (!value) return { changes: [], issues: [] }
    if (options.date) {
      const date = readDate(value)
      if (!date) return { changes: [], issues: [{ column: id, message: header.at(-1) + '日期认不出：' + value.slice(0, 20) }] }
      value = date.value
    } else if (options.map) {
      value = ctx.lookups.valueMap(options.map).standard(value) ?? value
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
function educationWrite(id: string, which: 'fulltime' | 'highest') {
  return (cell: string, person: PersonDraft, ctx: Ctx) => {
    const parts = lines(cell)
    const changes: ImportChange[] = []
    const issues: ImportIssue[] = []
    const fulltime = lines(person.columns.fulltimeEducation ?? '').join('|')
    for (let start = 0; start < parts.length; start += 4) {
      const group = parts.slice(start, start + 4)
      // The highest education repeats the full-time one when they are the same; it is not stored twice (Q3).
      if (which === 'highest' && group.join('|') === fulltime) continue
      const [graduated, degree, school, major] = [group[0] ?? '', group[1] ?? '', group[2] ?? '', group[3] ?? '']
      const date = graduated ? readDate(graduated) : null
      const level = ctx.lookups.valueMap('学历').standard(degree) ?? degree
      if (!degreeRanks[level]) { issues.push({ column: id, message: '学历“' + degree.slice(0, 10) + '”不在学历层次里，请在对照表“学历”里补上' }); continue }
      const studyMode = which === 'fulltime' ? '全日制' : '非全日制'
      changes.push({ column: id, kind: 'education', key: { 学习形式: studyMode, 学历: level },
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
    if (registration.validFrom) return writeDate(registration.validFrom, 'YYYYMMDD') + '-' + writeDate(registration.validTo ? dayBefore(registration.validTo) : '', 'YYYYMMDD')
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
// The four certificate columns are imported together from the 证书号码 column.
function credentialWrite(cell: string, person: PersonDraft) {
  const numbers = lines(cell)
  const stages = lines(person.columns[credentialColumns.stage] ?? '')
  const subjects = lines(person.columns[credentialColumns.subject] ?? '')
  const periods = lines(person.columns[credentialColumns.registration] ?? '')
  const changes: ImportChange[] = []
  const issues: ImportIssue[] = []
  numbers.forEach((number, index) => {
    const stage = stages[index] ?? stages[0] ?? ''
    const subject = subjects[index] ?? subjects[0] ?? ''
    if (!stage || !subject) { issues.push({ column: credentialColumns.number, message: '第 ' + (index + 1) + ' 本教师资格证缺学段或学科' }); return }
    changes.push({ column: credentialColumns.number, kind: 'credential', key: { 证书号码: number }, values: { 学段: stage, 学科: subject, 证书号码: number, 证书状态: '待确认', 核实状态: '待核实' } })
    const period = periods[index]
    if (!period) return
    const range = /^(\d{8})\s*[-—~至]\s*(\d{8})$/.exec(period)
    const at = changes.length - 1
    if (range) {
      const from = readDate(range[1])
      const to = readDate(range[2])
      if (from && to) changes.push({ column: credentialColumns.registration, kind: 'registration', key: { 资格记录号: '@' + at }, values: { 注册结论: '已注册' },
        period: { validFrom: from.value, validTo: dayAfter(to.value), precision: 'day' }, link: { field: '资格记录号', toColumnChange: at } })
    } else {
      // A written conclusion such as 未注册 (Q12): kept as the conclusion, without a period.
      changes.push({ column: credentialColumns.registration, kind: 'registration', key: { 资格记录号: '@' + at }, values: { 注册结论: period.slice(0, 20) }, link: { field: '资格记录号', toColumnChange: at } })
    }
  })
  return { changes, issues }
}

// ---------- 任教班级、学科、节数 (Q1): one line per class and subject, e.g. 一年级2班数学6节 ----------
const gradeWords = ['一', '二', '三', '四', '五', '六', '七', '八', '九']
export function parseTeachingLine(line: string): { 年级: string; 班级: string; 学科: string; 周课时: number } | null {
  const compact = line.replace(/\s+/g, '')
  const match = /^(?:年级)?([一二三四五六七八九]|\d{1,2})(?:年级)?(?:班级)?(\d{1,2})班?([^\d]+?)(\d{1,2})节?$/.exec(compact)
  if (!match) return null
  const grade = /^\d+$/.test(match[1]) ? (gradeWords[Number(match[1]) - 1] ?? match[1]) : match[1]
  return { 年级: grade + '年级', 班级: match[2] + '班', 学科: match[3], 周课时: Number(match[4]) }
}
function teachingRead(person: PersonFile) {
  // In class order, so the same arrangement always reads the same.
  return live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid)
    .sort((a, b) => (text(a.values.班级) + ' ' + text(a.values.学科)).localeCompare(text(b.values.班级) + ' ' + text(b.values.学科), 'zh', { numeric: true }))
    .map(record => text(record.values.年级) + text(record.values.班级).replace(text(record.values.年级), '') + text(record.values.学科) + text(record.values.周课时) + '节').join('\n')
}
function teachingWrite(cell: string, person: PersonDraft) {
  const changes: ImportChange[] = []
  const issues: ImportIssue[] = []
  if (!lines(cell).length) return { changes, issues }
  if (!person.activeTerm) return { changes, issues: [{ column: 'teaching', message: '还没有设置学期，任教安排没有导入（请区县管理员先在“人事设置”里设学期，Q6）' }] }
  const headTeacher = (person.columns.headTeacher ?? '').trim() === '是' ? '是' : '否'
  for (const line of lines(cell)) {
    const parsed = parseTeachingLine(line)
    if (!parsed) { issues.push({ column: 'teaching', message: '任教这一行写法认不出：' + line.slice(0, 20) }); continue }
    const term = person.activeTerm
    changes.push({ column: 'teaching', kind: 'teaching', key: { 学期编号: term.termUid, 班级: parsed.年级 + parsed.班级, 学科: parsed.学科 },
      values: { 学期编号: term.termUid, 任教学校: person.schoolName, 年级: parsed.年级, 班级: parsed.年级 + parsed.班级, 学科: parsed.学科, 周课时: parsed.周课时, 是否班主任: headTeacher, 核实状态: '待核实' },
      period: term.startDate ? { validFrom: term.startDate, validTo: term.endDate ? dayAfter(term.endDate) : null, precision: 'day' } : undefined,
      draft: !term.startDate })
  }
  return { changes, issues }
}

// ---------- 工作履历: one line per period, "202009 单位名称"; the period ends where the next begins ----------
function experienceRead(person: PersonFile) {
  return live(person, 'experience').sort((a, b) => String(a.validFrom ?? '').localeCompare(String(b.validFrom ?? '')))
    .map(record => writeDate(record.validFrom, 'YYYYMM') + ' ' + text(record.values.工作单位)).join('\n')
}
function experienceWrite(cell: string) {
  const parsed = lines(cell).map(line => /^(\d{6}|\d{8})\s*(.+)$/.exec(line))
  const issues: ImportIssue[] = parsed.flatMap((match, index) => match ? [] : [{ column: 'experience', message: '工作履历第 ' + (index + 1) + ' 行认不出' }])
  const periods = parsed.filter((match): match is RegExpExecArray => Boolean(match)).map(match => ({ start: readDate(match[1])!, unit: match[2].trim() }))
  const changes: ImportChange[] = periods.map((period, index) => {
    const next = periods[index + 1]
    return { column: 'experience', kind: 'experience' as const, key: { 工作单位: period.unit, '@开始': period.start.value }, values: { 工作单位: period.unit, 核实状态: '待核实' },
      period: { validFrom: period.start.value.slice(0, 7), validTo: next ? next.start.value.slice(0, 7) : null, precision: 'month' as const } }
  })
  return { changes, issues }
}

// ---------- the two registers ----------
const appointmentDefaults = (ctx: Ctx, values: Record<string, string>) => ({ 职务类别: '待确认', 是否兼任: '否', 依据: values.批复文号 || '导入：' + ctx.fileName })
export const registerForms: Record<RegisterForm, { title: (school: string, year: number) => string; headerRows: number; columns: RegisterColumn[] }> = {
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
      plain('title', ['职称', '职称'], 'title', '职称', { width: 10 }),
      plain('titleSubject', ['职称', '学科'], 'title', '学科', { width: 8 }),
      plain('titleDate', ['职称', '获得时间'], 'title', '获得日期', { date: 'YYYYMMDD', width: 10 }),
      { id: credentialColumns.stage, header: ['教师资格证（多本教资均需如实填写）', '学段'], width: 8, read: person => credentialRead(person, '学段') },
      { id: credentialColumns.subject, header: ['教师资格证（多本教资均需如实填写）', '学科'], width: 8, read: person => credentialRead(person, '学科') },
      { id: credentialColumns.number, header: ['教师资格证（多本教资均需如实填写）', '证书号码'], width: 20, read: person => credentialRead(person, '证书号码'), write: credentialWrite },
      { id: credentialColumns.registration, header: ['教师资格证（多本教资均需如实填写）', '定期注册有效期起止时间'], width: 20, read: person => credentialRead(person, 'registration') },
      { id: 'appointment', header: ['职务', '岗位职务'], width: 10, read: person => text(current(person, 'appointment')?.values.岗位职务),
        write: (cell, person, ctx) => {
          const post = cell.trim()
          if (!post) return { changes: [], issues: [] }
          const values = { 岗位职务: post, ...(person.columns.appointingUnit?.trim() ? { 任命单位: person.columns.appointingUnit.trim() } : {}), ...(person.columns.approvalNumber?.trim() ? { 批复文号: person.columns.approvalNumber.trim() } : {}) }
          const since = person.columns.postSince?.trim() ? readDate(person.columns.postSince) : null
          // The register gives the post to the month at best and no 职务类别: kept as a draft for HR to complete.
          return { changes: [{ column: 'appointment', kind: 'appointment', key: { 岗位职务: post }, values: { ...values, ...appointmentDefaults(ctx, values) },
            period: since ? { validFrom: since.value, validTo: null, precision: since.precision } : undefined, draft: true }], issues: [] }
        } },
      { id: 'appointingUnit', header: ['职务', '任命单位'], width: 10, read: person => text(current(person, 'appointment')?.values.任命单位) },
      { id: 'approvalNumber', header: ['职务', '批复文号'], width: 10, read: person => text(current(person, 'appointment')?.values.批复文号) },
      { id: 'postSince', header: ['职务', '在现单位任现职时间'], width: 9, read: person => writeDate(current(person, 'appointment')?.validFrom, 'YYYYMM') },
      plain('onDuty', ['是否在岗'], 'employment', '是否在岗', { width: 5 }),
      plain('postType', ['在岗情况', '岗位'], 'employment', '岗位类别', { width: 7 }),
      { id: 'teaching', header: ['在岗情况', '任教班级、学科、节数'], width: 18, read: teachingRead, write: teachingWrite },
      { id: 'weeklyHours', header: ['在岗情况', '总周课时数'], width: 6, read: person => { const hours = live(person, 'teaching').filter(record => !person.activeTerm || record.values.学期编号 === person.activeTerm.termUid).reduce((sum, record) => sum + Number(record.values.周课时 ?? 0), 0); return hours ? String(hours) : '' } },
      { id: 'headTeacher', header: ['在岗情况', '是否任班主任'], width: 6, read: person => live(person, 'teaching').some(record => record.values.是否班主任 === '是') ? '是' : live(person, 'teaching').length ? '否' : '' },
      plain('offDutyReason', ['不在岗情况', '原因'], 'employment', '不在岗原因', { width: 8 }),
      { id: 'offDutySince', header: ['不在岗情况', '起始时间'], width: 9, read: person => current(person, 'employment')?.values.是否在岗 === '否' ? writeDate(current(person, 'employment')?.validFrom, 'YYYYMM') : '' },
      plain('offDutyWhere', ['不在岗情况', '现在何处'], 'employment', '现在何处', { width: 10 }),
      plain('address', ['现住址'], 'basic', '现住址', { join: true, width: 16 }),
      plain('phone', ['联系电话'], 'basic', '联系电话', { width: 13 }),
      { id: 'experience', header: ['工作履历（从进入教师行业时间算起）（所有单位名称均使用全称）'], width: 28, read: experienceRead, write: experienceWrite },
      plain('remark', ['备注'], 'basic', '备注', { width: 10 }),
    ],
  },
  assessment: {
    title: (school, year) => school + ' ' + year + ' 年度考核结果登记表',
    headerRows: 1,
    columns: [
      { id: 'seq', header: ['本校序号'], width: 6, read: () => '' },
      { id: 'school', header: ['学校名称'], width: 14, read: person => person.schoolName },
      { ...plain('name', ['姓名'], 'basic', '姓名', { width: 8 }), identity: 'name' },
      // Export only: the register gives no 职务类别 or dates, so it cannot form a 岗位聘任 record on its own.
      { ...plain('job', ['职务、岗位'], 'appointment', '岗位职务', { width: 10 }), write: undefined },
      { id: 'grade', header: ['考核等次'], width: 8, read: person => text(person.grade) },
      plain('gender', ['性别'], 'basic', '性别', { width: 5 }),
      plain('ethnicity', ['民族'], 'basic', '民族', { map: '民族', width: 6 }),
      plain('birth', ['出生年月'], 'basic', '出生日期', { date: 'YYYYMM', width: 8 }),
      plain('workStart', ['工作年月'], 'basic', '参加工作时间', { date: 'YYYYMM', width: 8 }),
      plain('workNature', ['工作性质'], 'employment', '工作性质', { width: 8 }),
      { id: 'ownership', header: ['公、民办'], width: 6, read: person => text(person.ownership) },
      { id: 'degreeLevel', header: ['最高学历的层次'], width: 8, read: person => { const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]; return text(best?.values.学历) } },
      { id: 'graduation', header: ['何年、何校、何专业、何形式毕业'], width: 24, read: person => {
        const best = live(person, 'education').sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
        return best ? writeDate(best.values.毕业日期, 'YYYYMM').slice(0, 4) + text(best.values.毕业院校) + text(best.values.专业) + (best.values.学习形式 === '全日制' ? '全日制' : best.values.学习形式 ? '函授' : '') : ''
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

// ---------- export ----------
export async function exportRegister(form: RegisterForm, people: PersonFile[], schoolName: string, year: number, db: PlatformDatabase, now: () => number) {
  const spec = registerForms[form]
  const ctx: Ctx = { lookups: createLookups(db, now), fileName: '' }
  const workbook = new ExcelJS.Workbook()
  workbook.creator = '老九办公云平台'
  workbook.created = new Date(now())
  const sheet = workbook.addWorksheet(form === 'assessment' ? '结果表' : '附件1')
  const width = spec.columns.length
  sheet.mergeCells(1, 1, 1, width)
  sheet.getCell(1, 1).value = spec.title(schoolName, year)
  sheet.mergeCells(2, 1, 2, Math.max(1, width - 4))
  sheet.getCell(2, 1).value = (form === 'assessment' ? '单位（盖公章）：' : '单位名称（盖章）：') + schoolName
  sheet.getCell(2, width).value = '填报日期：' + chineseDate(now())
  // Header: 3 rows (附件1) or 1 row (附件4). A one-level header spans all header rows; a two-level header merges its parent
  // across the columns sharing it and its leaf down to the last header row.
  const top = 3
  const bottom = top + spec.headerRows - 1
  spec.columns.forEach((column, index) => {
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
  while (start < spec.columns.length) {
    const parent = spec.columns[start].header.length > 1 ? spec.columns[start].header[0] : null
    let end = start
    while (parent && end + 1 < spec.columns.length && spec.columns[end + 1].header[0] === parent && spec.columns[end + 1].header.length > 1) end += 1
    if (parent) { if (end > start) sheet.mergeCells(top, start + 1, top, end + 1); sheet.getCell(top, start + 1).value = parent }
    start = end + 1
  }
  people.forEach((person, rowIndex) => {
    const row = bottom + 1 + rowIndex
    spec.columns.forEach((column, index) => {
      sheet.getCell(row, index + 1).value = column.id === 'seq' ? rowIndex + 1 : column.read(person, ctx)
    })
  })
  styleRegisterSheet(sheet, { columns: width, headerRow: bottom, lastRow: bottom + people.length, widths: spec.columns.map(column => column.width ?? 10) })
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
const cellText = (value: ExcelJS.CellValue): string => {
  if (value === null || value === undefined) return ''
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map(part => part.text).join('')
    if ('result' in value) return cellText(value.result as ExcelJS.CellValue)
    if ('text' in value && typeof value.text === 'string') return value.text
  }
  return String(value)
}
export class RegisterReadError extends Error {}
export interface RegisterRow { rowNumber: number; cells: Record<string, string> }

// Finds the header by the columns' titles (newlines and spaces ignored, merged parents filled in) and returns the data rows
// as { column id → cell text }. Columns the file lacks are simply absent.
export async function readRegister(form: RegisterForm, data: Buffer): Promise<{ rows: RegisterRow[]; found: string[]; missing: string[] }> {
  if (data.subarray(0, 4).toString('latin1') !== 'PK\u0003\u0004') throw new RegisterReadError('只能读取 .xlsx 文件；旧的 .xls 请先在 Excel 或 WPS 里“另存为” .xlsx')
  const workbook = new ExcelJS.Workbook()
  try { await workbook.xlsx.load(Uint8Array.from(data).buffer) } catch { throw new RegisterReadError('文件无法打开，请确认是 Excel 工作簿') }
  const spec = registerForms[form]
  for (const sheet of workbook.worksheets) {
    let nameRow = 0
    for (let row = 1; row <= Math.min(sheet.rowCount, 15) && !nameRow; row += 1) sheet.getRow(row).eachCell(cell => { if (squeeze(cellText(cell.value)) === '姓名') nameRow = row })
    if (!nameRow) continue
    const lastHeader = nameRow + spec.headerRows - 1
    // Header text per column, with merged cells filled from their master cell.
    const path = (col: number) => {
      const parts: string[] = []
      for (let row = nameRow; row <= lastHeader; row += 1) {
        const cell = sheet.getCell(row, col)
        const value = squeeze(cellText((cell.isMerged ? cell.master : cell).value))
        if (value && parts.at(-1) !== value) parts.push(value)
      }
      return parts
    }
    const positions = new Map<string, number>()
    for (let col = 1; col <= sheet.columnCount; col += 1) {
      const found = path(col)
      const column = spec.columns.find(item => {
        const wanted = item.header.map(squeeze)
        return wanted.join('/') === found.join('/') || (wanted.length > 1 && found.length === 1 && wanted[1] === found[0] && !positions.has(item.id))
      })
      if (column && !positions.has(column.id)) positions.set(column.id, col)
    }
    const rows: RegisterRow[] = []
    for (let row = lastHeader + 1; row <= sheet.rowCount; row += 1) {
      const cells: Record<string, string> = {}
      for (const [id, col] of positions) cells[id] = cellText(sheet.getCell(row, col).value).trim()
      if (!cells.name) continue
      rows.push({ rowNumber: row, cells })
    }
    return { rows, found: [...positions.keys()], missing: spec.columns.filter(column => !positions.has(column.id)).map(column => column.id) }
  }
  throw new RegisterReadError('没有找到含“姓名”的表头，请确认选的表格类型和文件一致')
}
