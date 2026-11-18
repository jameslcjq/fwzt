// 学历与职级、薪级的口径归一，自工资报账桌面版 educationNormalize.ts、salaryLevelNormalize.ts 原样移植。
// 仅把两份文件里同名的私有辅助函数合并，规则未改。

type EducationGroup =
  | '博士后'
  | '博士'
  | '硕士'
  | '研究生'
  | '大学本科'
  | '大学肄业'
  | '大学专科'
  | '专科肄业'
  | '中专'
  | '高中'
  | '初中'
  | '小学'
  | '文盲或半文盲'
  | '其他'

const budgetEducationByGroup: Record<EducationGroup, string> = {
  博士后: '博士后',
  博士: '博士',
  硕士: '硕士',
  研究生: '研究生',
  // 预算口径本科＝「大学毕业」（桌面版 2026-07 按真实预算上报文件核对）。
  大学本科: '大学毕业',
  大学肄业: '大学肄业',
  大学专科: '专科毕业',
  专科肄业: '专科肄业',
  中专: '中专毕业',
  高中: '高中',
  初中: '初中',
  小学: '小学',
  文盲或半文盲: '文盲或半文盲',
  其他: '其他',
}

const educationGroupByValue = new Map<string, EducationGroup>(
  ([
    ['博士后', '博士后'],
    ['博士', '博士'],
    ['博士研究生', '博士'],
    ['硕士', '硕士'],
    ['硕士研究生', '硕士'],
    ['研究生', '研究生'],
    ['未获硕士学位的研究生', '研究生'],
    ['研究生班毕业', '研究生'],
    ['大学本科', '大学本科'],
    ['双学士学位大学本科', '大学本科'],
    ['学制为六年以上的大学本科', '大学本科'],
    ['大学毕业', '大学本科'],
    ['相当大学毕业', '大学本科'],
    ['本科', '大学本科'],
    ['本科毕业', '大学本科'],
    ['大学本科毕业', '大学本科'],
    ['大本', '大学本科'],
    ['国民教育大学本科', '大学本科'],
    ['全日制大学本科', '大学本科'],
    ['全日制本科', '大学本科'],
    ['大学肄业', '大学肄业'],
    ['大学专科和专科学校', '大学专科'],
    ['大学专科', '大学专科'],
    ['专科毕业', '大学专科'],
    ['相当专科毕业', '大学专科'],
    ['专科', '大学专科'],
    ['大专', '大学专科'],
    ['大专毕业', '大学专科'],
    ['全日制大专', '大学专科'],
    ['全日制专科', '大学专科'],
    ['专科肄业', '专科肄业'],
    ['中等专业学校和中等技术学校', '中专'],
    ['中师', '中专'],
    ['中师毕业', '中专'],
    ['中专毕业', '中专'],
    ['中专', '中专'],
    ['中技毕业', '中专'],
    ['中技', '中专'],
    ['相当中专或中技毕业', '中专'],
    ['中专或中技肄业', '中专'],
    ['技工学校', '中专'],
    ['技校毕业', '中专'],
    ['技校肄业', '中专'],
    ['技校', '中专'],
    ['高中', '高中'],
    ['普通高中', '高中'],
    ['高中毕业', '高中'],
    ['普通高中毕业', '高中'],
    ['职高毕业', '高中'],
    ['职高', '高中'],
    ['农业高中毕业', '高中'],
    ['相当高中毕业', '高中'],
    ['高中肄业', '高中'],
    ['初中', '初中'],
    ['初中毕业', '初中'],
    ['职业初中毕业', '初中'],
    ['农业初中毕业', '初中'],
    ['相当初中毕业', '初中'],
    ['初中肄业', '初中'],
    ['小学', '小学'],
    ['小学毕业', '小学'],
    ['相当小学毕业', '小学'],
    ['小学肄业', '小学'],
    ['文盲或半文盲', '文盲或半文盲'],
    ['文盲', '文盲或半文盲'],
    ['半文盲', '文盲或半文盲'],
    ['其他', '其他'],
  ] as Array<[string, EducationGroup]>).map(([key, value]) => [plain(key), value]),
)

const budgetEducationValues = new Set([
  '研究生',
  '博士后',
  '博士',
  '硕士',
  // 「大学本科」故意不在放行集：本科预算口径要统一成「大学毕业」，让它走分组映射。
  '大学毕业',
  '相当大学毕业',
  '大学肄业',
  '大学专科和专科学校',
  '专科毕业',
  '相当专科毕业',
  '专科肄业',
  '中等专业学校和中等技术学校',
  '中专毕业',
  '中技毕业',
  '相当中专或中技毕业',
  '中专或中技肄业',
  '技工学校',
  '技校毕业',
  '技校肄业',
  '高中',
  '高中毕业',
  '职高毕业',
  '农业高中毕业',
  '相当高中毕业',
  '高中肄业',
  '初中',
  '初中毕业',
  '职业初中毕业',
  '农业初中毕业',
  '相当初中毕业',
  '初中肄业',
  '小学',
  '小学毕业',
  '相当小学毕业',
  '小学肄业',
  '文盲或半文盲',
].map(plain))

export function normalizeEducationForCompare(value: unknown): string {
  const raw = text(value).replace(/^最高/, '')
  if (!raw) return ''
  return resolveEducationGroup(raw) ?? plain(raw)
}

export function normalizeEducationForBudget(value: unknown): string {
  const raw = text(value).replace(/^最高/, '')
  if (!raw) return ''
  if (budgetEducationValues.has(plain(raw))) return raw
  const group = resolveEducationGroup(raw)
  return group ? budgetEducationByGroup[group] : raw
}

export function educationRank(value: unknown): number {
  const group = resolveEducationGroup(value)
  if (group === '博士后') return 7
  if (group === '博士') return 6
  if (group === '硕士' || group === '研究生') return 5
  if (group === '大学本科' || group === '大学肄业') return 4
  if (group === '大学专科' || group === '专科肄业') return 3
  if (group === '中专') return 2
  if (group === '高中' || group === '初中' || group === '小学') return 1
  return 0
}

export function isEducationBucket(value: unknown, bucket: string): boolean {
  const group = normalizeEducationForCompare(value)
  if (bucket === '博士') return group === '博士' || group === '博士后'
  if (bucket === '硕士') return group === '硕士' || group === '研究生'
  if (bucket === '本科') return group === '大学本科' || group === '大学肄业'
  if (bucket === '大专') return group === '大学专科' || group === '专科肄业'
  if (bucket === '中专') return group === '中专'
  if (bucket === '高中及以下') return ['高中', '初中', '小学', '文盲或半文盲'].includes(group)
  return false
}

function resolveEducationGroup(value: unknown): EducationGroup | undefined {
  return educationGroupByValue.get(plain(text(value).replace(/^最高/, '')))
}

// ---- 职级、薪级 ----

const chineseDigits = new Map<string, number>([
  ['一', 1],
  ['二', 2],
  ['三', 3],
  ['四', 4],
  ['五', 5],
  ['六', 6],
  ['七', 7],
  ['八', 8],
  ['九', 9],
  ['十', 10],
  ['十一', 11],
  ['十二', 12],
  ['十三', 13],
  ['十四', 14],
  ['十五', 15],
  ['十六', 16],
  ['十七', 17],
  ['十八', 18],
  ['十九', 19],
  ['二十', 20],
])

const chineseByNumber = new Map([...chineseDigits.entries()].map(([key, value]) => [value, key]))

export type JobLevelKind = 'professional' | 'technicalWorker' | 'management' | 'unknown'

export type NormalizedJobLevel = {
  kind: JobLevelKind
  level: number
}

export function parseJobLevel(value: unknown): NormalizedJobLevel | undefined {
  const raw = text(value)
  if (!raw) return undefined
  const normalized = raw.replace(/\s+/g, '')
  const level = parseLevelNumber(normalized)
  if (!level) return undefined

  let kind: JobLevelKind = 'unknown'
  if (/专技|专业技术/.test(normalized)) kind = 'professional'
  else if (/技工|技术工|工勤|普技/.test(normalized)) kind = 'technicalWorker'
  else if (/管理|职员/.test(normalized)) kind = 'management'

  return { kind, level }
}

export function normalizeJobLevelForCompare(value: unknown): string {
  const parsed = parseJobLevel(value)
  if (!parsed) return plain(text(value))
  if (parsed.kind === 'unknown') return `LEVEL:${parsed.level}`
  return `${parsed.kind}:${parsed.level}`
}

export function jobLevelsEquivalent(left: unknown, right: unknown): boolean {
  const leftParsed = parseJobLevel(left)
  const rightParsed = parseJobLevel(right)
  if (!leftParsed || !rightParsed) {
    return plain(text(left)) === plain(text(right))
  }
  if (leftParsed.level !== rightParsed.level) return false
  return leftParsed.kind === rightParsed.kind || leftParsed.kind === 'unknown' || rightParsed.kind === 'unknown'
}

export function normalizeJobLevelForDisplay(value: unknown, fallback = ''): string {
  const parsed = parseJobLevel(value)
  if (!parsed) return text(value) || fallback
  const cn = chineseByNumber.get(parsed.level) ?? String(parsed.level)
  if (parsed.kind === 'professional') return `专技${cn}级`
  if (parsed.kind === 'technicalWorker') return `技术工${cn}级`
  if (parsed.kind === 'management') return `管理${cn}级`
  return `${cn}级`
}

export function parseSalaryGrade(value: unknown): number | undefined {
  const raw = text(value)
  if (!raw) return undefined
  const digit = raw.match(/\d+/)
  if (digit) {
    const parsed = Number(digit[0])
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return parseChineseNumber(raw.replace(/\s+/g, ''))
}

export function normalizeSalaryGradeForCompare(value: unknown): string {
  const grade = parseSalaryGrade(value)
  return grade ? String(grade) : plain(text(value))
}

export function salaryGradesEquivalent(left: unknown, right: unknown): boolean {
  return normalizeSalaryGradeForCompare(left) === normalizeSalaryGradeForCompare(right)
}

export function normalizeSalaryGradeForBudget(value: unknown): string {
  const grade = parseSalaryGrade(value)
  return grade ? `${grade}档` : text(value)
}

export function normalizeSalaryGradeForDisplay(value: unknown): string {
  const grade = parseSalaryGrade(value)
  return grade ? String(grade) : text(value)
}

function parseLevelNumber(value: string): number | undefined {
  const digit = value.match(/(\d{1,2})/)
  if (digit) {
    const parsed = Number(digit[1])
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return parseChineseNumber(value)
}

function parseChineseNumber(value: string): number | undefined {
  const matchedChinese = [...chineseDigits.keys()]
    .sort((left, right) => right.length - left.length)
    .find((item) => value.includes(item))
  return matchedChinese ? chineseDigits.get(matchedChinese) : undefined
}

function plain(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase()
}

function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).trim()
}
