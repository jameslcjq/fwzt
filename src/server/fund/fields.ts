// Fund annual report: key figures collected from schools. The field list is the single source for the form, the
// validation and the merge-group sums; keys match the desktop software's computePrivateDraft(controls) one to one.
// Ported from the legacy collect service (fields.js); the lists below are data, adjust them here.
export interface ControlSection { id: string; title: string; desc: string }
export interface ControlAmount { key: string; label: string }
export interface ControlField {
  key: string
  label: string
  section: string
  type: 'number' | 'toggle'
  required?: boolean
  integer?: boolean
  allowNegative?: boolean
  hint?: string
  stageParts?: readonly StagePart[]
  amounts?: readonly ControlAmount[]
}
export type StagePart = 'kindergarten' | 'primary' | 'junior' | 'senior'

export const controlSections: readonly ControlSection[] = [
  { id: 'people', title: '年末人员情况', desc: '填采集年度 12 月底的实有人数' },
  { id: 'stageDetail', title: '年末学段明细', desc: '系统会按所选学校类别显示需要填报的学段' },
  { id: 'income', title: '收入', desc: '本年实际发生数，没有的填 0' },
  { id: 'expense', title: '支出关键数', desc: '按账面全年合计填写' },
  { id: 'optional', title: '其他情况', desc: '没有的保持“无”，不用填金额' },
]

const int = (key: string, label: string, section: string, extra: Partial<ControlField> = {}): ControlField => ({ key, label, section, type: 'number', required: true, integer: true, ...extra })
const money = (key: string, label: string, section: string, extra: Partial<ControlField> = {}): ControlField => ({ key, label, section, type: 'number', required: true, ...extra })
const toggle = (key: string, label: string, section: string, amounts?: readonly ControlAmount[]): ControlField => ({ key, label, section, type: 'toggle', ...(amounts ? { amounts } : {}) })

export const controlFields: readonly ControlField[] = [
  int('staffCount', '年末在职教职工', 'people', { hint: '含学校年末在岗教职工' }),
  int('teacherCount', '其中：教学人员', 'people', { hint: '不高于年末在职教职工' }),
  int('externalLongTermStaffCount', '年末编制外长期聘用人员', 'people', { hint: '没有填 0' }),
  int('retiredStaffCount', '年末离退休人员', 'people', { hint: '没有填 0' }),
  int('studentCount', '年末学生数合计', 'people', { hint: '采集年度 12 月底全校/全园在校学生或在园幼儿总数' }),

  int('kindergartenStudentCount', '幼儿园：年末在园幼儿人数', 'stageDetail', { stageParts: ['kindergarten'] }),
  int('preschoolOneYearEndCount', '幼儿园：年末学前一年在园儿童人数', 'stageDetail', { stageParts: ['kindergarten'] }),
  int('nurseryEndCount', '幼儿园：年末托育幼儿人数', 'stageDetail', { stageParts: ['kindergarten'], hint: '没有填 0' }),
  int('primaryStudentCount', '小学部：年末学生数', 'stageDetail', { stageParts: ['primary'] }),
  int('primaryInclusiveStudentCount', '小学部：年末随班就读学生人数', 'stageDetail', { stageParts: ['primary'], hint: '没有填 0' }),
  int('primaryBoardingStudentCount', '小学部：年末寄宿学生人数', 'stageDetail', { stageParts: ['primary'], hint: '没有填 0' }),
  int('juniorStudentCount', '初中部：年末学生数', 'stageDetail', { stageParts: ['junior'] }),
  int('juniorInclusiveStudentCount', '初中部：年末随班就读学生人数', 'stageDetail', { stageParts: ['junior'], hint: '没有填 0' }),
  int('juniorBoardingStudentCount', '初中部：年末寄宿学生人数', 'stageDetail', { stageParts: ['junior'], hint: '没有填 0' }),
  int('seniorStudentCount', '高中部：年末学生数', 'stageDetail', { stageParts: ['senior'] }),
  int('seniorInclusiveStudentCount', '高中部：年末随班就读学生人数', 'stageDetail', { stageParts: ['senior'], hint: '没有填 0' }),
  int('seniorBoardingStudentCount', '高中部：年末寄宿学生人数', 'stageDetail', { stageParts: ['senior'], hint: '没有填 0' }),

  money('tuitionIncome', '学费 / 保育教育费收入', 'income', { hint: '本年实际收取的学费或保育教育费合计' }),
  money('fiscalSubsidy', '财政补助收入', 'income', { hint: '各级财政拨入的补助，没有填 0' }),
  money('otherIncome', '其他收入', 'income', { required: false, hint: '利息、房租等其他收入，没有填 0' }),

  money('wageTotal', '全年工资福利总额', 'expense', { hint: '教职工工资、社保、公积金等合计' }),
  money('capitalExpense', '资本性支出', 'expense', { hint: '购建房屋、大型设备等，没有填 0' }),
  money('netBalance', '本年收支结余', 'expense', { required: false, allowNegative: true, hint: '今年攒下的钱填正数，亏空填负数，收支基本持平填 0' }),
  toggle('hasHeating', '是否有供暖费支出', 'expense'),

  toggle('hasRent', '是否有房租 / 租赁费', 'optional', [{ key: 'rentExpense', label: '房租 / 租赁费金额' }]),
  toggle('hasLoan', '是否有贷款利息支出', 'optional', [{ key: 'interestExpense', label: '贷款利息支出金额' }]),
  toggle('hasSponsorInput', '是否有举办者投入', 'optional', [{ key: 'sponsorInput', label: '举办者投入金额' }]),
  toggle('hasSponsorWithdraw', '是否有举办者抽回', 'optional', [{ key: 'sponsorWithdraw', label: '举办者抽回金额' }]),
  toggle('hasDonation', '是否有捐赠收支', 'optional', [{ key: 'donationIncome', label: '捐赠收入' }, { key: 'donationExpense', label: '捐赠支出' }]),
]

export const schoolStageParts: Readonly<Record<string, readonly StagePart[]>> = Object.freeze({
  幼儿园: ['kindergarten'], 普通小学: ['primary'], 初级中学: ['junior'], 高级中学: ['senior'],
  九年制学校: ['primary', 'junior'], 完全中学: ['junior', 'senior'], 十二年制学校: ['primary', 'junior', 'senior'],
})

export function normalizeSchoolStage(stage: unknown): string {
  const value = String(stage ?? '').trim()
  return Object.hasOwn(schoolStageParts, value) ? value : ''
}

export const stagePartsForSchoolStage = (stage: unknown): readonly StagePart[] => schoolStageParts[normalizeSchoolStage(stage)] ?? []

export function fieldAppliesToStage(field: ControlField, stage: unknown): boolean {
  if (!field.stageParts || field.stageParts.length === 0) return true
  const parts = new Set(stagePartsForSchoolStage(stage))
  return field.stageParts.some(part => parts.has(part))
}

export const numericControlKeys = (): string[] => controlFields.flatMap(field => [...(field.type === 'number' ? [field.key] : []), ...(field.amounts ?? []).map(amount => amount.key)])
export const toggleControlKeys = (): string[] => controlFields.filter(field => field.type === 'toggle').map(field => field.key)
