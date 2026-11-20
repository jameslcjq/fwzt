// Shared definitions for the monthly payroll ledger, finance-visible HR fields, technical grade promotion rules,
// and the 42-column annual payroll report (ported from the desktop generator). Pure data + helpers, no Node imports.

export interface PayrollColumnDef {
  key: string
  group: 'earning' | 'deduction' | 'summary' | 'remark'
  numeric: boolean
  oneTime?: boolean
}

export const payrollEarningColumns: readonly string[] = [
  '岗位工资', '薪级工资', '岗位津贴', '生活补贴', '绩效工资', '工作性津贴',
  '教（工）龄补贴', '特岗性津补贴', '交通费', '公车补贴', '住房补贴',
  '基础绩效奖', '补发工资', '其他一', '其他二', '其他三',
]

export const payrollDeductionColumns: readonly string[] = [
  '补扣工资', '当月个人所得税', '公积金', '养老保险缴费', '职业年金缴费',
  '医疗保险', '失业保险', '支出一', '支出二', '支出三', '代扣工资', '代扣合计',
]

export const payrollSummaryColumns: readonly string[] = ['实发合计', '应发工资']

export const payrollRemarkColumns: readonly string[] = [
  '备注一', '备注二', '备注三', '备注', '支出一备注', '支出二备注', '支出三备注',
]

export const payrollOneTimeColumns: readonly string[] = ['补发工资', '补扣工资']

export const payrollValueColumns: readonly PayrollColumnDef[] = [
  ...payrollEarningColumns.map(key => ({ key, group: 'earning' as const, numeric: true, oneTime: key === '补发工资' })),
  ...payrollDeductionColumns.map(key => ({ key, group: 'deduction' as const, numeric: true, oneTime: key === '补扣工资' })),
  ...payrollSummaryColumns.map(key => ({ key, group: 'summary' as const, numeric: true })),
  ...payrollRemarkColumns.map(key => ({ key, group: 'remark' as const, numeric: false })),
]

export const payrollIdentityColumns: readonly string[] = [
  '单位编码', '单位名称', '工资类别编码', '工资类别名称', '业务年度', '月份',
  '姓名', '证件号码', '工资批次编码', '工资批次名称', '内设部门', '部门内序号',
]

export interface FinanceHrFieldOption {
  key: string
  label: string
  group: '基本资料' | '编制与在岗' | '岗位聘任' | '学历与职称' | '年度考核'
  defaultVisible: boolean
}

// Bureau-configurable HR fields readable by school finance.
// Default selection covers the onboarding third form (在职人员工资花名册) plus employment status for reconciliation.
export const financeHrFieldCatalog: readonly FinanceHrFieldOption[] = [
  { key: 'basic.姓名', label: '姓名', group: '基本资料', defaultVisible: true },
  { key: 'basic.身份证号码', label: '身份证号码', group: '基本资料', defaultVisible: true },
  { key: 'basic.性别', label: '性别', group: '基本资料', defaultVisible: true },
  { key: 'basic.出生日期', label: '出生日期', group: '基本资料', defaultVisible: true },
  { key: 'basic.民族', label: '民族', group: '基本资料', defaultVisible: false },
  { key: 'basic.联系电话', label: '联系电话', group: '基本资料', defaultVisible: true },
  { key: 'basic.参加工作时间', label: '工作时间（参加工作时间）', group: '基本资料', defaultVisible: true },
  { key: 'basic.工作年限', label: '工作年限（工龄，跨年自动+1）', group: '基本资料', defaultVisible: true },
  { key: 'basic.应计学龄', label: '应计学龄', group: '基本资料', defaultVisible: true },
  { key: 'basic.进本单位时间', label: '进本单位时间', group: '基本资料', defaultVisible: false },
  { key: 'employment.人员状态', label: '人员状态', group: '编制与在岗', defaultVisible: true },
  { key: 'employment.是否在编', label: '是否在编', group: '编制与在岗', defaultVisible: true },
  { key: 'employment.是否在岗', label: '是否在岗', group: '编制与在岗', defaultVisible: false },
  { key: 'employment.岗位类别', label: '岗位类别', group: '编制与在岗', defaultVisible: true },
  { key: 'employment.编制单位', label: '编制单位', group: '编制与在岗', defaultVisible: true },
  { key: 'employment.实际工作单位', label: '实际工作单位', group: '编制与在岗', defaultVisible: false },
  { key: 'appointment.岗位等级', label: '工资职级（岗位等级）', group: '岗位聘任', defaultVisible: true },
  { key: 'appointment.岗位等级聘用时间', label: '任职时间（岗位等级聘用时间）', group: '岗位聘任', defaultVisible: true },
  { key: 'appointment.薪级', label: '级别档次（薪级）', group: '岗位聘任', defaultVisible: true },
  { key: 'appointment.岗位职务', label: '岗位职务', group: '岗位聘任', defaultVisible: false },
  { key: 'education.最高学历', label: '最高学历', group: '学历与职称', defaultVisible: true },
  { key: 'title.职称', label: '职称资格', group: '学历与职称', defaultVisible: false },
  { key: 'assessment.最近年度考核', label: '最近年度考核等次', group: '年度考核', defaultVisible: true },
]

export const defaultFinanceVisibleHrFields: readonly string[] = financeHrFieldCatalog
  .filter(item => item.defaultVisible)
  .map(item => item.key)

export interface GradePromotionRule {
  fromLevel: string
  toLevel: string
  category: '初级' | '中级' | '高级'
  yearsRequired: number
}

// Default within-tier promotion rules for professional technical posts (专技十二→十一, 十→九→八, 七→六→五).
// Cross-tier promotions (十一→十, 八→七) and management/worker posts are intentionally excluded.
export const defaultGradePromotionRules: readonly GradePromotionRule[] = [
  { fromLevel: '专技十二级', toLevel: '专技十一级', category: '初级', yearsRequired: 2 },
  { fromLevel: '专技十级', toLevel: '专技九级', category: '中级', yearsRequired: 3 },
  { fromLevel: '专技九级', toLevel: '专技八级', category: '中级', yearsRequired: 3 },
  { fromLevel: '专技七级', toLevel: '专技六级', category: '高级', yearsRequired: 4 },
  { fromLevel: '专技六级', toLevel: '专技五级', category: '高级', yearsRequired: 4 },
]

const chineseDigitLevel: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  十: 10, 十一: 11, 十二: 12, 十三: 13,
}
const levelToChinese: Record<number, string> = {
  1: '专技一级', 2: '专技二级', 3: '专技三级', 4: '专技四级', 5: '专技五级',
  6: '专技六级', 7: '专技七级', 8: '专技八级', 9: '专技九级',
  10: '专技十级', 11: '专技十一级', 12: '专技十二级', 13: '专技十三级',
}

// Normalizes technical post level spellings such as "专业技术十级", "专技10级", "专10", "十级" -> "专技十级".
// Management ("管理*") and worker ("工勤*" / "技术工*") levels return null.
export function normalizeTechPostLevel(raw: unknown): string | null {
  if (raw == null) return null
  const text = String(raw).trim().replace(/\s+/g, '')
  if (!text) return null
  if (/管理|工勤|技术工|普通工|职员/.test(text)) return null
  const numMatch = text.match(/^(?:专业技术岗位?|专业技术|专技|专)?(\d{1,2})级?$/)
  if (numMatch) {
    const n = Number(numMatch[1])
    return levelToChinese[n] ?? null
  }
  const cnMatch = text.match(/^(?:专业技术岗位?|专业技术|专技|专)?(十三|十二|十一|十|[一二三四五六七八九])级?$/)
  if (cnMatch) {
    const n = chineseDigitLevel[cnMatch[1]]
    return n ? (levelToChinese[n] ?? null) : null
  }
  return null
}

// Numeric rank for comparing two technical post levels: higher rank means higher seniority (专技五级 > 专技八级).
export function techPostLevelRank(level: string | null): number | null {
  if (!level) return null
  const normalized = normalizeTechPostLevel(level)
  if (!normalized) return null
  for (const [n, label] of Object.entries(levelToChinese)) {
    if (label === normalized) return 100 - Number(n)
  }
  return null
}

export function normalizeSalaryGrade(raw: unknown): string | null {
  if (raw == null) return null
  const text = String(raw).trim().replace(/\s+/g, '')
  if (!text) return null
  const match = text.match(/^(?:薪级)?(\d{1,2})级?$/)
  if (match) return Number(match[1]) + '级'
  return text
}

export function salaryGradeRank(raw: unknown): number | null {
  const normalized = normalizeSalaryGrade(raw)
  if (!normalized) return null
  const match = normalized.match(/^(\d{1,2})级$/)
  return match ? Number(match[1]) : null
}

// 42-column annual payroll report layout (ported from desktop generateFromIntegrated.ts).
export const annualReportColumns: readonly string[] = [
  '序号',
  '姓名',
  '身份证号',
  '性别',
  '民族',
  '出生年月',
  '学历',
  '是否在编',
  '人员类别',
  '学科门类(选填)',
  '是否从事基础研究',
  '领取工资月数',
  '12月份是否在岗',
  '参加工作时间',
  '乡镇工作年限（年）',
  '工龄(年）',
  '不计算工龄的大专以上学龄（年）',
  '职务名称',
  '是否军转干部',
  '执行基本工资对应岗位',
  '执行基本工资对应岗位聘用起始时间',
  '薪级（含浮动薪级和浮动改固定薪级）',
  '是否属于义务教育教师',
  '是否属于护士或教师基本工资标准提高13%',
  '是否属于地质、测绘行业野外工作人员',
  '岗位工资（试用期工资）',
  '薪级工资',
  '岗位津贴',
  '生活补贴',
  '农村学校教师补贴',
  '基层卫技人员补贴',
  '奖励性绩效工资',
  '教龄津贴',
  '教龄津贴金额',
  '乡镇工作补贴（元/月）',
  '教师课后延时补贴（元/年）',
  '单位缴存的住房公积金（元/月）',
  '住房补贴 （元/月）',
  '上下班交通费补贴（元/月）',
  '公务用车改革补贴（元/月）',
  '备注',
  '说明',
]
