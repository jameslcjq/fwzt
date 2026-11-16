import { bureauMonthsEndingAt } from './monthly-status.js'

export type SchoolReportMode = 'api' | 'form'
export interface ReportModeLookup { get(schoolUid: string): SchoolReportMode | undefined }

export interface BureauSupervisionOptions {
  schoolReportModes?: readonly { schoolUid: string; mode: SchoolReportMode }[]
  deadline?: { dayOfMonth: number; timeZone: string }
}

export function configureBureauSupervision(options?: BureauSupervisionOptions) {
  const schoolReportModes = new Map<string, SchoolReportMode>()
  for (const { schoolUid, mode } of options?.schoolReportModes ?? []) {
    if (!schoolUid.trim() || schoolReportModes.has(schoolUid) || (mode !== 'api' && mode !== 'form')) {
      throw new Error('Invalid bureau school reporting mode')
    }
    schoolReportModes.set(schoolUid, mode)
  }
  const dayOfMonth = options?.deadline?.dayOfMonth
  const timeZone = options?.deadline?.timeZone
  if (dayOfMonth === undefined && timeZone === undefined) return { schoolReportModes, deadline: null }
  if (dayOfMonth === undefined || !Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31 || !timeZone) {
    throw new Error('A day of month and time zone are required for the bureau reporting deadline')
  }
  const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  return { schoolReportModes, deadline: { dayOfMonth, dateFormat } }
}

export function bureauReportingDeadline(config: NonNullable<ReturnType<typeof configureBureauSupervision>['deadline']>, now: number) {
  const parts = config.dateFormat.formatToParts(now)
  const getPart = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value
  const year = getPart('year')
  const month = getPart('month')
  const day = getPart('day')
  if (!year || !month || !day) throw new Error('Invalid bureau reporting calendar date')
  const currentMonth = year.padStart(4, '0') + '-' + month
  const requiredMonth = bureauMonthsEndingAt(currentMonth, 2)?.[0]
  if (!requiredMonth) throw new Error('Invalid bureau reporting calendar month')
  const lastDay = new Date(0)
  lastDay.setUTCFullYear(Number(year), Number(month), 0)
  const deadlineDay = Math.min(config.dayOfMonth, lastDay.getUTCDate())
  return {
    requiredMonth, deadlineDate: currentMonth + '-' + String(deadlineDay).padStart(2, '0'),
    daysOverdue: Math.max(0, Number(day) - deadlineDay),
  }
}
