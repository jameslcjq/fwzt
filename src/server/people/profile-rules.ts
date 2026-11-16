import { createHash } from 'node:crypto'

// Ported from travel-web/hr-profile-rules.cjs (pure part only: record shape, field lists, enumerations, date precision).
// Rules that need other records or other tables (overlaps, evidence, academic terms, attachments) belong to the
// write API stage and are intentionally not here. Error messages are kept identical to the legacy ones.
export type RecordKind = 'basic' | 'education' | 'credential' | 'registration' | 'employment' | 'title' | 'appointment' | 'teaching' | 'experience'
export type RecordStatus = 'draft' | 'confirmed' | 'voided'
export type DatePrecision = 'day' | 'month' | 'year' | 'unknown'
export type Department = 'hr' | 'academic'

export const definitions: Record<RecordKind, { label: string; department: Department; fields: string[]; required: string[] }> = {
  basic: { label: '基本资料', department: 'hr', fields: ['姓名', '身份证号码', '证件类型', '曾用名', '财政单位编码', '性别', '出生日期', '民族', '籍贯', '政治面貌', '入党时间', '联系电话', '现住址', '参加工作时间', '进入教师行业时间', '本县入编时间', '核定工龄调整依据', '单位名称', '备注'], required: ['姓名', '身份证号码'] },
  education: { label: '学历经历', department: 'hr', fields: ['学习形式', '入学日期', '毕业日期', '学历', '学位', '毕业院校', '专业', '证书号', '取得状态', '核实状态'], required: ['学习形式', '学历', '毕业院校', '专业', '取得状态', '核实状态'] },
  credential: { label: '教师资格', department: 'hr', fields: ['学段', '学科', '证书号码', '取得日期', '证书状态', '核实状态'], required: ['学段', '学科', '证书号码', '证书状态', '核实状态'] },
  registration: { label: '资格注册', department: 'hr', fields: ['资格记录号', '注册结论', '办理日期', '依据'], required: ['资格记录号', '注册结论'] },
  employment: { label: '编制与在岗', department: 'hr', fields: ['人员性质', '是否在编', '编制单位', '实际工作单位', '人员状态', '是否在岗', '不在岗原因', '现在何处', '依据'], required: ['编制单位', '实际工作单位', '人员状态', '是否在岗'] },
  title: { label: '职称资格', department: 'hr', fields: ['职称', '学科', '获得日期', '评审单位', '依据'], required: ['职称', '学科'] },
  appointment: { label: '岗位聘任', department: 'hr', fields: ['职务类别', '岗位职务', '岗位等级', '任命单位', '批复文号', '是否兼任', '依据编号', '依据'], required: ['职务类别', '岗位职务', '是否兼任', '依据'] },
  teaching: { label: '任教安排', department: 'academic', fields: ['学期编号', '任教学校', '年级', '班级', '学科', '周课时', '安排类型', '是否班主任', '授课组', '课时归属', '核实状态'], required: ['学期编号', '任教学校', '班级', '学科', '周课时', '是否班主任', '核实状态'] },
  experience: { label: '工作履历', department: 'hr', fields: ['工作单位', '职务岗位', '经历类型', '说明', '核实状态'], required: ['工作单位', '职务岗位', '核实状态'] },
}

export const recordKinds = Object.keys(definitions) as RecordKind[]
export const degreeRanks: Record<string, number> = { 博士研究生: 7, 硕士研究生: 6, 研究生: 6, 本科: 5, 大学本科: 5, 专科: 4, 大学专科: 4, 中专: 3, 高中: 2, 初中: 1 }

const enumerations: Record<string, string[]> = {
  学习形式: ['全日制', '非全日制', '待确认'], 取得状态: ['已取得', '在读', '未取得'], 核实状态: ['已核实', '待核实'],
  是否兼任: ['是', '否'], 是否在编: ['是', '否', '待确认'], 是否在岗: ['是', '否', '待确认'], 是否班主任: ['是', '否'],
  课时归属: ['计入', '不计入'], 证书状态: ['有效', '撤销', '待确认'],
}
const dateFields = ['出生日期', '入党时间', '参加工作时间', '进入教师行业时间', '本县入编时间', '入学日期', '毕业日期', '取得日期', '获得日期', '办理日期']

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

export function validateRecord(input: unknown): ProfileRecordData {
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
    if (!definition.fields.includes(key)) throw new Error('该类资料不允许字段：' + key)
    const value = (values as Record<string, unknown>)[key]
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') throw new Error('字段值无效')
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('数值无效')
    if (String(value ?? '').length > 4000) throw new Error('字段过长')
    result[key] = typeof value === 'string' ? value.trim() : value
  }
  for (const key of ['身份证号码', '证书号码', '证书号']) {
    if (result[key] != null && typeof result[key] !== 'string') throw new Error(key + '必须为文本')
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
