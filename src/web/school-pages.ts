// Registry of the school-side pages. Adding or changing a page is a change to this list only: who may open it
// (roles), which licensed module it belongs to, and its name. A school without any licence claim shows every page the
// role allows (modules is undefined); a licensed school shows only pages whose module is currently active.
export type SchoolPageKey = 'people' | 'records' | 'payroll' | 'travel' | 'invoice' | 'assessment' | 'terms' | 'verification' | 'import' | 'evidence' | 'bindings' | 'mypay' | 'accounts' | 'stats'

export type SchoolPageGroup = '人事' | '工资' | '差旅' | '发票' | '管理'

export interface SchoolPage {
  key: SchoolPageKey
  // The navigation section the page sits under.
  group: SchoolPageGroup
  label: string
  description: string
  module: string
  roles: readonly string[]
}

export const schoolPages: readonly SchoolPage[] = [
  { key: 'records', group: '人事', label: '人事档案', description: '按人员查看和维护基本资料、学历、资格、编制、职称、聘任等档案，保留每次修改的历史。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic', 'school_finance'] },
  { key: 'assessment', group: '人事', label: '年度考核', description: '按年度登记本校人员的考核等次，保留每次修改的历史。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic', 'school_finance'] },
  { key: 'terms', group: '人事', label: '教务学期', description: '维护本校教务学期，供任教安排选择已启用学期。', module: 'hr',
    roles: ['school_academic', 'school_admin', 'school_hr'] },
  { key: 'verification', group: '人事', label: '教师核对', description: '查看档案核对进度，并逐条标记核对状态。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic'] },
  { key: 'import', group: '人事', label: '登记表导入导出', description: '按教育局格式导出在编教职工登记表、年度考核登记表，或把填好的表导入人事档案。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'evidence', group: '人事', label: '岗位依据', description: '登记岗位依据编号，并维护审批状态。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic', 'school_finance'] },
  { key: 'travel', group: '差旅', label: '差旅登记', description: '登记和查看本校差旅，设置扫码登记二维码；打印在工资报账软件里完成。', module: 'travel',
    roles: ['school_admin', 'school_hr', 'school_finance'] },
  { key: 'invoice', group: '发票', label: '发票登记', description: '登记本校发票，财务处理与终审，上传附件；小程序和工资报账软件里办理的也在这里。', module: 'invoice',
    roles: ['school_finance', 'school_admin', 'school_hr'] },
  { key: 'stats', group: '人事', label: '统计分析', description: '本校人事信息的 17 张统计报表和自定义透视，可导出 Excel。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic', 'school_finance'] },
  // module '' : not tied to a licensed module, so a school can always manage its own accounts.
  { key: 'accounts', group: '管理', label: '本校账号', description: '给本校人员建账号、改岗位、重置密码、停用账号。', module: '',
    roles: ['school_admin'] },
  { key: 'mypay', group: '工资', label: '我的工资', description: '查看学校发布的、属于你本人的工资记录。', module: 'hr',
    roles: ['teacher', 'school_hr', 'school_admin', 'school_academic', 'school_finance', 'approver'] },
  { key: 'bindings', group: '人事', label: '账号与人员', description: '把登录账号对应到本校人员，对应后本人可在“我的工资”里查看自己的工资。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'payroll', group: '工资', label: '工资发布与人员快照', description: '上传工资软件导出的发布文件并发布；生成工资办理月份的人员快照。', module: 'hr',
    roles: ['school_finance', 'school_admin'] },
]

export const pageGroups: readonly SchoolPageGroup[] = ['人事', '工资', '差旅', '发票', '管理']

// The post an account acts in on a page: the first of the page's roles (listed most relevant first) that the account holds.
export function actingRoleFor(page: SchoolPage, held: readonly string[]): string | undefined {
  return page.roles.find(role => held.includes(role))
}

export function visibleSchoolPages(roles: readonly string[], modules: readonly string[] | undefined): SchoolPage[] {
  return schoolPages.filter(page => page.roles.some(role => roles.includes(role)) && (modules === undefined || page.module === '' || modules.includes(page.module)))
}
