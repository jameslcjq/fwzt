import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { columnTypes, formFieldDefinitions, type FormColumn, type FormColumnType } from '../../shared/form-fields.js'
import { definitions } from '../../shared/profile-fields.js'
import { createCustomFields } from './custom-fields.js'
import { readRegion } from '../regions.js'
import { localText } from '../travel/applications.js'

// A form definition is the product of an immutable baseline and the region's field-definition table. The baseline lets the
// software ship with the forms it already knows; the table is where new columns, renames, options and order are maintained.
// Every page and export must call this service rather than reading a hard-coded list.
export interface ResolvedFormColumn extends FormColumn { overridden: boolean; custom: boolean; active: boolean; sortOrder: number }
export interface FormFieldInput {
  id: string
  title: string
  from: string
  type?: FormColumnType
  required?: boolean
  items?: string[]
  minimum?: number
  maximum?: number
  suffix?: string
  unit?: string
  notes?: string
  sortOrder?: number
  active?: boolean
}
export class FormFieldError extends Error {}

const recordFields = new Set(Object.values(definitions).flatMap(definition => definition.fields))
const specialSources = new Set(['—', '姓名', '基本资料名称', 'basic.姓名', '考核等次', '考核备注', '照片'])

export function createFormFields(db: PlatformDatabase, now: () => number) {
  const regionUid = () => {
    const region = readRegion(db)
    if (!region) throw new Error('地区未初始化')
    return region.uid
  }
  const baseline = (form: string) => {
    const definition = formFieldDefinitions[form]
    if (!definition) throw new Error('未知的表格')
    return definition
  }
  interface StoredFormField { field: string; label: string; source: string; type: string; required: number; options_json: string | null; minimum: number | null; maximum: number | null; suffix: string | null; unit: string | null; notes: string | null; sort_order: number; active: number }
  const storedRows = (form: string) => db.prepare<[string, string], StoredFormField>(`
    SELECT * FROM form_fields WHERE region_uid = ? AND form = ? ORDER BY sort_order, field`).all(regionUid(), form)

  function resolve(form: string, includeInactive = true): ResolvedFormColumn[] {
    const definition = baseline(form)
    const rows = storedRows(form)
    const overridden = new Map(rows.map(row => [row.field, row]))

    const baseColumns = definition.columns.map((column, index) => {
      const row = overridden.get(column.id)
      if (!row) return { ...column, overridden: false, custom: false, active: true, sortOrder: index * 10 }
      overridden.delete(column.id)
      return {
        ...column,
        title: row.label,
        from: row.source,
        type: row.type as FormColumnType,
        required: row.required === 1,
        items: row.options_json ? JSON.parse(row.options_json) as string[] : column.items,
        minimum: row.minimum ?? column.minimum,
        maximum: row.maximum ?? column.maximum,
        suffix: row.suffix ?? column.suffix,
        unit: row.unit ?? column.unit,
        notes: row.notes ?? column.notes,
        overridden: true,
        custom: false,
        active: row.active === 1,
        sortOrder: row.sort_order,
      }
    })

    const extra = [...overridden.values()].filter(row => includeInactive || row.active === 1).map(row => ({
      id: row.field,
      title: row.label,
      from: row.source,
      type: row.type as FormColumnType,
      required: row.required === 1,
      items: row.options_json ? JSON.parse(row.options_json) as string[] : undefined,
      minimum: row.minimum ?? undefined,
      maximum: row.maximum ?? undefined,
      suffix: row.suffix ?? undefined,
      unit: row.unit ?? undefined,
      notes: row.notes ?? undefined,
      overridden: true,
      custom: true,
      active: row.active === 1,
      sortOrder: row.sort_order,
    }))

    return [...baseColumns, ...extra]
      .filter(column => includeInactive || column.active !== false)
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
  }

  function list(form: string) {
    return {
      form,
      label: baseline(form).label,
      columns: resolve(form).map(({ id, title, from, type, required, items, minimum, maximum, suffix, unit, notes, active, sortOrder, overridden, custom }) => ({
        id, title, from, type, required, items: items ?? null, minimum: minimum ?? null, maximum: maximum ?? null,
        suffix: suffix ?? null, unit: unit ?? null, notes: notes ?? null, active: active !== false, sortOrder: sortOrder ?? 0, overridden, custom,
      })),
    }
  }

  function validateSource(source: string) {
    if (!source || !source.trim() || source.length > 120) throw new FormFieldError('数据来源不能为空或超过 120 字')
    if (specialSources.has(source)) return
    const custom = createCustomFields(db, now).list().filter(field => field.active)
    if (custom.some(field => field.name === source || `${field.kind}.${field.name}` === source)) return
    const dot = source.indexOf('.')
    if (dot > 0) {
      const [, field] = source.split('.', 2)
      if (field && recordFields.has(field)) return
    }
    if (recordFields.has(source)) return
    throw new FormFieldError(`数据来源“${source}”不是已登记的人事字段`)
  }

  function save(form: string, actor: { accountUid: string; name: string }, entries: FormFieldInput[]) {
    const definition = baseline(form)
    if (!Array.isArray(entries) || entries.length === 0) throw new FormFieldError('请提交至少一条字段')
    const seen = new Set<string>()
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(entry.id)) throw new FormFieldError('字段编号只能由字母、数字、下划线或横线组成，且须以字母开头')
      if (seen.has(entry.id)) throw new FormFieldError('同一个字段重复')
      seen.add(entry.id)
      if (typeof entry.title !== 'string' || !entry.title.trim() || entry.title.length > 60) throw new FormFieldError('表头名称不能为空或超过 60 字')
      validateSource(entry.from)
      if (entry.type !== undefined && !columnTypes.includes(entry.type)) throw new FormFieldError('字段类型无效')
      if (entry.required !== undefined && typeof entry.required !== 'boolean') throw new FormFieldError('是否必填无效')
      if (entry.items !== undefined) {
        if (!Array.isArray(entry.items) || entry.items.length === 0 || entry.items.length > 100) throw new FormFieldError('下拉选项应为 1 至 100 项')
        for (const item of entry.items) if (typeof item !== 'string' || !item.trim() || item.length > 60) throw new FormFieldError('选项不能为空或超过 60 字')
      }
      for (const [field, value] of [['minimum', entry.minimum], ['maximum', entry.maximum]] as const) {
        if (value !== undefined && value !== null && !Number.isSafeInteger(value)) throw new FormFieldError(`${field} 应为整数`)
      }
      if (entry.minimum != null && entry.maximum != null && entry.minimum > entry.maximum) throw new FormFieldError('最小值不能大于最大值')
      if (entry.sortOrder !== undefined && (!Number.isSafeInteger(entry.sortOrder) || entry.sortOrder < 0 || entry.sortOrder > 100000)) throw new FormFieldError('排序应为 0 至 100000 的整数')
      if (entry.active !== undefined && typeof entry.active !== 'boolean') throw new FormFieldError('启用状态无效')
    }

    const stamp = localText(now())
    const existingByField = new Map(storedRows(form).map(row => [row.field, row]))
    return db.transaction(() => {
      entries.forEach((entry, index) => {
        const baseIndex = definition.columns.findIndex(column => column.id === entry.id)
        const base = baseIndex >= 0 ? definition.columns[baseIndex] : undefined
        const existing = existingByField.get(entry.id)
        const type = entry.type ?? base?.type ?? 'text'
        const required = entry.required ?? base?.required ?? false
        const items = entry.items ?? base?.items
        const minimum = entry.minimum ?? base?.minimum ?? null
        const maximum = entry.maximum ?? base?.maximum ?? null
        const suffix = entry.suffix ?? base?.suffix ?? null
        const unit = entry.unit ?? base?.unit ?? null
        const notes = entry.notes ?? base?.notes ?? null
        const defaultSort = baseIndex >= 0 ? baseIndex * 10 : (existing?.sort_order ?? Math.min(100000, (definition.columns.length + index + 1) * 10))
        const sortOrder = entry.sortOrder ?? defaultSort
        const active = entry.active ?? true
        const sameAsDefault = base && entry.title.trim() === base.title && entry.from === base.from && type === (base.type ?? 'text') && required === (base.required ?? false) &&
          JSON.stringify(items ?? null) === JSON.stringify(base.items ?? null) && minimum === (base.minimum ?? null) && maximum === (base.maximum ?? null) &&
          (suffix ?? null) === (base.suffix ?? null) && (unit ?? null) === (base.unit ?? null) && (notes ?? null) === (base.notes ?? null) &&
          active === true && sortOrder === baseIndex * 10
        if (sameAsDefault) {
          db.prepare<[string, string, string]>('DELETE FROM form_fields WHERE region_uid = ? AND form = ? AND field = ?').run(regionUid(), form, entry.id)
        } else {
          db.prepare(`INSERT INTO form_fields (form_field_uid, region_uid, form, field, label, source, type, required, options_json, minimum, maximum, suffix, unit, notes, sort_order, active, updated_by_account_uid, updated_by_name, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (region_uid, form, field) DO UPDATE SET label = excluded.label, source = excluded.source, type = excluded.type, required = excluded.required,
            options_json = excluded.options_json, minimum = excluded.minimum, maximum = excluded.maximum, suffix = excluded.suffix, unit = excluded.unit, notes = excluded.notes,
            sort_order = excluded.sort_order, active = excluded.active, updated_by_account_uid = excluded.updated_by_account_uid, updated_by_name = excluded.updated_by_name, updated_at = excluded.updated_at`)
            .run('ff_' + randomUUID(), regionUid(), form, entry.id, entry.title.trim(), entry.from, type, required ? 1 : 0,
              items ? JSON.stringify(items) : null, minimum, maximum, suffix, unit, notes, sortOrder, active ? 1 : 0, actor.accountUid, actor.name, stamp, stamp)
        }
      })
      return list(form)
    })()
  }

  function createForm(actor: { accountUid: string; name: string }, input: { form: string; label: string; columns: FormFieldInput[] }) {
    const form = input.form?.trim()
    const label = input.label?.trim()
    if (!form || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(form)) throw new FormFieldError('表格编号只能由字母、数字、下划线或横线组成，且须以字母开头')
    if (!label || label.length > 100) throw new FormFieldError('表格名称不能为空或超过 100 字')
    if (formFieldDefinitions[form]) throw new FormFieldError('这个表格已存在')
    // Phase two: custom form definitions are stored in form_fields and are listed by the same resolver once a baseline is added.
    throw new FormFieldError('新表格需要先在系统里增加一份基础定义')
  }

  return { resolve, list, save, createForm }
}
