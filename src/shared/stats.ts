// 统计分析的共享类型，自工资报账桌面版 shared/types.ts 中的 StatReport* 与 Pivot* 移植。
// 纯数据，不引用 Node 模块，网页端与服务端共用。

export type StatReportCategory = '政府样表' | '自由统计'

export type StatReportDef = {
  id: string
  name: string
  category: StatReportCategory
  description: string
  sourceTable: string
}

export type StatReportColumn = {
  key: string
  label: string
  width?: number
}

export type StatReportComputedKind = 'age' | 'tenure' | 'townshipYears' | 'postCategory' | 'postLevel' | 'seniorTitle'

export type StatReportFilterClause = {
  field: string
  op: 'eq' | 'in' | 'not_in' | 'contains' | 'is_null' | 'not_null' | 'computed'
  values?: string[]
  computedKind?: StatReportComputedKind
  computedRange?: [number | null, number | null]
}

export type StatReportRow = {
  /** 平台新增：在一张结果内唯一的行键，用于钻取。桌面版没有此字段。 */
  key: string
  label: string
  indent: number
  isTotal: boolean
  isSectionHeader: boolean
  values: Record<string, string | number | null>
  filter?: StatReportFilterClause[]
  filterDesc?: string
}

export type StatReportResult = {
  id: string
  name: string
  columns: StatReportColumn[]
  rows: StatReportRow[]
  generatedAt: string
  dataCount: number
}

/** 桌面版钻取结果的形状（网页端展示用；字段由调用方决定是否隐藏）。 */
export type StatReportDrillResult = {
  filterDesc: string
  fields: string[]
  rows: Array<Record<string, string | number | null>>
  totalRows: number
}

/** 平台服务端钻取返回：命中的输入行下标，由调用方决定展示哪些字段。 */
export type StatReportDrillMatch = {
  filterDesc: string
  indices: number[]
  totalRows: number
}

export type PivotAggregation = 'sum' | 'count' | 'count_distinct' | 'avg' | 'max' | 'min'

export type PivotFilterOp = 'eq' | 'ne' | 'contains' | 'is_null' | 'not_null' | 'between' | 'in'

export type PivotFieldRef = {
  worksheetId: string
  fieldName: string
}

export type PivotValueRef = PivotFieldRef & {
  agg: PivotAggregation
  alias?: string
}

export type PivotFilterRef = PivotFieldRef & {
  op: PivotFilterOp
  values: string[]
}

export type PivotJoinRef = {
  worksheetId: string
  joinType: 'left' | 'inner'
}

export type PivotConfig = {
  id?: number
  name: string
  primaryWorksheetId: string
  joins: PivotJoinRef[]
  rows: PivotFieldRef[]
  columns: PivotFieldRef[]
  values: PivotValueRef[]
  filters: PivotFilterRef[]
  showRowSubtotal: boolean
  showRowGrandTotal: boolean
  showColumnGrandTotal: boolean
  createdAt?: string
  updatedAt?: string
}

export type PivotResult = {
  rowDimensions: string[]
  columnDimensions: string[]
  valueAliases: string[]
  rows: Array<Record<string, string | number | null>>
  totalRows: number
}
