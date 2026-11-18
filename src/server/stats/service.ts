import type { PlatformDatabase } from '../database.js'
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

export function loadStatRows(db: PlatformDatabase, schoolUids: readonly string[]) {
  const rows: StatInputRow[] = []
  const education: StatEducationRecord[] = []
  if (!schoolUids.length) return { rows, education }
  const list = JSON.stringify(schoolUids)
  for (const row of db.prepare<[string, string], { school: string; valuesJson: string }>(`
    SELECT s.name AS school, w.values_json AS valuesJson FROM hr_worksheet_rows w JOIN org_schools s ON s.school_uid = w.school_uid
    WHERE w.table_name = ? AND w.school_uid IN (SELECT value FROM json_each(?)) ORDER BY s.name, w.row_uid`).all(STAT_SOURCE_TABLE, list)) {
    rows.push({ school: row.school, values: JSON.parse(row.valuesJson) as Record<string, unknown> })
  }
  for (const row of db.prepare<[string], string>(`SELECT values_json FROM hr_worksheet_rows WHERE table_name = '教职工学历' AND school_uid IN (SELECT value FROM json_each(?))`).pluck().all(list)) {
    const values = JSON.parse(row) as Record<string, unknown>
    if (typeof values.教职工身份证号 === 'string' && typeof values.学历 === 'string') {
      education.push({ identityNumber: values.教职工身份证号, education: values.学历, ...(typeof values.学历类别 === 'string' ? { category: values.学历类别 } : {}) })
    }
  }
  return { rows, education }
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
