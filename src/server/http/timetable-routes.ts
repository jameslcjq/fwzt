import express, { type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { createTimetableService } from '../timetable/service.js'
import { createSchoolGate, type GateOptions, type SchoolAccess } from './school-access.js'

const requireJson: RequestHandler = (request, response, next) => {
  if (!request.is('application/json')) {
    response.status(415).json({ error: 'unsupported_media_type' })
    return
  }
  next()
}

export function createTimetableRouter(db: PlatformDatabase, options: GateOptions) {
  const router = express.Router({ mergeParams: true })
  const gate = createSchoolGate(options)
  const service = createTimetableService(db, options.now)
  const strict = hasPlatformMigration(db, 38)
  const hasV41 = hasPlatformMigration(db, 41)
  const readers = hasV41 ? ['school_academic'] : (strict ? ['school_hr', 'school_academic'] : ['school_hr', 'school_academic', 'school_admin', 'school_finance'])
  const writers = hasV41 ? ['school_academic'] : (strict ? ['school_hr', 'school_academic'] : ['school_hr', 'school_academic', 'school_admin'])
  const access = (response: Response) => response.locals.access as SchoolAccess

  router.get('/', gate.requireSchool(readers, 'hr'), (request, response) => {
    const { school, readOnly } = access(response)
    const termUid = typeof request.query.termUid === 'string' ? request.query.termUid : undefined
    const planUid = typeof request.query.planUid === 'string' ? request.query.planUid : undefined
    response.json(service.getWorkspace(school.schoolUid, termUid, planUid, readOnly))
  })

  router.put('/config', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '512kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const termUid = typeof body.termUid === 'string' ? body.termUid.trim() : ''
    if (!termUid) {
      response.status(400).json({ error: 'invalid_term' })
      return
    }
    response.json(service.saveConfig(school.schoolUid, termUid, { accountUid, name: accountName }, body))
  })

  router.post('/pull-teaching', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '16kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as {
      termUid?: unknown
      sourceTermUid?: unknown
      promoteGrade?: unknown
      includeSchedule?: unknown
      mergeMode?: unknown
    } | null
    const termUid = typeof body?.termUid === 'string' ? body.termUid.trim() : ''
    const sourceTermUid = typeof body?.sourceTermUid === 'string' ? body.sourceTermUid.trim() : termUid
    if (!termUid) {
      response.status(400).json({ error: 'invalid_term' })
      return
    }
    response.json(
      service.pullAssignmentsFromTeaching(
        school.schoolUid,
        termUid,
        sourceTermUid,
        { accountUid, name: accountName },
        {
          promoteGrade: body?.promoteGrade === true,
          includeSchedule: body?.includeSchedule === true,
          mergeMode: body?.mergeMode === 'fill_empty' ? 'fill_empty' : 'replace',
        },
      ),
    )
  })

  router.post('/generate', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '32kb', inflate: false }), async (request, response, next) => {
    try {
      const { school, accountUid, accountName } = access(response)
      const body = request.body as {
        termUid?: unknown
        planName?: unknown
        keepLockedFromPlanUid?: unknown
        timeLimitMs?: unknown
        publishImmediately?: unknown
      } | null
      const termUid = typeof body?.termUid === 'string' ? body.termUid.trim() : ''
      if (!termUid) {
        response.status(400).json({ error: 'invalid_term' })
        return
      }
      const res = await service.generatePlan(
        school.schoolUid,
        termUid,
        { accountUid, name: accountName },
        {
          planName: typeof body?.planName === 'string' ? body.planName : undefined,
          keepLockedFromPlanUid: typeof body?.keepLockedFromPlanUid === 'string' ? body.keepLockedFromPlanUid : undefined,
          timeLimitMs: typeof body?.timeLimitMs === 'number' ? body.timeLimitMs : undefined,
          publishImmediately: typeof body?.publishImmediately === 'boolean' ? body.publishImmediately : true,
        },
      )
      response.json(res)
    } catch (err) {
      next(err)
    }
  })

  router.post('/plans/:planUid/evaluate-swap', gate.requireSchool(readers, 'hr'), requireJson, express.json({ limit: '16kb', inflate: false }), (request, response) => {
    const { school } = access(response)
    const body = request.body as { gradeName?: unknown; className?: unknown; dayOfWeek?: unknown; periodNo?: unknown } | null
    if (!body || typeof body.gradeName !== 'string' || typeof body.className !== 'string') {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const evaluations = service.evaluateSwap(school.schoolUid, String(request.params.planUid), {
      gradeName: body.gradeName,
      className: body.className,
      dayOfWeek: Number(body.dayOfWeek),
      periodNo: Number(body.periodNo),
    })
    response.json({ evaluations })
  })

  router.post('/plans/:planUid/move', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '16kb', inflate: false }), (request, response) => {
    const { school } = access(response)
    const body = request.body as {
      gradeName?: unknown
      className?: unknown
      fromDay?: unknown
      fromPeriod?: unknown
      toDay?: unknown
      toPeriod?: unknown
      forceHardConflict?: unknown
    } | null
    if (!body || typeof body.gradeName !== 'string' || typeof body.className !== 'string') {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    response.json(
      service.moveOrSwapCell(school.schoolUid, String(request.params.planUid), {
        gradeName: body.gradeName,
        className: body.className,
        fromDay: Number(body.fromDay),
        fromPeriod: Number(body.fromPeriod),
        toDay: Number(body.toDay),
        toPeriod: Number(body.toPeriod),
        forceHardConflict: body.forceHardConflict === true,
      }),
    )
  })

  router.put('/plans/:planUid/cells/:cellUid/lock', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const { school } = access(response)
    const locked = Boolean((request.body as { locked?: unknown } | null)?.locked)
    response.json(service.toggleCellLock(school.schoolUid, String(request.params.planUid), String(request.params.cellUid), locked))
  })

  router.post('/plans/:planUid/cells', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '8kb', inflate: false }), (request, response) => {
    const { school } = access(response)
    const body = request.body as {
      gradeName?: unknown
      className?: unknown
      subjectName?: unknown
      dayOfWeek?: unknown
      periodNo?: unknown
      weekType?: unknown
    } | null
    if (!body || typeof body.gradeName !== 'string' || typeof body.className !== 'string' || typeof body.subjectName !== 'string') {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const weekType = body.weekType === 'SINGLE' || body.weekType === 'DOUBLE' ? body.weekType : 'BOTH'
    response.json(
      service.placeCell(school.schoolUid, String(request.params.planUid), {
        gradeName: body.gradeName,
        className: body.className,
        subjectName: body.subjectName,
        dayOfWeek: Number(body.dayOfWeek),
        periodNo: Number(body.periodNo),
        weekType,
      }),
    )
  })

  router.delete('/plans/:planUid/cells/:cellUid', gate.requireSchool(writers, 'hr', true), (request, response) => {
    const { school } = access(response)
    response.json(service.removeCell(school.schoolUid, String(request.params.planUid), String(request.params.cellUid)))
  })

  router.post('/plans/:planUid/publish', gate.requireSchool(writers, 'hr', true), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    response.json(service.publishPlan(school.schoolUid, String(request.params.planUid), { accountUid, name: accountName }))
  })

  router.delete('/plans/:planUid', gate.requireSchool(writers, 'hr', true), (request, response) => {
    const { school } = access(response)
    response.json(service.deletePlan(school.schoolUid, String(request.params.planUid)))
  })

  router.get('/plans/:planUid/export', gate.requireSchool(readers, 'hr'), async (request, response, next) => {
    try {
      const { school } = access(response)
      const rawMode = request.query.mode
      const mode: 'class' | 'teacher' | 'master' =
        rawMode === 'teacher' ? 'teacher' : rawMode === 'master' ? 'master' : 'class'
      const filterKey = typeof request.query.filter === 'string' && request.query.filter.trim()
        ? request.query.filter.trim()
        : undefined
      const { filename, buffer } = await service.buildTimetableExcel(
        school.schoolUid,
        String(request.params.planUid),
        mode,
        filterKey,
      )
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`)
      response.send(buffer)
    } catch (err) {
      next(err)
    }
  })

  router.get('/specialties', gate.requireSchool(readers, 'hr'), (_request, response) => {
    const { school } = access(response)
    response.json(service.getSpecialties(school.schoolUid))
  })

  router.put('/specialties', gate.requireSchool(writers, 'hr', true), requireJson, express.json({ limit: '128kb', inflate: false }), (request, response) => {
    const { school, accountUid, accountName } = access(response)
    const body = request.body as { items?: unknown } | null
    if (!body || !Array.isArray(body.items)) {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const items = body.items.map(item => {
      const rec = item as { personUid?: unknown; subjectName?: unknown } | null
      return {
        personUid: typeof rec?.personUid === 'string' ? rec.personUid : '',
        subjectName: typeof rec?.subjectName === 'string' ? rec.subjectName : null,
      }
    })
    response.json(service.saveSpecialties(school.schoolUid, { accountUid, name: accountName }, items))
  })

  router.post('/specialties/auto-detect', gate.requireSchool(writers, 'hr', true), (_request, response) => {
    const { school, accountUid, accountName } = access(response)
    response.json(service.autoDetectSpecialties(school.schoolUid, { accountUid, name: accountName }))
  })

  router.get('/specialties/export', gate.requireSchool(readers, 'hr'), async (_request, response, next) => {
    try {
      const { school } = access(response)
      const { filename, buffer } = await service.buildSpecialtiesExcel(school.schoolUid)
      response.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      response.set('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`)
      response.send(buffer)
    } catch (err) {
      next(err)
    }
  })

  const handleError: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) {
      next(error)
      return
    }
    if (error && typeof error === 'object' && 'type' in error && error.type === 'entity.too.large') {
      response.status(413).json({ error: 'payload_too_large' })
      return
    }
    const message = error instanceof Error ? error.message : '排课操作未完成'
    response.status(400).json({ error: 'invalid_timetable_request', message })
  }
  router.use(handleError)

  return router
}
