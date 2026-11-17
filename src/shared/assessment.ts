// Annual assessment (年度考核) of school staff. Pure data shared by the server and the pages: change the list of grades here once.
// The grades follow the education bureau's registration form; "不确定等次" covers staff who are not graded that year.
export const assessmentGrades = ['优秀', '合格', '基本合格', '不合格', '不确定等次'] as const
export type AssessmentGrade = typeof assessmentGrades[number]
export const isAssessmentGrade = (value: unknown): value is AssessmentGrade => typeof value === 'string' && (assessmentGrades as readonly string[]).includes(value)
export const isAssessmentYear = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 2000 && (value as number) <= 2200
