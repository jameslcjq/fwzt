import express, { type ErrorRequestHandler } from 'express'
import {
  createDesktopReportWriter, desktopReportDigest,
  type DesktopReportBinding, type DesktopReportPayload,
} from '../bureau/desktop-report.js'
import { InvalidReportJsonError } from '../bureau/report-json.js'
import { createRegistryLookup } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'

function bindingMap(bindings: readonly DesktopReportBinding[], registryEnabled: boolean) {
  if (!bindings.length && !registryEnabled) throw new Error('Desktop report bindings cannot be empty')
  const byDigest = new Map<string, DesktopReportBinding>()
  const schools = new Set<string>()
  const schoolModes = new Map<string, DesktopReportBinding['reportMode']>()
  for (const binding of bindings) {
    if (typeof binding.schoolUid !== 'string' || !binding.schoolUid.trim() ||
        typeof binding.schoolCode !== 'string' || !binding.schoolCode.trim() ||
        typeof binding.keyDigest !== 'string' || binding.keyDigest.length !== 64 ||
        !/^[a-f0-9]+$/.test(binding.keyDigest) ||
        (binding.reportMode !== 'api' && binding.reportMode !== 'form')) {
      throw new Error('Invalid desktop report binding')
    }
    if (byDigest.has(binding.keyDigest) || schools.has(binding.schoolCode)) {
      throw new Error('Duplicate desktop report binding')
    }
    const existingMode = schoolModes.get(binding.schoolUid)
    if (existingMode && existingMode !== binding.reportMode) throw new Error('Conflicting report modes for one school')
    byDigest.set(binding.keyDigest, { ...binding })
    schools.add(binding.schoolCode)
    schoolModes.set(binding.schoolUid, binding.reportMode)
  }
  return byDigest
}

function invalidReport(field?: string) {
  return {
    error: '上报数据格式错误',
    details: field ? { formErrors: [], fieldErrors: { [field]: ['Invalid input'] } }
      : { formErrors: ['Invalid input'], fieldErrors: {} },
  }
}

function readPayload(input: unknown): { payload: DesktopReportPayload } | { errorField?: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return {}
  if (!('school_code' in input) || typeof input.school_code !== 'string' || !input.school_code.length) {
    return { errorField: 'school_code' }
  }
  if (!('school_name' in input) || typeof input.school_name !== 'string' || !input.school_name.length) {
    return { errorField: 'school_name' }
  }
  if (!('month' in input) || typeof input.month !== 'string' || input.month.length !== 7 ||
      !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.month)) return { errorField: 'month' }
  if (!('submitted_at' in input) || typeof input.submitted_at !== 'string') return { errorField: 'submitted_at' }
  const period = 'period_status' in input ? input.period_status : 'open'
  if (typeof period !== 'string') return { errorField: 'period_status' }
  if (!('expense_detail' in input) || input.expense_detail === null || typeof input.expense_detail !== 'object') {
    return { errorField: 'expense_detail' }
  }
  if (!('income_expense' in input) || input.income_expense === null || typeof input.income_expense !== 'object') {
    return { errorField: 'income_expense' }
  }
  if (!('meal_fee' in input) || input.meal_fee === null || typeof input.meal_fee !== 'object') {
    return { errorField: 'meal_fee' }
  }
  if (!('balance_sheet' in input) || input.balance_sheet === null || typeof input.balance_sheet !== 'object') {
    return { errorField: 'balance_sheet' }
  }
  return { payload: {
    school_code: input.school_code, school_name: input.school_name, month: input.month,
    period_status: period, submitted_at: input.submitted_at, expense_detail: input.expense_detail,
    income_expense: input.income_expense, meal_fee: input.meal_fee, balance_sheet: input.balance_sheet,
  } }
}

const failures = {
  invalid_key: { status: 401, error: 'API Key 无效' },
  web_only: { status: 409, error: '该学校已设置为单独填报，不能通过软件上报' },
  form_conflict: { status: 409, error: '该月份已有单独填报数据，不能由软件上报覆盖' },
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(new Error('Desktop report response interrupted'))
    return
  }
  if (error instanceof InvalidReportJsonError) {
    response.status(400).json(invalidReport())
    return
  }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large') {
    response.status(413).json({ error: '上报内容过大' })
    return
  }
  if (type === 'encoding.unsupported' || type === 'charset.unsupported') {
    response.status(415).json({ error: '不支持的请求编码' })
    return
  }
  if (type === 'entity.parse.failed' || type === 'request.size.invalid' || type === 'request.aborted') {
    response.status(400).json(invalidReport())
    return
  }
  response.status(500).json({ error: '上报服务暂不可用' })
}

export function createDesktopReportRouter(db: PlatformDatabase, configured: readonly DesktopReportBinding[], now: () => number,
  registryEnabled = false) {
  const router = express.Router()
  const bindings = bindingMap(configured, registryEnabled)
  const registry = registryEnabled ? createRegistryLookup(db) : undefined
  const writer = createDesktopReportWriter(db, now)
  function readBinding(key: string | undefined): DesktopReportBinding | undefined {
    if (!key) return undefined
    const digest = desktopReportDigest(key)
    const fixed = bindings.get(digest)
    if (fixed && !registry?.isRegistered(fixed.schoolUid)) return fixed
    const found = registry?.byDigest(digest)
    return found ? { ...found, keyDigest: digest } : undefined
  }

  router.post('/', (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const key = request.get('X-API-Key')
    if (!key) {
      response.status(401).json({ error: '缺少 X-API-Key' })
      return
    }
    const binding = readBinding(key)
    if (!binding || !writer.hasSchool(binding)) {
      response.status(401).json({ error: failures.invalid_key.error })
      return
    }
    next()
  }, express.json({ limit: '20mb' }), (request, response) => {
    const binding = readBinding(request.get('X-API-Key'))
    if (!binding) {
      response.status(401).json({ error: failures.invalid_key.error })
      return
    }
    const parsed = readPayload(request.body)
    if (!('payload' in parsed)) {
      response.status(400).json(invalidReport(parsed.errorField))
      return
    }
    const codeMatches = parsed.payload.school_code === binding.schoolCode || Boolean(registry?.hasCode(binding.schoolUid, parsed.payload.school_code))
    if (!codeMatches) {
      response.status(403).json({ error: 'school_code 与 API Key 不匹配' })
      return
    }
    const effectiveBinding = parsed.payload.school_code === binding.schoolCode ? binding : { ...binding, schoolCode: parsed.payload.school_code }
    const result = writer.write(effectiveBinding, parsed.payload)
    if (result.status === 'accepted') {
      response.json({ success: true, received_at: result.receivedAt })
      return
    }
    const failure = failures[result.status]
    response.status(failure.status).json({ error: failure.error })
  })
  router.use(handleError)
  return router
}
