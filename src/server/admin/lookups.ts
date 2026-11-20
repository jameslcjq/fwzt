import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

// 对照表 (2026-11-18, Q7): value maps (标准值 ↔ 写法) used when a form is exported or imported, and reference tables
// copied from the 工资报账 desktop (岗位工资对照, 薪级工资对照, 乡镇工作年限对照, 学校对照表 …). All editable by the platform or
// bureau administrator; every change goes to core_lookup_events. The HR file itself keeps only standard values.
export class LookupError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'not_found', message: string) { super(message) }
}
export interface LookupTable { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string[]; description: string | null; rows: number }
export interface LookupRow { rowUid: string; values: Record<string, string> }

const desktopMetaColumns = new Set(['md_created_at', 'md_updated_at', 'id', 'rowid'])

export function createLookups(db: PlatformDatabase, now: () => number) {
  const available = () => hasPlatformMigration(db, 28)
  const log = (tableUid: string, action: string, detail: object, actor: string) => db.prepare(
    'INSERT INTO core_lookup_events (table_uid, action, detail_json, actor_name, occurred_at) VALUES (?, ?, ?, ?, ?)').run(tableUid, action, JSON.stringify(detail), actor, now())
  const cell = (value: unknown) => value === null || value === undefined ? '' : String(value).trim()

  function tables(): LookupTable[] {
    if (!available()) return []
    return db.prepare<[], { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string; description: string | null; rows: number }>(`
      SELECT t.table_uid AS tableUid, t.name, t.kind, t.columns_json AS columns, t.description,
        (SELECT count(*) FROM core_lookup_rows r WHERE r.table_uid = t.table_uid) AS rows
      FROM core_lookup_tables t ORDER BY t.kind DESC, t.name`).all().map(row => ({ ...row, columns: JSON.parse(row.columns) as string[] }))
  }
  function rows(tableUid: string): LookupRow[] {
    return db.prepare<[string], { rowUid: string; values: string }>('SELECT row_uid AS rowUid, values_json AS "values" FROM core_lookup_rows WHERE table_uid = ? ORDER BY sort_order, row_uid')
      .all(tableUid).map(row => ({ rowUid: row.rowUid, values: JSON.parse(row.values) as Record<string, string> }))
  }
  function table(tableUid: string) {
    const found = tables().find(item => item.tableUid === tableUid)
    if (!found) throw new LookupError('not_found', '对照表不存在')
    return found
  }
  function create(input: { name: unknown; kind: unknown; columns?: unknown; description?: unknown }, actor: string) {
    const name = cell(input.name)
    if (!name || name.length > 40) throw new LookupError('invalid', '对照表名称须为 1 到 40 个字')
    if (input.kind !== 'value_map' && input.kind !== 'reference') throw new LookupError('invalid', '请选择对照表类型')
    const columns = input.kind === 'value_map' ? ['标准值', '写法'] : Array.isArray(input.columns) ? [...new Set(input.columns.map(cell).filter(Boolean))] : []
    if (!columns.length) throw new LookupError('invalid', '请至少填写一列')
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM core_lookup_tables WHERE name = ?').get(name)) throw new LookupError('conflict', '已有同名对照表')
      const tableUid = 'lookup-' + randomUUID()
      db.prepare('INSERT INTO core_lookup_tables (table_uid, name, kind, columns_json, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(tableUid, name, input.kind, JSON.stringify(columns), cell(input.description) || null, now(), now())
      log(tableUid, 'create', { name, kind: input.kind, columns }, actor)
      return tableUid
    }).immediate()
  }
  // Replaces all rows of a table; rows that are entirely empty are dropped. For a value map every row needs both values and
  // one written form may point to only one standard value.
  function replaceRows(tableUid: string, input: unknown, actor: string) {
    const target = table(tableUid)
    if (!Array.isArray(input) || input.length > 5000) throw new LookupError('invalid', '行数据格式不正确')
    const cleaned = input.map(row => {
      if (!row || typeof row !== 'object') throw new LookupError('invalid', '行数据格式不正确')
      return Object.fromEntries(target.columns.map(column => [column, cell((row as Record<string, unknown>)[column])]))
    }).filter(row => Object.values(row).some(Boolean))
    if (target.kind === 'value_map') {
      const seen = new Map<string, string>()
      for (const row of cleaned) {
        if (!row.标准值 || !row.写法) throw new LookupError('invalid', '值对照的每一行都要有标准值和写法')
        const earlier = seen.get(row.写法)
        if (earlier && earlier !== row.标准值) throw new LookupError('conflict', '写法“' + row.写法 + '”对应了两个标准值')
        seen.set(row.写法, row.标准值)
      }
    }
    if (hasPlatformMigration(db, 36)) {
      const linkedFields = db.prepare<[string], { kind: string; name: string; lookup_key_column: string | null }>(
        'SELECT kind, name, lookup_key_column FROM hr_custom_fields WHERE lookup_table_uid = ? AND lookup_key_column IS NOT NULL',
      ).all(tableUid)
      for (const lf of linkedFields) {
        if (!lf.lookup_key_column) continue
        const nextValues = new Set(cleaned.map(r => (r[lf.lookup_key_column!] ?? '').trim()).filter(Boolean))
        const safeName = lf.name.replace(/"/g, '')
        const used = db.prepare<[string, string, string, string], string>(
          "SELECT DISTINCT CAST(json_extract(values_json, '$.\"' || ? || '\"') AS TEXT) FROM hr_records WHERE kind = ? AND status <> 'voided' AND json_extract(values_json, '$.\"' || ? || '\"') IS NOT NULL AND json_extract(values_json, '$.\"' || ? || '\"') <> ''",
        ).pluck().all(safeName, lf.kind, safeName, safeName)
        const missing = used.filter(v => !nextValues.has(v))
        if (missing.length) {
          throw new LookupError('conflict', `自定义字段“${lf.name}”已有档案使用值“${missing.slice(0, 5).join('、')}”，不能从对照表中删除这些项`)
        }
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM core_lookup_rows WHERE table_uid = ?').run(tableUid)
      const insert = db.prepare('INSERT INTO core_lookup_rows (row_uid, table_uid, sort_order, values_json) VALUES (?, ?, ?, ?)')
      cleaned.forEach((row, index) => insert.run('row-' + randomUUID(), tableUid, index + 1, JSON.stringify(row)))
      db.prepare('UPDATE core_lookup_tables SET updated_at = ? WHERE table_uid = ?').run(now(), tableUid)
      log(tableUid, 'replace_rows', { rows: cleaned.length }, actor)
    }).immediate()
    return rows(tableUid)
  }
  // Imports the 工资报账 desktop's lookup-seeds.json ({ tables: { 名称: [行…] } }). Each table becomes a reference table
  // (created, or its rows replaced); the desktop's own bookkeeping columns are left out.
  function importDesktopSeeds(input: unknown, actor: string) {
    if (!input || typeof input !== 'object' || !('tables' in input) || !input.tables || typeof input.tables !== 'object') {
      throw new LookupError('invalid', '这不是工资报账软件的对照表文件（缺少 tables）')
    }
    const result: { name: string; rows: number; created: boolean }[] = []
    db.transaction(() => {
      for (const [name, list] of Object.entries(input.tables as Record<string, unknown>)) {
        if (!Array.isArray(list)) continue
        const columns = [...new Set(list.flatMap(row => row && typeof row === 'object' ? Object.keys(row) : []))].filter(column => !desktopMetaColumns.has(column))
        if (!columns.length) continue
        let existing = tables().find(item => item.name === name)
        const created = !existing
        if (!existing) {
          create({ name, kind: 'reference', columns, description: '从工资报账软件导入' }, actor)
          existing = tables().find(item => item.name === name)
        } else if (existing.kind === 'reference') {
          const merged = [...new Set([...existing.columns, ...columns])]
          db.prepare('UPDATE core_lookup_tables SET columns_json = ? WHERE table_uid = ?').run(JSON.stringify(merged), existing.tableUid)
          existing = { ...existing, columns: merged }
        } else throw new LookupError('conflict', '“' + name + '”已是值对照表，不能用参考表覆盖')
        replaceRows(existing!.tableUid, list, actor)
        result.push({ name, rows: rows(existing!.tableUid).length, created })
      }
    }).immediate()
    if (!result.length) throw new LookupError('invalid', '文件里没有可导入的对照表')
    return result
  }
  function remove(tableUid: string, actor: string) {
    const target = table(tableUid)
    if (hasPlatformMigration(db, 36)) {
      const linked = db.prepare<[string], { name: string }>(
        'SELECT name FROM hr_custom_fields WHERE lookup_table_uid = ? ORDER BY name',
      ).all(tableUid)
      if (linked.length) {
        throw new LookupError('conflict', '该对照表正被自定义字段“' + linked.map(r => r.name).join('、') + '”关联，请先解除关联后再删除')
      }
    }
    db.transaction(() => {
      db.prepare('DELETE FROM core_lookup_rows WHERE table_uid = ?').run(tableUid)
      db.prepare('DELETE FROM core_lookup_tables WHERE table_uid = ?').run(tableUid)
      log(tableUid, 'delete', { name: target.name, rows: target.rows }, actor)
    }).immediate()
  }
  // A value map by name, for exporting (standard → written form) and importing (written form or standard → standard).
  function valueMap(name: string) {
    const found = available() ? tables().find(item => item.name === name && item.kind === 'value_map') : undefined
    const entries = found ? rows(found.tableUid).map(row => row.values) : []
    const toWritten = new Map<string, string>()
    const toStandard = new Map<string, string>()
    for (const entry of entries) {
      if (!toWritten.has(entry.标准值)) toWritten.set(entry.标准值, entry.写法)
      toStandard.set(entry.写法, entry.标准值)
      toStandard.set(entry.标准值, entry.标准值)
    }
    return {
      known: Boolean(found),
      written: (standard: string) => toWritten.get(standard) ?? standard,
      standard: (written: string) => toStandard.get(written),
    }
  }
  return { tables, rows, create, replaceRows, importDesktopSeeds, remove, valueMap }
}
