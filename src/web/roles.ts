// Post names shown on the pages, and the shape of one post when editing an account.
export interface GrantRow { scope: 'school' | 'region' | 'district' | 'platform'; role: string; schoolUid?: string | null; districtUid?: string | null }

export const roleLabels: Record<string, string> = {
  school_admin: '学校管理员', school_hr: '人事', school_academic: '教务', school_finance: '工资', school_cashier: '现金', school_ledger: '总账', school_travel: '差旅', school_invoice: '发票', teacher: '教师', approver: '审批',
  bureau_admin: '教育局管理员', bureau_operator: '教育局报表操作员', fund_admin: '经费年报管理员', fund_operator: '经费年报操作员',
  bureau_viewer: '教育局浏览员（全县）', district_viewer: '片区浏览员', platform_admin: '平台管理员',
}
