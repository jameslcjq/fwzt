// Field definitions of the nine profile record kinds. Pure data, no Node imports: the server rules and the pages both read it,
// so a field, option or required flag is changed here once. Ported from travel-web/hr-profile-rules.cjs.
export type RecordKind = 'basic' | 'education' | 'credential' | 'registration' | 'employment' | 'title' | 'appointment' | 'teaching' | 'experience'
export type RecordStatus = 'draft' | 'confirmed' | 'voided'
export type DatePrecision = 'day' | 'month' | 'year' | 'unknown'
export type Department = 'hr' | 'academic'

export const definitions: Record<RecordKind, { label: string; department: Department; fields: string[]; required: string[] }> = {
  basic: { label: '基本资料', department: 'hr', fields: ['姓名', '身份证号码', '证件类型', '曾用名', '财政单位编码', '性别', '出生日期', '民族', '籍贯', '政治面貌', '入党时间', '联系电话', '现住址', '参加工作时间', '工作年限', '工作年限核定年份', '应计学龄', '进入教师行业时间', '本县入编时间', '进本单位时间', '核定工龄调整依据', '普通话等级', '单位名称', '备注'], required: ['姓名', '身份证号码'] },
  // 毕业院校 and 专业 may be blank (2026-11-18, Q2): the bureau's register sometimes leaves one out, and it is kept blank.
  education: { label: '学历经历', department: 'hr', fields: ['学习形式', '入学日期', '毕业日期', '学历', '学位', '毕业院校', '专业', '证书号', '取得状态', '核实状态'], required: ['学习形式', '学历', '取得状态', '核实状态'] },
  credential: { label: '教师资格', department: 'hr', fields: ['学段', '学科', '证书号码', '取得日期', '证书状态', '核实状态'], required: ['学段', '学科', '证书号码', '证书状态', '核实状态'] },
  registration: { label: '资格注册', department: 'hr', fields: ['资格记录号', '注册结论', '办理日期', '依据'], required: ['资格记录号', '注册结论'] },
  employment: { label: '编制与在岗', department: 'hr', fields: ['人员性质', '编制类别', '是否在编', '编制单位', '实际工作单位', '人员状态', '是否在岗', '岗位类别', '聘期内合同起止时间', '不在岗原因', '现在何处', '依据', '核实状态'], required: ['编制单位', '实际工作单位', '人员状态', '是否在岗'] },
  // 学科 may be blank when a staff member holds a non-teaching or ungraded title on the bureau register.
  title: { label: '职称资格', department: 'hr', fields: ['职称', '学科', '获得日期', '评审单位', '依据'], required: ['职称'] },
  appointment: { label: '岗位聘任', department: 'hr', fields: ['职务类别', '岗位职务', '岗位等级', '岗位等级聘用时间', '薪级', '任命单位', '批复文号', '是否兼任', '依据编号', '依据'], required: ['职务类别', '岗位职务', '是否兼任', '依据'] },
  teaching: { label: '任教安排', department: 'academic', fields: ['学期编号', '任教学校', '年级', '班级', '学科', '周课时', '安排类型', '是否班主任', '授课组', '课时归属', '核实状态'], required: ['学期编号', '任教学校', '班级', '学科', '周课时', '是否班主任', '核实状态'] },
  // 职务岗位 is optional (2026-11-18, Q4): the bureau's register lists only the work unit for each period.
  experience: { label: '工作履历', department: 'hr', fields: ['工作单位', '职务岗位', '经历类型', '说明', '核实状态'], required: ['工作单位', '核实状态'] },
}

export const recordKinds = Object.keys(definitions) as RecordKind[]
export const degreeRanks: Record<string, number> = { 博士研究生: 7, 硕士研究生: 6, 研究生: 6, 本科: 5, 大学本科: 5, 专科: 4, 大学专科: 4, 中专: 3, 高中: 2, 初中: 1 }

export const enumerations: Record<string, string[]> = {
  学习形式: ['全日制', '非全日制', '待确认'], 取得状态: ['已取得', '在读', '未取得'], 核实状态: ['已核实', '待核实'],
  是否兼任: ['是', '否'], 是否在编: ['是', '否', '待确认'], 是否在岗: ['是', '否', '待确认'], 是否班主任: ['是', '否'],
  课时归属: ['计入', '不计入'], 证书状态: ['有效', '撤销', '待确认'],
  // 2026-11-18 (A7): the post type of a person on duty, as on the bureau's 在编教职工基本信息登记表.
  岗位类别: ['教学岗', '行政岗', '工勤岗'],
  普通话等级: ['一级甲等', '一级乙等', '二级甲等', '二级乙等', '三级甲等', '三级乙等'],
}
// What the pages offer as choices: the closed lists above plus the degree levels the server accepts for 学历 and 人员状态.
export const fieldOptions: Record<string, string[]> = { ...enumerations, 学历: Object.keys(degreeRanks), 人员状态: ['在职', '退休', '调出', '其他'] }
export const dateFields = ['出生日期', '入党时间', '参加工作时间', '进入教师行业时间', '本县入编时间', '进本单位时间', '岗位等级聘用时间', '入学日期', '毕业日期', '取得日期', '获得日期', '办理日期']

export const ethnicGroups: readonly string[] = [
  '汉族', '蒙古族', '回族', '藏族', '维吾尔族', '苗族', '彝族', '壮族', '布依族', '朝鲜族',
  '满族', '侗族', '瑶族', '白族', '土家族', '哈尼族', '哈萨克族', '傣族', '黎族', '傈僳族',
  '佤族', '畲族', '高山族', '拉祜族', '水族', '东乡族', '纳西族', '景颇族', '柯尔克孜族', '土族',
  '达斡尔族', '仫佬族', '羌族', '布朗族', '撒拉族', '毛南族', '仡佬族', '锡伯族', '阿昌族', '普米族',
  '塔吉克族', '怒族', '乌孜别克族', '俄罗斯族', '鄂温克族', '德昂族', '保安族', '裕固族', '京族', '塔塔尔族',
  '独龙族', '鄂伦春族', '赫哲族', '门巴族', '珞巴族', '基诺族',
]


export const kindLabels: Record<RecordKind, string> = Object.fromEntries(
  (Object.keys(definitions) as RecordKind[]).map(kind => [kind, definitions[kind].label])) as Record<RecordKind, string>

// Fields hidden from everyday basic-profile forms: school finance code & unit name are inherited from the school,
// and 工作年限核定年份 is maintained automatically when 工作年限 is saved or imported.
export const hiddenBasicFields: readonly string[] = ['财政单位编码', '单位名称', '工作年限核定年份']
