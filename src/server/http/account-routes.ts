import { randomBytes } from 'node:crypto'
import express, { type RequestHandler } from 'express'
import { readSession } from '../auth/sessions.js'
import { canManageBureauSchools } from '../bureau/school-registry.js'
import type { PlatformDatabase } from '../database.js'
import { buildAccountImportPreview, importAccounts } from '../auth/account-preview.js'
import { setAccountDisabled } from '../auth/accounts.js'
import { readRegion } from '../regions.js'
import { readSessionCookie } from './auth-routes.js'

// Platform-administrator account management: list accounts, adjust school grants, disable accounts.
// Reuses the existing account import preview validation; the UI never shows credential material.
export function createAccountRouter(db: PlatformDatabase, trustedOrigin: string, now: () => number) {
  const router = express.Router()
  const gate: RequestHandler = (request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const cookie = readSessionCookie(request.headers.cookie)
    const session = cookie ? readSession(db, cookie, now()) : null
    if (!session) response.status(401).json({ error: 'invalid_session' })
    else if (session.state === 'password-change-required') response.status(403).json({ error: 'password_change_required' })
    else if (!canManageBureauSchools(session.grants)) response.status(403).json({ error: 'account_admin_denied' })
    else { response.locals.accountUid = session.accountUid; response.locals.accountName = session.displayName; next() }
  }
  const writeGuard: RequestHandler = (request, response, next) => {
    if (request.get('Origin') !== trustedOrigin) response.status(403).json({ error: 'origin_not_allowed' })
    else next()
  }

  router.get('/', gate, (_request, response) => {
    const rows = db.prepare<[], { accountUid: string; loginName: string; displayName: string; disabled: number; mustChangePassword: number; schoolUid: string | null; scope: string; role: string }>(`
      SELECT a.account_uid AS accountUid, a.login_name AS loginName, a.display_name AS displayName,
             a.disabled, a.must_change_password AS mustChangePassword, m.school_uid AS schoolUid, m.scope, m.role
      FROM auth_accounts a
      LEFT JOIN auth_memberships m ON m.account_uid = a.account_uid
      ORDER BY a.login_name, m.scope, m.school_uid, m.role`).all()
    const accounts = new Map<string, { accountUid: string; loginName: string; displayName: string; disabled: boolean; mustChangePassword: boolean; grants: { scope: string; schoolUid: string | null; role: string }[] }>()
    for (const row of rows) {
      let account = accounts.get(row.accountUid)
      if (!account) { account = { accountUid: row.accountUid, loginName: row.loginName, displayName: row.displayName, disabled: Boolean(row.disabled), mustChangePassword: Boolean(row.mustChangePassword), grants: [] }; accounts.set(row.accountUid, account) }
      if (row.scope) account.grants.push({ scope: row.scope, schoolUid: row.schoolUid, role: row.role })
    }
    response.json({ accounts: [...accounts.values()] })
  })

  router.put('/:accountUid/disabled', gate, writeGuard, express.json({ limit: '4kb', inflate: false }), (request, response) => {
    const disabled = (request.body as { disabled?: unknown } | null)?.disabled
    if (typeof disabled !== 'boolean') { response.status(400).json({ error: 'invalid_body' }); return }
    response.json({ ok: setAccountDisabled(db, String(request.params.accountUid), disabled) })
  })

  router.get('/preview', gate, (request, response) => {
    const region = readRegion(db)
    const rows = JSON.parse(String(request.query.rows ?? '[]')) as unknown as Parameters<typeof buildAccountImportPreview>[1]['rows']
    if (!region || !Array.isArray(rows) || rows.length === 0) { response.status(400).json({ error: 'invalid_body' }); return }
    response.json(buildAccountImportPreview(db, { regionUid: region.uid, rows }))
  })

  router.post('/import', gate, writeGuard, express.json({ limit: '1mb', inflate: false }), (request, response) => {
    const region = readRegion(db)
    const rows = (request.body as { rows?: unknown } | null)?.rows
    if (!region || !Array.isArray(rows) || rows.length === 0) { response.status(400).json({ error: 'invalid_body' }); return }
    try {
      const preview = buildAccountImportPreview(db, { regionUid: region.uid, rows: rows as Parameters<typeof buildAccountImportPreview>[1]['rows'] })
      if (preview.records.some(record => record.status === 'needs-review')) { response.status(409).json({ error: 'conflict', message: '账号预览需要先核对' }); return }
      response.json(importAccounts(db, { regionUid: region.uid, rows: rows as Parameters<typeof importAccounts>[1]['rows'] }))
    } catch (error) {
      response.status(400).json({ error: 'rejected', message: error instanceof Error ? error.message : '账号导入不正确' })
    }
  })

  // Server-generated temporary passwords, following the authorization service rule.
  router.post('/temporary-password', gate, writeGuard, express.json({ limit: '4kb', inflate: false }), (_request, response) => {
    response.json({ password: randomBytes(18).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 16) })
  })

  return router
}
