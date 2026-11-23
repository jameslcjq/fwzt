// Registry of the school-side pages. Adding or changing a page is a change to this list only: who may open it
// (roles), which licensed module it belongs to, and its name. A school without any licence claim shows every page the
// role allows (modules is undefined); a licensed school shows only pages whose module is currently active.
export type SchoolPageKey = 'people' | 'records' | 'payroll' | 'travel' | 'invoice' | 'assessment' | 'teaching' | 'specialties' | 'timetable' | 'verification' | 'import' | 'basicInfo' | 'staffInfo' | 'evidence' | 'accounts' | 'stats'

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
  { key: 'import', group: '人事', label: '初始化', description: '批量上传表格自动识别合并，一键建立本校人事档案。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'records', group: '人事', label: '人事档案', description: '按人员查看和维护基本资料、学历、资格、编制、职称、聘任等档案，并可切换查看和维护本学期任课情况。', module: 'hr',
    roles: ['school_hr', 'school_admin', 'school_academic'] },
  { key: 'basicInfo', group: '人事', label: '在编教职工基本信息登记表', description: '根据人事档案实时生成在编教职工基本信息登记表电子表格视图，并导出 Excel。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'staffInfo', group: '人事', label: '事业单位工作人员信息表', description: '根据人事档案实时生成事业单位工作人员信息表电子表格视图，并导出 Excel。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'assessment', group: '人事', label: '年度考核', description: '按年度登记本校人员的考核等次，实时预览并导出年度考核结果登记表 Excel。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'specialties', group: '人事', label: '专职教师', description: '维护本校各学科专职教师（每人限设一个专职学科），用于专职教师统计导出与智能排课默认筛选。', module: 'hr',
    roles: ['school_academic', 'school_hr', 'school_admin'] },
  { key: 'timetable', group: '人事', label: '智能排课', description: '设置作息节次、教学任务与排课规则，一键自动排课（CSP+遗传算法）、红黄绿拖拽微调、导出班级/教师/全校总课表，并自动生成本学期任课情况。', module: 'hr',
    roles: ['school_academic', 'school_hr', 'school_admin'] },
  { key: 'stats', group: '人事', label: '统计分析', description: '本校人事信息的 17 张统计报表和自定义透视，可导出 Excel。', module: 'hr',
    roles: ['school_hr', 'school_admin'] },
  { key: 'payroll', group: '工资', label: '工资管理', description: '导入财政工资明细表、沿用上月生成本月并手工微调、发布教师工资条、人薪核对、查看只读人事信息及生成工资年报。', module: 'hr',
    roles: ['school_finance'] },
  { key: 'travel', group: '差旅', label: '差旅登记', description: '查看、编辑、删除本校差旅登记并管理教师扫码登记二维码（差旅由教师扫码提交，打印在工资报账软件里完成）。', module: 'travel',
    roles: ['school_finance', 'school_admin'] },
  { key: 'invoice', group: '发票', label: '发票登记', description: '登记本校发票，财务处理与终审，上传附件；小程序和工资报账软件里办理的也在这里。', module: 'invoice',
    roles: ['school_finance'] },
  // module '' : not tied to a licensed module, so a school can always manage its own accounts.
  { key: 'accounts', group: '管理', label: '本校账号', description: '给本校人员建账号、改岗位、重置密码、停用账号。', module: '',
    roles: ['school_admin'] },
]

export const pageGroups: readonly SchoolPageGroup[] = ['人事', '工资', '差旅', '发票', '管理']

// The post an account acts in on a page: the first of the page's roles (listed most relevant first) that the account holds.
export function actingRoleFor(page: SchoolPage, held: readonly string[]): string | undefined {
  return page.roles.find(role => held.includes(role))
}

export function visibleSchoolPages(roles: readonly string[], modules: readonly string[] | undefined): SchoolPage[] {
  return schoolPages.filter(page => page.roles.some(role => roles.includes(role)) && (modules === undefined || page.module === '' || modules.includes(page.module)))
}
