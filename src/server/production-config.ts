import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

// D-60: the production entry reads two things.
// 1. A JSON configuration file with NO secrets (paths, switches, public keys). Unknown keys are rejected so a typo
//    never silently turns a feature off.
// 2. Secrets as separate files in the systemd credentials directory ($CREDENTIALS_DIRECTORY, filled by LoadCredential),
//    one file per secret, never environment variables. Whether a token keeps its legacy value or is replaced is decided at
//    cut-over (D-32, D-36, D-42); the file just holds whichever value was chosen.
export const credentialNames = {
  regionKey: 'region-key',
  travelIntegrationToken: 'travel-integration-token',
  fundApiToken: 'fund-api-token',
  fundSchoolTokenSecret: 'fund-school-token-secret',
  invoiceSessionSecret: 'invoice-session-secret',
  invoiceDesktopToken: 'invoice-desktop-token',
  invoiceWebBridgeSecret: 'invoice-web-bridge-secret',
  wechatAppSecret: 'wechat-app-secret',
  shulianyunAppCode: 'shulianyun-app-code',
  r2AccessKeyId: 'r2-access-key-id',
  r2SecretAccessKey: 'r2-secret-access-key',
  r2SigningSecret: 'r2-signing-secret',
} as const

export interface ArchiveImagesConfig {
  enabled: boolean
  accountId: string
  bucket: string
  imageBaseUrl: string
  maxBytes: number
  uploadTtlSeconds: number
  viewTtlSeconds: number
  maxMaskConcurrency: number
}

export interface ProductionConfig {
  regionUid: string
  trustedOrigin: string
  listen: { host: string; port: number }
  database: string
  webDirectory: string
  attachmentDir: string | null
  sessionTtlHours: number
  backup: { directory: string; intervalHours: number; retention: number } | null
  bureau: { archive: boolean; collect: boolean; schools: boolean; registryAuth: boolean; deadline: { dayOfMonth: number; timeZone: string } | null }
  hr: boolean
  travel: { enabled: boolean; integration: boolean }
  fund: { enabled: boolean; publicBaseUrl: string | null; schoolTokenSecret: boolean }
  invoices: { enabled: boolean; database: string; attachmentDir: string; wechatAppId: string | null; verifyOnCapture: boolean } | null
  licensing: { enforcement: boolean; claimKeys: Record<string, string>; adminUrl: string | null; verifyUrl: string | null }
  archiveImages: ArchiveImagesConfig | null
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

class ConfigError extends Error {}

function only(value: unknown, where: string, keys: readonly string[]): Json {
  if (!isObject(value)) throw new ConfigError(where + ' must be an object')
  const unknown = Object.keys(value).filter(key => !keys.includes(key))
  if (unknown.length) throw new ConfigError(where + ' has unknown keys: ' + unknown.join(', '))
  return value
}
function text(value: unknown, where: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new ConfigError(where + ' must be a non-empty string')
  return value
}
function path(value: unknown, where: string): string {
  const result = text(value, where)
  if (!isAbsolute(result)) throw new ConfigError(where + ' must be an absolute path')
  return result
}
function flag(value: unknown, where: string, fallback = false): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new ConfigError(where + ' must be true or false')
  return value
}
function integer(value: unknown, where: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) throw new ConfigError(`${where} must be an integer from ${min} to ${max}`)
  return value as number
}

export function parseProductionConfig(textValue: string): ProductionConfig {
  let raw: unknown
  try { raw = JSON.parse(textValue) } catch { throw new ConfigError('The configuration file is not valid JSON') }
  const root = only(raw, 'config', ['regionUid', 'trustedOrigin', 'listen', 'database', 'webDirectory', 'attachmentDir', 'sessionTtlHours', 'backup', 'bureau', 'hr', 'travel', 'fund', 'invoices', 'licensing', 'archiveImages'])
  const listen = only(root.listen, 'listen', ['host', 'port'])
  const host = text(listen.host, 'listen.host')
  // The platform sits behind the reverse proxy that terminates TLS; it must not listen on a public address itself.
  if (host !== '127.0.0.1' && host !== '::1') throw new ConfigError('listen.host must be a loopback address (127.0.0.1 or ::1)')
  const backup = root.backup === undefined || root.backup === null ? null : only(root.backup, 'backup', ['directory', 'intervalHours', 'retention'])
  const bureau = only(root.bureau ?? {}, 'bureau', ['archive', 'collect', 'schools', 'registryAuth', 'deadline'])
  const deadline = bureau.deadline === undefined || bureau.deadline === null ? null : only(bureau.deadline, 'bureau.deadline', ['dayOfMonth', 'timeZone'])
  const travel = only(root.travel ?? {}, 'travel', ['enabled', 'integration'])
  const fund = only(root.fund ?? {}, 'fund', ['enabled', 'publicBaseUrl', 'schoolTokenSecret'])
  const invoices = root.invoices === undefined || root.invoices === null ? null : only(root.invoices, 'invoices', ['enabled', 'database', 'attachmentDir', 'wechatAppId', 'verifyOnCapture'])
  const licensing = only(root.licensing ?? {}, 'licensing', ['enforcement', 'claimKeys', 'adminUrl', 'verifyUrl'])
  const rawArchiveImages = root.archiveImages === undefined || root.archiveImages === null
    ? null
    : only(root.archiveImages, 'archiveImages', ['enabled', 'accountId', 'bucket', 'imageBaseUrl', 'maxBytes', 'uploadTtlSeconds', 'viewTtlSeconds', 'maxMaskConcurrency'])
  let archiveImages: ArchiveImagesConfig | null = null
  if (rawArchiveImages) {
    const enabled = flag(rawArchiveImages.enabled, 'archiveImages.enabled', false)
    if (enabled) {
      const accountId = text(rawArchiveImages.accountId, 'archiveImages.accountId').trim()
      if (!/^[a-f0-9]{16,64}$/i.test(accountId)) {
        throw new ConfigError('archiveImages.accountId must be a valid Cloudflare account ID')
      }
      const bucket = text(rawArchiveImages.bucket, 'archiveImages.bucket').trim()
      if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) {
        throw new ConfigError('archiveImages.bucket must be a valid R2 bucket name')
      }
      const rawBaseUrl = text(rawArchiveImages.imageBaseUrl, 'archiveImages.imageBaseUrl').trim().replace(/\/+$/, '')
      if (!URL.canParse(rawBaseUrl) || new URL(rawBaseUrl).protocol !== 'https:') {
        throw new ConfigError('archiveImages.imageBaseUrl must be a valid https:// URL')
      }
      archiveImages = {
        enabled: true,
        accountId,
        bucket,
        imageBaseUrl: rawBaseUrl,
        maxBytes: integer(rawArchiveImages.maxBytes ?? 1_048_576, 'archiveImages.maxBytes', 65_536, 5_242_880),
        uploadTtlSeconds: integer(rawArchiveImages.uploadTtlSeconds ?? 300, 'archiveImages.uploadTtlSeconds', 60, 900),
        viewTtlSeconds: integer(rawArchiveImages.viewTtlSeconds ?? 180, 'archiveImages.viewTtlSeconds', 30, 300),
        maxMaskConcurrency: integer(rawArchiveImages.maxMaskConcurrency ?? 2, 'archiveImages.maxMaskConcurrency', 1, 4),
      }
    } else {
      archiveImages = {
        enabled: false,
        accountId: typeof rawArchiveImages.accountId === 'string' ? rawArchiveImages.accountId.trim() : '',
        bucket: typeof rawArchiveImages.bucket === 'string' ? rawArchiveImages.bucket.trim() : '',
        imageBaseUrl: typeof rawArchiveImages.imageBaseUrl === 'string' ? rawArchiveImages.imageBaseUrl.trim().replace(/\/+$/, '') : '',
        maxBytes: 1_048_576,
        uploadTtlSeconds: 300,
        viewTtlSeconds: 180,
        maxMaskConcurrency: 2,
      }
    }
  }
  const licenseAdminUrl = licensing.adminUrl === undefined
    ? '/api/license/admin/center'
    : licensing.adminUrl === null
      ? null
      : text(licensing.adminUrl, 'licensing.adminUrl').trim()
  if (licenseAdminUrl !== null && !licenseAdminUrl.startsWith('/') && !licenseAdminUrl.startsWith('https://')) {
    throw new ConfigError('licensing.adminUrl must start with / or https://')
  }
  const licenseVerifyUrl = licensing.verifyUrl === undefined || licensing.verifyUrl === null
    ? null
    : text(licensing.verifyUrl, 'licensing.verifyUrl').trim()
  if (licenseVerifyUrl !== null) {
    if (!URL.canParse(licenseVerifyUrl)) throw new ConfigError('licensing.verifyUrl must be a valid URL')
    const parsedVerify = new URL(licenseVerifyUrl)
    const isLoopbackHttp = parsedVerify.protocol === 'http:' && (
      parsedVerify.hostname === '127.0.0.1' || parsedVerify.hostname === '::1' || parsedVerify.hostname === '[::1]'
    )
    if (parsedVerify.protocol !== 'https:' && !isLoopbackHttp) {
      throw new ConfigError('licensing.verifyUrl must use https:// or loopback http://')
    }
  }
  const claimKeys = licensing.claimKeys ?? {}
  if (!isObject(claimKeys)) throw new ConfigError('licensing.claimKeys must be an object of key id to PEM public key')
  for (const [keyId, pem] of Object.entries(claimKeys)) {
    if (typeof pem !== 'string' || !pem.includes('BEGIN PUBLIC KEY')) throw new ConfigError('licensing.claimKeys.' + keyId + ' must be a PEM public key')
  }
  const config: ProductionConfig = {
    regionUid: text(root.regionUid, 'regionUid'),
    trustedOrigin: text(root.trustedOrigin, 'trustedOrigin'),
    listen: { host, port: integer(listen.port, 'listen.port', 1024, 65_535) },
    database: path(root.database, 'database'),
    webDirectory: path(root.webDirectory, 'webDirectory'),
    attachmentDir: root.attachmentDir === undefined || root.attachmentDir === null ? null : path(root.attachmentDir, 'attachmentDir'),
    sessionTtlHours: integer(root.sessionTtlHours ?? 8, 'sessionTtlHours', 1, 24 * 30),
    backup: backup && { directory: path(backup.directory, 'backup.directory'), intervalHours: integer(backup.intervalHours, 'backup.intervalHours', 1, 168), retention: integer(backup.retention, 'backup.retention', 1, 365) },
    bureau: { archive: flag(bureau.archive, 'bureau.archive'), collect: flag(bureau.collect, 'bureau.collect'), schools: flag(bureau.schools, 'bureau.schools'),
      registryAuth: flag(bureau.registryAuth, 'bureau.registryAuth'),
      deadline: deadline && { dayOfMonth: integer(deadline.dayOfMonth, 'bureau.deadline.dayOfMonth', 1, 31), timeZone: text(deadline.timeZone, 'bureau.deadline.timeZone') } },
    hr: flag(root.hr, 'hr'),
    travel: { enabled: flag(travel.enabled, 'travel.enabled'), integration: flag(travel.integration, 'travel.integration') },
    fund: { enabled: flag(fund.enabled, 'fund.enabled'), publicBaseUrl: fund.publicBaseUrl === undefined || fund.publicBaseUrl === null ? null : text(fund.publicBaseUrl, 'fund.publicBaseUrl'),
      schoolTokenSecret: flag(fund.schoolTokenSecret, 'fund.schoolTokenSecret') },
    invoices: invoices && { enabled: flag(invoices.enabled, 'invoices.enabled', true), database: path(invoices.database, 'invoices.database'),
      attachmentDir: path(invoices.attachmentDir, 'invoices.attachmentDir'),
      wechatAppId: invoices.wechatAppId === undefined || invoices.wechatAppId === null ? null : text(invoices.wechatAppId, 'invoices.wechatAppId'),
      verifyOnCapture: flag(invoices.verifyOnCapture, 'invoices.verifyOnCapture') },
    licensing: { enforcement: flag(licensing.enforcement, 'licensing.enforcement'), claimKeys: claimKeys as Record<string, string>, adminUrl: licenseAdminUrl, verifyUrl: licenseVerifyUrl },
    archiveImages,
  }
  if (config.backup && resolve(config.backup.directory) === resolve(config.database, '..')) throw new ConfigError('backup.directory must not be the database directory')
  if (config.travel.integration && !config.travel.enabled) throw new ConfigError('travel.integration needs travel.enabled')
  if (config.fund.schoolTokenSecret && !config.fund.enabled) throw new ConfigError('fund.schoolTokenSecret needs fund.enabled')
  return config
}

export interface CredentialStat {
  mode: number
  uid: number
}

// Explicit files, root processes and self-owned files must never grant group/other bits.
// For non-root services reading from systemd LoadCredential= ($CREDENTIALS_DIRECTORY), systemd grants read-only
// access to root-owned credentials via a POSIX ACL (u:<service>:r--), which stat() reflects in the group read bit
// (0440) inside a root-owned non-world-accessible, non-group-writable directory (e.g. 0550/0500/0750).
export function isCredentialModeAllowed(
  file: CredentialStat,
  options: { currentUid?: number; credentialsDir?: CredentialStat } = {},
): boolean {
  if (!options.credentialsDir || options.currentUid === undefined || options.currentUid === 0 || file.uid === options.currentUid) {
    return (file.mode & 0o077) === 0
  }
  const dir = options.credentialsDir
  return dir.uid === 0 && (dir.mode & 0o027) === 0 && file.uid === 0 && (file.mode & 0o237) === 0
}

// Reads one secret from the credentials directory. Secrets are never logged; errors name only the credential.
export function readCredential(directory: string, name: string, required: true): string
export function readCredential(directory: string, name: string, required: false): string | undefined
export function readCredential(directory: string, name: string, required: boolean): string | undefined {
  const file = join(directory, name)
  let info
  try { info = statSync(file) } catch {
    if (required) throw new ConfigError('Missing credential: ' + name)
    return undefined
  }
  if (!info.isFile()) throw new ConfigError('Credential is not a file: ' + name)
  if (process.platform !== 'win32') {
    const dirInfo = statSync(directory)
    if (!isCredentialModeAllowed(info, { currentUid: process.getuid?.(), credentialsDir: dirInfo })) {
      throw new ConfigError('Credential must not be readable by group or others: ' + name)
    }
  }
  const value = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  if (!value || /[\r\n]/.test(value)) throw new ConfigError('Credential must be one non-empty line: ' + name)
  return value
}

export interface ProductionSecrets {
  travelIntegrationToken?: string
  fundApiToken?: string
  fundSchoolTokenSecret?: string
  invoice?: { sessionSecret: string; desktopToken: string; webBridgeSecret: string; wechatAppSecret?: string; shulianyunAppCode?: string }
  archiveImages?: { accessKeyId: string; secretAccessKey: string; signingSecret: string }
}

// Only the secrets the enabled features need are read, and each of them must exist.
export function readProductionSecrets(config: ProductionConfig, credentialsDirectory: string): ProductionSecrets {
  const secrets: ProductionSecrets = {}
  if (config.travel.integration) secrets.travelIntegrationToken = readCredential(credentialsDirectory, credentialNames.travelIntegrationToken, true)
  if (config.fund.enabled) {
    secrets.fundApiToken = readCredential(credentialsDirectory, credentialNames.fundApiToken, true)
    if (config.fund.schoolTokenSecret) secrets.fundSchoolTokenSecret = readCredential(credentialsDirectory, credentialNames.fundSchoolTokenSecret, true)
  }
  if (config.invoices?.enabled) {
    secrets.invoice = {
      sessionSecret: readCredential(credentialsDirectory, credentialNames.invoiceSessionSecret, true),
      desktopToken: readCredential(credentialsDirectory, credentialNames.invoiceDesktopToken, true),
      webBridgeSecret: readCredential(credentialsDirectory, credentialNames.invoiceWebBridgeSecret, true),
      wechatAppSecret: readCredential(credentialsDirectory, credentialNames.wechatAppSecret, false),
      shulianyunAppCode: readCredential(credentialsDirectory, credentialNames.shulianyunAppCode, false),
    }
  }
  if (config.archiveImages?.enabled) {
    secrets.archiveImages = {
      accessKeyId: readCredential(credentialsDirectory, credentialNames.r2AccessKeyId, true),
      secretAccessKey: readCredential(credentialsDirectory, credentialNames.r2SecretAccessKey, true),
      signingSecret: readCredential(credentialsDirectory, credentialNames.r2SigningSecret, true),
    }
  }
  return secrets
}

export { ConfigError }
