import express, { type Request, type Response, type Router } from 'express'
import type { PlatformDatabase } from '../database.js'
import { exportPivotXlsx, exportStatReportXlsx } from '../stats/export.js'
import { createStatService, pivotWorksheetId } from '../stats/service.js'
import type { PivotConfig } from '../../shared/stats.js'

// Mounts the 统计分析 endpoints on a router. `scope` returns the schools a request may cover (already limited to what the
// caller is allowed to see) and whether splitting by school is meaningful.
export function mountStatRoutes(router: Router, db: PlatformDatabase, now: () => number, scope: (request: Request, response: Response) => { schoolUids: string[]; multiSchool: boolean }) {
  const stats = createStatService(db, now)
  const xlsx = (response: Response, buffer: Buffer, filename: string) => {
    response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(filename))
    response.send(buffer)
  }
  router.get('/stats', (request, response) => {
    const { schoolUids, multiSchool } = scope(request, response)
    response.json({ reports: stats.definitions(), multiSchool, schools: schoolUids.length, pivotWorksheetId, pivotFields: stats.pivotFields(schoolUids) })
  })
  router.get('/stats/:id', (request, response) => {
    const { schoolUids, multiSchool } = scope(request, response)
    const run = stats.run(String(request.params.id), schoolUids, multiSchool && request.query.bySchool === '1')
    if (!run) { response.status(404).json({ error: 'report_not_found' }); return }
    response.json(run)
  })
  router.get('/stats/:id/drill', (request, response) => {
    const { schoolUids } = scope(request, response)
    const rowKey = typeof request.query.row === 'string' ? request.query.row : ''
    const column = typeof request.query.column === 'string' && request.query.column ? request.query.column : undefined
    const drill = stats.drill(String(request.params.id), rowKey, column, schoolUids)
    if (!drill) { response.status(404).json({ error: 'report_not_found' }); return }
    response.json(drill)
  })
  router.get('/stats/:id/export', async (request, response, next) => {
    try {
      const { schoolUids, multiSchool } = scope(request, response)
      const run = stats.run(String(request.params.id), schoolUids, multiSchool && request.query.bySchool === '1')
      if (!run) { response.status(404).json({ error: 'report_not_found' }); return }
      xlsx(response, await exportStatReportXlsx(run.result), run.result.name + '.xlsx')
    } catch (error) { next(error) }
  })
  const pivotBody = express.json({ limit: '64kb', inflate: false })
  const pivot = (request: Request, response: Response) => {
    const config = request.body as PivotConfig | null
    if (!config || typeof config !== 'object' || !Array.isArray(config.rows) || !Array.isArray(config.columns) || !Array.isArray(config.values) || !Array.isArray(config.filters) || !Array.isArray(config.joins)) {
      response.status(400).json({ error: 'invalid_body', message: '透视设置不正确' }); return null
    }
    try { return { config, result: stats.pivot(config, scope(request, response).schoolUids) } } catch (error) {
      response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '透视设置不正确' }); return null
    }
  }
  // Pivot reads only, so it is a POST for its body but needs no write rights.
  router.post('/stats-pivot', pivotBody, (request, response) => { const done = pivot(request, response); if (done) response.json(done.result) })
  router.post('/stats-pivot/export', pivotBody, async (request, response, next) => {
    try { const done = pivot(request, response); if (done) xlsx(response, await exportPivotXlsx(done.result, done.config.name || '透视结果'), (done.config.name || '透视结果') + '.xlsx') } catch (error) { next(error) }
  })
}
