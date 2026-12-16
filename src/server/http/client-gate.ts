import { randomUUID } from 'node:crypto'
import type { ErrorRequestHandler, Request, RequestHandler, Response } from 'express'
import {
  clientAppModule,
  compareSemver,
  createClientGateway,
  defaultMinClientVersions,
  hashClientRequest,
  isClientAppCode,
  type ClientAppCode,
  type ClientPrincipal,
} from '../client/gateway.js'
import type { PlatformDatabase } from '../database.js'
import { activeModules, expiredModules, licenseGraceMs, type ModuleName } from '../licensing/claims.js'

// Unified gate and v1 response envelopes for /api/client/v1/* (migration 045).

export const CLIENT_PROTOCOL_VERSION = 1

export interface ClientContext {
  requestId: string
  now: number
  principal: ClientPrincipal
  clientVersion: string
  readOnly: boolean
  activeModules: ModuleName[]
  expiredModules: ModuleName[]
  idempotency?: { key: string; requestHash: string }
}

export interface ClientGateOptions {
  db: PlatformDatabase
  now: () => number
  licenseEnforcement?: boolean
  graceMs?: number
  minClientVersions?: Partial<Record<ClientAppCode, string>>
}

export interface ClientRouteRule {
  tier?: 'instance' | 'user' | 'any'
  roles?: readonly string[]
  write?: boolean
  requireIdempotency?: boolean
  skipModuleCheck?: boolean
}

export function clientRequestIdOf(response: Response): string {
  const existing = response.locals.clientRequestId
  if (typeof existing === 'string' && existing.length > 0) return existing
  const created = 'req-' + randomUUID()
  response.locals.clientRequestId = created
  return created
}

export function clientContextOf(response: Response): ClientContext {
  return response.locals.client as ClientContext
}

export function sendClientOk(
  response: Response,
  data: unknown,
  now: () => number,
  statusCode = 200,
): void {
  const ctx = response.locals.client as ClientContext | undefined
  const requestId = ctx?.requestId ?? clientRequestIdOf(response)
  const serverTime = ctx?.now ?? now()
  const readOnly = ctx?.readOnly ?? false
  const body = {
    ok: true,
    protocolVersion: CLIENT_PROTOCOL_VERSION,
    requestId,
    serverTime,
    readOnly,
    data,
  }
  const saveIdempotency = response.locals.saveClientIdempotency as ((status: number, payload: unknown) => void) | undefined
  if (saveIdempotency) saveIdempotency(statusCode, body)
  response.set('Cache-Control', 'no-store')
  response.set('X-Request-Id', requestId)
  response.set('X-Protocol-Version', String(CLIENT_PROTOCOL_VERSION))
  response.status(statusCode).json(body)
}

export function sendClientError(
  response: Response,
  now: () => number,
  statusCode: number,
  code: string,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): void {
  const ctx = response.locals.client as ClientContext | undefined
  const requestId = ctx?.requestId ?? clientRequestIdOf(response)
  const serverTime = ctx?.now ?? now()
  const readOnly = ctx?.readOnly ?? false
  const error: Record<string, unknown> = { code, message, retryable }
  if (details !== undefined) error.details = details
  response.set('Cache-Control', 'no-store')
  response.set('X-Request-Id', requestId)
  response.set('X-Protocol-Version', String(CLIENT_PROTOCOL_VERSION))
  response.status(statusCode).json({
    ok: false,
    protocolVersion: CLIENT_PROTOCOL_VERSION,
    requestId,
    serverTime,
    readOnly,
    error,
  })
}

function readBearerToken(request: Request): string | null {
  const header = request.get('Authorization')
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1]! : null
}

export function createClientGate(options: ClientGateOptions) {
  const { db, now } = options
  const gateway = createClientGateway(db, now)
  const minVersions: Record<ClientAppCode, string> = {
    ...defaultMinClientVersions,
    ...options.minClientVersions,
  }
  const hasLicensing = () => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get())

  function requireClient(rule: ClientRouteRule = {}): RequestHandler {
    return (request, response, next) => {
      const requestId = clientRequestIdOf(response)
      const ts = now()
      response.set('Cache-Control', 'no-store')
      response.set('X-Request-Id', requestId)
      response.set('X-Protocol-Version', String(CLIENT_PROTOCOL_VERSION))

      const protocolHeader = (request.get('X-Protocol-Version') ?? '').trim()
      if (protocolHeader !== String(CLIENT_PROTOCOL_VERSION)) {
        sendClientError(
          response,
          () => ts,
          400,
          'protocol_version_unsupported',
          '不支持的客户端协议版本，请使用 X-Protocol-Version: 1',
          false,
          { supported: [CLIENT_PROTOCOL_VERSION] },
        )
        return
      }

      const appHeader = (request.get('X-Client-App') ?? '').trim()
      if (!isClientAppCode(appHeader)) {
        sendClientError(
          response,
          () => ts,
          400,
          'invalid_client_app',
          '请提供有效的客户端标识（payroll / canteen / fund）',
        )
        return
      }

      const versionHeader = (request.get('X-Client-Version') ?? '').trim()
      const minVersion = minVersions[appHeader]
      const cmp = compareSemver(versionHeader, minVersion)
      if (cmp === null) {
        sendClientError(
          response,
          () => ts,
          400,
          'invalid_client_version',
          '请提供标准语义化版本号（如 1.0.0）',
        )
        return
      }
      if (cmp < 0) {
        sendClientError(
          response,
          () => ts,
          426,
          'client_upgrade_required',
          `当前桌面客户端版本（${versionHeader}）过低，请升级至 ${minVersion} 及以上版本`,
          false,
          { appCode: appHeader, currentVersion: versionHeader, minVersion },
        )
        return
      }

      const instanceHeader = (request.get('X-Client-Instance') ?? '').trim()
      if (!instanceHeader) {
        sendClientError(response, () => ts, 400, 'missing_client_instance', '缺少客户端实例标识（X-Client-Instance）')
        return
      }

      const rawToken = readBearerToken(request)
      if (!rawToken) {
        sendClientError(response, () => ts, 401, 'token_missing', '缺少身份凭证（Authorization: Bearer）')
        return
      }

      const verified = gateway.verifyBearerToken(rawToken)
      if (!verified.ok) {
        const failureMap: Record<typeof verified.reason, { status: number; message: string }> = {
          token_invalid: { status: 401, message: '接入令牌无效，请检查配置' },
          token_revoked: { status: 401, message: '接入令牌已失效或已退出，请重新认证' },
          token_expired: { status: 401, message: '登录凭证已过期，请重新登录' },
          instance_revoked: { status: 401, message: '该终端接入授权已被吊销，请联系学校管理员重新签发' },
          school_inactive: { status: 403, message: '学校账号已停用' },
          password_change_required: { status: 403, message: '该账号需先在网页端修改初始密码后方可使用' },
          role_not_allowed: { status: 403, message: '该账号在本校没有可用岗位权限' },
        }
        const fail = failureMap[verified.reason]
        sendClientError(response, () => ts, fail.status, verified.reason, fail.message)
        return
      }

      const { principal } = verified
      if (principal.instanceUid !== instanceHeader || principal.appCode !== appHeader) {
        sendClientError(response, () => ts, 403, 'instance_mismatch', '请求头与令牌绑定的客户端实例或应用不一致')
        return
      }

      const paramSchoolUid = request.params.schoolUid
      if (typeof paramSchoolUid === 'string' && paramSchoolUid !== principal.schoolUid) {
        sendClientError(response, () => ts, 403, 'school_mismatch', '无权访问其他学校的数据')
        return
      }

      const requiredTier = rule.tier ?? 'any'
      if (requiredTier === 'instance' && principal.tier !== 'instance') {
        sendClientError(response, () => ts, 403, 'tier_not_allowed', '此接口须使用实例级令牌调用')
        return
      }
      if (requiredTier === 'user' && principal.tier !== 'user') {
        sendClientError(response, () => ts, 401, 'user_auth_required', '此接口须先完成用户身份认证')
        return
      }

      if (rule.roles && rule.roles.length > 0) {
        if (principal.tier !== 'user' || !rule.roles.some(role => principal.roles.includes(role))) {
          sendClientError(response, () => ts, 403, 'role_not_allowed', '当前岗位无权执行此操作')
          return
        }
      }

      const grace = options.graceMs ?? licenseGraceMs
      const licensingAvailable = hasLicensing()
      const activeMods = licensingAvailable ? activeModules(db, principal.schoolUid, ts, grace) : []
      const expiredMods = licensingAvailable ? expiredModules(db, principal.schoolUid, ts, grace) : []
      let readOnly = false

      if (!rule.skipModuleCheck && options.licenseEnforcement && licensingAvailable) {
        const requiredModule = clientAppModule[principal.appCode]
        const matchesModule = (list: readonly ModuleName[]) =>
          requiredModule === 'hr'
            ? list.some(m => m === 'hr' || m === 'academic' || m === 'verify')
            : list.includes(requiredModule)
        if (!matchesModule(activeMods)) {
          if (!matchesModule(expiredMods)) {
            sendClientError(
              response,
              () => ts,
              403,
              'module_inactive',
              '本校尚未开通该客户端对应的服务模块',
              false,
              { requiredModule },
            )
            return
          }
          readOnly = true
          if (rule.write) {
            sendClientError(
              response,
              () => ts,
              403,
              'module_expired',
              '授权已到期，当前仅支持只读查看和导出，续期后可恢复写入',
              false,
              { requiredModule },
            )
            return
          }
        }
      }

      gateway.touchInstanceUsage(principal.instanceUid, principal.tokenUid, versionHeader)

      const ctx: ClientContext = {
        requestId,
        now: ts,
        principal,
        clientVersion: versionHeader,
        readOnly,
        activeModules: activeMods,
        expiredModules: expiredMods,
      }
      response.locals.client = ctx

      if (rule.requireIdempotency) {
        const rawKey = (request.get('X-Idempotency-Key') ?? '').trim()
        if (!rawKey || rawKey.length > 128) {
          sendClientError(
            response,
            () => ts,
            400,
            'missing_idempotency_key',
            '写操作必须提供 1 到 128 字符的 X-Idempotency-Key 请求头',
          )
          return
        }
        const requestHash = hashClientRequest(request.method, request.baseUrl + request.path, request.body)
        const check = gateway.checkIdempotency(principal.schoolUid, principal.appCode, rawKey, requestHash)
        if (check.hit) {
          if (!check.match) {
            sendClientError(
              response,
              () => ts,
              409,
              'idempotency_mismatch',
              '相同的 X-Idempotency-Key 与先前提交的请求内容不一致，请更换新的幂等键',
            )
            return
          }
          response.set('X-Idempotency-Replayed', '1')
          response.status(check.statusCode).json(check.responseBody)
          return
        }
        ctx.idempotency = { key: rawKey, requestHash }
        response.locals.saveClientIdempotency = (statusCode: number, payload: unknown) => {
          gateway.saveIdempotency(principal.schoolUid, principal.appCode, rawKey, requestHash, statusCode, payload)
        }
      }

      next()
    }
  }

  const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, next) => {
    if (response.headersSent) { next(error); return }
    const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (type === 'entity.parse.failed' || type === 'request.size.invalid' || type === 'request.aborted' || status === 400) {
      sendClientError(response, now, 400, 'invalid_body', '请求内容格式不正确')
      return
    }
    if (type === 'entity.too.large' || status === 413) {
      sendClientError(response, now, 413, 'body_too_large', '提交内容过大')
      return
    }
    if (type === 'charset.unsupported' || type === 'encoding.unsupported' || status === 415) {
      sendClientError(response, now, 415, 'unsupported_media_type', '不支持的请求类型')
      return
    }
    console.error('[client-v1]', error instanceof Error ? error.message : String(error))
    sendClientError(response, now, 500, 'internal_error', '服务暂不可用，请稍后再试', true)
  }

  return { gateway, minVersions, requireClient, errorHandler }
}
