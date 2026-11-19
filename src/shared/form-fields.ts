// Field definitions for the nine profile record kinds plus form-presentation. Pure data, no Node imports: server rules and pages
// read the same definitions, so field options, required flags and source columns are defined once and reused by the form registry.
export type FormColumnType = 'text' | 'number' | 'date' | 'dateMonth' | 'select' | 'image'

export interface FormColumn {
  id: string
  title: string
  from: string // HR source in 'kind.field' form, a system source, or '—' when the HR system does not hold it
  type?: FormColumnType
  required?: boolean
  items?: readonly string[]
  maximum?: number
  minimum?: number
  suffix?: string
  unit?: string
  notes?: string
}

export const commonFields = [
  { id: 'seq', title: '序号', from: '—', type: 'number' as const },
  { id: 'school', title: '学校名称', from: '—', type: 'text' as const },
  { id: 'name', title: '姓名', from: '姓名', type: 'text' as const, required: true },
  { id: 'job', title: '职务、岗位', from: 'appointment.岗位职务', type: 'text' as const },
  { id: 'gender', title: '性别', from: 'basic.性别', type: 'select' as const, items: ['男', '女'] },
  { id: 'ethnicity', title: '民族', from: 'basic.民族', type: 'text' as const },
  { id: 'birth', title: '出生日期', from: 'basic.出生日期', type: 'dateMonth' as const },
  { id: 'workStart', title: '参加工作时间', from: 'basic.参加工作时间', type: 'dateMonth' as const },
  { id: 'political', title: '政治面貌', from: 'basic.政治面貌', type: 'text' as const },
  { id: 'partyJoined', title: '入党时间', from: 'basic.入党时间', type: 'dateMonth' as const },
  { id: 'phone', title: '联系电话', from: 'basic.联系电话', type: 'text' as const },
  { id: 'address', title: '现住址', from: 'basic.现住址', type: 'text' as const },
  { id: 'degree', title: '最高学历', from: 'education.学历', type: 'select' as const, items: ['博士研究生', '硕士研究生', '研究生', '本科', '大学本科', '专科', '大学专科', '中专', '高中', '初中'] },
  { id: 'graduation', title: '毕业院校及专业', from: 'education.毕业院校', type: 'text' as const },
  { id: 'title', title: '职称', from: 'title.职称', type: 'text' as const },
  { id: 'putonghua', title: '普通话等级', from: 'basic.普通话等级', type: 'select' as const, items: ['一级甲等', '一级乙等', '二级甲等', '二级乙等', '三级甲等', '三级乙等'] },
  { id: 'establishmentSchool', title: '编制单位', from: 'employment.编制单位', type: 'text' as const },
  { id: 'remark', title: '备注', from: 'basic.备注', type: 'text' as const },
  { id: 'image', title: '照片', from: '—', type: 'image' as const },
]

const assessment: FormColumn[] = [
  { id: 'grade', title: '考核等次', from: '考核等次', type: 'select', items: ['优秀', '合格', '基本合格', '不合格', '不确定等次'], required: true, notes: '年度考核结果' },
  { id: 'assessmentRemark', title: '考核备注', from: '考核备注', type: 'text' },
]
const basicInfo: FormColumn[] = [
  { id: 'staffingNature', title: '编制类型', from: 'employment.人员性质', type: 'text', notes: '在编教职工基本信息登记表的编制信息' },
]

export const formFieldDefinitions: Record<string, { label: string; columns: FormColumn[] }> = {
  master: { label: '人事档案总表', columns: [...commonFields, ...basicInfo] },
  basicInfo: { label: '在编教职工基本信息登记表', columns: [...commonFields, ...basicInfo] },
  staffInfo: { label: '事业单位工作人员信息表', columns: [...commonFields, ...basicInfo] },
  payrollRoster: { label: '在职人员工资花名册', columns: [...commonFields] },
  assessment: { label: '年度考核结果登记表', columns: [...commonFields.slice(0, 3), assessment[0], ...commonFields.slice(3), assessment[1]] },
}

export const columnTypes: FormColumnType[] = ['text', 'number', 'date', 'dateMonth', 'select', 'image']
