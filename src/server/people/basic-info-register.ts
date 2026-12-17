import type { PlatformDatabase } from '../database.js'
import { createFormFields } from './form-fields.js'

// Builds the in-service staff basic information register from the current form definition, rather than from a fixed type.
// A column is resolved through the field and value map maintained by the region administrator.
const text = (values: Record<string, unknown>, field: string) => (values[field] == null ? '' : String(values[field]))

export function buildBasicInfoRegister(db: PlatformDatabase, schoolUid: string, schoolName: string, now: () => number) {
  const columns = createFormFields(db, now).resolve('basicInfo')
  const rows = db.prepare<[string], { person_uid: string; name: string }>(`
    SELECT p.person_uid, p.name FROM people_persons p
    JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    ORDER BY p.name, p.person_uid`).all(schoolUid)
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

  const sourceValue = (source: string, row: { person_uid: string; name: string; personUid?: string }, kinds: Map<string, Record<string, unknown>>) => {
    switch (source) {
      case '—': return ''
      case '姓名': return row.name
      case '基本资料名称': return text(kinds.get('basic') ?? {}, '单位名称') || schoolName
      default: {
        const [kind, field] = source.split('.', 2)
        const values = kind && field ? kinds.get(kind) ?? {} : {}
        return text(values, field ?? '')
      }
    }
  }

  return {
    rows: rows.map((row, index) => {
      const kinds = byPerson.get(row.person_uid) ?? new Map<string, Record<string, unknown>>()
      const education = kinds.get('education') ?? {}
      const graduation = [text(education, '毕业院校'), text(education, '专业')].filter(Boolean).join(' ')
      const out: Record<string, string | number> = {}
      for (const column of columns) {
        if (column.id === 'seq') out[column.id] = index + 1
        else if (column.id === 'school') out[column.id] = schoolName
        else if (column.id === 'graduation') out[column.id] = graduation ? graduation + (text(education, '学习形式') ? ' ' + text(education, '学习形式') : '') : ''
        else out[column.id] = sourceValue(column.from, row, kinds)
      }
      return out
    }),
    columns,
  }
}
