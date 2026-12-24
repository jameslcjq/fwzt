// 两张学校纸质样表（学校报销单、财务支出审核监督表）渲染（移植自工资报账桌面端）。
import {
  escapeFormHtml as esc,
  lastPlaceSegment,
  printedAmount as amt,
  printedValue as v,
  printedValueFit as vFit,
  rmbUpper,
  toFiniteNumber as num,
} from './travel-form-primitives'

export type SchoolFormType = 'school-expense' | 'school-audit'

export interface TravelPrintTripLine {
  travel_date: string
  start_place: string
  end_place: string
  purpose: string
  days: number
  hotel_nights?: number | null
  allowance_standard?: number
  allowance_amount: number
  transport_fee: number
  hotel_fee: number
  meal_allowance: number
  city_transport_fee: number
  insurance_fee: number
  ticket_fee: number
  meeting_fee: number
  line_amount?: number
  sort_order?: number
}

export interface TravelPrintApplication {
  uid: string
  application_no: string
  school_id: string
  school_name?: string
  unit_name: string
  applicant_name: string
  department?: string
  transport?: string
  traveler_count?: number
  status?: string
  total_days: number
  total_amount: number
  remark?: string
  created_at?: string
  submitted_at?: string
  lines: TravelPrintTripLine[]
}

export interface TravelPrintSchoolSettings {
  unitName?: string
  approvalTitle?: string
  reimbursementTitle?: string
  defaultTransport?: string
  reimbursementSubject?: string
}

const travelerCount = (app: TravelPrintApplication): number => {
  const value = Math.round(num(app.traveler_count))
  return Number.isFinite(value) && value >= 1 ? value : 1
}

export const travelDateParts = (travelDate: unknown, days: unknown): { start: string[]; end: string[] } => {
  const start = String(travelDate || '').split('-')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(travelDate || ''))) return { start, end: start }
  const duration = Number(days)
  if (!Number.isInteger(duration) || duration < 1) return { start, end: start }

  const date = new Date(Date.UTC(Number(start[0]), Number(start[1]) - 1, Number(start[2])))
  if (
    date.getUTCFullYear() !== Number(start[0]) ||
    date.getUTCMonth() !== Number(start[1]) - 1 ||
    date.getUTCDate() !== Number(start[2])
  ) return { start, end: start }

  date.setUTCDate(date.getUTCDate() + duration - 1)
  const end = [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ]
  return { start, end }
}

export const schoolFormCss = `
@page schoolForm { size: A4 landscape; margin: 12mm; }
.school-form { page: schoolForm; width: 225mm; box-sizing: border-box; margin: 0 auto; padding: 4.05mm 0; color:#000; background:#fff; font: 11.33px "Microsoft YaHei", "微软雅黑", "Microsoft YaHei UI", sans-serif; break-after: page; white-space: nowrap; }
.school-form:last-child { break-after: auto; }
.school-form h1 { text-align:center; font: bold 21.85px "Microsoft YaHei", "微软雅黑", "Microsoft YaHei UI", sans-serif; margin: 0 0 6.48mm; letter-spacing: 2.43px; }
.school-form .sf-meta, .school-form .sf-footer { display:flex; justify-content:space-between; margin: 2.43mm 0; }
.school-form table { width:100%; border-collapse:collapse; table-layout:fixed; }
.school-form td, .school-form th { border:1px solid #000; padding: 0.81mm 0.84mm; font-weight:normal; text-align:center; white-space:nowrap; }
.school-form .sf-sign td { height: 8.24mm; }
.school-form .sf-reason td { height: 5.63mm; }
.school-form .sf-trip td { height: 3.94mm; }
.school-form .sf-trip .sf-money { white-space:nowrap; font-size:9.71px; padding:0.41mm 0.42mm; }
.school-form .sf-total td { height: 3.94mm; }
.school-form .sf-upper-cell { position: relative; }
.school-form .sf-upper-digits {
  position: absolute;
  right: calc(var(--sf-upper-right, 5.06mm) - var(--sf-upper-slot, 11.8mm) / 2);
  top: 10mm;
  display: flex;
  flex-direction: row;
}
.school-form .sf-upper-slot {
  display: inline-block;
  width: var(--sf-upper-slot, 11.8mm);
  text-align: center;
}
.school-form .sf-shift-reason td.sf-reason-cell { position: relative; left: 29.49mm; top: var(--sf-body-top, 0mm); }
.school-form .sf-reason td.sf-amount-cell { position: relative; top: var(--sf-body-top, 0mm); }
.school-form .sf-trip td { position: relative; left: var(--sf-trip-left, 25.28mm); top: calc(var(--sf-body-top, 0mm) + 1.98mm); }
.school-form .sf-total td { position: relative; top: calc(var(--sf-body-top, 0mm) + 1.98mm); }
.school-form td.sf-c-start-date { position: relative; left: calc(var(--sf-trip-left, 25.28mm) + 0.85mm); }
.school-form td.sf-c-start-day { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 0.15mm); }
.school-form td.sf-c-start-place { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 1mm); }
.school-form td.sf-c-end-date, .school-form td.sf-c-end-day { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 4mm); }
.school-form td.sf-c-end-place { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 5mm); }
.school-form td.sf-c-persons { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 8.34mm); }
.school-form td.sf-c-days { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 8mm); }
.school-form td.sf-c-meal { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 11.69mm); }
.school-form td.sf-c-transport { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 7.15mm); }
.school-form td.sf-c-hotel { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 9.99mm); }
.school-form td.sf-c-city { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 14mm); }
.school-form td.sf-c-meeting { position: relative; left: calc(var(--sf-trip-left, 25.28mm) - 12mm); }
.school-form {
  --sf-body-top: -4.85mm;
  --sf-trip-left: 25.29mm;
  --sf-amt-left: -19.01mm;
  --sf-amt-pitch: 2.5mm;
  --sf-upper-right: 2.95mm;
  --sf-upper-slot: 12.1mm;
}
.school-form td.sf-amount-cell {
  position: relative;
  left: calc(var(--sf-amt-left, 0mm) + var(--sf-amt-pitch, 0mm) * var(--sf-a, 0));
}
.school-form .sf-footer .sf-payer { position: relative; top: calc(var(--sf-body-top, 0mm) - 16.19mm); }
.school-form .sf-upper-slot .tv-v { font-size: 9.3pt; }
.school-form .sf-left { text-align:left; }
.school-form .sf-reason-cell { vertical-align: top; }
.school-form .sf-reason-wrap {
  white-space: normal;
  display: inline-block;
  width: 125.81mm;
  line-height: 1.3;
}
.school-form .sf-audit td { text-align:left; padding: 1.62mm 1.69mm; }
.school-form .sf-audit tr { height: 9.71mm; }
.school-form .sf-audit .sf-purpose { height: 25.9mm; vertical-align:top; }
.school-form .sf-audit .sf-review { height: 25.9mm; vertical-align:top; }
.school-form .sf-note { margin-top: 2mm; font-size:9.71px; }
@media screen { .school-form { margin:12px auto; border:1px solid #ddd; } }
`

const FIT = {
  reason: 125.81,
  place: 14.07,
  meal: 16.35,
  money: 14.92,
  department: 50.56,
  auditSubject: 113.76,
  auditAmount: 37.08,
  auditPurpose: 160.11,
}
const FIT_PT = { meta: 10.12, cell: 8.5, money: 7.28, audit: 12.12 }
const MIN_PT = 5
const UPPER_DIGITS = '零壹贰叁肆伍陆柒捌玖'

function upperAmountDigits(amount: number): string {
  const cents = Math.round(num(amount) * 100)
  if (cents <= 0) return ''
  const slots = String(cents).split('').map(d => UPPER_DIGITS[Number(d)])
  return `<span class="sf-upper-digits">${slots
    .map(ch => `<span class="sf-upper-slot">${v(ch)}</span>`)
    .join('')}</span>`
}

function digitCells(amount: number): string {
  const cents = Math.round(amount * 100)
  if (cents < 0 || cents > 999999999) throw new Error('金额超出学校报销单金额格范围')
  const digits = String(cents).padStart(9, ' ').split('')
  const first = digits.findIndex(d => d !== ' ')
  if (first > 0) digits[first - 1] = '¥'
  return digits.map((d, i) => `<td class="sf-amount-cell" style="--sf-a:${digits.length - 1 - i}">${v(d.trim())}</td>`).join('')
}

function title(app: TravelPrintApplication, settings: TravelPrintSchoolSettings, suffix: string) {
  return esc((settings.unitName || app.school_name || app.unit_name || '') + suffix)
}

function metadata(app: TravelPrintApplication) {
  return `<div class="sf-meta"><span>报销部门：${vFit(app.department, FIT.department, FIT_PT.meta, { dx: 35.28, dy: -8.09, minPt: MIN_PT })}</span><span>　　　年　　月　　日</span><span>报销形式：现　　银</span></div>`
}

function expense(app: TravelPrintApplication, settings: TravelPrintSchoolSettings, lines: TravelPrintTripLine[], page: number, pages: number): string {
  const persons = travelerCount(app)
  const totals = lines.map(line => num(line.allowance_amount) + num(line.city_transport_fee) + num(line.transport_fee) + num(line.hotel_fee) + num(line.meal_allowance) + num(line.insurance_fee) + num(line.ticket_fee) + num(line.meeting_fee))
  const total = totals.reduce((n, val) => n + Math.round(val * 100), 0) / 100
  const reason = [...new Set(lines.map(line => line.purpose).filter(Boolean))].join('；')
  const rows: string[] = []
  for (let i = 0; i < 4; i++) {
    const l = lines[i]
    const date = travelDateParts(l?.travel_date, l?.days)
    const transport = l ? num(l.transport_fee) + num(l.insurance_fee) + num(l.ticket_fee) : 0
    const amount = l ? totals[i] : 0
    rows.push(`<tr class="sf-trip">${i === 0 ? '<td rowspan="4">差<br>旅<br>费</td>' : ''}
      <td class="sf-c-start-date">${v(esc(date.start[1] || ''))}</td><td class="sf-c-start-day">${v(esc(date.start[2] || ''))}</td><td class="sf-c-start-place">${vFit(lastPlaceSegment(l?.start_place), FIT.place, FIT_PT.cell)}</td>
      <td class="sf-c-end-date">${v(esc(date.end[1] || ''))}</td><td class="sf-c-end-day">${v(esc(date.end[2] || ''))}</td><td class="sf-c-end-place">${vFit(lastPlaceSegment(l?.end_place), FIT.place, FIT_PT.cell)}</td>
      <td class="sf-c-persons">${v(l ? String(persons) : '')}</td><td class="sf-c-days">${v(l ? esc(l.days) : '')}</td><td colspan="2" class="sf-c-meal">${vFit(amt(l?.meal_allowance), FIT.meal, FIT_PT.cell)}</td>
      <td class="sf-money sf-c-transport">${vFit(l ? amt(transport) : '', FIT.money, FIT_PT.money)}</td><td class="sf-money sf-c-hotel">${vFit(amt(l?.hotel_fee), FIT.money, FIT_PT.money)}</td><td class="sf-money sf-c-city">${vFit(l ? amt(num(l.allowance_amount) + num(l.city_transport_fee)) : '', FIT.money, FIT_PT.money)}</td><td class="sf-money sf-c-meeting">${vFit(amt(l?.meeting_fee), FIT.money, FIT_PT.money)}</td>${l ? digitCells(amount) : '<td></td>'.repeat(9)}</tr>`)
  }
  return `<section class="school-form"><h1>${title(app, settings, '报销单')}</h1>${metadata(app)}
    <table class="sf-sign"><tr><td>部门负责人</td><td></td><td>分管领导人</td><td></td><td rowspan="2">校长<br>审批</td><td rowspan="2"></td></tr><tr><td>相关部门负责人</td><td></td><td>财务负责人</td><td></td></tr></table>
    <table><colgroup>${[3, 2.5, 2.5, 7, 2.5, 2.5, 7, 3, 4, 4, 4, 7, 7, 7, 7].map(width => `<col style="width:${width}%">`).join('')}${'<col style="width:3.333%">'.repeat(9)}</colgroup>
    <tr><td colspan="15">报　销　事　由　摘　要</td><td colspan="9">金　额</td></tr>
    <tr class="sf-reason sf-shift-reason"><td colspan="15" rowspan="2" class="sf-left sf-reason-cell">${vFit(reason, FIT.reason * 2, FIT_PT.meta, { minPt: MIN_PT, className: 'sf-reason-wrap' })}</td>${'<td></td>'.repeat(9)}</tr>
    <tr class="sf-reason">${'<td></td>'.repeat(9)}</tr>
    <tr><td rowspan="2"></td><td colspan="3">起点</td><td colspan="3">终点</td><td rowspan="2">人数</td><td rowspan="2">出差天数</td><td colspan="2">伙食补助费</td><td rowspan="2">车船费</td><td rowspan="2">住宿费</td><td rowspan="2">市内交通费</td><td rowspan="2">会务费</td>${'百十万千百十元角分'.split('').map(x => `<td rowspan="2">${x}</td>`).join('')}</tr>
    <tr><td>月</td><td>日</td><td>地点</td><td>月</td><td>日</td><td>地点</td><td>途中</td><td>住勤</td></tr>${rows.join('')}
    <tr class="sf-total"><td colspan="15" class="sf-left sf-upper-cell">合计（大写）：${upperAmountDigits(total)}</td>${digitCells(total)}</tr></table>
    <div class="sf-footer"><span>复核：</span><span>出纳：</span><span>审核：</span><span class="sf-payer">报销人：${v(esc(app.applicant_name))}</span><span>附件　　　张</span></div>
    <div class="sf-note">${pages > 1 ? `第 ${page} / ${pages} 张（本页金额）　` : ''}伙食补助未区分途中、住勤，按原登记合计显示；交通保险费、订（退）票费并入车船费；会务费未登记时留空。</div></section>`
}

function audit(app: TravelPrintApplication, settings: TravelPrintSchoolSettings): string {
  const lines = app.lines || []
  const purpose = [...new Set(lines.map(line => line.purpose).filter(Boolean))].join('；')
  return `<section class="school-form"><h1>${title(app, settings, '财务支出审核监督表')}</h1><div class="sf-meta" style="justify-content:flex-end">　　　年　　月　　日</div>
    <table class="sf-audit"><tr><td colspan="2">报销内容（按照会计科目分类）：${vFit(settings.reimbursementSubject, FIT.auditSubject, FIT_PT.audit, { dx: 10.56, minPt: MIN_PT })}</td></tr>
    <tr><td>报销金额：大写　${vFit(rmbUpper(num(app.total_amount)), FIT.auditAmount, FIT_PT.audit, { dx: 2.13, minPt: MIN_PT })}</td><td>小写　${vFit(num(app.total_amount).toFixed(2), FIT.auditAmount, FIT_PT.audit, { dx: 22.13, minPt: MIN_PT })}</td></tr>
    <tr><td>单据　　　张</td><td>附件　　　张</td></tr>
    <tr class="sf-purpose"><td colspan="2">支出用途说明：${vFit(purpose, FIT.auditPurpose, FIT_PT.audit, { dx: -6.29, minPt: MIN_PT })}<br><br><br>经办人：　　　　　　　　　　　　　　　复核人：</td></tr>
    <tr class="sf-review"><td colspan="2">单位民主理财小组审核并签字：</td></tr>
    <tr><td colspan="2">公示时间及情况：</td></tr><tr><td colspan="2">部门批准人：</td></tr></table>
    <div class="sf-note">（注：复核人为发生支出科室主要负责人）</div></section>`
}

export function renderSchoolForms(
  type: SchoolFormType,
  applications: TravelPrintApplication[],
  settingsBySchool: Record<string, TravelPrintSchoolSettings> = {},
): string {
  return `<style>${schoolFormCss}</style>` + applications.map(app => {
    const settings = settingsBySchool[String(app.school_id)] || {}
    if (type === 'school-audit') return audit(app, settings)
    const pages = Math.max(1, Math.ceil((app.lines || []).length / 4))
    return Array.from({ length: pages }, (_, i) => expense(app, settings, (app.lines || []).slice(i * 4, i * 4 + 4), i + 1, pages)).join('')
  }).join('')
}

// Non-travel workload / ICBC payroll overprint forms: middle 4 travel lines stay blank, total fills both
// the 9 digit slots beside the summary row and the bottom total row (upper + lower 9 slots).
export interface WorkloadSchoolFormItem {
  unitName: string
  department?: string
  subject?: string
  reason: string
  totalAmount: number
  applicant?: string
  vouchers?: string
  attachments?: string
}

function workloadExpense(item: WorkloadSchoolFormItem): string {
  const total = Math.round(num(item.totalAmount) * 100) / 100
  const blankTrips = Array.from({ length: 4 }, (_, i) =>
    `<tr class="sf-trip">${i === 0 ? '<td rowspan="4">差<br>旅<br>费</td>' : ''}${'<td></td>'.repeat(8)}<td colspan="2"></td>${'<td></td>'.repeat(13)}</tr>`,
  ).join('')
  return `<section class="school-form"><h1>${esc((item.unitName || '') + '报销单')}</h1>
    <div class="sf-meta"><span>报销部门：${vFit(item.department || '', FIT.department, FIT_PT.meta, { dx: 35.28, dy: -8.09, minPt: MIN_PT })}</span><span>　　　年　　月　　日</span><span>报销形式：现　　银</span></div>
    <table class="sf-sign"><tr><td>部门负责人</td><td></td><td>分管领导人</td><td></td><td rowspan="2">校长<br>审批</td><td rowspan="2"></td></tr><tr><td>相关部门负责人</td><td></td><td>财务负责人</td><td></td></tr></table>
    <table><colgroup>${[3, 2.5, 2.5, 7, 2.5, 2.5, 7, 3, 4, 4, 4, 7, 7, 7, 7].map(width => `<col style="width:${width}%">`).join('')}${'<col style="width:3.333%">'.repeat(9)}</colgroup>
    <tr><td colspan="15">报　销　事　由　摘　要</td><td colspan="9">金　额</td></tr>
    <tr class="sf-reason sf-shift-reason"><td colspan="15" rowspan="2" class="sf-left sf-reason-cell">${vFit(item.reason, FIT.reason * 2, FIT_PT.meta, { minPt: MIN_PT, className: 'sf-reason-wrap' })}</td>${digitCells(total)}</tr>
    <tr class="sf-reason">${'<td></td>'.repeat(9)}</tr>
    <tr><td rowspan="2"></td><td colspan="3">起点</td><td colspan="3">终点</td><td rowspan="2">人数</td><td rowspan="2">出差天数</td><td colspan="2">伙食补助费</td><td rowspan="2">车船费</td><td rowspan="2">住宿费</td><td rowspan="2">市内交通费</td><td rowspan="2">会务费</td>${'百十万千百十元角分'.split('').map(x => `<td rowspan="2">${x}</td>`).join('')}</tr>
    <tr><td>月</td><td>日</td><td>地点</td><td>月</td><td>日</td><td>地点</td><td>途中</td><td>住勤</td></tr>${blankTrips}
    <tr class="sf-total"><td colspan="15" class="sf-left sf-upper-cell">合计（大写）：${upperAmountDigits(total)}</td>${digitCells(total)}</tr></table>
    <div class="sf-footer"><span>复核：</span><span>出纳：</span><span>审核：</span><span class="sf-payer">报销人：${v(esc(item.applicant || ''))}</span><span>附件　${v(esc(item.attachments || ''))}　张</span></div>
    </section>`
}

function workloadAudit(item: WorkloadSchoolFormItem): string {
  const total = Math.round(num(item.totalAmount) * 100) / 100
  return `<section class="school-form"><h1>${esc((item.unitName || '') + '财务支出审核监督表')}</h1><div class="sf-meta" style="justify-content:flex-end">　　　年　　月　　日</div>
    <table class="sf-audit"><tr><td colspan="2">报销内容（按照会计科目分类）：${vFit(item.subject || '', FIT.auditSubject, FIT_PT.audit, { dx: 10.56, minPt: MIN_PT })}</td></tr>
    <tr><td>报销金额：大写　${vFit(rmbUpper(total), FIT.auditAmount, FIT_PT.audit, { dx: 2.13, minPt: MIN_PT })}</td><td>小写　${vFit(total.toFixed(2), FIT.auditAmount, FIT_PT.audit, { dx: 22.13, minPt: MIN_PT })}</td></tr>
    <tr><td>单据　${v(esc(item.vouchers || ''))}　张</td><td>附件　${v(esc(item.attachments || ''))}　张</td></tr>
    <tr class="sf-purpose"><td colspan="2">支出用途说明：${vFit(item.reason, FIT.auditPurpose, FIT_PT.audit, { dx: -6.29, minPt: MIN_PT })}<br><br><br>经办人：　　　　　　　　　　　　　　　复核人：</td></tr>
    <tr class="sf-review"><td colspan="2">单位民主理财小组审核并签字：</td></tr>
    <tr><td colspan="2">公示时间及情况：</td></tr><tr><td colspan="2">部门批准人：</td></tr></table>
    <div class="sf-note">（注：复核人为发生支出科室主要负责人）</div></section>`
}

export function renderWorkloadSchoolForms(
  type: SchoolFormType,
  items: readonly WorkloadSchoolFormItem[],
): string {
  return `<style>${schoolFormCss}</style>` + items.map(item =>
    type === 'school-audit' ? workloadAudit(item) : workloadExpense(item),
  ).join('')
}
