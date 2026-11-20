import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { definitions, recordKinds, type RecordKind } from '../../shared/profile-fields.js'
import type { CustomFieldRule } from './profile-rules.js'

// 自定义字段 (2026-11-18, A9): the platform or bureau administrator adds HR fields to a record kind for the whole region.
// Values are kept in the records like the built-in fields. Rules (doc §6): the name is fixed once the field holds data,
// a field with data can only be switched off, its type cannot change, and an option in use cannot be removed.
// 2026-11-20 (migration 036): select fields may link to a core_lookup_tables column for live dropdown options and
// optionally carry additional columns from the matched lookup row when exporting the HR master register.
export type CustomFieldType = CustomFieldRule['type']
export interface CustomField {
  fieldUid: string; kind: RecordKind; name: string; type: CustomFieldType; options: string[]; sortOrder: number; active: boolean
  notes: string | null; inUse: number; updatedBy: string; updatedAt: number
  lookupTableUid: string | null; lookupTableName: string | null; lookupKeyColumn: string | null; lookupExportColumns: string[]
}
export class CustomFieldError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'not_found' | 'in_use', message: string) { super(message) }
}

const types: CustomFieldType[] = ['text', 'number', 'date', 'select']
const cleanOptions = (value: unknown): string[] => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new CustomFieldError('invalid', '选项格式不正确')
  return [...new Set((value as string[]).map(item => item.trim()).filter(Boolean))]
}

export function createCustomFields(db: PlatformDatabase, now: () => number) {
  const available = () => hasPlatformMigration(db, 28)
  const hasLookupLink = () => hasPlatformMigration(db, 36)
  type Row = {
    field_uid: string; kind: RecordKind; name: string; type: CustomFieldType; options_json: string; sort_order: number
    active: number; notes: string | null; updated_by_name: string; updated_at: number
    lookup_table_uid?: string | null; lookup_key_column?: string | null; lookup_export_columns_json?: string | null
  }
  const inUse = (kind: string, name: string) => db.prepare<[string, string, string], number>(
    "SELECT count(*) FROM hr_records WHERE kind = ? AND json_extract(values_json, '$.\"' || ? || '\"') IS NOT NULL AND json_extract(values_json, '$.\"' || ? || '\"') <> ''")
    .pluck().get(kind, name.replace(/"/g, ''), name.replace(/"/g, '')) ?? 0
  const usedValues = (kind: string, name: string): string[] => db.prepare<[string, string, string, string], string>(
    "SELECT DISTINCT CAST(json_extract(values_json, '$.\"' || ? || '\"') AS TEXT) FROM hr_records WHERE kind = ? AND json_extract(values_json, '$.\"' || ? || '\"') IS NOT NULL AND json_extract(values_json, '$.\"' || ? || '\"') <> ''")
    .pluck().all(name.replace(/"/g, ''), kind, name.replace(/"/g, ''), name.replace(/"/g, ''))
  const lookupMeta = (tableUid: string): { name: string; columns: string[] } | null => {
    const row = db.prepare<[string], { name: string; columns_json: string }>(
      'SELECT name, columns_json FROM core_lookup_tables WHERE table_uid = ?',
    ).get(tableUid)
    return row ? { name: row.name, columns: JSON.parse(row.columns_json) as string[] } : null
  }
  const resolveLookupOptions = (tableUid: string, keyColumn: string): string[] => {
    const rows = db.prepare<[string], { values_json: string }>(
      'SELECT values_json FROM core_lookup_rows WHERE table_uid = ? ORDER BY sort_order, row_uid',
    ).all(tableUid)
    const seen = new Set<string>()
    const result: string[] = []
    for (const row of rows) {
      const parsed = JSON.parse(row.values_json) as Record<string, unknown>
      const val = parsed[keyColumn] === null || parsed[keyColumn] === undefined ? '' : String(parsed[keyColumn]).trim()
      if (val && !seen.has(val)) { seen.add(val); result.push(val) }
    }
    return result
  }
  const resolveLookupLink = (
    type: CustomFieldType,
    rawTableUid: unknown,
    rawKeyColumn: unknown,
    rawExportColumns: unknown,
  ): { lookupTableUid: string | null; lookupKeyColumn: string | null; lookupExportColumns: string[] } => {
    const tableUid = typeof rawTableUid === 'string' ? rawTableUid.trim() : ''
    if (type !== 'select' || !tableUid) {
      return { lookupTableUid: null, lookupKeyColumn: null, lookupExportColumns: [] }
    }
    if (!hasLookupLink()) throw new CustomFieldError('invalid', '关联对照表需要先升级数据库')
    const meta = lookupMeta(tableUid)
    if (!meta) throw new CustomFieldError('not_found', '关联的对照表不存在')
    const keyColumn = typeof rawKeyColumn === 'string' ? rawKeyColumn.trim() : ''
    if (!keyColumn || !meta.columns.includes(keyColumn)) {
      throw new CustomFieldError('invalid', '请选择对照表中有效的选项列')
    }
    const requestedExports = cleanOptions(rawExportColumns)
    for (const col of requestedExports) {
      if (!meta.columns.includes(col)) throw new CustomFieldError('invalid', '导出带出列“' + col + '”不在该对照表中')
    }
    const lookupExportColumns = requestedExports.filter(col => col !== keyColumn)
    return { lookupTableUid: tableUid, lookupKeyColumn: keyColumn, lookupExportColumns }
  }

  const effectiveOptions = (row: Row): { options: string[]; lookupTableUid: string | null; lookupTableName: string | null; lookupKeyColumn: string | null; lookupExportColumns: string[] } => {
    if (hasLookupLink() && row.type === 'select' && row.lookup_table_uid && row.lookup_key_column) {
      const meta = lookupMeta(row.lookup_table_uid)
      const exportCols = row.lookup_export_columns_json ? JSON.parse(row.lookup_export_columns_json) as string[] : []
      return {
        options: meta ? resolveLookupOptions(row.lookup_table_uid, row.lookup_key_column) : [],
        lookupTableUid: row.lookup_table_uid,
        lookupTableName: meta?.name ?? null,
        lookupKeyColumn: row.lookup_key_column,
        lookupExportColumns: exportCols.filter(col => !meta || meta.columns.includes(col)),
      }
    }
    return {
      options: JSON.parse(row.options_json) as string[],
      lookupTableUid: null,
      lookupTableName: null,
      lookupKeyColumn: null,
      lookupExportColumns: [],
    }
  }

  const map = (row: Row): CustomField => {
    const resolved = effectiveOptions(row)
    return {
      fieldUid: row.field_uid, kind: row.kind, name: row.name, type: row.type, options: resolved.options,
      sortOrder: row.sort_order, active: row.active === 1, notes: row.notes, inUse: inUse(row.kind, row.name),
      updatedBy: row.updated_by_name, updatedAt: row.updated_at,
      lookupTableUid: resolved.lookupTableUid, lookupTableName: resolved.lookupTableName,
      lookupKeyColumn: resolved.lookupKeyColumn, lookupExportColumns: resolved.lookupExportColumns,
    }
  }

  function list(): CustomField[] {
    if (!available()) return []
    return db.prepare<[], Row>('SELECT * FROM hr_custom_fields ORDER BY kind, sort_order, name').all().map(map)
  }
  // The active fields of one kind, as validation rules.
  function rulesFor(kind: string): CustomFieldRule[] {
    if (!available()) return []
    return db.prepare<[string], Row>('SELECT * FROM hr_custom_fields WHERE kind = ? AND active = 1 ORDER BY sort_order, name').all(kind)
      .map(row => ({ name: row.name, type: row.type, options: effectiveOptions(row).options }))
  }
  function create(
    input: {
      kind: unknown; name: unknown; type: unknown; options?: unknown; notes?: unknown; sortOrder?: unknown
      lookupTableUid?: unknown; lookupKeyColumn?: unknown; lookupExportColumns?: unknown
    },
    actorName: string,
  ) {
    if (!available()) throw new CustomFieldError('invalid', '自定义字段需要先升级数据库')
    const kind = input.kind
    if (typeof kind !== 'string' || !(recordKinds as string[]).includes(kind)) throw new CustomFieldError('invalid', '请选择资料类别')
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name || name.length > 30 || /["\\]/.test(name)) throw new CustomFieldError('invalid', '字段名称须为 1 到 30 个字，不能含引号')
    if (definitions[kind as RecordKind].fields.includes(name)) throw new CustomFieldError('conflict', '“' + name + '”已是这类资料的标准字段')
    if (!types.includes(input.type as CustomFieldType)) throw new CustomFieldError('invalid', '请选择字段类型')
    const typedType = input.type as CustomFieldType
    const link = resolveLookupLink(typedType, input.lookupTableUid, input.lookupKeyColumn, input.lookupExportColumns)
    const options = link.lookupTableUid ? [] : cleanOptions(input.options)
    if (typedType === 'select' && !link.lookupTableUid && !options.length) throw new CustomFieldError('invalid', '选项型字段至少要有一个选项，或关联一张对照表')
    const sortOrder = input.sortOrder === undefined ? 0 : Number(input.sortOrder)
    if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) throw new CustomFieldError('invalid', '顺序须为 0 到 100000 的整数')
    if (db.prepare('SELECT 1 FROM hr_custom_fields WHERE kind = ? AND name = ?').get(kind, name)) throw new CustomFieldError('conflict', '这类资料已有同名字段')
    const fieldUid = 'custom-' + randomUUID()
    const cleanNotes = typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : null
    if (hasLookupLink()) {
      db.prepare(`INSERT INTO hr_custom_fields (field_uid, kind, name, type, options_json, lookup_table_uid, lookup_key_column, lookup_export_columns_json, sort_order, active, notes, created_by_name, created_at, updated_by_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(
        fieldUid, kind, name, typedType, JSON.stringify(options),
        link.lookupTableUid, link.lookupKeyColumn, JSON.stringify(link.lookupExportColumns),
        sortOrder, cleanNotes, actorName, now(), actorName, now(),
      )
    } else {
      db.prepare(`INSERT INTO hr_custom_fields (field_uid, kind, name, type, options_json, sort_order, active, notes, created_by_name, created_at, updated_by_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`).run(
        fieldUid, kind, name, typedType, JSON.stringify(options), sortOrder, cleanNotes, actorName, now(), actorName, now(),
      )
    }
    return list().find(field => field.fieldUid === fieldUid) as CustomField
  }
  function update(
    fieldUid: string,
    input: {
      type?: unknown; options?: unknown; active?: unknown; notes?: unknown; sortOrder?: unknown
      lookupTableUid?: unknown; lookupKeyColumn?: unknown; lookupExportColumns?: unknown
    },
    actorName: string,
  ) {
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
      const prevLink = hasLookupLink()
        ? {
            lookupTableUid: row.lookup_table_uid ?? null,
            lookupKeyColumn: row.lookup_key_column ?? null,
            lookupExportColumns: row.lookup_export_columns_json ? JSON.parse(row.lookup_export_columns_json) as string[] : [],
          }
        : { lookupTableUid: null, lookupKeyColumn: null, lookupExportColumns: [] as string[] }
      const nextLink = input.lookupTableUid !== undefined || input.lookupKeyColumn !== undefined || input.lookupExportColumns !== undefined
        ? resolveLookupLink(
            type,
            input.lookupTableUid !== undefined ? input.lookupTableUid : prevLink.lookupTableUid,
            input.lookupKeyColumn !== undefined ? input.lookupKeyColumn : prevLink.lookupKeyColumn,
            input.lookupExportColumns !== undefined ? input.lookupExportColumns : prevLink.lookupExportColumns,
          )
        : (type === 'select' ? prevLink : { lookupTableUid: null, lookupKeyColumn: null, lookupExportColumns: [] })

      let options = JSON.parse(row.options_json) as string[]
      if (nextLink.lookupTableUid) {
        options = []
        if (used && (nextLink.lookupTableUid !== prevLink.lookupTableUid || nextLink.lookupKeyColumn !== prevLink.lookupKeyColumn)) {
          const availableOpts = new Set(resolveLookupOptions(nextLink.lookupTableUid, nextLink.lookupKeyColumn!))
          const missing = usedValues(row.kind, row.name).filter(val => !availableOpts.has(val))
          if (missing.length) throw new CustomFieldError('in_use', '已填值“' + missing.join('、') + '”不在新对照表的选项列中，不能切换')
        }
      } else {
        if (input.options !== undefined || prevLink.lookupTableUid) {
          const next = input.options !== undefined ? cleanOptions(input.options) : options
          if (used) {
            const missing = usedValues(row.kind, row.name).filter(val => !next.includes(val))
            if (missing.length) throw new CustomFieldError('in_use', '选项“' + missing.join('、') + '”正在使用，不能删除')
          }
          options = next
        }
        if (type === 'select' && !options.length) throw new CustomFieldError('invalid', '选项型字段至少要有一个选项，或关联一张对照表')
      }

      const active = input.active === undefined ? row.active === 1 : input.active === true
      const sortOrder = input.sortOrder === undefined ? row.sort_order : Number(input.sortOrder)
      if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 100000) throw new CustomFieldError('invalid', '顺序须为 0 到 100000 的整数')
      const notes = input.notes === undefined ? row.notes : typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : null
      if (hasLookupLink()) {
        db.prepare('UPDATE hr_custom_fields SET type = ?, options_json = ?, lookup_table_uid = ?, lookup_key_column = ?, lookup_export_columns_json = ?, active = ?, sort_order = ?, notes = ?, updated_by_name = ?, updated_at = ? WHERE field_uid = ?')
          .run(type, JSON.stringify(options), nextLink.lookupTableUid, nextLink.lookupKeyColumn, JSON.stringify(nextLink.lookupExportColumns), active ? 1 : 0, sortOrder, notes, actorName, now(), fieldUid)
      } else {
        db.prepare('UPDATE hr_custom_fields SET type = ?, options_json = ?, active = ?, sort_order = ?, notes = ?, updated_by_name = ?, updated_at = ? WHERE field_uid = ?')
          .run(type, JSON.stringify(options), active ? 1 : 0, sortOrder, notes, actorName, now(), fieldUid)
      }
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
