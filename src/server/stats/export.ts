// 统计报表与透视结果的 XLSX 导出，自桌面版 statReports.ts exportStatReport、pivotExport.ts 移植。
// 桌面版用 xlsx 写文件；这里用已有依赖 exceljs，返回 Buffer，由调用方决定下载文件名。
import ExcelJS from 'exceljs'
import type { PivotResult, StatReportResult } from '../../shared/stats.js'
import { STAT_SOURCE_TABLE } from './stat-reports.js'

type Value = string | number | null | undefined

function writeRows(sheet: ExcelJS.Worksheet, rows: Value[][]): void {
  rows.forEach((values, index) => {
    const target = sheet.getRow(index + 1)
    values.forEach((value, column) => {
      if (value === null || value === undefined || value === '') return
      target.getCell(column + 1).value = value
    })
  })
}

export function safeSheetName(name: string): string {
  return name.replace(/[:\\/?*[\]]/g, '').slice(0, 31) || '统计报表'
}

/** 布局同桌面：标题、生成时间行、空行、表头（项目 / 各列 / 筛选条件）、数据行。 */
export async function exportStatReportXlsx(result: StatReportResult): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet(safeSheetName(result.name))
  const header = ['项目', ...result.columns.map(column => column.label), '筛选条件']
  writeRows(sheet, [
    [result.name],
    [`生成时间：${result.generatedAt}　数据行数：${result.dataCount}　数据源：${STAT_SOURCE_TABLE}`],
    [],
    header,
    ...result.rows.map(item => [item.label, ...result.columns.map(column => item.values[column.key] ?? ''), item.filterDesc ?? '']),
  ])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}

/** 布局同桌面：标题行、表头（行维度 / 列维度 / 值别名）、数据行。 */
export async function exportPivotXlsx(result: PivotResult, title: string): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook()
  const sheet = workbook.addWorksheet('透视结果')
  const headers = [...result.rowDimensions, ...result.columnDimensions, ...result.valueAliases]
  writeRows(sheet, [
    [title || '透视结果'],
    headers,
    ...result.rows.map(row => headers.map(header => row[header] ?? null)),
  ])
  return Buffer.from(await workbook.xlsx.writeBuffer())
}
