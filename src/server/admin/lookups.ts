import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

// 对照表 (2026-11-18, Q7): value maps (标准值 ↔ 写法) used when a form is exported or imported, and reference tables
// copied from the 工资报账 desktop (岗位工资对照, 薪级工资对照, 乡镇工作年限对照, 学校对照表 …). All editable by the platform or
// bureau administrator; every change goes to core_lookup_events. The HR file itself keeps only standard values.
export class LookupError extends Error {
  constructor(readonly code: 'invalid' | 'conflict' | 'not_found', message: string) { super(message) }
}
export interface LookupTable { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string[]; description: string | null; rows: number; versionCount?: number }
export interface LookupRow { rowUid: string; values: Record<string, string> }
export interface LookupVersion {
  versionUid: string
  tableUid: string
  effectiveFrom: string
  effectiveTo: string | null
  policyDoc: string
  rows: Record<string, string>[]
  updatedByName: string
  createdAt: number
  updatedAt: number
}

const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/
const isoMonthPattern = /^\d{4}-(0[1-9]|1[0-2])$/
function isValidCalendarDate(text: string): boolean {
  if (!isoDatePattern.test(text)) return false
  const parsed = new Date(text + 'T00:00:00Z')
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text
}

const desktopMetaColumns = new Set(['md_created_at', 'md_updated_at', 'id', 'rowid'])

export function createLookups(db: PlatformDatabase, now: () => number) {
  const available = () => hasPlatformMigration(db, 28)
  const hasVersions = () => hasPlatformMigration(db, 44)
  const log = (tableUid: string, action: string, detail: object, actor: string) => db.prepare(
    'INSERT INTO core_lookup_events (table_uid, action, detail_json, actor_name, occurred_at) VALUES (?, ?, ?, ?, ?)').run(tableUid, action, JSON.stringify(detail), actor, now())
  const cell = (value: unknown) => value === null || value === undefined ? '' : String(value).trim()

  function tables(): LookupTable[] {
    if (!available()) return []
    const versionSub = hasVersions()
      ? ', (SELECT count(*) FROM core_lookup_versions v WHERE v.table_uid = t.table_uid) AS versionCount'
      : ''
    return db.prepare<[], { tableUid: string; name: string; kind: 'value_map' | 'reference'; columns: string; description: string | null; rows: number; versionCount?: number }>(`
      SELECT t.table_uid AS tableUid, t.name, t.kind, t.columns_json AS columns, t.description,
        (SELECT count(*) FROM core_lookup_rows r WHERE r.table_uid = t.table_uid) AS rows${versionSub}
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
  function listVersions(tableUid: string): LookupVersion[] {
    table(tableUid)
    if (!hasVersions()) return []
    return db.prepare<[string], {
      versionUid: string; tableUid: string; effectiveFrom: string; effectiveTo: string | null
      policyDoc: string; rowsJson: string; updatedByName: string; createdAt: number; updatedAt: number
    }>(`
      SELECT version_uid AS versionUid, table_uid AS tableUid, effective_from AS effectiveFrom,
             effective_to AS effectiveTo, policy_doc AS policyDoc, rows_json AS rowsJson,
             updated_by_name AS updatedByName, created_at AS createdAt, updated_at AS updatedAt
      FROM core_lookup_versions
      WHERE table_uid = ?
      ORDER BY effective_from DESC
    `).all(tableUid).map(r => ({
      versionUid: r.versionUid,
      tableUid: r.tableUid,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo,
      policyDoc: r.policyDoc,
      rows: JSON.parse(r.rowsJson) as Record<string, string>[],
      updatedByName: r.updatedByName,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }))
  }

  const cstTodayIso = () => new Date(now() + 8 * 3_600_000).toISOString().slice(0, 10)

  function syncCurrentRowsFromLatestVersion(tableUid: string) {
    const today = cstTodayIso()
    const latest = db.prepare<[string, string, string], { rows_json: string }>(
      `SELECT rows_json FROM core_lookup_versions
       WHERE table_uid = ? AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
       ORDER BY effective_from DESC LIMIT 1`,
    ).get(tableUid, today, today)
      ?? db.prepare<[string], { rows_json: string }>(
        'SELECT rows_json FROM core_lookup_versions WHERE table_uid = ? ORDER BY effective_from DESC LIMIT 1',
      ).get(tableUid)
    if (!latest) return
    const latestRows = JSON.parse(latest.rows_json) as Record<string, string>[]
    db.prepare('DELETE FROM core_lookup_rows WHERE table_uid = ?').run(tableUid)
    const insert = db.prepare('INSERT INTO core_lookup_rows (row_uid, table_uid, sort_order, values_json) VALUES (?, ?, ?, ?)')
    latestRows.forEach((row, index) => insert.run('row-' + randomUUID(), tableUid, index + 1, JSON.stringify(row)))
    db.prepare('UPDATE core_lookup_tables SET updated_at = ? WHERE table_uid = ?').run(now(), tableUid)
  }

  function saveVersion(
    tableUid: string,
    input: { effectiveFrom: unknown; effectiveTo?: unknown; policyDoc?: unknown; rows: unknown },
    actor: string,
  ): LookupVersion {
    if (!hasVersions()) throw new LookupError('invalid', '当前数据库尚未升级到政策标准版本（迁移 044）')
    const target = table(tableUid)
    if (target.kind !== 'reference') throw new LookupError('invalid', '仅参考标准表支持按生效日期分版本管理')
    const effectiveFrom = cell(input.effectiveFrom)
    if (!isValidCalendarDate(effectiveFrom)) throw new LookupError('invalid', '生效起始日期须为有效的 YYYY-MM-DD 格式')
    const rawTo = cell(input.effectiveTo)
    const effectiveTo = rawTo ? rawTo : null
    if (effectiveTo !== null) {
      if (!isValidCalendarDate(effectiveTo)) throw new LookupError('invalid', '生效截止日期须为有效的 YYYY-MM-DD 格式，或留空')
      if (effectiveTo < effectiveFrom) throw new LookupError('invalid', '生效截止日期不能早于生效起始日期')
    }
    const policyDoc = cell(input.policyDoc).slice(0, 120)
    if (!Array.isArray(input.rows) || input.rows.length > 5000) throw new LookupError('invalid', '行数据格式不正确')
    const cleaned = input.rows.map(row => {
      if (!row || typeof row !== 'object') throw new LookupError('invalid', '行数据格式不正确')
      return Object.fromEntries(target.columns.map(column => [column, cell((row as Record<string, unknown>)[column])]))
    }).filter(row => Object.values(row).some(Boolean))
    if (!cleaned.length) throw new LookupError('invalid', '版本内容至少需要一行有效数据')

    const ts = now()
    let savedUid = ''
    db.transaction(() => {
      const existing = db.prepare<[string, string], { version_uid: string }>(
        'SELECT version_uid FROM core_lookup_versions WHERE table_uid = ? AND effective_from = ?',
      ).get(tableUid, effectiveFrom)
      if (existing) {
        savedUid = existing.version_uid
        db.prepare(`
          UPDATE core_lookup_versions
          SET effective_to = ?, policy_doc = ?, rows_json = ?, updated_by_name = ?, updated_at = ?
          WHERE version_uid = ?
        `).run(effectiveTo, policyDoc, JSON.stringify(cleaned), actor, ts, savedUid)
      } else {
        savedUid = 'lver-' + randomUUID()
        db.prepare(`
          INSERT INTO core_lookup_versions (version_uid, table_uid, effective_from, effective_to, policy_doc, rows_json, updated_by_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(savedUid, tableUid, effectiveFrom, effectiveTo, policyDoc, JSON.stringify(cleaned), actor, ts, ts)
      }
      syncCurrentRowsFromLatestVersion(tableUid)
      log(tableUid, existing ? 'update_version' : 'create_version', {
        versionUid: savedUid, effectiveFrom, effectiveTo, policyDoc, rows: cleaned.length,
      }, actor)
    }).immediate()

    return listVersions(tableUid).find(v => v.versionUid === savedUid)!
  }

  function deleteVersion(tableUid: string, versionUid: string, actor: string) {
    if (!hasVersions()) throw new LookupError('not_found', '对照表版本不存在')
    table(tableUid)
    const existing = db.prepare<[string, string], { version_uid: string; effective_from: string; policy_doc: string }>(
      'SELECT version_uid, effective_from, policy_doc FROM core_lookup_versions WHERE table_uid = ? AND version_uid = ?',
    ).get(tableUid, versionUid)
    if (!existing) throw new LookupError('not_found', '对照表版本不存在')
    db.transaction(() => {
      db.prepare('DELETE FROM core_lookup_versions WHERE version_uid = ?').run(versionUid)
      syncCurrentRowsFromLatestVersion(tableUid)
      log(tableUid, 'delete_version', {
        versionUid, effectiveFrom: existing.effective_from, policyDoc: existing.policy_doc,
      }, actor)
    }).immediate()
  }

  // Resolves the version effective on asOf (YYYY-MM-DD or YYYY-MM). Falls back to current core_lookup_rows
  // when no explicit versions have been configured for this table.
  function resolveVersion(tableUid: string, asOf?: string): {
    version: Omit<LookupVersion, 'rows'> | null
    rows: LookupRow[]
    fallback: boolean
  } {
    table(tableUid)
    if (!hasVersions()) return { version: null, rows: rows(tableUid), fallback: true }
    const versions = listVersions(tableUid)
    if (!versions.length) return { version: null, rows: rows(tableUid), fallback: true }

    const clean = (asOf ?? '').trim()
    let matched: LookupVersion | undefined
    if (!clean) {
      const today = cstTodayIso()
      matched = versions.find(v => v.effectiveFrom <= today && (v.effectiveTo === null || v.effectiveTo >= today)) ?? versions[0]
    } else if (isoDatePattern.test(clean)) {
      matched = versions.find(v => v.effectiveFrom <= clean && (v.effectiveTo === null || v.effectiveTo >= clean))
    } else if (isoMonthPattern.test(clean)) {
      const monthStart = `${clean}-01`
      const monthEnd = `${clean}-31`
      matched = versions.find(v => v.effectiveFrom <= monthEnd && (v.effectiveTo === null || v.effectiveTo >= monthStart))
    } else {
      throw new LookupError('invalid', '查询日期格式须为 YYYY-MM-DD 或 YYYY-MM')
    }

    if (!matched) {
      return { version: null, rows: [], fallback: false }
    }
    const { rows: versionRows, ...meta } = matched
    return {
      version: meta,
      rows: versionRows.map((values, idx) => ({ rowUid: `${matched.versionUid}-${idx + 1}`, values })),
      fallback: false,
    }
  }

  function rowsAsOf(tableUid: string, asOf?: string): LookupRow[] {
    const resolved = resolveVersion(tableUid, asOf)
    if (resolved.rows.length > 0 || resolved.fallback) return resolved.rows
    // For payroll amount lookup compatibility when querying dates earlier than the first versioned record,
    // fall back to the earliest stored version or default rows.
    const versions = listVersions(tableUid)
    const earliest = versions.at(-1)
    if (earliest) {
      return earliest.rows.map((values, idx) => ({ rowUid: `${earliest.versionUid}-${idx + 1}`, values }))
    }
    return rows(tableUid)
  }

  return { tables, rows, create, replaceRows, importDesktopSeeds, remove, valueMap, listVersions, saveVersion, deleteVersion, resolveVersion, rowsAsOf }
}
