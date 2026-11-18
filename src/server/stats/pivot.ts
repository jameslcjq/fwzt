// 自定义透视，自工资报账桌面版 services/pivot.ts 的 runPivot 移植。
// 桌面版拼 SQL（按身份证关联、WHERE、GROUP BY、ORDER BY、LIMIT 5000）在 SQLite 上执行；
// 这里对内存行按同样的语义计算。保存、读取透视配置（pivot_configs 表）不在本次移植范围。
import type { PivotAggregation, PivotConfig, PivotFilterOp, PivotResult } from '../../shared/stats.js'

type Cell = string | number | null

export type PivotTable = {
  /** 表名，用于同名字段的别名「字段（表名）」。 */
  name: string
  /** 表内字段名，用于「字段不存在」校验。 */
  fields: string[]
  rows: Array<Record<string, unknown>>
  /** 关联用的身份证字段；桌面版按控件类型 7 识别，缺省时按候选名查找。 */
  idCardField?: string
}

const idCardFieldCandidates = ['证件号码*', '证件号码', '身份证号', '身份证号码']
const PIVOT_ROW_LIMIT = 5000

export function detectIdCardField(table: PivotTable): string | undefined {
  if (table.idCardField && table.fields.includes(table.idCardField)) return table.idCardField
  return idCardFieldCandidates.find(candidate => table.fields.includes(candidate))
}

function cell(value: unknown): Cell {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return String(value)
}

/** SQLite CAST(x AS REAL)：文本取最长的数字前缀，取不到为 0。 */
function castReal(value: Cell): number | null {
  if (value === null) return null
  if (typeof value === 'number') return value
  const match = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(value)
  return match ? Number(match[1]) : 0
}

function sqlEquals(left: Cell, right: Cell): boolean {
  if (left === null || right === null) return false
  if (typeof left === 'number' && typeof right === 'number') return left === right
  return typeof left === typeof right && left === right
}

/** SQLite 默认排序：NULL < 数值 < 文本（按 UTF-8 字节）。 */
function sqlCompare(left: Cell, right: Cell): number {
  const rank = (value: Cell) => (value === null ? 0 : typeof value === 'number' ? 1 : 2)
  const diff = rank(left) - rank(right)
  if (diff !== 0) return diff
  if (left === null || right === null) return 0
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return Buffer.compare(Buffer.from(String(left), 'utf8'), Buffer.from(String(right), 'utf8'))
}

function cellKey(value: Cell): string {
  return value === null ? 'n' : typeof value === 'number' ? `d${value}` : `s${value}`
}

type Joined = Array<Record<string, unknown> | null>

export function runPivot(config: PivotConfig, tables: Record<string, PivotTable>): PivotResult {
  const primary = tables[config.primaryWorksheetId]
  if (!primary) throw new Error('未找到主表')

  const positionByWorksheetId = new Map<string, number>([[config.primaryWorksheetId, 0]])
  config.joins.forEach((join, index) => positionByWorksheetId.set(join.worksheetId, index + 1))

  const resolveColumn = (worksheetId: string, fieldName: string): ((row: Joined) => Cell) => {
    const position = positionByWorksheetId.get(worksheetId)
    if (position === undefined) throw new Error(`字段所在表未参与查询：${fieldName}`)
    const table = tables[worksheetId]
    if (!table || !table.fields.includes(fieldName)) throw new Error(`字段不存在：${fieldName}`)
    return row => {
      const source = row[position]
      return source ? cell(source[fieldName]) : null
    }
  }

  const usedAliases = new Set<string>()
  const uniqueAlias = (worksheetId: string, fieldName: string): string => {
    if (!usedAliases.has(fieldName)) {
      usedAliases.add(fieldName)
      return fieldName
    }
    const worksheetName = tables[worksheetId]?.name || worksheetId
    let alias = `${fieldName}（${worksheetName}）`
    let suffix = 2
    while (usedAliases.has(alias)) alias = `${fieldName}（${worksheetName}${suffix++}）`
    usedAliases.add(alias)
    return alias
  }

  const rowDims = config.rows.map(ref => ({ get: resolveColumn(ref.worksheetId, ref.fieldName), alias: uniqueAlias(ref.worksheetId, ref.fieldName) }))
  const colDims = config.columns.map(ref => ({ get: resolveColumn(ref.worksheetId, ref.fieldName), alias: uniqueAlias(ref.worksheetId, ref.fieldName) }))
  const valueDefs = config.values.map((value, index) => ({
    get: resolveColumn(value.worksheetId, value.fieldName),
    agg: value.agg,
    alias: value.alias?.trim() || `${value.agg}_${value.fieldName}_${index}`,
  }))
  const dims = [...rowDims, ...colDims]
  if (dims.length === 0 && valueDefs.length === 0) throw new Error('透视至少需要一个行、列或值字段')

  // FROM 主表 + 依次关联（ON 主表身份证 = 关联表身份证）。
  let joined: Joined[] = primary.rows.map(item => [item])
  config.joins.forEach((join, index) => {
    const table = tables[join.worksheetId]
    if (!table) throw new Error('关联表未找到')
    const primaryIdField = detectIdCardField(primary)
    const joinedIdField = detectIdCardField(table)
    if (!primaryIdField || !joinedIdField) throw new Error(`「${table.name}」缺少身份证字段，无法关联`)
    const position = index + 1
    const next: Joined[] = []
    for (const current of joined) {
      const left = cell(current[0]?.[primaryIdField])
      const matches = table.rows.filter(candidate => sqlEquals(left, cell(candidate[joinedIdField])))
      if (matches.length === 0) {
        if (join.joinType !== 'inner') next.push(withPosition(current, position, null))
        continue
      }
      for (const match of matches) next.push(withPosition(current, position, match))
    }
    joined = next
  })

  const filters = config.filters.map(filter => ({ get: resolveColumn(filter.worksheetId, filter.fieldName), op: filter.op, values: filter.values }))
  const kept = joined.filter(item => filters.every(filter => matchesFilter(filter.get(item), filter.op, filter.values)))

  const groups = new Map<string, { dims: Cell[]; members: Joined[] }>()
  if (dims.length === 0) {
    groups.set('', { dims: [], members: kept })
  } else {
    for (const item of kept) {
      const values = dims.map(dim => dim.get(item))
      const key = values.map(cellKey).join('\u0000')
      const group = groups.get(key)
      if (group) group.members.push(item)
      else groups.set(key, { dims: values, members: [item] })
    }
  }

  const ordered = [...groups.values()].sort((left, right) => {
    for (let index = 0; index < left.dims.length; index += 1) {
      const diff = sqlCompare(left.dims[index], right.dims[index])
      if (diff !== 0) return diff
    }
    return 0
  })

  const rows = ordered.slice(0, PIVOT_ROW_LIMIT).map(group => {
    const output: Record<string, Cell> = {}
    dims.forEach((dim, index) => { output[dim.alias] = group.dims[index] })
    for (const value of valueDefs) output[value.alias] = aggregate(group.members.map(value.get), value.agg)
    return output
  })

  return {
    rowDimensions: rowDims.map(item => item.alias),
    columnDimensions: colDims.map(item => item.alias),
    valueAliases: valueDefs.map(item => item.alias),
    rows,
    totalRows: rows.length,
  }
}

function withPosition(current: Joined, position: number, value: Record<string, unknown> | null): Joined {
  const next = current.slice()
  next[position] = value
  return next
}

function aggregate(values: Cell[], agg: PivotAggregation): Cell {
  const present = values.filter((value): value is string | number => value !== null)
  const numeric = present.map(value => castReal(value) as number)
  switch (agg) {
    case 'sum':
      return numeric.reduce((total, value) => total + value, 0)
    case 'count_distinct':
      return new Set(present.map(cellKey)).size
    case 'avg':
      return numeric.length ? numeric.reduce((total, value) => total + value, 0) / numeric.length : null
    case 'max':
      return numeric.length ? numeric.reduce((best, value) => (value > best ? value : best)) : null
    case 'min':
      return numeric.length ? numeric.reduce((best, value) => (value < best ? value : best)) : null
    case 'count':
    default:
      return present.length
  }
}

function matchesFilter(value: Cell, op: PivotFilterOp, values: string[]): boolean {
  switch (op) {
    case 'eq':
      return values.length === 0 ? true : sqlEqualsParam(value, values[0])
    case 'ne':
      return values.length === 0 ? true : value !== null && !sqlEqualsParam(value, values[0])
    case 'contains':
      // SQLite LIKE 对 ASCII 不分大小写；参数中的 % 和 _ 在桌面版是通配符，这里按字面处理。
      return values.length === 0 ? true : value !== null && String(value).toLowerCase().includes(values[0].toLowerCase())
    case 'is_null':
      return value === null || value === ''
    case 'not_null':
      return value !== null && value !== ''
    case 'between': {
      if (values.length < 2) return true
      const number = castReal(value)
      if (number === null) return false
      return number >= (castReal(values[0]) as number) && number <= (castReal(values[1]) as number)
    }
    case 'in':
      return values.length === 0 ? true : values.some(item => sqlEqualsParam(value, item))
    default:
      return true
  }
}

/** 字段与文本参数比较：数值字段按数值比较（对应 SQLite 数值亲和列），文本按原样比较。 */
function sqlEqualsParam(value: Cell, param: string): boolean {
  if (value === null) return false
  if (typeof value === 'number') {
    const trimmed = param.trim()
    return trimmed !== '' && Number(trimmed) === value
  }
  return value === param
}
