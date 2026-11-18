import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { definitions, recordKinds, type RecordKind } from '../../shared/profile-fields.js'
import type { CustomFieldRule } from './profile-rules.js'

// 自定义字段 (2026-11-18, A9): the platform or bureau administrator adds HR fields to a record kind for the whole region.
// Values are kept in the records like the built-in fields. Rules (doc §6): the name is fixed once the field holds data,
// a field with data can only be switched off, its type cannot change, and an option in use cannot be removed.
export type CustomFieldType = CustomFieldRule['type']
export interface CustomField {
  fieldUid: string; kind: RecordKind; name: string; type: CustomFieldType; options: string[]; sortOrder: number; active: boolean
  notes: string | null; inUse: number; updatedBy: string; updatedAt: number
}
export class CustomFieldError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'not_found' | 'in_use', message: string) { super(message) }
}

const types: CustomFieldType[] = ['text', 'number', 'date', 'select']
const cleanOptions = (value: unknown): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new CustomFieldError('invalid', '选项格式不正确')
  return [...new Set((value as string[]).map(item => item.trim()).filter(Boolean))]
}

export function createCustomFields(db: PlatformDatabase, now: () => number) {
  const available = () => hasPlatformMigration(db, 28)
  type Row = { field_uid: string; kind: RecordKind; name: string; type: CustomFieldType; options_json: string; sort_order: number; active: number; notes: string | null; updated_by_name: string; updated_at: number }
  const inUse = (kind: string, name: string) => db.prepare<[string, string, string], number>(
    "SELECT count(*) FROM hr_records WHERE kind = ? AND json_extract(values_json, '$.\"' || ? || '\"') IS NOT NULL AND json_extract(values_json, '$.\"' || ? || '\"') <> ''")
    .pluck().get(kind, name.replace(/"/g, ''), name.replace(/"/g, '')) ?? 0
  const optionInUse = (kind: string, name: string, option: string) => (db.prepare<[string, string, string], number>(
    "SELECT count(*) FROM hr_records WHERE kind = ? AND json_extract(values_json, '$.\"' || ? || '\"') = ?").pluck().get(kind, name.replace(/"/g, ''), option) ?? 0) > 0
  const map = (row: Row): CustomField => ({ fieldUid: row.field_uid, kind: row.kind, name: row.name, type: row.type, options: JSON.parse(row.options_json) as string[],
    sortOrder: row.sort_order, active: row.active === 1, notes: row.notes, inUse: inUse(row.kind, row.name), updatedBy: row.updated_by_name, updatedAt: row.updated_at })

  function list(): CustomField[] {
    if (!available()) return []
    return db.prepare<[], Row>('SELECT * FROM hr_custom_fields ORDER BY kind, sort_order, name').all().map(map)
  }
  // The active fields of one kind, as validation rules.
  function rulesFor(kind: string): CustomFieldRule[] {
    if (!available()) return []
    return db.prepare<[string], Row>('SELECT * FROM hr_custom_fields WHERE kind = ? AND active = 1 ORDER BY sort_order, name').all(kind)
      .map(row => ({ name: row.name, type: row.type, options: JSON.parse(row.options_json) as string[] }))
  }
  function create(input: { kind: unknown; name: unknown; type: unknown; options?: unknown; notes?: unknown; sortOrder?: unknown }, actorName: string) {
    if (!available()) throw new CustomFieldError('invalid', '自定义字段需要先升级数据库')
    const kind = input.kind
    if (typeof kind !== 'string' || !(recordKinds as string[]).includes(kind)) throw new CustomFieldError('invalid', '请选择资料类别')
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 30 || /["\\]/.test(name)) throw new CustomFieldError('invalid', '字段名称须为 1 到 30 个字，不能含引号')
    if (definitions[kind as RecordKind].fields.includes(name)) throw new CustomFieldError('conflict', '“' + name + '”已是这类资料的标准字段')
    if (!types.includes(input.type as CustomFieldType)) throw new CustomFieldError('invalid', '请选择字段类型')
    const options = cleanOptions(input.options)
    if (input.type === 'select' && !options.length) throw new CustomFieldError('invalid', '选项型字段至少要有一个选项')
    const sortOrder = input.sortOrder === undefined ? 0 : Number(input.sortOrder)
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) throw new CustomFieldError('invalid', '顺序须为 0 到 100000 的整数')
    if (db.prepare('SELECT 1 FROM hr_custom_fields WHERE kind = ? AND name = ?').get(kind, name)) throw new CustomFieldError('conflict', '这类资料已有同名字段')
    const fieldUid = 'custom-' + randomUUID()
    db.prepare(`INSERT INTO hr_custom_fields (field_uid, kind, name, type, options_json, sort_order, active, notes, created_by_name, created_at, updated_by_name, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(fieldUid, kind, name, input.type, JSON.stringify(options), sortOrder,
      typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : null, actorName, now(), actorName, now())
    return list().find(field => field.fieldUid === fieldUid) as CustomField
  }
  function update(fieldUid: string, input: { type?: unknown; options?: unknown; active?: unknown; notes?: unknown; sortOrder?: unknown }, actorName: string) {
    return db.transaction(() => {
      const row = db.prepare<[string], Row>('SELECT * FROM hr_custom_fields WHERE field_uid = ?').get(fieldUid)
      if (!row) throw new CustomFieldError('not_found', '字段不存在')
      const used = inUse(row.kind, row.name)
      let type = row.type
      if (input.type !== undefined && input.type !== row.type) {
        if (!types.includes(input.type as CustomFieldType)) throw new CustomFieldError('invalid', '请选择字段类型')
        if (used) throw new CustomFieldError('in_use', '已有 ' + used + ' 条资料填了这个字段，不能改类型')
        type = input.type as CustomFieldType
      }
      let options = JSON.parse(row.options_json) as string[]
      if (input.options !== undefined) {
        const next = cleanOptions(input.options)
        const removed = options.filter(option => !next.includes(option))
        const stillUsed = removed.filter(option => optionInUse(row.kind, row.name, option))
        if (stillUsed.length) throw new CustomFieldError('in_use', '选项“' + stillUsed.join('、') + '”正在使用，不能删除')
        options = next
      }
      if (type === 'select' && !options.length) throw new CustomFieldError('invalid', '选项型字段至少要有一个选项')
      const active = input.active === undefined ? row.active === 1 : input.active === true
      const sortOrder = input.sortOrder === undefined ? row.sort_order : Number(input.sortOrder)
      if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) throw new CustomFieldError('invalid', '顺序须为 0 到 100000 的整数')
      const notes = input.notes === undefined ? row.notes : typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : null
      db.prepare('UPDATE hr_custom_fields SET type = ?, options_json = ?, active = ?, sort_order = ?, notes = ?, updated_by_name = ?, updated_at = ? WHERE field_uid = ?')
        .run(type, JSON.stringify(options), active ? 1 : 0, sortOrder, notes, actorName, now(), fieldUid)
      return list().find(field => field.fieldUid === fieldUid) as CustomField
    }).immediate()
  }
  // A field may be removed only while no record holds a value for it; otherwise it can only be switched off.
  function remove(fieldUid: string) {
    const row = db.prepare<[string], Row>('SELECT * FROM hr_custom_fields WHERE field_uid = ?').get(fieldUid)
    if (!row) throw new CustomFieldError('not_found', '字段不存在')
    const used = inUse(row.kind, row.name)
    if (used) throw new CustomFieldError('in_use', '已有 ' + used + ' 条资料填了这个字段，只能停用')
    db.prepare('DELETE FROM hr_custom_fields WHERE field_uid = ?').run(fieldUid)
  }
  return { list, rulesFor, create, update, remove }
}
