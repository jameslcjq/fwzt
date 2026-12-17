import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { definitions, type RecordKind } from '../../shared/profile-fields.js'
import { createCustomFields } from '../people/custom-fields.js'
import { computeEffectiveWorkingYears, cstYear, parseYearPrefix } from '../people/payroll-settings.js'
import { educationRank } from './normalize.js'
import { runPivot, type PivotTable } from './pivot.js'
import { CUSTOM_REPORT_PREFIX, drillStatReport, runStatReport, STAT_DRILL_FIELDS, STAT_SOURCE_TABLE, statReportDefs, type StatEducationRecord, type StatInputRow } from './stat-reports.js'
import type { PivotConfig, StatReportDef } from '../../shared/stats.js'

// 统计分析 on the platform (2026-11-18), ported from the 工资报账 desktop: the same 17 reports and the custom pivot, read
// from the migrated 人事信息 worksheet rows of the schools the caller may see. A school sees itself; a bureau or district
// viewer sees many schools and may split the free reports by school. Read only.
//
// Personal fields are never sent out: drill-down lists and pivot fields leave out the identity number, phone and home
// address (the reports still use the identity number internally, e.g. to read the birth date).
export const hiddenFields = new Set([
  '身份证号码', '证件号码', '身份证号', '教职工身份证号',
  '联系电话', '手机号', '手机号码', '电话', '手机',
  '现住址', '家庭住址', '住址',
  '银行卡号', '工资卡号', '银行账号', '卡号', '开户行',
])
export const isHiddenField = (field: string) =>
  hiddenFields.has(field) || /身份证|证件号|手机|电话|住址|银行卡|工资卡|银行账/.test(field)
export const drillFields = STAT_DRILL_FIELDS.filter(field => !isHiddenField(field))
export const pivotWorksheetId = 'hr-info'

// 2026-11-18 (doc/人事档案对照表与导入导出方案 A12, §7): statistics read the HR master file (人事档案). Someone with no
// 基本资料 in the archive yet is counted from their migrated 人事信息 row, and the page says how many. For a person in the
// archive, the fields it does not keep (薪级, 工龄, 乡镇工作年限 and the like, which come from payroll) are taken from that
// person's migrated row. The region's custom fields on 基本资料 and 编制与在岗 go along, so the pivot can use them.
type ArchiveRecord = { kind: string; status: string; validFrom: string | null; validTo: string | null; values: Record<string, unknown> }
const filled = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined && value !== ''))
// The record in force: one without an end first, then the latest start.
const inForce = (list: ArchiveRecord[]) => [...list].sort((a, b) => ((b.validTo ? '0' : '1') + String(b.validFrom ?? '')).localeCompare((a.validTo ? '0' : '1') + String(a.validFrom ?? '')))[0]

// Fields owned by the HR archive: once a person has a basic record in the archive, these fields come only from the
// archive (leaving a field blank in the archive means the person does not have it, rather than falling back to stale
// migrated worksheet values). Only payroll-specific fields not modelled in the archive (薪级, 工龄, 乡镇工作年限, etc.)
// are supplemented from the migrated row.
const archiveOwnedFields = new Set([
  '姓名', '性别', '身份证号码', '民族', '籍贯', '政治面貌', '入党时间', '出生日期', '联系电话', '现住址',
  '参加工作时间', '工作年限', '工龄', '应计学龄', '本县入编时间', '进本单位时间', '备注', '最高学历', '职称', '职称学科', '职称获得时间', '岗位职务', '职级',
  '岗位等级聘用时间', '任命单位', '批复文号', '在现单位任现职时间', '人员状态', '编制类别', '聘期内合同起止时间', '单位名称',
])
const payrollOnlyFallback = (migrated: Record<string, unknown> | undefined) =>
  migrated ? Object.fromEntries(Object.entries(migrated).filter(([key]) => !archiveOwnedFields.has(key))) : {}

export function archiveStatRow(records: ArchiveRecord[], targetYear?: number): Record<string, unknown> | null {
  const live = records.filter(record => record.status === 'confirmed')
  const ofKind = (kind: string) => live.filter(record => record.kind === kind)
  const basic = ofKind('basic')[0]?.values
  if (!basic) return null
  const education = ofKind('education').sort((a, b) => educationRank(b.values.学历) - educationRank(a.values.学历))[0]?.values
  const title = ofKind('title').sort((a, b) => String(b.values.获得日期 ?? '').localeCompare(String(a.values.获得日期 ?? '')))[0]?.values
  const appointment = inForce(ofKind('appointment'))
  const employmentRec = inForce(ofKind('employment'))
  const employment = employmentRec?.values
  const effectiveYears = targetYear !== undefined
    ? computeEffectiveWorkingYears({
        rawYears: basic.工作年限,
        baseYear: basic.工作年限核定年份,
        targetYear,
        status: employment?.人员状态,
        inactiveYear: parseYearPrefix(employmentRec?.validFrom),
      })
    : null
  const workingYearsVal = effectiveYears !== null ? String(effectiveYears) : basic.工作年限
  const custom = (kind: RecordKind, values: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => !definitions[kind].fields.includes(key)))
  return filled({
    ...custom('basic', basic), ...custom('employment', employment),
    姓名: basic.姓名, 性别: basic.性别, 身份证号码: basic.身份证号码, 民族: basic.民族, 籍贯: basic.籍贯, 政治面貌: basic.政治面貌, 入党时间: basic.入党时间,
    出生日期: basic.出生日期, 联系电话: basic.联系电话, 现住址: basic.现住址, 参加工作时间: basic.参加工作时间, 工龄: workingYearsVal, 工作年限: workingYearsVal, 应计学龄: basic.应计学龄, 本县入编时间: basic.本县入编时间, 进本单位时间: basic.进本单位时间, 备注: basic.备注,
    最高学历: education?.学历, 职称: title?.职称, 职称学科: title?.学科, 职称获得时间: title?.获得日期,
    岗位职务: appointment?.values.岗位职务, 职级: appointment?.values.岗位等级, 岗位等级聘用时间: appointment?.values.岗位等级聘用时间, 薪级: appointment?.values.薪级, 任命单位: appointment?.values.任命单位, 批复文号: appointment?.values.批复文号,
    在现单位任现职时间: appointment?.validFrom, 人员状态: employment?.人员状态, 编制类别: employment?.编制类别, 聘期内合同起止时间: employment?.聘期内合同起止时间,
  })
}

export function loadStatRows(db: PlatformDatabase, schoolUids: readonly string[], now?: () => number) {
  const rows: StatInputRow[] = []
  const education: StatEducationRecord[] = []
  const sources = { archivePeople: 0, migratedPeople: 0 }
  if (!schoolUids.length) return { rows, education, sources }
  const list = JSON.stringify(schoolUids)
  const worksheet = new Map<string, StatInputRow[]>()
  for (const row of db.prepare<[string, string], { schoolUid: string; school: string; valuesJson: string }>(`
    SELECT w.school_uid AS schoolUid, s.name AS school, w.values_json AS valuesJson FROM hr_worksheet_rows w JOIN org_schools s ON s.school_uid = w.school_uid
    WHERE w.table_name = ? AND w.school_uid IN (SELECT value FROM json_each(?)) ORDER BY s.name, w.row_uid`).all(STAT_SOURCE_TABLE, list)) {
    worksheet.set(row.schoolUid, [...(worksheet.get(row.schoolUid) ?? []), { school: row.school, values: JSON.parse(row.valuesJson) as Record<string, unknown> }])
  }
  // Everyone on a school's roll, with their records in that school.
  const archive = new Map<string, Map<string, ArchiveRecord[]>>()
  for (const row of db.prepare<[string], { schoolUid: string; personUid: string; kind: string; status: string; validFrom: string | null; validTo: string | null; valuesJson: string }>(`
    SELECT r.school_uid AS schoolUid, r.person_uid AS personUid, r.kind, r.status, r.valid_from AS validFrom, r.valid_to AS validTo, r.values_json AS valuesJson
    FROM hr_records r JOIN people_school_affiliations a ON a.person_uid = r.person_uid AND a.school_uid = r.school_uid AND a.valid_until IS NULL
    WHERE r.school_uid IN (SELECT value FROM json_each(?)) ORDER BY r.person_uid, r.record_uid`).all(list)) {
    const people = archive.get(row.schoolUid) ?? new Map<string, ArchiveRecord[]>()
    people.set(row.personUid, [...(people.get(row.personUid) ?? []), { kind: row.kind, status: row.status, validFrom: row.validFrom, validTo: row.validTo, values: JSON.parse(row.valuesJson) as Record<string, unknown> }])
    archive.set(row.schoolUid, people)
  }
  const filterUnverified = schoolUids.length > 1 && hasPlatformMigration(db, 14)
    ? " AND s.status = 'active' AND NOT EXISTS (SELECT 1 FROM school_provisioning p WHERE p.school_uid = s.school_uid AND p.verification = 'unverified')"
    : ''
  const schools = db.prepare<[string], { schoolUid: string; name: string }>(
    `SELECT s.school_uid AS schoolUid, s.name FROM org_schools s WHERE s.school_uid IN (SELECT value FROM json_each(?))${filterUnverified} ORDER BY s.name, s.school_uid`,
  ).all(list)
  const identityOf = (values: Record<string, unknown>) => String(values.身份证号码 ?? values.证件号码 ?? values.身份证号 ?? '').trim().toUpperCase()
  // Collect all active archived identities globally (across all schools, not just the queried subset) AND all
  // departed archived identities for the queried schools so a transferred-out teacher's stale migrated worksheet
  // row is never resurrected when querying the former school alone or before transfer-in completes.
  const activeArchiveBySchool = new Map<string, { records: ArchiveRecord[]; row: Record<string, unknown> }[]>()
  const globalActiveArchiveIdentities = new Set<string>()
  for (const { schoolUid } of schools) {
    const people = [...(archive.get(schoolUid)?.values() ?? [])]
      .map(records => ({ records, row: archiveStatRow(records, now ? cstYear(now()) : undefined) }))
      .filter((person): person is { records: ArchiveRecord[]; row: Record<string, unknown> } => person.row !== null)
      .sort((a, b) => String(a.row.姓名).localeCompare(String(b.row.姓名), 'zh'))
    activeArchiveBySchool.set(schoolUid, people)
    for (const person of people) {
      const id = identityOf(person.row)
      if (id) globalActiveArchiveIdentities.add(id)
    }
  }
  for (const rawId of db.prepare<[], string | null>(`
    SELECT coalesce(
      json_extract(r.values_json, '$.身份证号码'),
      json_extract(r.values_json, '$.证件号码'),
      json_extract(r.values_json, '$.身份证号')
    ) AS id
    FROM hr_records r
    JOIN people_school_affiliations a ON a.person_uid = r.person_uid AND a.school_uid = r.school_uid AND a.valid_until IS NULL
    WHERE r.kind = 'basic' AND r.status = 'confirmed'
  `).pluck().all()) {
    const id = String(rawId ?? '').trim().toUpperCase()
    if (id) globalActiveArchiveIdentities.add(id)
  }
  const departedArchiveBySchool = new Map<string, Set<string>>()
  for (const row of db.prepare<[string], { schoolUid: string; id: string | null }>(`
    SELECT r.school_uid AS schoolUid, coalesce(
      json_extract(r.values_json, '$.身份证号码'),
      json_extract(r.values_json, '$.证件号码'),
      json_extract(r.values_json, '$.身份证号')
    ) AS id
    FROM hr_records r
    WHERE r.kind = 'basic' AND r.status = 'confirmed'
      AND r.school_uid IN (SELECT value FROM json_each(?))
      AND EXISTS (
        SELECT 1 FROM people_school_affiliations a
        WHERE a.person_uid = r.person_uid AND a.school_uid = r.school_uid AND a.valid_until IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM people_school_affiliations a
        WHERE a.person_uid = r.person_uid AND a.school_uid = r.school_uid AND a.valid_until IS NULL
      )
  `).all(list)) {
    const id = String(row.id ?? '').trim().toUpperCase()
    if (!id) continue
    let set = departedArchiveBySchool.get(row.schoolUid)
    if (!set) { set = new Set<string>(); departedArchiveBySchool.set(row.schoolUid, set) }
    set.add(id)
  }
  for (const { schoolUid, name: school } of schools) {
    const migrated = worksheet.get(schoolUid) ?? []
    const people = activeArchiveBySchool.get(schoolUid) ?? []
    const departed = departedArchiveBySchool.get(schoolUid)
    const byIdentity = new Map<string, Record<string, unknown>>()
    for (const row of migrated) {
      const id = identityOf(row.values)
      if (id && !byIdentity.has(id)) byIdentity.set(id, row.values)
    }
    for (const person of people) {
      const identity = identityOf(person.row)
      rows.push({ school, values: { ...payrollOnlyFallback(identity ? byIdentity.get(identity) : undefined), 单位名称: school, ...person.row } })
      for (const record of person.records) {
        if (record.kind !== 'education' || record.status !== 'confirmed' || typeof record.values.学历 !== 'string') continue
        if (identity) {
          education.push({ identityNumber: identity, education: record.values.学历, ...(typeof record.values.学习形式 === 'string' ? { category: record.values.学习形式 } : {}) })
        }
      }
    }
    sources.archivePeople += people.length
    // Not yet in the archive: counted from the migrated row, excluding anyone archived elsewhere or departed from this school.
    for (const row of migrated) {
      const id = identityOf(row.values)
      if (id && (globalActiveArchiveIdentities.has(id) || departed?.has(id))) continue
      rows.push(row)
      sources.migratedPeople += 1
    }
  }
  // 教职工学历 from the migration, for the people still counted from migrated rows.
  for (const row of db.prepare<[string], { schoolUid: string; valuesJson: string }>(
    `SELECT school_uid AS schoolUid, values_json AS valuesJson FROM hr_worksheet_rows WHERE table_name = '教职工学历' AND school_uid IN (SELECT value FROM json_each(?))`,
  ).all(list)) {
    const values = JSON.parse(row.valuesJson) as Record<string, unknown>
    if (typeof values.教职工身份证号 === 'string' && typeof values.学历 === 'string') {
      const id = values.教职工身份证号.trim().toUpperCase()
      if (id && !globalActiveArchiveIdentities.has(id) && !departedArchiveBySchool.get(row.schoolUid)?.has(id)) {
        education.push({ identityNumber: values.教职工身份证号, education: values.学历, ...(typeof values.学历类别 === 'string' ? { category: values.学历类别 } : {}) })
      }
    }
  }
  return { rows, education, sources }
}

const chinaOffsetMs = 8 * 3_600_000
const today = (now: number) => new Date(now + chinaOffsetMs).toISOString().slice(0, 10)

export function createStatService(db: PlatformDatabase, now: () => number) {
  const customFields = createCustomFields(db, now)
  // doc/人事档案对照表与导入导出方案 §6: active select-type custom fields on 基本资料 or 编制与在岗 automatically get a
  // "按某某统计" report alongside the 17 built-in reports.
  const customReportDefs = (): StatReportDef[] =>
    customFields
      .list()
      .filter(field => field.active && field.type === 'select' && (field.kind === 'basic' || field.kind === 'employment') && !isHiddenField(field.name))
      .map(field => ({
        id: CUSTOM_REPORT_PREFIX + field.name,
        name: `按${field.name}统计`,
        category: '自由统计' as const,
        description: `按人事档案自定义字段“${field.name}”分组`,
        sourceTable: STAT_SOURCE_TABLE,
      }))
  const allDefs = () => [...statReportDefs, ...customReportDefs()]

  return {
    definitions: allDefs,
    run(id: string, schoolUids: readonly string[], bySchool: boolean) {
      if (!allDefs().some(def => def.id === id)) return null
      const { rows, education, sources } = loadStatRows(db, schoolUids, now)
      return { result: runStatReport(id, rows, { asOf: today(now()), bySchool, educationHistory: education }), sourceRows: rows.length, sources }
    },
    drill(id: string, rowKey: string, columnKey: string | undefined, schoolUids: readonly string[]) {
      if (!allDefs().some(def => def.id === id)) return null
      const { rows, education } = loadStatRows(db, schoolUids, now)
      const match = drillStatReport(id, rowKey, columnKey, rows, { asOf: today(now()), educationHistory: education })
      const extraFields = customFields
        .list()
        .filter(field => field.active && (field.kind === 'basic' || field.kind === 'employment') && !isHiddenField(field.name) && !drillFields.includes(field.name as never))
        .map(field => field.name)
      const cols = [...drillFields, ...extraFields]
      const people: Record<string, unknown>[] = match.indices.map(index => ({ 学校: rows[index].school,
        ...Object.fromEntries(cols.map(field => [field, rows[index].values[field] ?? null])) }))
      return { filterDesc: match.filterDesc, fields: ['学校', ...cols], people }
    },
    // The pivot works on one table, 人事信息, with the personal fields removed.
    pivotFields(schoolUids: readonly string[]) {
      const { rows } = loadStatRows(db, schoolUids, now)
      const fields = new Set<string>(['学校'])
      for (const row of rows) for (const key of Object.keys(row.values)) if (!isHiddenField(key)) fields.add(key)
      return [...fields]
    },
    pivot(config: PivotConfig, schoolUids: readonly string[]) {
      const { rows } = loadStatRows(db, schoolUids, now)
      // Align custom pivot headcounts with the 17 reports: exclude retired / non-active staff per school when the school carries 人员状态.
      const schoolsWithStatus = new Set(
        rows
          .filter(item => Object.prototype.hasOwnProperty.call(item.values, '人员状态') && String(item.values.人员状态 ?? '').trim() !== '')
          .map(item => item.school),
      )
      const activeRows = rows.filter(item => {
        if (!schoolsWithStatus.has(item.school)) return true
        const status = String(item.values.人员状态 ?? '').trim()
        if (status && status !== '在职') return false
        if (!status && Object.prototype.hasOwnProperty.call(item.values, '人员状态')) return false
        return true
      })
      const fields = this.pivotFields(schoolUids)
      const table: PivotTable = { name: STAT_SOURCE_TABLE, fields,
        rows: activeRows.map(row => ({ 学校: row.school, ...Object.fromEntries(Object.entries(row.values).filter(([key]) => !isHiddenField(key))) })) }
      const named = (refs: { worksheetId: string; fieldName: string }[]) => refs.every(ref => ref.worksheetId === pivotWorksheetId && !isHiddenField(ref.fieldName))
      if (config.primaryWorksheetId !== pivotWorksheetId || config.joins.length || !named(config.rows) || !named(config.columns) || !named(config.values) || !named(config.filters)) {
        throw new Error('透视只能使用“人事信息”表的字段')
      }
      return runPivot(config, { [pivotWorksheetId]: table })
    },
  }
}
