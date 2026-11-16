// Pure rules of the travel registration, ported from travel-web/server.js (normalizeLine, validateApplicationPayload,
// defaultHotelNights). Travel is registration-and-print only: no approval flow, every application is "registered".
// Messages are kept identical to the legacy ones.
export const maxTripLines = 50

const num = (value: unknown) => { const n = Number(value); return Number.isFinite(n) ? n : 0 }
export const money = (value: unknown) => Math.round(num(value) * 100) / 100
const str = (value: unknown) => String(value ?? '').trim()

export interface TravelSettings { unitName?: string; defaultTransport?: string; defaultAllowanceStandard?: string; [key: string]: string | undefined }

export interface TripLine {
  travel_date: string; start_place: string; end_place: string; purpose: string; days: number; allowance_standard: number; allowance_amount: number
  transport_fee: number; hotel_fee: number; hotel_nights: number; meal_allowance: number; city_transport_fee: number; insurance_fee: number
  ticket_fee: number; meeting_fee: number; line_amount: number; sort_order: number
}

export interface ApplicationHeader {
  unit_name: string; applicant_name: string; department: string; transport: string; traveler_count: number; remark: string; total_days: number; total_amount: number
}

// A trip with a night away defaults to days - 1 nights; a same-day return has none. A value typed on the form wins.
export function defaultHotelNights(line: Record<string, unknown>): number {
  const raw = line.hotel_nights
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const value = Number(raw)
    if (Number.isFinite(value) && value >= 0) return value
  }
  const days = Number(line.days)
  return Number.isFinite(days) ? Math.max(days - 1, 0) : 0
}

export function normalizeLine(line: Record<string, unknown>, index: number, settings: TravelSettings, today: string): TripLine {
  const days = Math.max(0, num(line.days || 1))
  // An explicit 0 means "no old-style allowance" (it is split into meal and city transport allowance): `??`, not `||`.
  const standard = num(line.allowance_standard ?? settings.defaultAllowanceStandard ?? 0)
  const item = {
    travel_date: str(line.travel_date) || today, start_place: str(line.start_place), end_place: str(line.end_place), purpose: str(line.purpose), days,
    allowance_standard: standard, allowance_amount: money(days * standard), transport_fee: money(line.transport_fee), hotel_fee: money(line.hotel_fee),
    hotel_nights: defaultHotelNights(line), meal_allowance: money(line.meal_allowance), city_transport_fee: money(line.city_transport_fee),
    insurance_fee: money(line.insurance_fee), ticket_fee: money(line.ticket_fee), meeting_fee: money(line.meeting_fee), sort_order: index + 1, line_amount: 0,
  }
  item.line_amount = money(item.allowance_amount + item.transport_fee + item.hotel_fee + item.meal_allowance + item.city_transport_fee + item.insurance_fee +
    item.ticket_fee + item.meeting_fee)
  return item
}

export function validateApplication(payload: Record<string, unknown>, settings: TravelSettings, today: string): { app: ApplicationHeader; lines: TripLine[] } {
  const app = {
    unit_name: str(payload.unit_name) || settings.unitName || '', applicant_name: str(payload.applicant_name), department: str(payload.department),
    transport: str(payload.transport) || settings.defaultTransport || '',
    // One traveller count per application, at least 1: meal and city transport allowance are per head, the rest is as spent.
    traveler_count: Math.max(1, Math.round(num(payload.traveler_count)) || 1), remark: str(payload.remark), total_days: 0, total_amount: 0,
  }
  if (!app.unit_name) throw new Error('缺少工作单位')
  if (!app.applicant_name) throw new Error('缺少出差人')
  const raw = Array.isArray(payload.lines) ? payload.lines as Record<string, unknown>[] : []
  if (raw.length > maxTripLines) throw new Error(`出差明细不能超过${maxTripLines}条`)
  const lines = raw.map((line, index) => normalizeLine(line && typeof line === 'object' ? line : {}, index, settings, today))
  if (!lines.length) throw new Error('至少填写一条出差明细')
  lines.forEach((line, index) => {
    const prefix = `第${index + 1}条明细`
    if (!line.travel_date) throw new Error(`${prefix}缺少日期`)
    if (!line.start_place) throw new Error(`${prefix}缺少起点`)
    if (!line.end_place) throw new Error(`${prefix}缺少讫点`)
    if (!line.purpose) throw new Error(`${prefix}缺少事由`)
    if (line.days <= 0) throw new Error(`${prefix}天数必须大于0`)
  })
  app.total_days = money(lines.reduce((sum, line) => sum + line.days, 0))
  app.total_amount = money(lines.reduce((sum, line) => sum + line.line_amount, 0))
  return { app, lines }
}
