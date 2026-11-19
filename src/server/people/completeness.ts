import ExcelJS from 'exceljs'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { dateFields, definitions, degreeRanks, enumerations, ethnicGroups, type RecordKind } from '../../shared/profile-fields.js'
import { currentActiveTerm } from './academic-terms.js'
import { createCustomFields, type CustomField } from './custom-fields.js'
import { decryptIdentityNumber } from './identity-cipher.js'
import type { PersonKeys } from './person-import.js'
import { createProfileRecords, type Actor, type ProfileRecord } from './profile-records.js'
import { readDate } from './registers.js'

export type CompletenessPreset = 'school' | 'default' | 'basicInfo' | 'staffInfo' | 'assessment' | 'custom'
export type CompletenessScope = 'active' | 'onDuty' | 'offDuty' | 'all'

export interface CompletenessFieldDef {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  presets: readonly ('default' | 'basicInfo' | 'staffInfo' | 'assessment')[]
  conditionHint?: string
  selfEditable: boolean
  batchEditable: boolean
  inputType: 'text' | 'date' | 'select' | 'number'
  options: readonly string[] | null
  custom?: boolean
}

export interface SchoolCompletenessConfig {
  fieldKeys: string[]
  excludeRetired: boolean
  updatedByName: string
  updatedAt: string
}

export interface PersonMissingItem {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  reason?: string
  selfEditable: boolean
  pendingApproval?: boolean
}

export interface FieldMissingSummary {
  key: string
  label: string
  group: string
  kind: RecordKind
  field: string
  conditionHint?: string
  applicableCount: number
  missingCount: number
  missingRate: number
  schoolCount?: number
  batchEditable: boolean
  inputType: 'text' | 'date' | 'select' | 'number'
  options: readonly string[] | null
}

export interface PersonCompletenessRow {
  personUid: string
  name: string
  schoolUid: string
  schoolName: string
  districtUid: string | null
  districtName: string | null
  status: string | null
  onDuty: string | null
  postType: string | null
  applicableCount: number
  missingCount: number
  missingFields: PersonMissingItem[]
  hasPendingSelfRequest: boolean
}

export interface CompletenessSummary {
  totalPeople: number
  completePeople: number
  incompletePeople: number
  completenessRate: number
  totalMissingCells: number
}

export interface SchoolCompletenessReport {
  preset: CompletenessPreset
  scope: CompletenessScope
  activeFieldKeys: string[]
  activeTermMissing: boolean
  schoolConfig: SchoolCompletenessConfig | null
  catalog: CompletenessFieldDef[]
  summary: CompletenessSummary
  byField: FieldMissingSummary[]
  people: PersonCompletenessRow[]
}

export interface SchoolRollupRow {
  schoolUid: string
  schoolName: string
  districtUid: string | null
  districtName: string | null
  checked: number
  complete: number
  incomplete: number
  rate: number
  totalMissingCells: number
  topMissingFields: { key: string; label: string; count: number }[]
}

export interface RegionCompletenessReport {
  preset: Exclude<CompletenessPreset, 'school'>
  scope: CompletenessScope
  activeFieldKeys: string[]
  catalog: CompletenessFieldDef[]
  summary: CompletenessSummary & { schoolCount: number; completeSchoolCount: number }
  bySchool: SchoolRollupRow[]
  byField: FieldMissingSummary[]
  people: PersonCompletenessRow[]
}

export interface SchoolOverviewCompleteness {
  checked: number
  complete: number
  incomplete: number
  rate: number
}

const politicalOptions = [
  '中共党员', '中共预备党员', '共青团员', '群众', '民革党员', '民盟盟员', '民建会员',
  '民进会员', '农工党党员', '致公党党员', '九三学社社员', '台盟盟员', '无党派人士',
] as const

const fieldOptions: Record<string, readonly string[]> = {
  ...enumerations,
  学历: Object.keys(degreeRanks),
}

const text = (value: unknown) => (value === null || value === undefined ? '' : String(value).trim())
const rank = (value: unknown) => degreeRanks[text(value)] ?? 0
const live = (records: readonly ProfileRecord[], kind: RecordKind) =>
  records.filter(record => record.kind === kind && record.status !== 'voided')
const latest = (list: readonly ProfileRecord[]) =>
  [...list].sort((a, b) =>
    (a.status === 'confirmed' ? 0 : 1) - (b.status === 'confirmed' ? 0 : 1)
    || (a.validTo ? 1 : 0) - (b.validTo ? 1 : 0)
    || String(b.validFrom ?? b.values.获得日期 ?? '').localeCompare(String(a.validFrom ?? a.values.获得日期 ?? ''))
    || b.revision - a.revision,
  )[0]
const current = (records: readonly ProfileRecord[], kind: RecordKind) => latest(live(records, kind))

interface InternalFieldRule extends CompletenessFieldDef {
  evaluate: (ctx: EvalContext) => { applicable: boolean; missing: boolean; reason?: string }
}

interface EvalContext {
  records: readonly ProfileRecord[]
  basic: Record<string, unknown>
  employment: ProfileRecord | undefined
  appointment: ProfileRecord | undefined
  educations: readonly ProfileRecord[]
  titles: readonly ProfileRecord[]
  credentials: readonly ProfileRecord[]
  registrations: readonly ProfileRecord[]
  teachings: readonly ProfileRecord[]
  experiences: readonly ProfileRecord[]
  activeTermUid: string | null
  checkedKeys: ReadonlySet<string>
}

const isPartyMember = (basic: Record<string, unknown>) => /中共.*党员|^党员$/.test(text(basic.政治面貌))
const isOffDuty = (employment: ProfileRecord | undefined) => text(employment?.values.是否在岗) === '否'
const isRetired = (employment: ProfileRecord | undefined) => text(employment?.values.人员状态) === '退休'
const isTeachingPost = (employment: ProfileRecord | undefined) => {
  const postType = text(employment?.values.岗位类别)
  return postType !== '行政岗' && postType !== '工勤岗'
}
const isNonTeacherPost = (appointment: ProfileRecord | undefined) => {
  const post = text(appointment?.values.岗位职务)
  return Boolean(post && post !== '教师')
}

function makePlainBasic(
  field: string,
  presets: readonly ('default' | 'basicInfo' | 'staffInfo' | 'assessment')[],
  opts: {
    label?: string
    conditionHint?: string
    applicable?: (ctx: EvalContext) => boolean
    inputType?: 'text' | 'date' | 'select' | 'number'
    options?: readonly string[] | null
    selfEditable?: boolean
  } = {},
): InternalFieldRule {
  const inputType = opts.inputType ?? (dateFields.includes(field) ? 'date' : opts.options ? 'select' : 'text')
  return {
    key: `basic.${field}`,
    label: opts.label ?? field,
    group: '基本资料',
    kind: 'basic',
    field,
    presets,
    conditionHint: opts.conditionHint,
    selfEditable: opts.selfEditable ?? true,
    batchEditable: true,
    inputType,
    options: opts.options ?? fieldOptions[field] ?? null,
    evaluate: ctx => {
      if (opts.applicable && !opts.applicable(ctx)) return { applicable: false, missing: false }
      return { applicable: true, missing: !text(ctx.basic[field]) }
    },
  }
}

function makePlainEmployment(
  field: string,
  presets: readonly ('default' | 'basicInfo' | 'staffInfo' | 'assessment')[],
  opts: {
    label?: string
    conditionHint?: string
    applicable?: (ctx: EvalContext) => boolean
    inputType?: 'text' | 'date' | 'select' | 'number'
    options?: readonly string[] | null
  } = {},
): InternalFieldRule {
  const resolvedOptions = opts.options ?? enumerations[field] ?? null
  const inputType = opts.inputType ?? (resolvedOptions ? 'select' : 'text')
  return {
    key: `employment.${field}`,
    label: opts.label ?? field,
    group: '编制与在岗',
    kind: 'employment',
    field,
    presets,
    conditionHint: opts.conditionHint,
    selfEditable: false,
    batchEditable: true,
    inputType,
    options: resolvedOptions,
    evaluate: ctx => {
      if (opts.applicable && !opts.applicable(ctx)) return { applicable: false, missing: false }
      return { applicable: true, missing: !text(ctx.employment?.values[field]) }
    },
  }
}

function makePlainAppointment(
  field: string,
  presets: readonly ('default' | 'basicInfo' | 'staffInfo' | 'assessment')[],
  opts: {
    label?: string
    conditionHint?: string
    applicable?: (ctx: EvalContext) => boolean
    inputType?: 'text' | 'date' | 'select' | 'number'
    options?: readonly string[] | null
  } = {},
): InternalFieldRule {
  const resolvedOptions = opts.options ?? enumerations[field] ?? null
  const inputType = opts.inputType ?? (dateFields.includes(field) ? 'date' : resolvedOptions ? 'select' : 'text')
  return {
    key: `appointment.${field}`,
    label: opts.label ?? field,
    group: '岗位聘任',
    kind: 'appointment',
    field,
    presets,
    conditionHint: opts.conditionHint,
    selfEditable: false,
    batchEditable: true,
    inputType,
    options: resolvedOptions,
    evaluate: ctx => {
      if (opts.applicable && !opts.applicable(ctx)) return { applicable: false, missing: false }
      return { applicable: true, missing: !text(ctx.appointment?.values[field]) }
    },
  }
}

const builtInRules: readonly InternalFieldRule[] = [
  // 基本资料
  makePlainBasic('性别', ['default', 'basicInfo', 'assessment'], { inputType: 'select', options: ['男', '女'] }),
  makePlainBasic('出生日期', ['default', 'assessment'], { inputType: 'date' }),
  makePlainBasic('民族', ['default', 'basicInfo', 'assessment'], { inputType: 'select', options: ethnicGroups }),
  makePlainBasic('籍贯', ['default', 'basicInfo', 'staffInfo']),
  makePlainBasic('政治面貌', ['default', 'basicInfo', 'staffInfo'], { inputType: 'select', options: politicalOptions }),
  makePlainBasic('入党时间', ['default', 'basicInfo', 'assessment'], {
    conditionHint: '仅中共党员检查',
    applicable: ctx => isPartyMember(ctx.basic),
    inputType: 'date',
  }),
  makePlainBasic('联系电话', ['default', 'basicInfo', 'assessment']),
  makePlainBasic('现住址', ['default', 'basicInfo']),
  makePlainBasic('参加工作时间', ['default', 'staffInfo', 'assessment'], { inputType: 'date' }),
  makePlainBasic('本县入编时间', ['default', 'basicInfo'], { inputType: 'date' }),
  makePlainBasic('进本单位时间', ['staffInfo'], { inputType: 'date' }),
  makePlainBasic('普通话等级', ['default', 'assessment'], { inputType: 'select', options: enumerations.普通话等级 }),
  makePlainBasic('进入教师行业时间', [], { inputType: 'date' }),
  makePlainBasic('工作年限', []),

  // 编制与在岗
  makePlainEmployment('人员状态', ['default']),
  makePlainEmployment('人员性质', ['default', 'basicInfo']),
  makePlainEmployment('编制类别', ['default', 'staffInfo']),
  makePlainEmployment('是否在编', ['default'], { options: enumerations.是否在编 }),
  makePlainEmployment('编制单位', ['default', 'assessment']),
  makePlainEmployment('实际工作单位', ['default']),
  makePlainEmployment('是否在岗', ['default', 'basicInfo'], { options: enumerations.是否在岗 }),
  makePlainEmployment('岗位类别', ['default', 'basicInfo'], { options: enumerations.岗位类别 }),
  makePlainEmployment('聘期内合同起止时间', ['staffInfo']),
  makePlainEmployment('不在岗原因', ['default', 'basicInfo'], {
    conditionHint: '仅不在岗人员检查',
    applicable: ctx => isOffDuty(ctx.employment),
  }),
  {
    key: 'employment.不在岗起始时间',
    label: '不在岗起始时间',
    group: '编制与在岗',
    kind: 'employment',
    field: '不在岗起始时间',
    presets: ['basicInfo'],
    conditionHint: '仅不在岗人员检查',
    selfEditable: false,
    batchEditable: false,
    inputType: 'date',
    options: null,
    evaluate: ctx => {
      if (!isOffDuty(ctx.employment)) return { applicable: false, missing: false }
      return { applicable: true, missing: !text(ctx.employment?.validFrom) }
    },
  },
  makePlainEmployment('现在何处', ['default', 'basicInfo'], {
    conditionHint: '仅不在岗人员检查',
    applicable: ctx => isOffDuty(ctx.employment),
  }),

  // 学历经历
  {
    key: 'education.全日制学历',
    label: '全日制学历',
    group: '学历经历',
    kind: 'education',
    field: '学历',
    presets: ['default', 'basicInfo', 'staffInfo'],
    selfEditable: true,
    batchEditable: false,
    inputType: 'select',
    options: fieldOptions.学历,
    evaluate: ctx => {
      const ft = ctx.educations.filter(r => text(r.values.学习形式) === '全日制')
      return { applicable: true, missing: ft.length === 0 || !ft.some(r => text(r.values.学历)) }
    },
  },
  {
    key: 'education.全日制院校与专业',
    label: '全日制毕业院校/专业',
    group: '学历经历',
    kind: 'education',
    field: '专业',
    presets: ['basicInfo', 'staffInfo'],
    conditionHint: '已有全日制学历时检查毕业日期、院校、专业',
    selfEditable: true,
    batchEditable: false,
    inputType: 'text',
    options: null,
    evaluate: ctx => {
      const ft = ctx.educations
        .filter(r => text(r.values.学习形式) === '全日制')
        .sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
      if (!ft) return { applicable: !ctx.checkedKeys.has('education.全日制学历'), missing: !ctx.checkedKeys.has('education.全日制学历') }
      const lacked: string[] = []
      if (!text(ft.values.毕业日期)) lacked.push('毕业日期')
      if (!text(ft.values.毕业院校)) lacked.push('毕业院校')
      if (!text(ft.values.专业)) lacked.push('专业')
      return { applicable: true, missing: lacked.length > 0, reason: lacked.length ? `缺${lacked.join('、')}` : undefined }
    },
  },
  {
    key: 'education.最高学历',
    label: '最高学历',
    group: '学历经历',
    kind: 'education',
    field: '学历',
    presets: ['default', 'basicInfo', 'staffInfo', 'assessment'],
    selfEditable: true,
    batchEditable: false,
    inputType: 'select',
    options: fieldOptions.学历,
    evaluate: ctx => {
      const best = [...ctx.educations].sort((a, b) => rank(b.values.学历) - rank(a.values.学历))[0]
      return { applicable: true, missing: !best || !text(best.values.学历) }
    },
  },

  // 职称资格
  {
    key: 'title.职称',
    label: '职称',
    group: '职称资格',
    kind: 'title',
    field: '职称',
    presets: ['default', 'basicInfo', 'staffInfo', 'assessment'],
    selfEditable: true,
    batchEditable: true,
    inputType: 'text',
    options: null,
    evaluate: ctx => {
      const latestTitle = latest(ctx.titles)
      return { applicable: true, missing: !latestTitle || !text(latestTitle.values.职称) }
    },
  },
  {
    key: 'title.获得日期',
    label: '职称获得日期',
    group: '职称资格',
    kind: 'title',
    field: '获得日期',
    presets: ['basicInfo', 'assessment'],
    conditionHint: '已有职称时检查',
    selfEditable: true,
    batchEditable: true,
    inputType: 'date',
    options: null,
    evaluate: ctx => {
      const latestTitle = latest(ctx.titles)
      if (!latestTitle) return { applicable: false, missing: false }
      return { applicable: true, missing: !text(latestTitle.values.获得日期) }
    },
  },

  // 教师资格与注册
  {
    key: 'credential.教师资格证',
    label: '教师资格证',
    group: '教师资格与注册',
    kind: 'credential',
    field: '证书号码',
    presets: ['default', 'basicInfo', 'assessment'],
    conditionHint: '非行政/工勤岗检查',
    selfEditable: true,
    batchEditable: false,
    inputType: 'text',
    options: null,
    evaluate: ctx => {
      if (!isTeachingPost(ctx.employment)) return { applicable: false, missing: false }
      const validCreds = ctx.credentials.filter(r => text(r.values.证书状态) !== '撤销')
      if (!validCreds.length) return { applicable: true, missing: true }
      const hasComplete = validCreds.some(r => text(r.values.学段) && text(r.values.证书号码))
      return { applicable: true, missing: !hasComplete, reason: hasComplete ? undefined : '缺学段或证书号码' }
    },
  },
  {
    key: 'credential.定期注册',
    label: '教资定期注册',
    group: '教师资格与注册',
    kind: 'registration',
    field: '注册结论',
    presets: ['basicInfo'],
    conditionHint: '已有教资证时检查',
    selfEditable: true,
    batchEditable: false,
    inputType: 'text',
    options: null,
    evaluate: ctx => {
      const validCreds = ctx.credentials.filter(r => text(r.values.证书状态) !== '撤销')
      if (!validCreds.length) return { applicable: false, missing: false }
      return { applicable: true, missing: ctx.registrations.length === 0 }
    },
  },

  // 岗位聘任
  makePlainAppointment('岗位职务', ['default', 'basicInfo', 'assessment']),
  makePlainAppointment('岗位等级', ['default', 'staffInfo']),
  makePlainAppointment('岗位等级聘用时间', ['staffInfo'], { inputType: 'date' }),
  makePlainAppointment('薪级', ['default']),
  makePlainAppointment('任命单位', ['basicInfo'], {
    conditionHint: '仅非普通教师职务检查',
    applicable: ctx => isNonTeacherPost(ctx.appointment),
  }),
  makePlainAppointment('批复文号', ['basicInfo'], {
    conditionHint: '仅非普通教师职务检查',
    applicable: ctx => isNonTeacherPost(ctx.appointment),
  }),

  // 任教安排
  {
    key: 'teaching.当前学期任教',
    label: '本学期任教安排',
    group: '任教安排',
    kind: 'teaching',
    field: '班级',
    presets: ['default', 'basicInfo'],
    conditionHint: '仅在职在岗教学岗检查（须已设当前学期）',
    selfEditable: true,
    batchEditable: false,
    inputType: 'text',
    options: null,
    evaluate: ctx => {
      if (!ctx.activeTermUid) return { applicable: false, missing: false }
      if (isRetired(ctx.employment) || isOffDuty(ctx.employment) || !isTeachingPost(ctx.employment)) {
        return { applicable: false, missing: false }
      }
      const inTerm = ctx.teachings.filter(r => text(r.values.学期编号) === ctx.activeTermUid)
      return { applicable: true, missing: inTerm.length === 0 }
    },
  },

  // 工作履历
  {
    key: 'experience.工作履历',
    label: '工作履历',
    group: '工作履历',
    kind: 'experience',
    field: '工作单位',
    presets: ['default', 'basicInfo'],
    selfEditable: true,
    batchEditable: false,
    inputType: 'text',
    options: null,
    evaluate: ctx => ({ applicable: true, missing: ctx.experiences.length === 0 }),
  },
]

function buildRules(db: PlatformDatabase, now: () => number): InternalFieldRule[] {
  const rules: InternalFieldRule[] = [...builtInRules]
  const customList: CustomField[] = hasPlatformMigration(db, 28)
    ? createCustomFields(db, now).list().filter(f => f.active)
    : []
  for (const cf of customList) {
    const key = `custom.${cf.kind}.${cf.name}`
    const presets: ('default' | 'basicInfo' | 'staffInfo' | 'assessment')[] =
      cf.name === '工作性质' ? ['default', 'assessment'] : []
    const batchEditable = cf.kind === 'basic' || cf.kind === 'employment' || cf.kind === 'appointment'
    const selfEditable = cf.kind === 'basic' || cf.kind === 'education' || cf.kind === 'title' || cf.kind === 'credential' || cf.kind === 'registration' || cf.kind === 'experience'
    rules.push({
      key,
      label: cf.name,
      group: definitions[cf.kind].label,
      kind: cf.kind,
      field: cf.name,
      presets,
      selfEditable,
      batchEditable,
      inputType: cf.type,
      options: cf.type === 'select' ? cf.options : null,
      custom: true,
      evaluate: ctx => {
        const rec = cf.kind === 'basic' ? live(ctx.records, 'basic')[0] : current(ctx.records, cf.kind)
        return { applicable: true, missing: !text(rec?.values[cf.name]) }
      },
    })
  }
  return rules
}

function toPublicDef(rule: InternalFieldRule): CompletenessFieldDef {
  return {
    key: rule.key,
    label: rule.label,
    group: rule.group,
    kind: rule.kind,
    field: rule.field,
    presets: rule.presets,
    ...(rule.conditionHint ? { conditionHint: rule.conditionHint } : {}),
    selfEditable: rule.selfEditable,
    batchEditable: rule.batchEditable,
    inputType: rule.inputType,
    options: rule.options,
    ...(rule.custom ? { custom: true } : {}),
  }
}

export function resolvePresetKeys(
  rules: readonly InternalFieldRule[],
  preset: CompletenessPreset,
  schoolConfig: SchoolCompletenessConfig | null,
  customKeys?: readonly string[],
): string[] {
  const valid = new Set(rules.map(r => r.key))
  if (preset === 'custom' && customKeys?.length) {
    const filtered = customKeys.filter(k => valid.has(k))
    if (filtered.length) return filtered
  }
  if (preset === 'school' && schoolConfig?.fieldKeys.length) {
    const filtered = schoolConfig.fieldKeys.filter(k => valid.has(k))
    if (filtered.length) return filtered
  }
  const target: 'default' | 'basicInfo' | 'staffInfo' | 'assessment' =
    preset === 'basicInfo' || preset === 'staffInfo' || preset === 'assessment' ? preset : 'default'
  return rules.filter(r => r.presets.includes(target)).map(r => r.key)
}

function makeEvalContext(
  records: readonly ProfileRecord[],
  activeTermUid: string | null,
  checkedKeys: ReadonlySet<string>,
): EvalContext {
  return {
    records,
    basic: live(records, 'basic')[0]?.values ?? {},
    employment: current(records, 'employment'),
    appointment: current(records, 'appointment'),
    educations: live(records, 'education'),
    titles: live(records, 'title'),
    credentials: live(records, 'credential'),
    registrations: live(records, 'registration'),
    teachings: live(records, 'teaching'),
    experiences: live(records, 'experience'),
    activeTermUid,
    checkedKeys,
  }
}

function matchesScope(employment: ProfileRecord | undefined, scope: CompletenessScope): boolean {
  if (scope === 'all') return true
  if (scope === 'active') return !isRetired(employment)
  if (scope === 'onDuty') return !isRetired(employment) && !isOffDuty(employment)
  if (scope === 'offDuty') return !isRetired(employment) && isOffDuty(employment)
  return true
}

function decodeHrRow(row: {
  record_uid: string; person_uid: string; school_uid: string; kind: RecordKind; revision: number
  status: ProfileRecord['status']; date_precision: ProfileRecord['datePrecision']
  valid_from: string | null; valid_to: string | null; values_json: string
}): ProfileRecord {
  return {
    recordUid: row.record_uid,
    personUid: row.person_uid,
    schoolUid: row.school_uid,
    kind: row.kind,
    revision: row.revision,
    status: row.status,
    datePrecision: row.date_precision,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    values: JSON.parse(row.values_json) as Record<string, string | number | null>,
    attachments: [],
    basis: '',
    source: null,
  }
}

export function createCompletenessService(
  db: PlatformDatabase,
  options: { now?: () => number; keys?: PersonKeys } = {},
) {
  const now = options.now ?? Date.now

  function getSchoolConfig(schoolUid: string): SchoolCompletenessConfig | null {
    if (!hasPlatformMigration(db, 33)) return null
    const row = db.prepare<[string], {
      field_keys_json: string; exclude_retired: number; updated_by_name: string; updated_at: string
    }>('SELECT field_keys_json, exclude_retired, updated_by_name, updated_at FROM hr_completeness_configs WHERE school_uid = ?').get(schoolUid)
    if (!row) return null
    const parsed = JSON.parse(row.field_keys_json) as unknown
    if (!Array.isArray(parsed)) return null
    return {
      fieldKeys: parsed.filter((item): item is string => typeof item === 'string'),
      excludeRetired: row.exclude_retired === 1,
      updatedByName: row.updated_by_name,
      updatedAt: row.updated_at,
    }
  }

  function saveSchoolConfig(
    schoolUid: string,
    actor: Actor,
    input: { fieldKeys?: unknown; excludeRetired?: unknown; reset?: unknown },
  ): SchoolCompletenessConfig | null {
    if (!hasPlatformMigration(db, 33)) throw new Error('数据库尚未升级至版本 33，暂不能保存必查方案')
    if (input.reset === true) {
      db.prepare('DELETE FROM hr_completeness_configs WHERE school_uid = ?').run(schoolUid)
      return null
    }
    if (!Array.isArray(input.fieldKeys) || !input.fieldKeys.length) {
      throw new Error('请至少勾选一项需要核查的字段')
    }
    const rules = buildRules(db, now)
    const validKeys = new Set(rules.map(r => r.key))
    const cleaned = [...new Set(input.fieldKeys.filter((k): k is string => typeof k === 'string' && validKeys.has(k)))]
    if (!cleaned.length) throw new Error('勾选的核查字段均无效')
    const excludeRetired = input.excludeRetired === false ? 0 : 1
    const updatedAt = new Date(now()).toISOString()
    db.prepare(`
      INSERT INTO hr_completeness_configs (school_uid, field_keys_json, exclude_retired, updated_by_account_uid, updated_by_name, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (school_uid) DO UPDATE SET
        field_keys_json = excluded.field_keys_json,
        exclude_retired = excluded.exclude_retired,
        updated_by_account_uid = excluded.updated_by_account_uid,
        updated_by_name = excluded.updated_by_name,
        updated_at = excluded.updated_at
    `).run(schoolUid, JSON.stringify(cleaned), excludeRetired, actor.accountUid, actor.name, updatedAt)
    return {
      fieldKeys: cleaned,
      excludeRetired: excludeRetired === 1,
      updatedByName: actor.name,
      updatedAt,
    }
  }

  function loadRecordsBySchool(schoolUids: readonly string[]): Map<string, ProfileRecord[]> {
    const bySchoolPerson = new Map<string, ProfileRecord[]>()
    if (!schoolUids.length) return bySchoolPerson
    const rows = db.prepare<[string], {
      record_uid: string; person_uid: string; school_uid: string; kind: RecordKind; revision: number
      status: ProfileRecord['status']; date_precision: ProfileRecord['datePrecision']
      valid_from: string | null; valid_to: string | null; values_json: string
    }>(`
      SELECT record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json
      FROM hr_records
      WHERE school_uid IN (SELECT value FROM json_each(?)) AND status <> 'voided'
    `).all(JSON.stringify(schoolUids))
    for (const row of rows) {
      const key = `${row.school_uid}\0${row.person_uid}`
      const list = bySchoolPerson.get(key) ?? []
      list.push(decodeHrRow(row))
      bySchoolPerson.set(key, list)
    }
    return bySchoolPerson
  }

  function evaluatePerson(
    records: readonly ProfileRecord[],
    selectedRules: readonly InternalFieldRule[],
    activeTermUid: string | null,
    pendingKinds?: ReadonlySet<string>,
  ): { applicableCount: number; missingFields: PersonMissingItem[]; employment: ProfileRecord | undefined } {
    const checkedKeys = new Set(selectedRules.map(r => r.key))
    const ctx = makeEvalContext(records, activeTermUid, checkedKeys)
    let applicableCount = 0
    const missingFields: PersonMissingItem[] = []
    for (const rule of selectedRules) {
      const res = rule.evaluate(ctx)
      if (!res.applicable) continue
      applicableCount += 1
      if (res.missing) {
        missingFields.push({
          key: rule.key,
          label: rule.label,
          group: rule.group,
          kind: rule.kind,
          field: rule.field,
          ...(res.reason ? { reason: res.reason } : {}),
          selfEditable: rule.selfEditable,
          ...(pendingKinds ? { pendingApproval: pendingKinds.has(rule.kind) } : {}),
        })
      }
    }
    return { applicableCount, missingFields, employment: ctx.employment }
  }

  function schoolReport(
    schoolUid: string,
    schoolName: string,
    params: { preset?: CompletenessPreset; fields?: readonly string[]; scope?: CompletenessScope } = {},
  ): SchoolCompletenessReport {
    const rules = buildRules(db, now)
    const schoolConfig = getSchoolConfig(schoolUid)
    const preset: CompletenessPreset = params.preset ?? 'school'
    const scope: CompletenessScope = params.scope ?? (schoolConfig && !schoolConfig.excludeRetired && !params.scope ? 'all' : 'active')
    const activeFieldKeys = resolvePresetKeys(rules, preset, schoolConfig, params.fields)
    const ruleMap = new Map(rules.map(r => [r.key, r]))
    const selectedRules = activeFieldKeys.map(k => ruleMap.get(k)!).filter(Boolean)

    const activeTerm = hasPlatformMigration(db, 20) ? currentActiveTerm(db, schoolUid, now()) : null
    const activeTermUid = activeTerm?.termUid ?? null
    const activeTermMissing = activeFieldKeys.includes('teaching.当前学期任教') && !activeTermUid

    const roster = db.prepare<[string], { person_uid: string; name: string }>(`
      SELECT p.person_uid, p.name
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      ORDER BY p.name, p.person_uid
    `).all(schoolUid)

    const recordsByPerson = loadRecordsBySchool([schoolUid])
    const pendingByPerson = new Map<string, Set<string>>()
    if (hasPlatformMigration(db, 31)) {
      const pendingRows = db.prepare<[string], { person_uid: string; kind: string }>(
        "SELECT person_uid, kind FROM hr_change_requests WHERE school_uid = ? AND status = 'pending'",
      ).all(schoolUid)
      for (const row of pendingRows) {
        const set = pendingByPerson.get(row.person_uid) ?? new Set<string>()
        set.add(row.kind)
        pendingByPerson.set(row.person_uid, set)
      }
    }

    const fieldStats = new Map<string, { applicable: number; missing: number }>()
    for (const rule of selectedRules) fieldStats.set(rule.key, { applicable: 0, missing: 0 })

    const peopleRows: PersonCompletenessRow[] = []
    let completePeople = 0
    let totalMissingCells = 0

    for (const member of roster) {
      const recs = recordsByPerson.get(`${schoolUid}\0${member.person_uid}`) ?? []
      const emp = current(recs, 'employment')
      if (!matchesScope(emp, scope)) continue
      const pendingKinds = pendingByPerson.get(member.person_uid)
      const checkedKeys = new Set(selectedRules.map(r => r.key))
      const ctx = makeEvalContext(recs, activeTermUid, checkedKeys)
      let applicableCount = 0
      const missingFields: PersonMissingItem[] = []
      for (const rule of selectedRules) {
        const res = rule.evaluate(ctx)
        if (!res.applicable) continue
        applicableCount += 1
        const stat = fieldStats.get(rule.key)!
        stat.applicable += 1
        if (res.missing) {
          stat.missing += 1
          missingFields.push({
            key: rule.key,
            label: rule.label,
            group: rule.group,
            kind: rule.kind,
            field: rule.field,
            ...(res.reason ? { reason: res.reason } : {}),
            selfEditable: rule.selfEditable,
            ...(pendingKinds?.has(rule.kind) ? { pendingApproval: true } : {}),
          })
        }
      }
      if (missingFields.length === 0) completePeople += 1
      totalMissingCells += missingFields.length
      peopleRows.push({
        personUid: member.person_uid,
        name: member.name,
        schoolUid,
        schoolName,
        districtUid: null,
        districtName: null,
        status: text(emp?.values.人员状态) || null,
        onDuty: text(emp?.values.是否在岗) || null,
        postType: text(emp?.values.岗位类别) || null,
        applicableCount,
        missingCount: missingFields.length,
        missingFields,
        hasPendingSelfRequest: Boolean(pendingKinds?.size),
      })
    }

    peopleRows.sort((a, b) => b.missingCount - a.missingCount || a.name.localeCompare(b.name, 'zh-CN'))
    const totalPeople = peopleRows.length
    const incompletePeople = totalPeople - completePeople
    const completenessRate = totalPeople ? Math.round((completePeople / totalPeople) * 1000) / 10 : 100

    const byField: FieldMissingSummary[] = selectedRules
      .map(rule => {
        const stat = fieldStats.get(rule.key)!
        return {
          key: rule.key,
          label: rule.label,
          group: rule.group,
          kind: rule.kind,
          field: rule.field,
          ...(rule.conditionHint ? { conditionHint: rule.conditionHint } : {}),
          applicableCount: stat.applicable,
          missingCount: stat.missing,
          missingRate: stat.applicable ? Math.round((stat.missing / stat.applicable) * 1000) / 10 : 0,
          batchEditable: rule.batchEditable,
          inputType: rule.inputType,
          options: rule.options,
        }
      })
      .sort((a, b) => b.missingCount - a.missingCount || a.label.localeCompare(b.label, 'zh-CN'))

    return {
      preset,
      scope,
      activeFieldKeys,
      activeTermMissing,
      schoolConfig,
      catalog: rules.map(toPublicDef),
      summary: { totalPeople, completePeople, incompletePeople, completenessRate, totalMissingCells },
      byField,
      people: peopleRows,
    }
  }

  function evaluateForSelfService(
    schoolUid: string,
    records: readonly ProfileRecord[],
    pendingKinds: ReadonlySet<string>,
  ): {
    missingItems: PersonMissingItem[]
    applicableCount: number
    missingCount: number
    selfEditableMissingCount: number
  } {
    const rules = buildRules(db, now)
    const schoolConfig = getSchoolConfig(schoolUid)
    const activeKeys = resolvePresetKeys(rules, 'school', schoolConfig)
    const ruleMap = new Map(rules.map(r => [r.key, r]))
    const selectedRules = activeKeys.map(k => ruleMap.get(k)!).filter(Boolean)
    const activeTerm = hasPlatformMigration(db, 20) ? currentActiveTerm(db, schoolUid, now()) : null
    const { applicableCount, missingFields } = evaluatePerson(records, selectedRules, activeTerm?.termUid ?? null, pendingKinds)
    return {
      missingItems: missingFields,
      applicableCount,
      missingCount: missingFields.length,
      selfEditableMissingCount: missingFields.filter(item => item.selfEditable).length,
    }
  }

  // Cross-school / county-wide completeness rollup & person-level detail (read-only, no sensitive fields).
  function regionReport(
    rawSchools: readonly { schoolUid: string; name: string; districtUid: string | null; districtName: string | null }[],
    params: { preset?: Exclude<CompletenessPreset, 'school'>; fields?: readonly string[]; scope?: CompletenessScope } = {},
  ): RegionCompletenessReport {
    const excluded = rawSchools.length > 1 && hasPlatformMigration(db, 14)
      ? new Set(
          db.prepare<[], string>(
            "SELECT s.school_uid FROM org_schools s WHERE s.status = 'inactive' OR EXISTS (SELECT 1 FROM school_provisioning p WHERE p.school_uid = s.school_uid AND p.verification = 'unverified')",
          ).pluck().all(),
        )
      : new Set<string>()
    const schools = rawSchools.filter(s => !excluded.has(s.schoolUid))
    const rules = buildRules(db, now)
    const preset: Exclude<CompletenessPreset, 'school'> = params.preset ?? 'default'
    const scope: CompletenessScope = params.scope ?? 'active'
    const activeFieldKeys = resolvePresetKeys(rules, preset, null, params.fields)
    const ruleMap = new Map(rules.map(r => [r.key, r]))
    const selectedRules = activeFieldKeys.map(k => ruleMap.get(k)!).filter(Boolean)
    const checkedKeys = new Set(selectedRules.map(r => r.key))

    const schoolUids = schools.map(s => s.schoolUid)
    const schoolMap = new Map(schools.map(s => [s.schoolUid, s]))
    const activeTermBySchool = new Map<string, string | null>()
    if (hasPlatformMigration(db, 20)) {
      for (const uid of schoolUids) {
        activeTermBySchool.set(uid, currentActiveTerm(db, uid, now())?.termUid ?? null)
      }
    }

    const rosterRows = schoolUids.length
      ? db.prepare<[string], { school_uid: string; person_uid: string; name: string }>(`
          SELECT a.school_uid, p.person_uid, p.name
          FROM people_school_affiliations a
          JOIN people_persons p ON p.person_uid = a.person_uid
          WHERE a.school_uid IN (SELECT value FROM json_each(?)) AND a.valid_until IS NULL
          ORDER BY a.school_uid, p.name, p.person_uid
        `).all(JSON.stringify(schoolUids))
      : []

    const recordsByPerson = loadRecordsBySchool(schoolUids)

    const fieldTotals = new Map<string, { applicable: number; missing: number; schools: Set<string> }>()
    for (const rule of selectedRules) fieldTotals.set(rule.key, { applicable: 0, missing: 0, schools: new Set() })

    const schoolAcc = new Map<string, {
      checked: number; complete: number; incomplete: number; totalMissingCells: number; fieldCounts: Map<string, number>
    }>()
    for (const s of schools) {
      schoolAcc.set(s.schoolUid, { checked: 0, complete: 0, incomplete: 0, totalMissingCells: 0, fieldCounts: new Map() })
    }

    const peopleRows: PersonCompletenessRow[] = []
    let completePeople = 0
    let totalMissingCells = 0

    for (const row of rosterRows) {
      const schoolInfo = schoolMap.get(row.school_uid)
      if (!schoolInfo) continue
      const recs = recordsByPerson.get(`${row.school_uid}\0${row.person_uid}`) ?? []
      const emp = current(recs, 'employment')
      if (!matchesScope(emp, scope)) continue

      const ctx = makeEvalContext(recs, activeTermBySchool.get(row.school_uid) ?? null, checkedKeys)
      let applicableCount = 0
      const missingFields: PersonMissingItem[] = []
      const acc = schoolAcc.get(row.school_uid)!
      acc.checked += 1

      for (const rule of selectedRules) {
        const res = rule.evaluate(ctx)
        if (!res.applicable) continue
        applicableCount += 1
        const ft = fieldTotals.get(rule.key)!
        ft.applicable += 1
        if (res.missing) {
          ft.missing += 1
          ft.schools.add(row.school_uid)
          acc.fieldCounts.set(rule.key, (acc.fieldCounts.get(rule.key) ?? 0) + 1)
          missingFields.push({
            key: rule.key,
            label: rule.label,
            group: rule.group,
            kind: rule.kind,
            field: rule.field,
            ...(res.reason ? { reason: res.reason } : {}),
            selfEditable: rule.selfEditable,
          })
        }
      }

      if (missingFields.length === 0) {
        completePeople += 1
        acc.complete += 1
      } else {
        acc.incomplete += 1
      }
      acc.totalMissingCells += missingFields.length
      totalMissingCells += missingFields.length

      peopleRows.push({
        personUid: row.person_uid,
        name: row.name,
        schoolUid: schoolInfo.schoolUid,
        schoolName: schoolInfo.name,
        districtUid: schoolInfo.districtUid,
        districtName: schoolInfo.districtName,
        status: text(emp?.values.人员状态) || null,
        onDuty: text(emp?.values.是否在岗) || null,
        postType: text(emp?.values.岗位类别) || null,
        applicableCount,
        missingCount: missingFields.length,
        missingFields,
        hasPendingSelfRequest: false,
      })
    }

    const bySchool: SchoolRollupRow[] = schools
      .map(s => {
        const acc = schoolAcc.get(s.schoolUid)!
        const topMissingFields = [...acc.fieldCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([key, count]) => ({ key, label: ruleMap.get(key)?.label ?? key, count }))
        return {
          schoolUid: s.schoolUid,
          schoolName: s.name,
          districtUid: s.districtUid,
          districtName: s.districtName,
          checked: acc.checked,
          complete: acc.complete,
          incomplete: acc.incomplete,
          rate: acc.checked ? Math.round((acc.complete / acc.checked) * 1000) / 10 : 100,
          totalMissingCells: acc.totalMissingCells,
          topMissingFields,
        }
      })
      .sort((a, b) => a.rate - b.rate || b.incomplete - a.incomplete || a.schoolName.localeCompare(b.schoolName, 'zh-CN'))

    const byField: FieldMissingSummary[] = selectedRules
      .map(rule => {
        const ft = fieldTotals.get(rule.key)!
        return {
          key: rule.key,
          label: rule.label,
          group: rule.group,
          kind: rule.kind,
          field: rule.field,
          ...(rule.conditionHint ? { conditionHint: rule.conditionHint } : {}),
          applicableCount: ft.applicable,
          missingCount: ft.missing,
          missingRate: ft.applicable ? Math.round((ft.missing / ft.applicable) * 1000) / 10 : 0,
          schoolCount: ft.schools.size,
          batchEditable: false,
          inputType: rule.inputType,
          options: rule.options,
        }
      })
      .sort((a, b) => b.missingCount - a.missingCount || a.label.localeCompare(b.label, 'zh-CN'))

    peopleRows.sort((a, b) => b.missingCount - a.missingCount || a.schoolName.localeCompare(b.schoolName, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN'))
    const totalPeople = peopleRows.length
    const incompletePeople = totalPeople - completePeople
    const completenessRate = totalPeople ? Math.round((completePeople / totalPeople) * 1000) / 10 : 100
    const completeSchoolCount = bySchool.filter(s => s.checked > 0 && s.incomplete === 0).length

    return {
      preset,
      scope,
      activeFieldKeys,
      catalog: rules.map(toPublicDef),
      summary: {
        schoolCount: schools.length,
        completeSchoolCount,
        totalPeople,
        completePeople,
        incompletePeople,
        completenessRate,
        totalMissingCells,
      },
      bySchool,
      byField,
      people: peopleRows,
    }
  }

  function overviewSummaryBySchool(
    schools: readonly { schoolUid: string; name: string; districtUid: string | null; districtName: string | null }[],
  ): Map<string, SchoolOverviewCompleteness> {
    const report = regionReport(schools, { preset: 'default', scope: 'active' })
    return new Map(report.bySchool.map(row => [row.schoolUid, {
      checked: row.checked,
      complete: row.complete,
      incomplete: row.incomplete,
      rate: row.rate,
    }]))
  }

  function batchFill(
    schoolUid: string,
    schoolName: string,
    actor: Actor,
    input: { fieldKey?: unknown; basis?: unknown; items?: unknown },
  ): { updatedCount: number; skippedCount: number } {
    const fieldKey = typeof input.fieldKey === 'string' ? input.fieldKey.trim() : ''
    const rules = buildRules(db, now)
    const rule = rules.find(r => r.key === fieldKey)
    if (!rule || !rule.batchEditable) {
      throw new Error('该字段暂不支持逐行快速补录，请点击人员姓名进入档案抽屉维护')
    }
    if (!Array.isArray(input.items) || !input.items.length) {
      throw new Error('请至少填写一位人员的补录内容')
    }
    if (input.items.length > 500) {
      throw new Error('单次快速补录最多支持 500 人')
    }
    const basis = typeof input.basis === 'string' && input.basis.trim()
      ? input.basis.trim()
      : `缺漏核查快速补录：${rule.label}`

    const parsedItems: { personUid: string; value: string | number }[] = []
    for (const rawItem of input.items) {
      if (!rawItem || typeof rawItem !== 'object') throw new Error('补录条目格式无效')
      const personUid = typeof (rawItem as { personUid?: unknown }).personUid === 'string'
        ? (rawItem as { personUid: string }).personUid.trim()
        : ''
      const rawVal = (rawItem as { value?: unknown }).value
      const strVal = rawVal === null || rawVal === undefined ? '' : String(rawVal).trim()
      if (!personUid || !strVal) continue

      let finalVal: string | number = strVal
      if (rule.inputType === 'date') {
        const parsed = readDate(strVal)
        if (!parsed) throw new Error(`${rule.label}日期格式无效：“${strVal.slice(0, 20)}”，请写成 2024-09-01、2024-09 或 2024`)
        finalVal = parsed.value
      } else if (rule.inputType === 'number') {
        const num = Number(strVal)
        if (!Number.isFinite(num)) throw new Error(`${rule.label}须为数字：“${strVal.slice(0, 20)}”`)
        finalVal = num
      } else if (rule.inputType === 'select' && rule.options && !rule.options.includes(strVal)) {
        throw new Error(`${rule.label}选项无效：“${strVal.slice(0, 20)}”`)
      }
      parsedItems.push({ personUid, value: finalVal })
    }

    if (!parsedItems.length) throw new Error('请至少填写一项非空内容')

    const profileRecords = createProfileRecords(db, { keys: options.keys })
    const personLookup = db.prepare<[string, string], { person_uid: string; name: string; identity_cipher: string }>(`
      SELECT p.person_uid, p.name, p.identity_cipher
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
      WHERE p.person_uid = ?
    `)

    let updatedCount = 0
    let skippedCount = 0
    const time = now()

    db.transaction(() => {
      for (const item of parsedItems) {
        const person = personLookup.get(schoolUid, item.personUid)
        if (!person) throw new Error('包含非本校在册人员，无法保存')
        const existingList = (profileRecords.list(schoolUid, item.personUid) ?? []).filter(r => r.status !== 'voided')
        const existing = rule.kind === 'basic'
          ? existingList.find(r => r.kind === 'basic')
          : rule.kind === 'title'
            ? latest(existingList.filter(r => r.kind === 'title'))
            : current(existingList, rule.kind)

        if (existing) {
          if (text(existing.values[rule.field]) === String(item.value)) {
            skippedCount += 1
            continue
          }
          const nextValues = { ...existing.values, [rule.field]: item.value }
          profileRecords.write(schoolUid, actor, {
            kind: rule.kind,
            personUid: item.personUid,
            recordUid: existing.recordUid,
            baseRevision: existing.revision,
            values: nextValues,
            status: existing.status,
            datePrecision: existing.datePrecision,
            validFrom: existing.validFrom,
            validTo: existing.validTo,
            basis,
          }, null, time)
          updatedCount += 1
          continue
        }

        // No existing record of this kind: construct minimal valid record per kind rules.
        if (rule.kind === 'basic') {
          let identity: string | undefined
          if (options.keys) {
            try { identity = decryptIdentityNumber(person.identity_cipher, options.keys.encryptionKey) } catch { identity = undefined }
          }
          if (!identity) throw new Error(`${person.name}尚未建立基本资料且无法读取身份证号，请进入个人档案补充`)
          profileRecords.write(schoolUid, actor, {
            kind: 'basic',
            personUid: item.personUid,
            baseRevision: 0,
            values: { 姓名: person.name, 身份证号码: identity, [rule.field]: item.value },
            status: 'confirmed',
            datePrecision: 'unknown',
            validFrom: null,
            validTo: null,
            basis,
          }, null, time)
          updatedCount += 1
        } else if (rule.kind === 'employment') {
          profileRecords.write(schoolUid, actor, {
            kind: 'employment',
            personUid: item.personUid,
            baseRevision: 0,
            values: {
              编制单位: schoolName,
              实际工作单位: schoolName,
              人员状态: '在职',
              是否在岗: '是',
              核实状态: '待核实',
              [rule.field]: item.value,
            },
            status: 'draft',
            datePrecision: 'unknown',
            validFrom: null,
            validTo: null,
            basis,
          }, null, time)
          updatedCount += 1
        } else if (rule.kind === 'appointment') {
          profileRecords.write(schoolUid, actor, {
            kind: 'appointment',
            personUid: item.personUid,
            baseRevision: 0,
            values: {
              职务类别: '专业技术岗位',
              岗位职务: '教师',
              是否兼任: '否',
              依据: basis,
              [rule.field]: item.value,
            },
            status: 'draft',
            datePrecision: 'unknown',
            validFrom: null,
            validTo: null,
            basis,
          }, null, time)
          updatedCount += 1
        } else if (rule.kind === 'title') {
          if (rule.field !== '职称') throw new Error(`${person.name}尚未登记职称记录，请先补录职称`)
          profileRecords.write(schoolUid, actor, {
            kind: 'title',
            personUid: item.personUid,
            baseRevision: 0,
            values: { 职称: item.value },
            status: 'confirmed',
            datePrecision: 'unknown',
            validFrom: null,
            validTo: null,
            basis,
          }, null, time)
          updatedCount += 1
        } else {
          throw new Error(`暂不支持快速新建${definitions[rule.kind].label}记录`)
        }
      }
    }).immediate()

    return { updatedCount, skippedCount }
  }

  async function exportSchoolExcel(report: SchoolCompletenessReport, schoolName: string): Promise<Buffer> {
    const wb = new ExcelJS.Workbook()
    wb.creator = '老九办公云平台'
    wb.created = new Date(now())

    const s1 = wb.addWorksheet('按人缺漏清单')
    s1.columns = [
      { header: '序号', key: 'seq', width: 7 },
      { header: '姓名', key: 'name', width: 12 },
      { header: '人员状态', key: 'status', width: 10 },
      { header: '是否在岗', key: 'onDuty', width: 10 },
      { header: '岗位类别', key: 'postType', width: 10 },
      { header: '缺失项数', key: 'missingCount', width: 10 },
      { header: '缺失字段明细', key: 'details', width: 56 },
    ]
    const incomplete = report.people.filter(p => p.missingCount > 0)
    incomplete.forEach((p, idx) => {
      s1.addRow({
        seq: idx + 1,
        name: p.name,
        status: p.status ?? '未登记',
        onDuty: p.onDuty ?? '—',
        postType: p.postType ?? '—',
        missingCount: p.missingCount,
        details: p.missingFields.map(f => (f.reason ? `${f.label}（${f.reason}）` : f.label)).join('、'),
      })
    })
    styleHeaderRow(s1)

    const s2 = wb.addWorksheet('按字段缺漏统计')
    s2.columns = [
      { header: '序号', key: 'seq', width: 7 },
      { header: '分类', key: 'group', width: 14 },
      { header: '字段名称', key: 'label', width: 22 },
      { header: '适用人数', key: 'applicableCount', width: 11 },
      { header: '缺失人数', key: 'missingCount', width: 11 },
      { header: '缺失率(%)', key: 'missingRate', width: 12 },
      { header: '适用说明', key: 'conditionHint', width: 28 },
    ]
    report.byField.forEach((f, idx) => {
      s2.addRow({
        seq: idx + 1,
        group: f.group,
        label: f.label,
        applicableCount: f.applicableCount,
        missingCount: f.missingCount,
        missingRate: f.missingRate,
        conditionHint: f.conditionHint ?? '',
      })
    })
    styleHeaderRow(s2)

    // Sheet title note via workbook property; filename carries schoolName.
    wb.title = `${schoolName} 人事档案缺漏核查`
    const arr = await wb.xlsx.writeBuffer()
    return Buffer.from(arr)
  }

  async function exportRegionExcel(report: RegionCompletenessReport, scopeLabel: string): Promise<Buffer> {
    const wb = new ExcelJS.Workbook()
    wb.creator = '老九办公云平台'
    wb.created = new Date(now())
    wb.title = `${scopeLabel} 人事档案缺漏汇总`

    const s1 = wb.addWorksheet('按学校汇总')
    s1.columns = [
      { header: '序号', key: 'seq', width: 7 },
      { header: '片区', key: 'districtName', width: 14 },
      { header: '学校名称', key: 'schoolName', width: 24 },
      { header: '核查人数', key: 'checked', width: 10 },
      { header: '齐备人数', key: 'complete', width: 10 },
      { header: '缺项人数', key: 'incomplete', width: 10 },
      { header: '完整率(%)', key: 'rate', width: 11 },
      { header: '主要缺失字段（前3项）', key: 'top', width: 42 },
    ]
    report.bySchool.forEach((s, idx) => {
      s1.addRow({
        seq: idx + 1,
        districtName: s.districtName ?? '—',
        schoolName: s.schoolName,
        checked: s.checked,
        complete: s.complete,
        incomplete: s.incomplete,
        rate: s.rate,
        top: s.topMissingFields.map(t => `${t.label}(${t.count})`).join('、'),
      })
    })
    styleHeaderRow(s1)

    const s2 = wb.addWorksheet('按字段统计')
    s2.columns = [
      { header: '序号', key: 'seq', width: 7 },
      { header: '分类', key: 'group', width: 14 },
      { header: '字段名称', key: 'label', width: 22 },
      { header: '适用人数', key: 'applicableCount', width: 11 },
      { header: '缺失人数', key: 'missingCount', width: 11 },
      { header: '缺失率(%)', key: 'missingRate', width: 12 },
      { header: '涉及学校数', key: 'schoolCount', width: 12 },
      { header: '适用说明', key: 'conditionHint', width: 28 },
    ]
    report.byField.forEach((f, idx) => {
      s2.addRow({
        seq: idx + 1,
        group: f.group,
        label: f.label,
        applicableCount: f.applicableCount,
        missingCount: f.missingCount,
        missingRate: f.missingRate,
        schoolCount: f.schoolCount ?? 0,
        conditionHint: f.conditionHint ?? '',
      })
    })
    styleHeaderRow(s2)

    const s3 = wb.addWorksheet('人员缺漏明细')
    s3.columns = [
      { header: '序号', key: 'seq', width: 7 },
      { header: '片区', key: 'districtName', width: 14 },
      { header: '学校名称', key: 'schoolName', width: 24 },
      { header: '姓名', key: 'name', width: 12 },
      { header: '人员状态', key: 'status', width: 10 },
      { header: '是否在岗', key: 'onDuty', width: 10 },
      { header: '岗位类别', key: 'postType', width: 10 },
      { header: '缺失项数', key: 'missingCount', width: 10 },
      { header: '缺失字段明细', key: 'details', width: 56 },
    ]
    report.people.filter(p => p.missingCount > 0).forEach((p, idx) => {
      s3.addRow({
        seq: idx + 1,
        districtName: p.districtName ?? '—',
        schoolName: p.schoolName,
        name: p.name,
        status: p.status ?? '未登记',
        onDuty: p.onDuty ?? '—',
        postType: p.postType ?? '—',
        missingCount: p.missingCount,
        details: p.missingFields.map(f => (f.reason ? `${f.label}（${f.reason}）` : f.label)).join('、'),
      })
    })
    styleHeaderRow(s3)

    const arr = await wb.xlsx.writeBuffer()
    return Buffer.from(arr)
  }

  return {
    getSchoolConfig,
    saveSchoolConfig,
    schoolReport,
    evaluateForSelfService,
    regionReport,
    overviewSummaryBySchool,
    batchFill,
    exportSchoolExcel,
    exportRegionExcel,
  }
}

function styleHeaderRow(sheet: ExcelJS.Worksheet) {
  const row = sheet.getRow(1)
  row.font = { bold: true }
  row.alignment = { vertical: 'middle', horizontal: 'center' }
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }
  sheet.views = [{ state: 'frozen', ySplit: 1 }]
}
