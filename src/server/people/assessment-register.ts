import type { PlatformDatabase } from '../database.js'
import { createAssessments } from './assessments.js'
import { createFormFields, type ResolvedFormColumn } from './form-fields.js'

// Builds the annual assessment register from the current form definition, rather than from a fixed type.
// A column is resolved through the field and value map maintained by the region administrator.
const text = (values: Record<string, unknown>, field: string) => (values[field] == null ? '' : String(values[field]))

export function buildAssessmentRegister(
  db: PlatformDatabase,
  schoolUid: string,
  schoolName: string,
  year: number,
  now: () => number,
  formFields = createFormFields(db, now),
  readOnly = false,
) {
  const { rows } = createAssessments(db, now).list(schoolUid, year, readOnly)
  const columns = formFields.resolve('assessment')
  const records = db.prepare<[string], { person_uid: string; kind: string; values_json: string; revision: number }>(`
    SELECT person_uid, kind, values_json, revision
    FROM hr_records
    WHERE school_uid = ? AND status <> 'voided'
    ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
             CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
             coalesce(valid_from, '') DESC,
             revision DESC
  `).all(schoolUid)
  const byPerson = new Map<string, Map<string, Record<string, unknown>>>()
  for (const record of records) {
    const kinds = byPerson.get(record.person_uid) ?? new Map()
    if (!kinds.has(record.kind)) kinds.set(record.kind, JSON.parse(record.values_json) as Record<string, unknown>)
    byPerson.set(record.person_uid, kinds)
  }

  function format(value: string, column: ResolvedFormColumn) {
    if (column.type === 'dateMonth') return value.replaceAll('-', '').slice(0, 6)
    if (column.type === 'date' && column.from === 'basic.出生日期') return value.slice(0, 10)
    let out = value.replace(/\s+/g, ' ')
    if (column.type === 'select' && column.items?.includes(out)) return mapValue(out, column)
    if (column.items?.includes(out)) return mapValue(out, column)
    return out
  }

  function mapValue(value: string, column: ResolvedFormColumn) {
    const compactMap: Record<string, string> = { '一级甲等': '一甲', '一级乙等': '一乙', '二级甲等': '二甲', '二级乙等': '二乙', '三级甲等': '三甲', '三级乙等': '三乙' }
    return column.id === 'putonghua' && compactMap[value] ? compactMap[value] : value
  }

  const sourceValue = (source: string, row: { personUid: string; name: string; grade: string; remark: string | null }, kinds: Map<string, Record<string, unknown>>) => {
    switch (source) {
      case '—': return ''
      case '姓名': return row.name
      case '基本资料名称': return text(kinds.get('basic') ?? {}, '单位名称') || schoolName
      case '考核等次': return row.grade
      case '考核备注': return row.remark ?? ''
      case 'basic.姓名': return text(kinds.get('basic') ?? {}, '姓名') || row.name
      default: {
        const [kind, field] = source.split('.', 2)
        const values = kind && field ? kinds.get(kind) ?? {} : {}
        return text(values, field ?? '')
      }
    }
  }

  return {
    rows: rows.map((row, index) => {
      const kinds = byPerson.get(row.personUid) ?? new Map<string, Record<string, unknown>>()
      const graduation = [text(kinds.get('education') ?? {}, '毕业院校'), text(kinds.get('education') ?? {}, '专业')].filter(Boolean).join(' ')
      const out: Record<string, string | number> = {}
      for (const column of columns) {
        if (column.id === 'seq') out[column.id] = index + 1
        else if (column.id === 'school') out[column.id] = schoolName
        else if (column.id === 'graduation') out[column.id] = graduation ? graduation + (text(kinds.get('education') ?? {}, '学习形式') ? ' ' + text(kinds.get('education') ?? {}, '学习形式') : '') : ''
        else if (column.id === 'job') out[column.id] = text(kinds.get('appointment') ?? {}, '岗位职务') || text(kinds.get('employment') ?? {}, '人员性质')
        else out[column.id] = format(sourceValue(column.from, row, kinds), column)
      }
      return out
    }),
    columns,
  }
}
