import express, { type RequestHandler, type Router } from 'express'
import type { PlatformDatabase } from '../database.js'
import type { ModuleName } from '../licensing/claims.js'
import { createAttachments, type AttachmentOwner } from '../people/attachments.js'
import type { createSchoolGate, SchoolAccess } from './school-access.js'

// D-06: attachments for HR records and travel registrations. The file is sent as the raw request body (no multipart
// parser is needed) with its name in X-File-Name (URI-encoded); type and size are checked from the bytes themselves.
// Reading follows the record's readers, adding and removing follows its writers, and a file is only served through a
// record of the same school it is linked to.
export function mountAttachmentRoutes(router: Router, db: PlatformDatabase, gate: ReturnType<typeof createSchoolGate>, config: {
  attachmentDir: string | undefined
  path: string
  param: string
  ownerType: AttachmentOwner
  module: ModuleName
  readers: readonly string[]
  writers: readonly string[]
}) {
  const store = config.attachmentDir ? createAttachments(db, config.attachmentDir) : null
  const available: RequestHandler = (_request, response, next) => {
    if (!store) response.status(404).json({ error: 'attachments_unavailable', message: '本实例没有配置附件目录' })
    else next()
  }
  const owner = (params: Record<string, string>) => String(params[config.param])
  const access = (response: Parameters<RequestHandler>[1]) => response.locals.access as SchoolAccess
  const failed = (response: Parameters<RequestHandler>[1], error: unknown) =>
    response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '附件无法办理' })

  router.get(config.path, available, gate.requireSchool(config.readers, config.module), (request, response) => {
    try { response.json(store!.list(access(response).school.schoolUid, config.ownerType, owner(request.params))) } catch (error) { failed(response, error) }
  })
  router.post(config.path, available, gate.requireSchool(config.writers, config.module, true),
    express.raw({ type: () => true, limit: 5 * 1024 * 1024 }), (request, response) => {
      const header = request.get('X-File-Name')
      let fileName = ''
      try { fileName = header ? decodeURIComponent(header) : '' } catch { fileName = '' }
      if (!fileName || !Buffer.isBuffer(request.body)) { response.status(400).json({ error: 'invalid_body', message: '请选择一个文件' }); return }
      try {
        const schoolUid = access(response).school.schoolUid
        const saved = store!.save(schoolUid, { accountUid: access(response).accountUid, name: access(response).accountName }, fileName, request.body)
        response.status(201).json(store!.link(schoolUid, config.ownerType, owner(request.params), saved.fileUid))
      } catch (error) { failed(response, error) }
    })
  router.delete(config.path + '/:fileUid', available, gate.requireSchool(config.writers, config.module, true), (request, response) => {
    try { response.json(store!.unlink(access(response).school.schoolUid, config.ownerType, owner(request.params), String(request.params.fileUid))) } catch (error) { failed(response, error) }
  })
  router.get(config.path + '/:fileUid', available, gate.requireSchool(config.readers, config.module), (request, response) => {
    const schoolUid = access(response).school.schoolUid
    const fileUid = String(request.params.fileUid)
    if (!store!.isLinked(schoolUid, config.ownerType, owner(request.params), fileUid)) { response.status(404).json({ error: 'attachment_not_found' }); return }
    const file = store!.readFile(schoolUid, fileUid)
    if (!file) { response.status(404).json({ error: 'attachment_not_found' }); return }
    response.set('Content-Type', file.meta.mimeType)
    response.set('X-Content-Type-Options', 'nosniff')
    response.set('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(file.meta.fileName))
    response.send(file.data)
  })
}
