import express, { type ErrorRequestHandler } from 'express'
import type { PlatformDatabase } from '../database.js'
import { applyLicenseClaim, ClaimRejected, type SignedClaim, type TrustedKeys } from '../licensing/claims.js'

// Entry for signed licence claims pushed by the licence service. The signature is the authentication: nothing here
// trusts a cookie, a shared password or the caller's address, and the platform never returns an initial password.
const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) { next(error); return }
  const type = error && typeof error === 'object' && 'type' in error ? error.type : undefined
  if (type === 'entity.too.large') response.status(413).json({ error: 'body_too_large' })
  else if (type === 'entity.parse.failed') response.status(400).json({ error: 'invalid_body' })
  else response.status(500).json({ error: 'license_unavailable' })
}

export function createLicenseClaimRouter(db: PlatformDatabase, trusted: TrustedKeys, now: () => number) {
  const router = express.Router()
  router.post('/claims', (request, response, next) => {
    if (!request.is('application/json')) response.status(415).json({ error: 'unsupported_media_type' })
    else next()
  }, express.json({ limit: '16kb', inflate: false }), (request, response) => {
    response.set('Cache-Control', 'no-store')
    try {
      const result = applyLicenseClaim(db, request.body as SignedClaim, trusted, now())
      response.json({ schoolUid: result.schoolUid, created: result.created, linked: result.linked, modules: result.modules, adminCreated: result.adminCreated })
    } catch (error) {
      if (error instanceof ClaimRejected) {
        // A repeated delivery is not a failure for the sender: tell it the claim is already in place.
        response.status(error.reason === 'duplicate' ? 200 : (error.reason === 'stale' || error.reason === 'school-conflict') ? 409 : 400).json({ error: error.reason })
        return
      }
      throw error
    }
  })
  router.use(handleError)
  return router
}
