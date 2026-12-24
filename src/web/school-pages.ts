// Registry of the school-side pages. Adding or changing a page is a change to this list only: who may open it
// (roles), which licensed module it belongs to, and its name. A school without any licence claim shows every page the
// role allows (modules is undefined); a licensed school shows only pages whose module is currently active.
export type SchoolPageKey = 'people' | 'records' | 'payroll' | 'travel' | 'invoice' | 'reimburseArchived' | 'reimburseBank' | 'reimburseSubject' | 'reimburseSettings' | 'icbcPayroll' | 'assessment' | 'teaching' | 'specialties' | 'timetable' | 'verification' | 'import' | 'basicInfo' | 'staffInfo' | 'evidence' | 'accounts' | 'stats'

export type SchoolPageGroup = '人事' | '报账' | '工资' | '管理'

export interface SchoolPage {
  key: SchoolPageKey
  // The navigation section the page sits under.
  group: SchoolPageGroup
  label: string
  description: string
  module: string | readonly string[]
  roles: readonly string[]
  spacerBefore?: boolean
}

export const schoolPages: readonly SchoolPage[] = [
  { key: 'import', group: '人事', label: '初始化', description: '批量上传表格自动识别合并，一键建立本校人事档案。', module: 'hr',
    roles: ['school_hr'] },
  { key: 'records', group: '人事', label: '人事档案', description: '按人员查看和维护基本资料、学历、资格、编制、职称、聘任等档案，并可切换查看和维护本学期任课情况。', module: 'hr',
    roles: ['school_hr', 'school_academic'] },
  { key: 'basicInfo', group: '人事', label: '在编教职工基本信息登记表', description: '根据人事档案实时生成在编教职工基本信息登记表电子表格视图，并导出 Excel。', module: 'hr',
    roles: ['school_hr'] },
  { key: 'staffInfo', group: '人事', label: '事业单位工作人员信息表', description: '根据人事档案实时生成事业单位工作人员信息表电子表格视图，并导出 Excel。', module: 'hr',
    roles: ['school_hr'] },
  { key: 'assessment', group: '人事', label: '年度考核', description: '按年度登记本校人员的考核等次，实时预览并导出年度考核结果登记表 Excel。', module: 'hr',
    roles: ['school_hr'] },
  { key: 'specialties', group: '人事', label: '专职教师', description: '维护本校各学科专职教师（每人限设一个专职学科），用于专职教师统计导出与智能排课默认筛选。', module: 'hr',
    roles: ['school_academic'] },
  { key: 'timetable', group: '人事', label: '智能排课', description: '设置作息节次、教学任务与排课规则，一键自动排课（CSP+遗传算法）、红黄绿拖拽微调、导出班级/教师/全校总课表，并自动生成本学期任课情况。', module: 'hr',
    roles: ['school_academic'] },
  { key: 'stats', group: '人事', label: '统计分析', description: '本校人事信息的 17 张统计报表和自定义透视，可导出 Excel。', module: 'hr',
    roles: ['school_hr'] },
  { key: 'invoice', group: '报账', label: '发票登记', description: '现金岗登记发票、上传 PDF/OFD 电子发票或同步手机扫码发票；总账岗复核并勾选生成报账表（支持分批报销）。', module: 'invoice',
    roles: ['school_cashier', 'school_ledger', 'school_invoice'] },
  { key: 'reimburseArchived', group: '报账', label: '已报发票', description: '默认按年度查看所有报账批次，总账岗打印报账明细表与报销凭证（支持 A4 白纸连打）、下载 13 列财政导入表或撤销批次。', module: ['invoice', 'travel'],
    roles: ['school_ledger', 'school_cashier', 'school_invoice', 'school_travel'] },
  { key: 'travel', group: '报账', label: '差旅报账', description: '现金岗查看、编辑、初审差旅登记与四联单套打；总账岗勾选生成差旅报账批次。', module: 'travel',
    roles: ['school_cashier', 'school_ledger', 'school_travel'] },
  { key: 'reimburseBank', group: '报账', label: '银行账号', description: '维护发票与差旅共用的收款人、开户行和银行账号字典，支持 Excel 导入导出。', module: ['invoice', 'travel'],
    roles: ['school_cashier', 'school_ledger', 'school_invoice', 'school_travel'] },
  { key: 'reimburseSubject', group: '报账', label: '记账科目', description: '维护本校报账记账科目、部门经济分类编码、常用置顶与默认摘要，支持 Excel 导入导出。', module: ['invoice', 'travel'],
    roles: ['school_ledger', 'school_cashier', 'school_invoice', 'school_travel'] },
  { key: 'reimburseSettings', group: '报账', label: '设置', description: '集中管理报账明细与报销凭证的打印设置与模板编辑、差旅四联单模板与打印设置、差旅默认参数与扫码二维码。', module: ['invoice', 'travel'],
    roles: ['school_ledger', 'school_cashier', 'school_invoice', 'school_travel'] },
  { key: 'icbcPayroll', group: '报账', label: '工资代发', description: '管理本校教职工工行储蓄卡库，上传各科室原样工作量表生成工行批量代发 .xls 并套打报销单与审核监督表。', module: ['invoice', 'travel'],
    roles: ['school_cashier', 'school_ledger', 'school_invoice', 'school_travel'], spacerBefore: true },
  { key: 'payroll', group: '工资', label: '工资管理', description: '导入财政工资明细表、沿用上月生成本月并手工微调、发布教师工资条、人薪核对及查看只读人事信息。', module: 'hr',
    roles: ['school_finance'] },
  // module '' : not tied to a licensed module, so a school can always manage its own accounts.
  { key: 'accounts', group: '管理', label: '本校账号', description: '给本校人员建账号、改岗位、重置密码、停用账号。', module: '',
    roles: ['school_admin'] },
]

export const pageGroups: readonly SchoolPageGroup[] = ['人事', '报账', '工资', '管理']

// The post an account acts in on a page: the first of the page's roles (listed most relevant first) that the account holds.
export function actingRoleFor(page: SchoolPage, held: readonly string[]): string | undefined {
  return page.roles.find(role => held.includes(role))
}

function expandModuleAliases(mod: string): readonly string[] {
  return mod === 'hr' ? ['hr', 'academic', 'verify'] : [mod]
}

function pageModuleList(module: string | readonly string[]): readonly string[] {
  if (Array.isArray(module)) return module.flatMap(expandModuleAliases)
  return module === '' ? [] : expandModuleAliases(module as string)
}

export function visibleSchoolPages(roles: readonly string[], modules: readonly string[] | undefined): SchoolPage[] {
  return schoolPages.filter(page => {
    if (!page.roles.some(role => roles.includes(role))) return false
    if (modules === undefined) return true
    const required = pageModuleList(page.module)
    return required.length === 0 || required.some(mod => modules.includes(mod))
  })
}

export function isSchoolPageReadOnly(
  page: SchoolPage,
  activeModules: readonly string[] | undefined,
  expiredModules: readonly string[] | undefined,
): boolean {
  const required = pageModuleList(page.module)
  if (!required.length || !expiredModules?.length) return false
  if (activeModules && required.some(mod => activeModules.includes(mod))) return false
  return required.some(mod => expiredModules.includes(mod))
}
