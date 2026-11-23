import express, { type CookieOptions, type ErrorRequestHandler, type RequestHandler } from 'express'
import { canViewSchools } from '../admin/overview.js'
import { changeSessionPassword, readSession, revokeSession, startSession } from '../auth/sessions.js'
import { canReadBureauArchive } from '../bureau/report-archive.js'
import { canCollectBureauForms } from '../bureau/public-form-preview.js'
import { canManageBureauSchools, isPlatformAdmin } from '../bureau/school-registry.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { readWorkspace } from './workspace.js'

interface AuthRouterOptions {
  db: PlatformDatabase
  trustedOrigin: string
  sessionTtlMs: number
  now: () => number
  bureauArchive: boolean
  bureauCollect?: boolean
  bureauSchools?: boolean
  bureauBackup?: boolean
  fundAdmin?: boolean
  licenseEnforcement?: boolean
  licenseAdminUrl?: string | null
}

const sessionCookieName = '__Host-platform_session'
const sessionCookieOptions: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' }

export function readSessionCookie(header: string | undefined): string | null {
  if (!header) return null
  let token: string | null = null
  for (const part of header.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0 || part.slice(0, equals).trim() !== sessionCookieName) continue
    if (token !== null) return null
    token = part.slice(equals + 1).trim()
  }
  return token
}

function credentials(input: unknown): { username: string; password: string } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !('username' in input) || !('password' in input)) {
    return null
  }
  const { username, password } = input
  if (typeof username !== 'string' || username.trim() === '' || typeof password !== 'string' || password.length === 0) {
    return null
  }
  return { username, password }
}

function passwordChangeInput(input: unknown): { currentPassword: string; newPassword: string } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !('currentPassword' in input) || !('newPassword' in input)) {
    return null
  }
  const { currentPassword, newPassword } = input
  if (typeof currentPassword !== 'string' || !currentPassword || typeof newPassword !== 'string') return null
  return { currentPassword, newPassword }
}

function publicSession(session: NonNullable<ReturnType<typeof readSession>>) {
  return {
    user: { accountUid: session.accountUid, loginName: session.loginName, displayName: session.displayName },
    mustChangePassword: session.state === 'password-change-required',
    grants: session.grants,
  }
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(new Error('Platform auth response was interrupted'))
    return
  }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.parse.failed' || type === 'request.size.invalid' || type === 'request.aborted') {
    response.status(400).json({ error: 'invalid_body' })
  } else if (type === 'entity.too.large') {
    response.status(413).json({ error: 'body_too_large' })
  } else if (type === 'charset.unsupported' || type === 'encoding.unsupported') {
    response.status(415).json({ error: 'unsupported_media_type' })
  } else {
    response.status(500).json({ error: 'auth_unavailable' })
  }
}

export function createAuthRouter({ db, trustedOrigin, sessionTtlMs, now, bureauArchive, bureauCollect, bureauSchools, bureauBackup, fundAdmin, licenseEnforcement = false, licenseAdminUrl = '/api/license/admin/center' }: AuthRouterOptions) {
  const router = express.Router()
  router.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store')
    next()
  })

  const requireOrigin: RequestHandler = (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) {
      response.status(403).json({ error: 'origin_not_allowed' })
      return
    }
    next()
  }

  const requireJson: RequestHandler = (request, response, next) => {
    const mediaType = request.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      response.status(415).json({ error: 'unsupported_media_type' })
      return
    }
    next()
  }

  const hits = new Map<string, number[]>()
  let lastPrune = 0
  const allowRate = (key: string, limit: number, windowMs: number) => {
    const t = now()
    if (hits.size >= 4096 || (hits.size > 256 && t - lastPrune >= 60_000)) {
      for (const [k, stamps] of hits) {
        const alive = stamps.filter(stamp => t - stamp < windowMs)
        if (alive.length) hits.set(k, alive)
        else hits.delete(k)
      }
      lastPrune = t
    }
    const recent = (hits.get(key) ?? []).filter(stamp => t - stamp < windowMs)
    if (recent.length >= limit) { hits.set(key, recent); return false }
    if (!hits.has(key) && hits.size >= 4096) {
      const oldest = hits.keys().next().value
      if (oldest !== undefined) hits.delete(oldest)
    }
    hits.set(key, [...recent, t])
    return true
  }
  const clientIpOf = (request: Parameters<RequestHandler>[0]) =>
    request.get('X-Forwarded-For')?.split(',')[0].trim() || request.socket.remoteAddress || 'unknown'

  const login: RequestHandler = (request, response, next) => {
    const input = credentials(request.body)
    if (!input) {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    const ip = clientIpOf(request)
    const userKey = input.username.trim().toLowerCase()
    if (!allowRate('login:ip:' + ip, 20, 60_000) || !allowRate('login:user:' + userKey, 10, 60_000)) {
      response.status(429).json({ error: 'too_many_requests', message: '登录尝试过于频繁，请稍后再试' })
      return
    }
    void startSession(db, input.username, input.password, now(), sessionTtlMs).then(handle => {
      if (!handle) {
        response.status(401).json({ error: 'invalid_credentials' })
        return
      }
      const currentTime = now()
      const session = readSession(db, handle.token, currentTime)
      if (!session) {
        response.status(401).json({ error: 'invalid_session' })
        return
      }
      const previous = readSessionCookie(request.headers.cookie)
      if (previous) revokeSession(db, previous, currentTime)

      response.cookie(sessionCookieName, handle.token, { ...sessionCookieOptions, expires: new Date(handle.expiresAt) })
      response.json(publicSession(session))
    }).catch(next)
  }

  const parseJson = express.json({ limit: '16kb', inflate: false })
  router.post('/login', requireOrigin, requireJson, parseJson, login)
  router.post('/change-password', requireOrigin, requireJson, parseJson, (request, response, next) => {
    const token = readSessionCookie(request.headers.cookie)
    if (!token) {
      response.status(401).json({ error: 'invalid_session' })
      return
    }
    const input = passwordChangeInput(request.body)
    if (!input) {
      response.status(400).json({ error: 'invalid_body' })
      return
    }
    if (!allowRate('pwd:ip:' + clientIpOf(request), 10, 60_000)) {
      response.status(429).json({ error: 'too_many_requests', message: '操作过于频繁，请稍后再试' })
      return
    }
    void changeSessionPassword(db, token, input.currentPassword, input.newPassword, now).then(result => {
      if (result === 'changed') {
        response.clearCookie(sessionCookieName, sessionCookieOptions)
        response.status(204).end()
        return
      }
      const status = result === 'invalid_session' || result === 'invalid_credentials' ? 401 : 400
      response.status(status).json({ error: result })
    }).catch(next)
  })
  router.get('/session', (request, response) => {
    const token = readSessionCookie(request.headers.cookie)
    const session = token ? readSession(db, token, now()) : null
    if (!session) {
      response.status(401).json({ error: 'invalid_session' })
      return
    }
    response.json(publicSession(session))
  })
  // Internal auth_request probe for reverse proxy (e.g. gating /api/license/admin without legacy jyj-admin-portal).
  router.get('/platform-admin-check', (request, response) => {
    const token = readSessionCookie(request.headers.cookie)
    const session = token ? readSession(db, token, now()) : null
    if (!session || session.state !== 'active' || !session.grants.some(grant => grant.role === 'platform_admin')) {
      response.status(401).end()
      return
    }
    response.status(204).end()
  })
  router.get('/workspace', (request, response) => {
    const token = readSessionCookie(request.headers.cookie)
    const workspace = db.transaction(() => {
      const session = token ? readSession(db, token, now()) : null
      if (!session || session.state === 'password-change-required') return { session }
      return { session, context: readWorkspace(db, session.grants, now(), licenseEnforcement) }
    })()
    if (!workspace.session) {
      response.status(401).json({ error: 'invalid_session' })
      return
    }
    if (!workspace.context) {
      response.status(403).json({ error: 'password_change_required' })
      return
    }
    const platformAdmin = isPlatformAdmin(workspace.session.grants)
    const bureauAdmin = canManageBureauSchools(workspace.session.grants)
    response.json({
      ...workspace.context, session: publicSession(workspace.session),
      ...(bureauArchive && canReadBureauArchive(workspace.session.grants) ? { bureauArchive: true } : {}),
      ...(bureauCollect && canCollectBureauForms(workspace.session.grants) ? { bureauCollect: true } : {}),
      ...(bureauSchools && bureauAdmin ? { bureauSchools: true } : {}),
      ...(fundAdmin && bureauAdmin ? { fundAdmin: true } : {}),
      ...(bureauAdmin ? { hrSettings: true } : {}),
      ...(bureauAdmin && !db.readonly && hasPlatformMigration(db, 27) ? { bureauAccounts: true } : {}),
      ...(bureauBackup && platformAdmin ? { bureauBackup: true } : {}),
      ...(platformAdmin ? { accountAdmin: true } : {}),
      ...(canViewSchools(workspace.session.grants) ? { viewer: true } : {}),
      ...(platformAdmin ? { platformAdmin: true, ...(licenseAdminUrl ? { licenseAdminUrl } : {}) } : {}),
    })
  })
  router.post('/logout', requireOrigin, (request, response) => {
    const token = readSessionCookie(request.headers.cookie)
    if (token) revokeSession(db, token, now())
    response.clearCookie(sessionCookieName, sessionCookieOptions)
    response.status(204).end()
  })
  router.use(handleError)
  return router
}
