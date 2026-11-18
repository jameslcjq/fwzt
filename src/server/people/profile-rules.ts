import { createHash } from 'node:crypto'

// Ported from travel-web/hr-profile-rules.cjs (pure part only: record shape, field lists, enumerations, date precision).
// Rules that need other records or other tables (overlaps, evidence, academic terms, attachments) belong to the
// write API stage and are intentionally not here. Error messages are kept identical to the legacy ones.
import { dateFields, definitions, degreeRanks, enumerations, recordKinds, type DatePrecision, type Department, type RecordKind, type RecordStatus } from '../../shared/profile-fields.js'

export { definitions, degreeRanks, recordKinds }
export type { DatePrecision, Department, RecordKind, RecordStatus }

export function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
  }
  return value
}

export const hashRecord = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')

function requiredText(value: unknown, label: string, max = 4000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(label + '不能为空或过长')
  return value.trim()
}

function strictDate(value: unknown, nullable = false): string | null {
  if (nullable && (value === null || value === '')) return null
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) throw new Error('日期须为有效的年月日')
  return value
}

export interface ProfileRecordData {
  kind: RecordKind
  attachments: string[]
  values: Record<string, string | number | null>
  validFrom: string | null
  validTo: string | null
  datePrecision: DatePrecision
  status: RecordStatus
  basis: string
  source: unknown
}

// A field the region added to a record kind (migration 028); validated by its own type and options.
export interface CustomFieldRule { name: string; type: 'text' | 'number' | 'date' | 'select'; options: string[] }

export function validateRecord(input: unknown, customFields: readonly CustomFieldRule[] = []): ProfileRecordData {
  if (!input || typeof input !== 'object') throw new Error('资料类型无效')
  const record = input as Record<string, unknown>
  const kind = record.kind
  if (typeof kind !== 'string' || !Object.hasOwn(definitions, kind)) throw new Error('资料类型无效')
  const definition = definitions[kind as RecordKind]
  const values = record.values
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('资料字段无效')
  const attachments = record.attachments ?? []
  if (!Array.isArray(attachments) || attachments.length > 20 || attachments.some(id => typeof id !== 'string' || id.length > 160)) throw new Error('附件引用无效')

  const result: Record<string, string | number | null> = {}
  for (const key of Object.keys(values)) {
    if (!definition.fields.includes(key) && !customFields.some(field => field.name === key)) throw new Error('该类资料不允许字段：' + key)
    const value = (values as Record<string, unknown>)[key]
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') throw new Error('字段值无效')
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('数值无效')
    if (String(value ?? '').length > 4000) throw new Error('字段过长')
    result[key] = typeof value === 'string' ? value.trim() : value
  }
  for (const key of ['身份证号码', '证书号码', '证书号']) {
    if (result[key] != null && typeof result[key] !== 'string') throw new Error(key + '必须为文本')
  }
  for (const field of customFields) {
    const value = result[field.name]
    if (value === undefined || value === null || value === '') continue
    if (field.type === 'number' && !Number.isFinite(Number(value))) throw new Error(field.name + '须为数字')
    if (field.type === 'date' && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(String(value))) throw new Error(field.name + '日期须写成 2024-09-01、2024-09 或 2024')
    if (field.type === 'select' && !field.options.includes(String(value))) throw new Error(field.name + '选项无效')
    if (field.type === 'number') result[field.name] = Number(value)
  }
  for (const key of definition.required) {
    if (result[key] === undefined || result[key] === null || result[key] === '') throw new Error('请填写' + key)
  }
  for (const [key, allowed] of Object.entries(enumerations)) {
    if (result[key] != null && !allowed.includes(String(result[key]))) throw new Error(key + '选项无效')
  }
  if (kind === 'education' && !degreeRanks[String(result.学历)]) throw new Error('学历层级须核对后选择')
  if (kind === 'teaching') {
    const hours = Number(result.周课时)
    if (!Number.isFinite(hours) || hours < 0 || hours > 168) throw new Error('周课时无效')
    result.周课时 = hours
    if (result.授课组 && !result.课时归属) throw new Error('合班授课须明确课时归属')
  }
  for (const key of dateFields) {
    if (result[key] && !/^\d{4}(-\d{2})?(-\d{2})?$/.test(String(result[key]))) throw new Error(key + '须保留实际日期精度')
  }
  for (const key of dateFields) {
    const text = String(result[key] || '')
    if (text.length === 10) strictDate(text)
    else if (text.length === 7 && (+text.slice(5) < 1 || +text.slice(5) > 12)) throw new Error(key + '月份无效')
  }

  const precision = (record.datePrecision ?? 'unknown') as string
  if (!['day', 'month', 'year', 'unknown'].includes(precision)) throw new Error('日期精度无效')
  const from = (record.validFrom ?? null) as string | null
  const to = (record.validTo ?? null) as string | null
  if (precision === 'day') {
    strictDate(from)
    strictDate(to, true)
  } else {
    const pattern = precision === 'month' ? /^\d{4}-(0[1-9]|1[0-2])$/ : precision === 'year' ? /^\d{4}$/ : null
    if (pattern) {
      if (typeof from !== 'string' || !pattern.test(from) || (to && !pattern.test(to))) throw new Error('期间与日期精度不一致')
    } else if (from || to) throw new Error('未知日期不能填写精确期间')
  }
  if (from && to && from >= to) throw new Error('结束日期须晚于开始日期（结束日不含）')
  const status = record.status
  if (['registration', 'teaching', 'employment', 'appointment'].includes(kind) && status === 'confirmed' && precision !== 'day') {
    throw new Error('确认期间型记录前须核实生效日期')
  }
  if (status !== 'draft' && status !== 'confirmed' && status !== 'voided') throw new Error('记录状态无效')
  return {
    kind: kind as RecordKind, attachments: attachments as string[], values: result, validFrom: from, validTo: to,
    datePrecision: precision as DatePrecision, status, basis: requiredText(record.basis, '依据/修改原因'),
    source: record.source ?? null,
  }
}
