import { createHash, createHmac } from 'node:crypto'

// Cloudflare R2 (S3-compatible) SigV4 client & Cloudflare Worker (`payroll-archive-img`) URL signer.
// Uses pure Node crypto + native fetch with zero extra AWS SDK dependencies.

const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
const SAFE_KEY_PATTERN = /^archive\/[A-Za-z0-9._/-]+$/
const MAX_KEY_LENGTH = 256
const WORKER_MAX_TTL_SECONDS = 3600

export interface R2StorageConfig {
  accountId: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  signingSecret: string
  imageBaseUrl: string
  maxBytes?: number
  uploadTtlSeconds?: number
  viewTtlSeconds?: number
}

export interface PresignedPutGrant {
  method: 'PUT'
  url: string
  headers: {
    'Content-Type': string
    'Content-Length': string
  }
  expiresAt: number
}

export interface SignedViewGrant {
  url: string
  expiresAt: number
}

export interface R2HeadResult {
  exists: boolean
  contentLength?: number
  contentType?: string
}

export interface ArchiveObjectStore {
  presignPut(params: {
    objectKey: string
    contentType: string
    contentLength: number
    ttlSeconds: number
    nowMs: number
  }): PresignedPutGrant
  signViewUrl(params: {
    objectKey: string
    ttlSeconds: number
    nowMs: number
  }): SignedViewGrant
  headObject(objectKey: string): Promise<R2HeadResult>
  getObject(objectKey: string, maxBytes: number): Promise<Buffer>
  deleteObject(objectKey: string): Promise<void>
}

export class R2StorageError extends Error {
  constructor(
    readonly code: 'not_found' | 'too_large' | 'storage_unavailable',
    message: string,
  ) {
    super(message)
  }
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacRaw(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function hmacHex(key: string | Buffer, data: string): string {
  return createHmac('sha256', key).update(data).digest('hex')
}

function formatAmzDate(nowMs: number): { amzDate: string; dateStamp: string } {
  const iso = new Date(nowMs).toISOString().replace(/[:-]|\.\d{3}/g, '')
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  }
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string): Buffer {
  const kDate = hmacRaw('AWS4' + secretAccessKey, dateStamp)
  const kRegion = hmacRaw(kDate, 'auto')
  const kService = hmacRaw(kRegion, 's3')
  return hmacRaw(kService, 'aws4_request')
}

function canonicalUriFor(bucket: string, objectKey: string): string {
  const segments = objectKey.split('/').map(encodeRfc3986).join('/')
  return `/${encodeRfc3986(bucket)}/${segments}`
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value)
}

export function isSafeArchiveObjectKey(key: string): boolean {
  if (!key || key.length > MAX_KEY_LENGTH) return false
  if (key.includes('..') || key.includes('//') || key.includes('\\')) return false
  return SAFE_KEY_PATTERN.test(key)
}

export function buildArchiveObjectKey(regionUid: string, schoolUid: string, cloudSha256: string): string {
  const region = regionUid.trim()
  const school = schoolUid.trim()
  const sha = cloudSha256.trim().toLowerCase()
  if (!SAFE_SEGMENT_PATTERN.test(region)) throw new Error('regionUid contains invalid characters for R2 object key')
  if (!SAFE_SEGMENT_PATTERN.test(school)) throw new Error('schoolUid contains invalid characters for R2 object key')
  if (!SHA256_HEX_PATTERN.test(sha)) throw new Error('cloudSha256 must be a 64-character lowercase hex SHA-256 digest')
  const key = `archive/${region}/${school}/${sha.slice(0, 2)}/${sha}.jpg`
  if (!isSafeArchiveObjectKey(key)) throw new Error('Generated R2 object key exceeds safety constraints')
  return key
}

// Matches deployed Cloudflare Worker `payroll-archive-img` (`/archive-img?k=...&exp=...&sig=...`):
// sig = lowercase hex HMAC-SHA256(R2_SIGNING_SECRET, `${objectKey}:${expSeconds}`).
export function signWorkerImageUrl(params: {
  imageBaseUrl: string
  signingSecret: string
  objectKey: string
  ttlSeconds: number
  nowMs: number
}): SignedViewGrant {
  if (!isSafeArchiveObjectKey(params.objectKey)) {
    throw new Error('Invalid archive object key')
  }
  const ttl = Math.max(1, Math.min(Math.floor(params.ttlSeconds), WORKER_MAX_TTL_SECONDS))
  const expSeconds = Math.floor(params.nowMs / 1000) + ttl
  const sig = hmacHex(params.signingSecret, `${params.objectKey}:${expSeconds}`)
  const base = params.imageBaseUrl.replace(/\/+$/, '')
  const url = `${base}/archive-img?k=${encodeURIComponent(params.objectKey)}&exp=${expSeconds}&sig=${sig}`
  return { url, expiresAt: expSeconds * 1000 }
}

// Generates an AWS SigV4 presigned PUT URL against Cloudflare R2, locking objectKey, Content-Type, Content-Length & TTL.
export function presignR2PutUrl(params: {
  accountId: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  objectKey: string
  contentType: string
  contentLength: number
  ttlSeconds: number
  nowMs: number
}): PresignedPutGrant {
  if (!isSafeArchiveObjectKey(params.objectKey)) {
    throw new Error('Invalid archive object key')
  }
  const host = `${params.accountId}.r2.cloudflarestorage.com`
  const canonicalUri = canonicalUriFor(params.bucket, params.objectKey)
  const { amzDate, dateStamp } = formatAmzDate(params.nowMs)
  const ttl = Math.max(60, Math.min(Math.floor(params.ttlSeconds), 900))
  const credentialScope = `${dateStamp}/auto/s3/aws4_request`
  const signedHeaders = 'content-length;content-type;host'

  const queryParams: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(ttl)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ]
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&')

  const canonicalHeaders =
    `content-length:${params.contentLength}\n` +
    `content-type:${params.contentType}\n` +
    `host:${host}\n`

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(params.secretAccessKey, dateStamp)
  const signature = hmacHex(signingKey, stringToSign)
  const url = `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`

  return {
    method: 'PUT',
    url,
    headers: {
      'Content-Type': params.contentType,
      'Content-Length': String(params.contentLength),
    },
    expiresAt: params.nowMs + ttl * 1000,
  }
}

export function buildR2AuthHeaders(params: {
  method: 'HEAD' | 'GET' | 'DELETE'
  accountId: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  objectKey: string
  nowMs: number
}): { url: string; headers: Record<string, string> } {
  const host = `${params.accountId}.r2.cloudflarestorage.com`
  const canonicalUri = canonicalUriFor(params.bucket, params.objectKey)
  const { amzDate, dateStamp } = formatAmzDate(params.nowMs)
  const credentialScope = `${dateStamp}/auto/s3/aws4_request`
  const payloadHash = sha256Hex('')
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`

  const canonicalRequest = [
    params.method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveSigningKey(params.secretAccessKey, dateStamp)
  const signature = hmacHex(signingKey, stringToSign)
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`

  return {
    url: `https://${host}${canonicalUri}`,
    headers: {
      Host: host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      Authorization: authorization,
    },
  }
}

export function createR2ObjectStore(
  config: R2StorageConfig,
  options: { now?: () => number; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): ArchiveObjectStore {
  const now = options.now ?? Date.now
  const fetchFn = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000

  return {
    presignPut({ objectKey, contentType, contentLength, ttlSeconds, nowMs }) {
      return presignR2PutUrl({
        accountId: config.accountId,
        bucket: config.bucket,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        objectKey,
        contentType,
        contentLength,
        ttlSeconds,
        nowMs,
      })
    },

    signViewUrl({ objectKey, ttlSeconds, nowMs }) {
      return signWorkerImageUrl({
        imageBaseUrl: config.imageBaseUrl,
        signingSecret: config.signingSecret,
        objectKey,
        ttlSeconds,
        nowMs,
      })
    },

    async headObject(objectKey) {
      if (!isSafeArchiveObjectKey(objectKey)) return { exists: false }
      const { url, headers } = buildR2AuthHeaders({
        method: 'HEAD',
        accountId: config.accountId,
        bucket: config.bucket,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        objectKey,
        nowMs: now(),
      })
      let response: Response
      try {
        response = await fetchFn(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(timeoutMs) })
      } catch {
        throw new R2StorageError('storage_unavailable', '无法连接对象存储服务，请稍后重试')
      }
      if (response.status === 404) return { exists: false }
      if (!response.ok) {
        throw new R2StorageError('storage_unavailable', `对象存储检查失败（HTTP ${response.status}）`)
      }
      const lenRaw = response.headers.get('content-length')
      const contentLength = lenRaw && /^\d+$/.test(lenRaw) ? Number(lenRaw) : undefined
      const contentType = response.headers.get('content-type') ?? undefined
      return { exists: true, contentLength, contentType }
    },

    async getObject(objectKey, maxBytes) {
      if (!isSafeArchiveObjectKey(objectKey)) {
        throw new R2StorageError('not_found', '档案图片不存在')
      }
      const { url, headers } = buildR2AuthHeaders({
        method: 'GET',
        accountId: config.accountId,
        bucket: config.bucket,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        objectKey,
        nowMs: now(),
      })
      let response: Response
      try {
        response = await fetchFn(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) })
      } catch {
        throw new R2StorageError('storage_unavailable', '读取档案图片失败，请稍后重试')
      }
      if (response.status === 404) {
        throw new R2StorageError('not_found', '云端未找到该档案图片')
      }
      if (!response.ok) {
        throw new R2StorageError('storage_unavailable', `对象存储读取失败（HTTP ${response.status}）`)
      }
      const lenRaw = response.headers.get('content-length')
      if (lenRaw && /^\d+$/.test(lenRaw) && Number(lenRaw) > maxBytes) {
        throw new R2StorageError('too_large', '档案图片体积超出安全上限')
      }
      if (!response.body) {
        const arr = Buffer.from(await response.arrayBuffer())
        if (arr.length > maxBytes) throw new R2StorageError('too_large', '档案图片体积超出安全上限')
        return arr
      }
      const reader = response.body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel()
            throw new R2StorageError('too_large', '档案图片体积超出安全上限')
          }
          chunks.push(Buffer.from(value))
        }
      } finally {
        reader.releaseLock()
      }
      return Buffer.concat(chunks, total)
    },

    async deleteObject(objectKey) {
      if (!isSafeArchiveObjectKey(objectKey)) return
      const { url, headers } = buildR2AuthHeaders({
        method: 'DELETE',
        accountId: config.accountId,
        bucket: config.bucket,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        objectKey,
        nowMs: now(),
      })
      let response: Response
      try {
        response = await fetchFn(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(timeoutMs) })
      } catch {
        throw new R2StorageError('storage_unavailable', '清理云端对象失败')
      }
      if (response.status !== 404 && !response.ok) {
        throw new R2StorageError('storage_unavailable', `清理云端对象失败（HTTP ${response.status}）`)
      }
    },
  }
}
