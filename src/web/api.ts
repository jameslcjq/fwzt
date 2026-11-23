export interface PortalGrant {
  scope: 'school' | 'region' | 'district' | 'platform'
  schoolUid: string | null
  districtUid?: string
  role: string
}

export interface PortalSession {
  user: { accountUid: string; loginName: string; displayName: string }
  mustChangePassword: boolean
  grants: PortalGrant[]
}

export interface PortalSchool {
  uid: string
  name: string
  codes: string[]
  modules?: string[]
  expiredModules?: string[]
}

export interface PortalWorkspace {
  region: { uid: string; name: string }
  schools: PortalSchool[]
  session: PortalSession
  bureauArchive?: true
  bureauCollect?: true
  bureauSchools?: true
  bureauAccounts?: true
  bureauBackup?: true
  fundAdmin?: true
  hrSettings?: true
  accountAdmin?: true
  viewer?: true
  platformAdmin?: true
  licenseAdminUrl?: string
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code)
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isGrant(value: unknown): value is PortalGrant {
  if (!isRecord(value) || typeof value.role !== 'string') return false
  if (value.scope === 'school') return typeof value.schoolUid === 'string'
  if (value.scope === 'district') return value.schoolUid === null && typeof value.districtUid === 'string'
  return (value.scope === 'region' || value.scope === 'platform') && value.schoolUid === null
}

function isSession(value: unknown): value is PortalSession {
  if (!isRecord(value) || !isRecord(value.user)) return false
  const { user, mustChangePassword, grants } = value
  return typeof user.accountUid === 'string' && typeof user.loginName === 'string' &&
    typeof user.displayName === 'string' && typeof mustChangePassword === 'boolean' &&
    Array.isArray(grants) && grants.every(isGrant)
}

function isSchool(value: unknown): value is PortalSchool {
  return isRecord(value) && typeof value.uid === 'string' && typeof value.name === 'string' &&
    Array.isArray(value.codes) && value.codes.every(code => typeof code === 'string') &&
    (value.modules === undefined || (Array.isArray(value.modules) && value.modules.every(module => typeof module === 'string'))) &&
    (value.expiredModules === undefined || (Array.isArray(value.expiredModules) && value.expiredModules.every(module => typeof module === 'string')))
}

function isWorkspace(value: unknown): value is PortalWorkspace {
  return isRecord(value) && isRecord(value.region) && typeof value.region.uid === 'string' &&
    typeof value.region.name === 'string' && Array.isArray(value.schools) && value.schools.every(isSchool) &&
    isSession(value.session) && !value.session.mustChangePassword &&
    (value.bureauArchive === undefined || value.bureauArchive === true) &&
    (value.bureauCollect === undefined || value.bureauCollect === true) &&
    (value.bureauSchools === undefined || value.bureauSchools === true) &&
    (value.bureauAccounts === undefined || value.bureauAccounts === true) &&
    (value.bureauBackup === undefined || value.bureauBackup === true) &&
    (value.fundAdmin === undefined || value.fundAdmin === true) &&
    (value.hrSettings === undefined || value.hrSettings === true) &&
    (value.accountAdmin === undefined || value.accountAdmin === true) &&
    (value.viewer === undefined || value.viewer === true) && (value.platformAdmin === undefined || value.platformAdmin === true) &&
    (value.licenseAdminUrl === undefined || typeof value.licenseAdminUrl === 'string')
}

function fetchPlatform(path: string, method: 'GET' | 'POST', body?: object) {
  return fetch('/api/platform/' + path, {
    method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
}

async function responseJson(response: Response): Promise<unknown> {
  return response.headers.get('Content-Type')?.startsWith('application/json') ? response.json() : undefined
}

function platformError(response: Response, value: unknown) {
  return new ApiError(response.status, isRecord(value) && typeof value.error === 'string' ? value.error : 'request_failed')
}

export async function requestPlatform(path: string, method: 'GET' | 'POST', expectedStatus: 200 | 204, body?: object): Promise<unknown> {
  const response = await fetchPlatform(path, method, body)
  if (response.status === 204 && expectedStatus === 204) return undefined
  const value = await responseJson(response)
  if (!response.ok) throw platformError(response, value)
  if (response.status !== expectedStatus) throw new Error('Unexpected HTTP response status')
  return value
}

export async function requestPlatformWorkbook(path: string) {
  const response = await fetchPlatform(path, 'GET')
  if (!response.ok) throw platformError(response, await responseJson(response))
  const type = response.headers.get('Content-Type')?.split(';')[0].trim()
  if (response.status !== 200 || type !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    throw new Error('Unexpected workbook response')
  }
  const header = response.headers.get('Content-Disposition') ?? ''
  const encoded = /;\s*filename\*=UTF-8''([^;]+)/i.exec(header)?.[1]
  const filename = encoded ? decodeURIComponent(encoded) : /;\s*filename="([^"]+)"/i.exec(header)?.[1]
  if (!filename || !/^[\p{L}\p{N}._-]+\.xlsx$/u.test(filename)) throw new Error('Invalid workbook filename')
  return { filename, blob: await response.blob() }
}

function requireSession(value: unknown) {
  if (!isSession(value)) throw new Error('Unexpected session response')
  return value
}

export const portalApi = {
  async session() { return requireSession(await requestPlatform('auth/session', 'GET', 200)) },
  async login(username: string, password: string) {
    return requireSession(await requestPlatform('auth/login', 'POST', 200, { username, password }))
  },
  async workspace() {
    const value = await requestPlatform('auth/workspace', 'GET', 200)
    if (!isWorkspace(value)) throw new Error('Unexpected workspace response')
    return value
  },
  async logout() { await requestPlatform('auth/logout', 'POST', 204) },
  async changePassword(currentPassword: string, newPassword: string) {
    await requestPlatform('auth/change-password', 'POST', 204, { currentPassword, newPassword })
  },
}
