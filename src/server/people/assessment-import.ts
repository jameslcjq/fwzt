import ExcelJS from 'exceljs'
import { assessmentGrades, isAssessmentGrade } from '../../shared/assessment.js'

// D-52 (decided 2026-11-17): read a filled-in bureau assessment form (附件 4, saved as .xlsx) and match its rows to the
// school's people by name. The form carries no identity number, so a name that two people share is left for the user to
// choose, and nothing is saved here: the page applies the matched rows through the normal save, which keeps every rule
// (finalized years, the excellent cap, history).
// hint: birth date and start of work from the basic record, so people sharing a name can be told apart.
export interface ImportCandidate { personUid: string; name: string; hint?: string }
export type ImportRowStatus = 'matched' | 'ambiguous' | 'unknown_person' | 'bad_grade' | 'no_grade' | 'duplicate'
export interface ImportRow {
  rowNumber: number
  name: string
  grade: string | null
  remark: string | null
  status: ImportRowStatus
  personUid: string | null
  candidates: ImportCandidate[]
}

// Short forms seen on filled-in forms, mapped to the bureau's grade names.
const gradeAliases: Record<string, string> = { 不定等次: '不确定等次', 不确定: '不确定等次', 基本称职: '基本合格', 称职: '合格', 不称职: '不合格' }
const cellText = (value: ExcelJS.CellValue): string => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if ('richText' in value) return value.richText.map(part => part.text).join('')
    if ('result' in value) return cellText(value.result as ExcelJS.CellValue)
    if ('text' in value && typeof value.text === 'string') return value.text
    if (value instanceof Date) return value.toISOString().slice(0, 10)
  }
  return String(value)
}
const squeeze = (text: string) => text.replace(/[\s　]+/g, '')

export class AssessmentImportError extends Error {}

export async function readAssessmentImport(data: Buffer, people: readonly ImportCandidate[]): Promise<{ sheet: string; rows: ImportRow[] }> {
  if (data.subarray(0, 4).toString('latin1') !== 'PK\u0003\u0004') {
    throw new AssessmentImportError('只能读取 .xlsx 文件；旧的 .xls 请先在 Excel 或 WPS 里“另存为” .xlsx')
  }
  const workbook = new ExcelJS.Workbook()
  try { await workbook.xlsx.load(Uint8Array.from(data).buffer) } catch { throw new AssessmentImportError('文件无法打开，请确认是 Excel 工作簿') }
  for (const sheet of workbook.worksheets) {
    // The header row is the first one with a 姓名 cell and a cell naming the grade (考核等次 / 考核结果 / 等次).
    let header = 0
    let nameColumn = 0
    let gradeColumn = 0
    let remarkColumn = 0
    for (let rowNumber = 1; rowNumber <= Math.min(sheet.rowCount, 30) && !header; rowNumber += 1) {
      const row = sheet.getRow(rowNumber)
      row.eachCell((cell, column) => {
        const text = squeeze(cellText(cell.value))
        if (text === '姓名') nameColumn = column
        else if (/考核等次|考核结果|^等次$/.test(text)) gradeColumn = column
        else if (text === '备注') remarkColumn = column
      })
      if (nameColumn && gradeColumn) header = rowNumber
      else { nameColumn = 0; gradeColumn = 0; remarkColumn = 0 }
    }
    if (!header) continue
    const byName = new Map<string, ImportCandidate[]>()
    for (const person of people) byName.set(squeeze(person.name), [...(byName.get(squeeze(person.name)) ?? []), person])
    const rows: ImportRow[] = []
    const seen = new Set<string>()
    for (let rowNumber = header + 1; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber)
      const name = squeeze(cellText(row.getCell(nameColumn).value))
      if (!name) continue
      const rawGrade = squeeze(cellText(row.getCell(gradeColumn).value))
      const grade = rawGrade ? (gradeAliases[rawGrade] ?? rawGrade) : null
      const remark = remarkColumn ? cellText(row.getCell(remarkColumn).value).trim() || null : null
      const candidates = byName.get(name) ?? []
      let status: ImportRowStatus = 'matched'
      if (seen.has(name)) status = 'duplicate'
      else if (!grade) status = 'no_grade'
      else if (!isAssessmentGrade(grade)) status = 'bad_grade'
      else if (!candidates.length) status = 'unknown_person'
      else if (candidates.length > 1) status = 'ambiguous'
      seen.add(name)
      rows.push({ rowNumber, name, grade, remark, status, personUid: status === 'matched' ? candidates[0].personUid : null, candidates })
    }
    return { sheet: sheet.name, rows }
  }
  throw new AssessmentImportError('没有找到含“姓名”和“考核等次”两列的表头，请确认是考核结果登记表')
}

export const knownGrades = assessmentGrades
