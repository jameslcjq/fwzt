import express, { type ErrorRequestHandler, type Request, type Response } from 'express'
import { createPublicFormPreview, readPublicFormInput, type PublicFormPreviewBinding } from '../bureau/public-form-preview.js'
import { createRegistryLookup } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'

const softwareConflict = '该月份已有软件上报报表，不能通过单独填报读取或覆盖。'
const invalidData = '请填写有效的收入和支出金额。'

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error)
    return
  }
  const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
  if (status === 400 || status === 413 || status === 415) {
    response.status(status).json({ error: invalidData })
    return
  }
  response.status(500).json({ error: '暂时无法读取或保存填报。' })
}

export function createPublicFormPreviewRouter(db: PlatformDatabase, bindings: readonly PublicFormPreviewBinding[], now: () => number,
  registryEnabled = false) {
  const preview = createPublicFormPreview(db, bindings, now, registryEnabled ? createRegistryLookup(db) : undefined)
  const router = express.Router()
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store')
    next()
  })
  router.get('/school/:schoolCode', (request, response) => {
    const school = preview.school(request.params.schoolCode)
    if (!school) {
      response.status(404).json({ error: '学校不存在或未开启单独填报。' })
      return
    }
    response.json({ school_code: school.schoolCode, school_name: school.schoolName, collection_type: 'simplified_report' })
  })
  function authorize(request: Request, response: Response) {
    const school = preview.authenticate(request.get('X-API-Key'), request.params.schoolCode)
    if (!school) response.status(401).json({ error: '请核对学校填报密钥。' })
    else if (school.schoolCode !== request.params.schoolCode) response.status(403).json({ error: '该密钥不适用于此学校。' })
    else if (request.params.month.length !== 7 || !/^\d{4}-(0[1-9]|1[0-2])$/.test(request.params.month)) {
      response.status(400).json({ error: '月份格式无效。' })
    }
    else return school
    return null
  }
  router.get('/:schoolCode/:month', (request, response) => {
    const school = authorize(request, response)
    if (!school) return
    const result = preview.read(school, request.params.month)
    if (result.status === 'software') response.status(409).json({ error: softwareConflict })
    else response.json({ exists: result.data !== null, data: result.data })
  })
  router.put('/:schoolCode/:month', express.json({ limit: '8kb' }), (request, response) => {
    const school = authorize(request, response)
    if (!school) return
    const input = readPublicFormInput(request.body)
    if (!input) {
      response.status(400).json({ error: invalidData })
      return
    }
    const status = preview.write(school, request.params.month, input)
    if (status === 'software') response.status(409).json({ error: softwareConflict })
    else if (status === 'historical') response.status(409).json({ error: '该月份是旧版详细报表，请在原始归档中查看。' })
    else response.json({ success: true })
  })
  router.use(handleError)
  return router
}
