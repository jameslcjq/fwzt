import type { PlatformDatabase } from '../database.js'
import { definitions, type RecordKind } from '../../shared/profile-fields.js'
import { educationRank } from './normalize.js'
import { runPivot, type PivotTable } from './pivot.js'
import { drillStatReport, runStatReport, STAT_DRILL_FIELDS, STAT_SOURCE_TABLE, statReportDefs, type StatEducationRecord, type StatInputRow } from './stat-reports.js'
import type { PivotConfig } from '../../shared/stats.js'

// 统计分析 on the platform (2026-11-18), ported from the 工资报账 desktop: the same 17 reports and the custom pivot, read
// from the migrated 人事信息 worksheet rows of the schools the caller may see. A school sees itself; a bureau or district
// viewer sees many schools and may split the free reports by school. Read only.
//
// Personal fields are never sent out: drill-down lists and pivot fields leave out the identity number, phone and home
// address (the reports still use the identity number internally, e.g. to read the birth date).
export const hiddenFields = new Set(['身份证号码', '联系电话', '现住址', '教职工身份证号'])
export const drillFields = STAT_DRILL_FIELDS.filter(field => !hiddenFields.has(field))
export const pivotWorksheetId = 'hr-info'

// 2026-11-18 (doc/人事档案对照表与导入导出方案 A12, §7): statistics read the HR master file (人事档案). Someone with no
// 基本资料 in the archive yet is counted from their migrated 人事信息 row, and the page says how many. For a person in the
// archive, the fields it does not keep (薪级, 工龄, 乡镇工作年限 and the like, which come from payroll) are taken from that
// person's migrated row. The region's custom fields on 基本资料 and 编制与在岗 go along, so the pivot can use them.
type ArchiveRecord = { kind: string; status: string; validFrom: string | null; validTo: string | null; values: Record<string, unknown> }
const filled = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined && value !== ''))
// The record in force: one without an end first, then the latest start.
const inForce = (list: ArchiveRecord[]) => [...list].sort((a, b) => ((b.validTo ? '0' : '1') + String(b.validFrom ?? '')).localeCompare((a.validTo ? '0' : '1') + String(a.validFrom ?? '')))[0]

export function archiveStatRow(records: ArchiveRecord[]): Record<string, unknown> | null {
  const live = records.filter(record => record.status !== 'voided')
  const ofKind = (kind: string) => live.filter(record => record.kind === kind)
  const basic = ofKind('basic')[0]?.values
  if (!basic) return null
  const education = ofKind('education').sort((a, b) => educationRank(b.values.学历) - educationRank(a.values.学历))[0]?.values
  const title = ofKind('title').sort((a, b) => String(b.values.获得日期 ?? '').localeCompare(String(a.values.获得日期 ?? '')))[0]?.values
  const appointment = inForce(ofKind('appointment'))
  const employment = inForce(ofKind('employment'))?.values
  const custom = (kind: RecordKind, values: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => !definitions[kind].fields.includes(key)))
  return filled({
    ...custom('basic', basic), ...custom('employment', employment),
    姓名: basic.姓名, 性别: basic.性别, 身份证号码: basic.身份证号码, 民族: basic.民族, 籍贯: basic.籍贯, 政治面貌: basic.政治面貌, 入党时间: basic.入党时间,
    出生日期: basic.出生日期, 联系电话: basic.联系电话, 现住址: basic.现住址, 参加工作时间: basic.参加工作时间, 本县入编时间: basic.本县入编时间, 备注: basic.备注,
    最高学历: education?.学历, 职称: title?.职称, 职称学科: title?.学科, 职称获得时间: title?.获得日期,
    岗位职务: appointment?.values.岗位职务, 职级: appointment?.values.岗位等级, 任命单位: appointment?.values.任命单位, 批复文号: appointment?.values.批复文号,
    在现单位任现职时间: appointment?.validFrom, 人员状态: employment?.人员状态,
  })
}

export function loadStatRows(db: PlatformDatabase, schoolUids: readonly string[]) {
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
  const schools = db.prepare<[string], { schoolUid: string; name: string }>('SELECT school_uid AS schoolUid, name FROM org_schools WHERE school_uid IN (SELECT value FROM json_each(?)) ORDER BY name, school_uid').all(list)
  const inArchive = new Set<string>()
  const identityOf = (values: Record<string, unknown>) => String(values.身份证号码 ?? '').trim().toUpperCase()
  for (const { schoolUid, name: school } of schools) {
    const migrated = worksheet.get(schoolUid) ?? []
    const people = [...(archive.get(schoolUid)?.values() ?? [])]
      .map(records => ({ records, row: archiveStatRow(records) })).filter((person): person is { records: ArchiveRecord[]; row: Record<string, unknown> } => person.row !== null)
      .sort((a, b) => String(a.row.姓名).localeCompare(String(b.row.姓名), 'zh'))
    const byIdentity = new Map(migrated.map(row => [identityOf(row.values), row.values]))
    for (const person of people) {
      const identity = identityOf(person.row)
      inArchive.add(identity)
      rows.push({ school, values: { ...(byIdentity.get(identity) ?? {}), 单位名称: school, ...person.row } })
      for (const record of person.records) {
        if (record.kind !== 'education' || record.status === 'voided' || typeof record.values.学历 !== 'string') continue
        education.push({ identityNumber: identity, education: record.values.学历, ...(typeof record.values.学习形式 === 'string' ? { category: record.values.学习形式 } : {}) })
      }
    }
    sources.archivePeople += people.length
    // Not yet in the archive: counted from the migrated row.
    for (const row of migrated) {
      if (inArchive.has(identityOf(row.values))) continue
      rows.push(row)
      sources.migratedPeople += 1
    }
  }
  // 教职工学历 from the migration, for the people still counted from migrated rows.
  for (const row of db.prepare<[string], string>(`SELECT values_json FROM hr_worksheet_rows WHERE table_name = '教职工学历' AND school_uid IN (SELECT value FROM json_each(?))`).pluck().all(list)) {
    const values = JSON.parse(row) as Record<string, unknown>
    if (typeof values.教职工身份证号 === 'string' && typeof values.学历 === 'string' && !inArchive.has(values.教职工身份证号.trim().toUpperCase())) {
      education.push({ identityNumber: values.教职工身份证号, education: values.学历, ...(typeof values.学历类别 === 'string' ? { category: values.学历类别 } : {}) })
    }
  }
  return { rows, education, sources }
}

const today = (now: number) => new Date(now).toISOString().slice(0, 10)

export function createStatService(db: PlatformDatabase, now: () => number) {
  return {
    definitions: () => statReportDefs,
    run(id: string, schoolUids: readonly string[], bySchool: boolean) {
      if (!statReportDefs.some(def => def.id === id)) return null
      const { rows, education } = loadStatRows(db, schoolUids)
      return { result: runStatReport(id, rows, { asOf: today(now()), bySchool, educationHistory: education }), sourceRows: rows.length }
    },
    drill(id: string, rowKey: string, columnKey: string | undefined, schoolUids: readonly string[]) {
      if (!statReportDefs.some(def => def.id === id)) return null
      const { rows, education } = loadStatRows(db, schoolUids)
      const match = drillStatReport(id, rowKey, columnKey, rows, { asOf: today(now()), educationHistory: education })
      const people = match.indices.map(index => ({ 学校: rows[index].school,
        ...Object.fromEntries(drillFields.map(field => [field, rows[index].values[field] ?? null])) }))
      return { filterDesc: match.filterDesc, fields: ['学校', ...drillFields], people }
    },
    // The pivot works on one table, 人事信息, with the personal fields removed.
    pivotFields(schoolUids: readonly string[]) {
      const { rows } = loadStatRows(db, schoolUids)
      const fields = new Set<string>(['学校'])
      for (const row of rows) for (const key of Object.keys(row.values)) if (!hiddenFields.has(key)) fields.add(key)
      return [...fields]
    },
    pivot(config: PivotConfig, schoolUids: readonly string[]) {
      const { rows } = loadStatRows(db, schoolUids)
      const fields = this.pivotFields(schoolUids)
      const table: PivotTable = { name: STAT_SOURCE_TABLE, fields,
        rows: rows.map(row => ({ 学校: row.school, ...Object.fromEntries(Object.entries(row.values).filter(([key]) => !hiddenFields.has(key))) })) }
      const named = (refs: { worksheetId: string; fieldName: string }[]) => refs.every(ref => ref.worksheetId === pivotWorksheetId && !hiddenFields.has(ref.fieldName))
      if (config.primaryWorksheetId !== pivotWorksheetId || config.joins.length || !named(config.rows) || !named(config.columns) || !named(config.values) || !named(config.filters)) {
        throw new Error('透视只能使用“人事信息”表的字段')
      }
      return runPivot(config, { [pivotWorksheetId]: table })
    },
  }
}
