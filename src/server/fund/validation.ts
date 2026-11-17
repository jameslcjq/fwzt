import { controlFields, fieldAppliesToStage, normalizeSchoolStage, stagePartsForSchoolStage, type StagePart } from './fields.js'

// Same rules as the legacy collect service (validation.js), used by the school page, the desktop write-back and the
// operator's data entry alike.
export const stageCountFields: Readonly<Record<StagePart, string>> = { kindergarten: 'kindergartenStudentCount', primary: 'primaryStudentCount', junior: 'juniorStudentCount', senior: 'seniorStudentCount' }
export const stageSubitemFields: Readonly<Record<StagePart, readonly string[]>> = {
  kindergarten: ['preschoolOneYearEndCount', 'nurseryEndCount'], primary: ['primaryInclusiveStudentCount', 'primaryBoardingStudentCount'],
  junior: ['juniorInclusiveStudentCount', 'juniorBoardingStudentCount'], senior: ['seniorInclusiveStudentCount', 'seniorBoardingStudentCount'],
}
const labels = new Map(controlFields.map(field => [field.key, field.label]))
const peopleSections = new Set(['people', 'stageDetail'])
const maxAmount = 100_000_000_000

export type Controls = Record<string, number | boolean | string>
export interface ValidationContext { stage?: unknown; scope?: 'full' | 'people' }
export interface ValidationResult { ok: boolean; errors: Record<string, string>; controls: Controls }
export interface SubmissionMeta { filler_name: string; filler_phone: string; note: string }

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(String(value).replaceAll(',', '').trim())
  return Number.isFinite(n) ? n : Number.NaN
}

export const toBool = (value: unknown): boolean => value === true || value === 1 || ['1', 'on', 'true', '是'].includes(value as string)

export function validateControls(raw: unknown, context: ValidationContext = {}): ValidationResult {
  const input = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const errors: Record<string, string> = {}
  const controls: Controls = {}
  const scope = context.scope === 'people' ? 'people' : 'full'
  const hasStage = Object.hasOwn(context, 'stage')
  const stage = hasStage ? normalizeSchoolStage(context.stage) : ''
  // An unknown stage must never let real data in; calls without a stage property are plain value checks.
  if (hasStage) {
    if (stage) controls.schoolStage = stage
    else errors.schoolStage = '学校学段未配置或不受支持，请联系管理员维护学校学段后再填报'
  }

  const amount = (key: string, label: string, required: boolean, allowNegative = false, integer = false): number | null => {
    const n = toNumber(input[key])
    if (n === null) { if (required) errors[key] = `${label}必填`; return required ? null : 0 }
    if (Number.isNaN(n)) { errors[key] = `${label}必须是数字`; return null }
    if (!allowNegative && n < 0) { errors[key] = `${label}不能为负`; return null }
    if (Math.abs(n) > maxAmount) { errors[key] = `${label}超出合理范围`; return null }
    if (integer) { if (!Number.isInteger(n)) { errors[key] = `${label}必须是整数`; return null } return n }
    return Math.round(n * 100) / 100
  }

  for (const field of controlFields) {
    if ((scope === 'people' && !peopleSections.has(field.section)) || !fieldAppliesToStage(field, stage)) {
      if (field.type === 'number') controls[field.key] = 0
      else { controls[field.key] = false; for (const extra of field.amounts ?? []) controls[extra.key] = 0 }
      continue
    }
    if (field.type === 'number') {
      const value = amount(field.key, field.label, field.required === true, field.allowNegative === true, field.integer === true)
      if (value !== null) controls[field.key] = value
    } else {
      const on = toBool(input[field.key])
      controls[field.key] = on
      for (const extra of field.amounts ?? []) {
        if (!on) { controls[extra.key] = 0; continue }
        const value = amount(extra.key, extra.label, true)
        if (value !== null) controls[extra.key] = value
      }
    }
  }

  const setError = (key: string, message: string) => { errors[key] ??= message }
  const num = (key: string): number | undefined => typeof controls[key] === 'number' ? controls[key] : undefined
  const teacher = num('teacherCount'), staff = num('staffCount')
  if (teacher !== undefined && staff !== undefined && teacher > staff) setError('teacherCount', '教学人员不能大于年末在职教职工')

  if (stage) {
    const parts = stagePartsForSchoolStage(stage)
    const counts = parts.map(part => num(stageCountFields[part]))
    const students = num('studentCount')
    if (counts.every(count => count !== undefined) && students !== undefined) {
      const total = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0)
      if (total !== students) setError('studentCount', `年末学生数合计必须等于各适用学段学生数之和（当前明细合计 ${total}）`)
    }
    for (const part of parts) {
      const stageTotal = num(stageCountFields[part])
      if (stageTotal === undefined) continue
      for (const key of stageSubitemFields[part]) {
        const value = num(key)
        if (value !== undefined && value > stageTotal) setError(key, `${labels.get(key)}不能大于${labels.get(stageCountFields[part])}`)
      }
    }
  }
  return { ok: Object.keys(errors).length === 0, errors, controls }
}

export function validateMeta(raw: unknown): { ok: boolean; errors: Record<string, string>; meta: SubmissionMeta } {
  const input = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const errors: Record<string, string> = {}
  const name = String(input.filler_name ?? '').trim()
  const phone = String(input.filler_phone ?? '').trim()
  if (!name) errors.filler_name = '填表人姓名必填'
  if (!/^1\d{10}$/.test(phone)) errors.filler_phone = '请输入 11 位手机号'
  return { ok: Object.keys(errors).length === 0, errors, meta: { filler_name: name.slice(0, 50), filler_phone: phone, note: String(input.note ?? '').trim().slice(0, 500) } }
}

export function validateSubmission(raw: unknown, context: ValidationContext = {}) {
  const controls = validateControls(raw, context)
  const meta = validateMeta(raw)
  return { ok: controls.ok && meta.ok, errors: { ...controls.errors, ...meta.errors }, controls: controls.controls, meta: meta.meta }
}
