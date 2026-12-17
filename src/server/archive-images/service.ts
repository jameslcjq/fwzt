import { randomUUID } from 'node:crypto'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'
import { encryptIdentityNumber } from '../people/identity-cipher.js'
import { identityNumberDigest, normalizeIdentityNumber } from '../people/identity-number.js'
import type { PersonKeys } from '../people/person-import.js'
import { readRegion } from '../regions.js'
import {
  createMaskRenderer,
  MaskRendererError,
  type MaskLayout,
  type MaskRenderer,
  type RectBox,
  type RowBand,
} from './mask-renderer.js'
import {
  buildArchiveObjectKey,
  createR2ObjectStore,
  isValidSha256Hex,
  R2StorageError,
  type ArchiveObjectStore,
  type PresignedPutGrant,
  type R2StorageConfig,
  type SignedViewGrant,
} from './r2-client.js'

// Optional Archive Inspection Images service (spec §6, migration 047):
// - Enforces two-level switches: platform config `enabled` + per-school `hr_archive_image_settings.enabled`
//   (plus `teacher_self_view_enabled` for teacher masked self-service viewing).
// - Presigned direct-to-R2 PUT upload (≤ 1 MB JPEG), SHA-256 deduplication, metadata + row band registration,
//   zero-reupload coordinate updates, immediate revocation with orphan R2 cleanup, Cloudflare Worker signed
//   full-page viewing for school admins/finance, and in-memory Sharp whitelist pixel masking for teachers.

export interface ArchiveImagesRuntimeOptions {
  enabled: boolean
  config?: R2StorageConfig
  maxBytes?: number
  uploadTtlSeconds?: number
  viewTtlSeconds?: number
  maxMaskConcurrency?: number
  verifyR2OnRegister?: boolean
  store?: ArchiveObjectStore
  renderer?: MaskRenderer
  identityKeys?: PersonKeys
}

export interface ArchiveActor {
  accountUid?: string | null
  instanceUid?: string | null
  name: string
}

export interface SchoolArchiveImageSettings {
  platformEnabled: boolean
  enabled: boolean
  teacherSelfViewEnabled: boolean
  updatedAt: number | null
  updatedByName: string
}

export interface ArchivePageRowInput {
  personUid?: string | null
  personName?: string | null
  identity?: string | null
  identityNumber?: string | null
  rowIndex?: number
  bands: RowBand[]
  summary?: string
}

export interface RegisterArchivePageInput {
  pageKind: 'collective' | 'personal'
  title: string
  docNumber?: string
  effectiveDate?: string | null
  pageNo?: number
  localRefNo?: string
  originalSha256: string
  cloudSha256: string
  byteSize: number
  width: number
  height: number
  reviewed?: boolean
  maskLayout?: MaskLayout | null
  rows: ArchivePageRowInput[]
}

export interface UpdateArchivePageInput {
  title?: string
  docNumber?: string
  effectiveDate?: string | null
  reviewed?: boolean
  maskLayout?: MaskLayout | null
  rows?: ArchivePageRowInput[]
}

export interface ArchivePageRowInfo {
  rowUid: string
  personUid: string | null
  personName: string
  rowIndex: number
  bands: RowBand[]
  summary: string
  status: 'active' | 'revoked'
}

export interface ArchivePageInfo {
  pageUid: string
  schoolUid: string
  pageKind: 'collective' | 'personal'
  title: string
  docNumber: string
  effectiveDate: string | null
  pageNo: number
  localRefNo: string
  originalSha256: string
  cloudSha256: string
  objectKey: string
  byteSize: number
  width: number
  height: number
  reviewed: boolean
  maskLayout: MaskLayout | null
  status: 'active' | 'revoked'
  revokedReason: string
  revokedAt: number | null
  revokedByName: string
  r2DeletedAt: number | null
  uploadedByName: string
  createdAt: number
  updatedAt: number
  rows: ArchivePageRowInfo[]
}

export interface TeacherArchivePageItem {
  pageUid: string
  pageKind: 'collective' | 'personal'
  title: string
  docNumber: string
  effectiveDate: string | null
  pageNo: number
  summary: string
  createdAt: number
}

export type ArchiveImageErrorCode =
  | 'archive_images_disabled'
  | 'archive_images_school_disabled'
  | 'teacher_self_view_disabled'
  | 'invalid_request'
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'not_uploaded'
  | 'not_viewable'
  | 'mask_busy'
  | 'storage_unavailable'

export class ArchiveImageError extends Error {
  constructor(
    readonly code: ArchiveImageErrorCode,
    message: string,
    readonly statusCode: number,
  ) {
    super(message)
  }
}

const suspectedIdentityPattern = /(?<!\d)\d{17}[\dXx](?!\d)/
const effectiveDatePattern = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/

function assertNoSuspectedIdentity(value: string, label: string): void {
  if (suspectedIdentityPattern.test(value)) {
    throw new ArchiveImageError('invalid_request', `${label}中不得包含疑似 18 位身份证号码`, 400)
  }
}

function validateRectBox(raw: unknown, width: number, height: number, label: string): RectBox {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArchiveImageError('invalid_request', `${label}必须为包含 x1, y1, x2, y2 的对象`, 400)
  }
  const obj = raw as Record<string, unknown>
  const x1 = obj.x1
  const y1 = obj.y1
  const x2 = obj.x2
  const y2 = obj.y2
  if (
    typeof x1 !== 'number' || typeof y1 !== 'number' || typeof x2 !== 'number' || typeof y2 !== 'number'
    || !Number.isInteger(x1) || !Number.isInteger(y1) || !Number.isInteger(x2) || !Number.isInteger(y2)
    || x1 < 0 || y1 < 0 || x2 > width || y2 > height || x2 <= x1 || y2 <= y1
  ) {
    throw new ArchiveImageError('invalid_request', `${label}坐标超出图片尺寸（${width}×${height}）或无效`, 400)
  }
  return { x1, y1, x2, y2 }
}

function validateMaskLayout(raw: unknown, width: number, height: number): MaskLayout | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ArchiveImageError('invalid_request', 'maskLayout 格式无效', 400)
  }
  const obj = raw as Record<string, unknown>
  const tableArea = validateRectBox(obj.tableArea, width, height, '人员明细区(tableArea)')
  const headerArea = validateRectBox(obj.headerArea, width, height, '表头区(headerArea)')
  return { tableArea, headerArea }
}

function validateBands(raw: unknown, pageKind: 'collective' | 'personal', width: number, height: number, maskLayout: MaskLayout | null): RowBand[] {
  if (raw === undefined || raw === null) {
    if (pageKind === 'personal') return []
    throw new ArchiveImageError('invalid_request', '集体审批表的绑定记录必须提供 bands 行坐标数组', 400)
  }
  if (!Array.isArray(raw)) {
    throw new ArchiveImageError('invalid_request', 'bands 必须为数组', 400)
  }
  if (pageKind === 'personal' && raw.length === 0) return []
  if (raw.length > 10) {
    throw new ArchiveImageError('invalid_request', '单人单页最多支持 10 段续行坐标', 400)
  }
  const result: RowBand[] = []
  for (const [idx, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 段行坐标格式无效`, 400)
    }
    const obj = item as Record<string, unknown>
    const y1 = obj.y1
    const y2 = obj.y2
    if (
      typeof y1 !== 'number' || typeof y2 !== 'number'
      || !Number.isInteger(y1) || !Number.isInteger(y2)
      || y1 < 0 || y2 > height || y2 <= y1
    ) {
      throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 段行坐标 y1/y2 超出图片高度或无效`, 400)
    }
    const band: RowBand = { y1, y2 }
    if (obj.x1 !== undefined || obj.x2 !== undefined) {
      const x1 = obj.x1
      const x2 = obj.x2
      if (
        typeof x1 !== 'number' || typeof x2 !== 'number'
        || !Number.isInteger(x1) || !Number.isInteger(x2)
        || x1 < 0 || x2 > width || x2 <= x1
      ) {
        throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 段行坐标 x1/x2 超出图片宽度或无效`, 400)
      }
      band.x1 = x1
      band.x2 = x2
    } else if (pageKind === 'collective' && maskLayout) {
      // Optional x1/x2 defaults to tableArea horizontally at render time.
    }
    result.push(band)
  }
  return result
}

export function createArchiveImageService(
  db: PlatformDatabase,
  now: () => number,
  options: ArchiveImagesRuntimeOptions,
) {
  const hasMigration = hasPlatformMigration(db, 47)
  const hasIdentityBinding = hasPlatformMigration(db, 48)
  const hasIdentityCipher = hasPlatformMigration(db, 49)
  const platformEnabled = Boolean(options.enabled && hasMigration && (options.store || options.config))
  const identityKeys = options.identityKeys
  const maxBytes = options.maxBytes ?? options.config?.maxBytes ?? 1_048_576
  const uploadTtlSeconds = options.uploadTtlSeconds ?? options.config?.uploadTtlSeconds ?? 300
  const viewTtlSeconds = options.viewTtlSeconds ?? options.config?.viewTtlSeconds ?? 180
  const verifyR2OnRegister = options.verifyR2OnRegister ?? true
  const store: ArchiveObjectStore | null = platformEnabled
    ? (options.store ?? createR2ObjectStore(options.config!, { now }))
    : null
  const renderer: MaskRenderer = options.renderer ?? createMaskRenderer({ maxConcurrency: options.maxMaskConcurrency ?? 2 })

  function requirePlatformEnabled(): ArchiveObjectStore {
    if (!platformEnabled || !store) {
      throw new ArchiveImageError('archive_images_disabled', '平台未开启档案查验图功能', 404)
    }
    return store
  }

  function getRegionUid(): string {
    const region = readRegion(db)
    if (!region?.uid) {
      throw new ArchiveImageError('storage_unavailable', '系统未初始化地区标识，暂不可生成对象路径', 503)
    }
    return region.uid
  }

  function getSchoolSettings(schoolUid: string): SchoolArchiveImageSettings {
    if (!hasMigration) {
      return { platformEnabled: false, enabled: false, teacherSelfViewEnabled: false, updatedAt: null, updatedByName: '' }
    }
    const row = db.prepare<[string], {
      enabled: number
      teacherSelfViewEnabled: number
      updatedAt: number
      updatedByName: string
    }>(`
      SELECT enabled, teacher_self_view_enabled AS teacherSelfViewEnabled,
             updated_at AS updatedAt, updated_by_name AS updatedByName
      FROM hr_archive_image_settings
      WHERE school_uid = ?
    `).get(schoolUid)
    const schoolEnabled = row ? row.enabled === 1 : true
    const teacherSelfView = row ? (row.enabled === 1 && row.teacherSelfViewEnabled === 1) : true
    return {
      platformEnabled,
      enabled: platformEnabled && schoolEnabled,
      teacherSelfViewEnabled: platformEnabled && teacherSelfView,
      updatedAt: row?.updatedAt ?? null,
      updatedByName: row?.updatedByName ?? '',
    }
  }

  function requireSchoolEnabled(schoolUid: string): { store: ArchiveObjectStore; settings: SchoolArchiveImageSettings } {
    const activeStore = requirePlatformEnabled()
    const settings = getSchoolSettings(schoolUid)
    if (!settings.enabled) {
      throw new ArchiveImageError('archive_images_school_disabled', '本校尚未开启档案查验图功能，请联系学校管理员在「本校账号」中开启', 403)
    }
    return { store: activeStore, settings }
  }

  function updateSchoolSettings(
    schoolUid: string,
    input: { enabled: boolean; teacherSelfViewEnabled?: boolean },
    actor: { accountUid: string; name: string },
  ): SchoolArchiveImageSettings {
    requirePlatformEnabled()
    const ts = now()
    const enabledInt = input.enabled ? 1 : 0
    const prev = getSchoolSettings(schoolUid)
    const nextTeacherInt = input.enabled
      ? (input.teacherSelfViewEnabled !== undefined ? (input.teacherSelfViewEnabled ? 1 : 0) : (prev.teacherSelfViewEnabled ? 1 : 0))
      : 0

    db.transaction(() => {
      db.prepare(`
        INSERT INTO hr_archive_image_settings
          (school_uid, enabled, teacher_self_view_enabled, updated_by_account_uid, updated_by_name, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(school_uid) DO UPDATE SET
          enabled = excluded.enabled,
          teacher_self_view_enabled = excluded.teacher_self_view_enabled,
          updated_by_account_uid = excluded.updated_by_account_uid,
          updated_by_name = excluded.updated_by_name,
          updated_at = excluded.updated_at
      `).run(schoolUid, enabledInt, nextTeacherInt, actor.accountUid, actor.name, ts)

      if (hasPlatformMigration(db, 27)) {
        db.prepare(`
          INSERT INTO audit_admin_events
            (target_type, target_uid, action, detail_json, actor_account_uid, actor_name, occurred_at)
          VALUES ('school', ?, 'update_archive_image_settings', ?, ?, ?, ?)
        `).run(
          schoolUid,
          JSON.stringify({ enabled: Boolean(enabledInt), teacherSelfViewEnabled: Boolean(nextTeacherInt) }),
          actor.accountUid,
          actor.name,
          ts,
        )
      }
    })()

    return getSchoolSettings(schoolUid)
  }

  interface NormalizedArchiveRow {
    personUid: string | null
    personName: string
    identityHmac: string | null
    identityCipher: string | null
    rowIndex: number
    bands: RowBand[]
    summary: string
  }

  function resolveRowBindings(
    schoolUid: string,
    rawRows: ArchivePageRowInput[],
    pageKind: 'collective' | 'personal',
    width: number,
    height: number,
    maskLayout: MaskLayout | null,
  ): NormalizedArchiveRow[] {
    const findSchoolPerson = db.prepare<[string, string], { personUid: string; name: string; identityDigest: string; identityCipher: string }>(`
      SELECT p.person_uid AS personUid, p.name, p.identity_digest AS identityDigest, p.identity_cipher AS identityCipher
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ?
      WHERE p.person_uid = ?
      LIMIT 1
    `)
    const findSchoolPersonByDigest = db.prepare<[string, string], { personUid: string; name: string; identityCipher: string }>(`
      SELECT p.person_uid AS personUid, p.name, p.identity_cipher AS identityCipher
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ?
      WHERE p.identity_digest = ?
      ORDER BY CASE WHEN a.valid_until IS NULL THEN 0 ELSE 1 END
      LIMIT 1
    `)

    return rawRows.map((row, idx) => {
      const rawPersonUid = typeof row.personUid === 'string' ? row.personUid.trim() : ''
      let personUid: string | null = null
      let personName = ''
      let identityHmac: string | null = null
      let identityCipher: string | null = null

      if (rawPersonUid) {
        const found = findSchoolPerson.get(schoolUid, rawPersonUid)
        if (!found) {
          throw new ArchiveImageError('invalid_request', `人员标识 ${rawPersonUid} 不属于本校`, 400)
        }
        personUid = found.personUid
        personName = found.name
        identityHmac = found.identityDigest
        identityCipher = found.identityCipher
      } else {
        if (!hasIdentityBinding) {
          throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 条绑定缺少 personUid`, 400)
        }
        const rawName = typeof row.personName === 'string' ? row.personName.trim() : ''
        if (!rawName || rawName.length > 80) {
          throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 条未关联人事档案的绑定须提供 1 到 80 个字的姓名（personName）`, 400)
        }
        assertNoSuspectedIdentity(rawName, `第 ${idx + 1} 条绑定姓名`)
        const rawId = row.identity ?? row.identityNumber
        const normalizedId = normalizeIdentityNumber(rawId)
        if (!normalizedId.ok) {
          throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 条未关联人事档案的绑定须提供有效 18 位身份证号码（identityNumber）`, 400)
        }
        if (!identityKeys) {
          throw new ArchiveImageError('storage_unavailable', '本实例未加载地区密钥，暂不支持按身份证号绑定档案页', 503)
        }
        const digest = identityNumberDigest(normalizedId.value, identityKeys.digestKey)
        const existingPerson = findSchoolPersonByDigest.get(schoolUid, digest)
        personUid = existingPerson?.personUid ?? null
        personName = existingPerson?.name ?? rawName
        identityHmac = digest
        identityCipher = existingPerson?.identityCipher
          ?? encryptIdentityNumber(normalizedId.value, identityKeys.encryptionKey, identityKeys.keyId)
      }

      const rowIndex = row.rowIndex ?? idx + 1
      if (!Number.isSafeInteger(rowIndex) || rowIndex < 0) {
        throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 条绑定的 rowIndex 无效`, 400)
      }
      const bands = validateBands(row.bands, pageKind, width, height, maskLayout)
      const summary = typeof row.summary === 'string' ? row.summary.trim() : ''
      if (summary.length > 200) {
        throw new ArchiveImageError('invalid_request', `第 ${idx + 1} 条绑定的摘要不能超过 200 个字符`, 400)
      }
      assertNoSuspectedIdentity(summary, `第 ${idx + 1} 条绑定摘要`)
      return { personUid, personName, identityHmac, identityCipher, rowIndex, bands, summary }
    })
  }

  interface InternalArchiveRow extends ArchivePageRowInfo {
    identityHmac: string | null
  }

  function loadPageRowsInternal(pageUid: string): InternalArchiveRow[] {
    if (hasIdentityBinding) {
      const rows = db.prepare<[string], {
        rowUid: string
        personUid: string | null
        personName: string
        identityHmac: string | null
        rowIndex: number
        bandsJson: string
        summary: string
        status: 'active' | 'revoked'
      }>(`
        SELECT r.row_uid AS rowUid, r.person_uid AS personUid,
               coalesce(p.name, r.person_name) AS personName,
               coalesce(r.identity_hmac, p.identity_digest) AS identityHmac,
               r.row_index AS rowIndex, r.bands_json AS bandsJson, r.summary, r.status
        FROM hr_archive_page_rows r
        LEFT JOIN people_persons p ON p.person_uid = r.person_uid
        WHERE r.page_uid = ?
        ORDER BY r.row_index ASC, r.rowid ASC
      `).all(pageUid)
      return rows.map(r => ({
        rowUid: r.rowUid,
        personUid: r.personUid,
        personName: r.personName,
        identityHmac: r.identityHmac,
        rowIndex: r.rowIndex,
        bands: JSON.parse(r.bandsJson) as RowBand[],
        summary: r.summary,
        status: r.status,
      }))
    }
    const rows = db.prepare<[string], {
      rowUid: string
      personUid: string
      personName: string
      identityHmac: string | null
      rowIndex: number
      bandsJson: string
      summary: string
      status: 'active' | 'revoked'
    }>(`
      SELECT r.row_uid AS rowUid, r.person_uid AS personUid, p.name AS personName,
             p.identity_digest AS identityHmac,
             r.row_index AS rowIndex, r.bands_json AS bandsJson, r.summary, r.status
      FROM hr_archive_page_rows r
      JOIN people_persons p ON p.person_uid = r.person_uid
      WHERE r.page_uid = ?
      ORDER BY r.row_index ASC, r.rowid ASC
    `).all(pageUid)
    return rows.map(r => ({
      rowUid: r.rowUid,
      personUid: r.personUid,
      personName: r.personName,
      identityHmac: r.identityHmac,
      rowIndex: r.rowIndex,
      bands: JSON.parse(r.bandsJson) as RowBand[],
      summary: r.summary,
      status: r.status,
    }))
  }

  function loadPageRows(pageUid: string, pageStatus: 'active' | 'revoked' = 'active'): ArchivePageRowInfo[] {
    const all = loadPageRowsInternal(pageUid)
    const filtered = pageStatus === 'active' ? all.filter(r => r.status === 'active') : all
    return filtered.map(({ identityHmac: _omit, ...rest }) => rest)
  }

  function loadPage(schoolUid: string, pageUid: string): ArchivePageInfo | null {
    const row = db.prepare<[string, string], {
      pageUid: string
      schoolUid: string
      pageKind: 'collective' | 'personal'
      title: string
      docNumber: string
      effectiveDate: string | null
      pageNo: number
      localRefNo: string
      originalSha256: string
      cloudSha256: string
      objectKey: string
      byteSize: number
      width: number
      height: number
      reviewed: number
      maskLayoutJson: string | null
      status: 'active' | 'revoked'
      revokedReason: string
      revokedAt: number | null
      revokedByName: string
      r2DeletedAt: number | null
      uploadedByName: string
      createdAt: number
      updatedAt: number
    }>(`
      SELECT page_uid AS pageUid, school_uid AS schoolUid, page_kind AS pageKind,
             title, doc_number AS docNumber, effective_date AS effectiveDate,
             page_no AS pageNo, local_ref_no AS localRefNo,
             original_sha256 AS originalSha256, cloud_sha256 AS cloudSha256,
             object_key AS objectKey, byte_size AS byteSize, width, height,
             reviewed, mask_layout_json AS maskLayoutJson, status,
             revoked_reason AS revokedReason, revoked_at AS revokedAt,
             revoked_by_name AS revokedByName, r2_deleted_at AS r2DeletedAt,
             uploaded_by_name AS uploadedByName, created_at AS createdAt, updated_at AS updatedAt
      FROM hr_archive_pages
      WHERE school_uid = ? AND page_uid = ?
    `).get(schoolUid, pageUid)
    if (!row) return null
    return {
      pageUid: row.pageUid,
      schoolUid: row.schoolUid,
      pageKind: row.pageKind,
      title: row.title,
      docNumber: row.docNumber,
      effectiveDate: row.effectiveDate,
      pageNo: row.pageNo,
      localRefNo: row.localRefNo,
      originalSha256: row.originalSha256,
      cloudSha256: row.cloudSha256,
      objectKey: row.objectKey,
      byteSize: row.byteSize,
      width: row.width,
      height: row.height,
      reviewed: row.reviewed === 1,
      maskLayout: row.maskLayoutJson ? (JSON.parse(row.maskLayoutJson) as MaskLayout) : null,
      status: row.status,
      revokedReason: row.revokedReason,
      revokedAt: row.revokedAt,
      revokedByName: row.revokedByName,
      r2DeletedAt: row.r2DeletedAt,
      uploadedByName: row.uploadedByName,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      rows: loadPageRows(row.pageUid, row.status),
    }
  }

  async function checkHash(schoolUid: string, rawSha256: string): Promise<{
    exists: boolean
    objectKey: string
    existingPageUid: string | null
  }> {
    const { store: activeStore } = requireSchoolEnabled(schoolUid)
    const sha = rawSha256.trim().toLowerCase()
    if (!isValidSha256Hex(sha)) {
      throw new ArchiveImageError('invalid_request', 'cloudSha256 必须为 64 位十六进制 SHA-256 摘要', 400)
    }
    const objectKey = buildArchiveObjectKey(getRegionUid(), schoolUid, sha)
    const existing = db.prepare<[string, string], { pageUid: string }>(`
      SELECT page_uid AS pageUid FROM hr_archive_pages
      WHERE school_uid = ? AND cloud_sha256 = ? AND status = 'active'
      ORDER BY created_at DESC LIMIT 1
    `).get(schoolUid, sha)
    if (existing) {
      return { exists: true, objectKey, existingPageUid: existing.pageUid }
    }
    try {
      const head = await activeStore.headObject(objectKey)
      return { exists: head.exists, objectKey, existingPageUid: null }
    } catch (err) {
      if (err instanceof R2StorageError) {
        throw new ArchiveImageError('storage_unavailable', err.message, 503)
      }
      throw err
    }
  }

  async function createUploadGrant(
    schoolUid: string,
    input: { cloudSha256: string; contentLength: number; contentType?: string },
  ): Promise<{
    alreadyExists: boolean
    objectKey: string
    existingPageUid: string | null
    upload: PresignedPutGrant | null
  }> {
    const { store: activeStore } = requireSchoolEnabled(schoolUid)
    const sha = typeof input.cloudSha256 === 'string' ? input.cloudSha256.trim().toLowerCase() : ''
    if (!isValidSha256Hex(sha)) {
      throw new ArchiveImageError('invalid_request', 'cloudSha256 必须为 64 位十六进制 SHA-256 摘要', 400)
    }
    const contentType = (input.contentType ?? 'image/jpeg').trim().toLowerCase()
    if (contentType !== 'image/jpeg') {
      throw new ArchiveImageError('invalid_request', '档案查验图仅支持 image/jpeg 压缩格式', 400)
    }
    const contentLength = input.contentLength
    if (typeof contentLength !== 'number' || !Number.isSafeInteger(contentLength) || contentLength < 1 || contentLength > maxBytes) {
      throw new ArchiveImageError('invalid_request', `图片大小须在 1 字节到 ${Math.floor(maxBytes / 1024)} KB 之间`, 400)
    }

    const objectKey = buildArchiveObjectKey(getRegionUid(), schoolUid, sha)
    const existing = db.prepare<[string, string], { pageUid: string }>(`
      SELECT page_uid AS pageUid FROM hr_archive_pages
      WHERE school_uid = ? AND cloud_sha256 = ? AND status = 'active'
      ORDER BY created_at DESC LIMIT 1
    `).get(schoolUid, sha)
    if (existing) {
      return { alreadyExists: true, objectKey, existingPageUid: existing.pageUid, upload: null }
    }
    try {
      const head = await activeStore.headObject(objectKey)
      if (head.exists) {
        return { alreadyExists: true, objectKey, existingPageUid: null, upload: null }
      }
    } catch (err) {
      if (err instanceof R2StorageError) {
        throw new ArchiveImageError('storage_unavailable', err.message, 503)
      }
      throw err
    }

    const upload = activeStore.presignPut({
      objectKey,
      contentType: 'image/jpeg',
      contentLength,
      ttlSeconds: uploadTtlSeconds,
      nowMs: now(),
    })
    return { alreadyExists: false, objectKey, existingPageUid: null, upload }
  }

  async function registerPage(
    schoolUid: string,
    input: RegisterArchivePageInput,
    actor: ArchiveActor,
  ): Promise<ArchivePageInfo> {
    const { store: activeStore } = requireSchoolEnabled(schoolUid)
    if (input.pageKind !== 'collective' && input.pageKind !== 'personal') {
      throw new ArchiveImageError('invalid_request', 'pageKind 必须为 collective 或 personal', 400)
    }
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title || title.length > 200) {
      throw new ArchiveImageError('invalid_request', '档案页标题须为 1 到 200 个字符', 400)
    }
    assertNoSuspectedIdentity(title, '档案页标题')

    const docNumber = typeof input.docNumber === 'string' ? input.docNumber.trim() : ''
    if (docNumber.length > 100) {
      throw new ArchiveImageError('invalid_request', '文号不能超过 100 个字符', 400)
    }
    assertNoSuspectedIdentity(docNumber, '文号')

    const effectiveDate = input.effectiveDate === undefined || input.effectiveDate === null || String(input.effectiveDate).trim() === ''
      ? null
      : String(input.effectiveDate).trim()
    if (effectiveDate !== null && !effectiveDatePattern.test(effectiveDate)) {
      throw new ArchiveImageError('invalid_request', '生效日期格式须为 YYYY、YYYY-MM 或 YYYY-MM-DD', 400)
    }

    const pageNo = input.pageNo ?? 1
    if (!Number.isSafeInteger(pageNo) || pageNo < 1 || pageNo > 9999) {
      throw new ArchiveImageError('invalid_request', '页码须为 1 到 9999 的整数', 400)
    }

    const localRefNo = typeof input.localRefNo === 'string' ? input.localRefNo.trim() : ''
    if (localRefNo.length > 100) {
      throw new ArchiveImageError('invalid_request', '本地单据编号不能超过 100 个字符', 400)
    }
    assertNoSuspectedIdentity(localRefNo, '本地单据编号')

    const originalSha256 = typeof input.originalSha256 === 'string' ? input.originalSha256.trim().toLowerCase() : ''
    const cloudSha256 = typeof input.cloudSha256 === 'string' ? input.cloudSha256.trim().toLowerCase() : ''
    if (!isValidSha256Hex(originalSha256) || !isValidSha256Hex(cloudSha256)) {
      throw new ArchiveImageError('invalid_request', 'originalSha256 与 cloudSha256 必须为 64 位 SHA-256 摘要', 400)
    }

    if (!Number.isSafeInteger(input.byteSize) || input.byteSize < 1 || input.byteSize > maxBytes) {
      throw new ArchiveImageError('invalid_request', `图片大小须在 1 字节到 ${Math.floor(maxBytes / 1024)} KB 之间`, 400)
    }
    if (!Number.isSafeInteger(input.width) || input.width < 1 || input.width > 10_000
      || !Number.isSafeInteger(input.height) || input.height < 1 || input.height > 10_000) {
      throw new ArchiveImageError('invalid_request', '图片宽高须为 1 到 10000 之间的像素整数', 400)
    }

    const maskLayout = validateMaskLayout(input.maskLayout, input.width, input.height)
    const reviewed = Boolean(input.reviewed)
    if (input.pageKind === 'collective' && reviewed && !maskLayout) {
      throw new ArchiveImageError('invalid_request', '已复核的集体审批表必须提供有效的 maskLayout 坐标', 400)
    }

    if (!Array.isArray(input.rows)) {
      throw new ArchiveImageError('invalid_request', 'rows 必须为数组', 400)
    }
    if (input.pageKind === 'personal' && input.rows.length !== 1) {
      throw new ArchiveImageError('invalid_request', '个人单页档案必须且只能绑定 1 名本校人员', 400)
    }
    if (input.rows.length > 200) {
      throw new ArchiveImageError('invalid_request', '单页最多绑定 200 条人员行记录', 400)
    }

    const normalizedRows = resolveRowBindings(schoolUid, input.rows, input.pageKind, input.width, input.height, maskLayout)

    const regionUid = getRegionUid()
    const objectKey = buildArchiveObjectKey(regionUid, schoolUid, cloudSha256)

    if (verifyR2OnRegister) {
      try {
        const head = await activeStore.headObject(objectKey)
        if (!head.exists) {
          throw new ArchiveImageError('not_uploaded', '云端尚未检测到该压缩查验图，请先上传至预签名地址后再登记', 409)
        }
        if (head.contentLength !== undefined && head.contentLength > maxBytes) {
          throw new ArchiveImageError('invalid_request', '云端对象大小超出安全限制', 400)
        }
      } catch (err) {
        if (err instanceof ArchiveImageError) throw err
        if (err instanceof R2StorageError) {
          throw new ArchiveImageError('storage_unavailable', err.message, 503)
        }
        throw err
      }
    }

    const pageUid = 'apg-' + randomUUID()
    const ts = now()
    db.transaction(() => {
      db.prepare(`
        INSERT INTO hr_archive_pages
          (page_uid, school_uid, region_uid, page_kind, title, doc_number, effective_date, page_no, local_ref_no,
           original_sha256, cloud_sha256, object_key, content_type, byte_size, width, height,
           reviewed, mask_layout_json, status, uploaded_by_instance_uid, uploaded_by_account_uid, uploaded_by_name,
           created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'image/jpeg', ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)
      `).run(
        pageUid, schoolUid, regionUid, input.pageKind, title, docNumber, effectiveDate, pageNo, localRefNo,
        originalSha256, cloudSha256, objectKey, input.byteSize, input.width, input.height,
        reviewed ? 1 : 0, maskLayout ? JSON.stringify(maskLayout) : null,
        actor.instanceUid ?? null, actor.accountUid ?? null, actor.name, ts, ts,
      )

      if (hasIdentityCipher) {
        const insertRow = db.prepare(`
          INSERT INTO hr_archive_page_rows
            (row_uid, page_uid, school_uid, person_uid, person_name, identity_hmac, identity_cipher, row_index, bands_json, summary, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `)
        for (const row of normalizedRows) {
          insertRow.run(
            'apr-' + randomUUID(), pageUid, schoolUid, row.personUid, row.personName, row.identityHmac, row.identityCipher,
            row.rowIndex, JSON.stringify(row.bands), row.summary, ts, ts,
          )
        }
      } else if (hasIdentityBinding) {
        const insertRow = db.prepare(`
          INSERT INTO hr_archive_page_rows
            (row_uid, page_uid, school_uid, person_uid, person_name, identity_hmac, row_index, bands_json, summary, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `)
        for (const row of normalizedRows) {
          insertRow.run(
            'apr-' + randomUUID(), pageUid, schoolUid, row.personUid, row.personName, row.identityHmac,
            row.rowIndex, JSON.stringify(row.bands), row.summary, ts, ts,
          )
        }
      } else {
        const insertRow = db.prepare(`
          INSERT INTO hr_archive_page_rows
            (row_uid, page_uid, school_uid, person_uid, row_index, bands_json, summary, status, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
        `)
        for (const row of normalizedRows) {
          insertRow.run(
            'apr-' + randomUUID(), pageUid, schoolUid, row.personUid!, row.rowIndex,
            JSON.stringify(row.bands), row.summary, ts, ts,
          )
        }
      }
    })()

    return loadPage(schoolUid, pageUid)!
  }

  // Zero-reupload metadata / coordinate / binding update (spec §6.3).
  function updatePage(
    schoolUid: string,
    pageUid: string,
    input: UpdateArchivePageInput,
  ): ArchivePageInfo {
    requireSchoolEnabled(schoolUid)
    const existing = loadPage(schoolUid, pageUid)
    if (!existing) {
      throw new ArchiveImageError('not_found', '未找到对应的档案查验页', 404)
    }
    if (existing.status !== 'active') {
      throw new ArchiveImageError('conflict', '该档案查验页已撤销，不能修改', 409)
    }

    const nextTitle = input.title !== undefined ? input.title.trim() : existing.title
    if (!nextTitle || nextTitle.length > 200) {
      throw new ArchiveImageError('invalid_request', '档案页标题须为 1 到 200 个字符', 400)
    }
    assertNoSuspectedIdentity(nextTitle, '档案页标题')

    const nextDocNumber = input.docNumber !== undefined ? input.docNumber.trim() : existing.docNumber
    if (nextDocNumber.length > 100) {
      throw new ArchiveImageError('invalid_request', '文号不能超过 100 个字符', 400)
    }
    assertNoSuspectedIdentity(nextDocNumber, '文号')

    let nextEffectiveDate = existing.effectiveDate
    if (input.effectiveDate !== undefined) {
      const cleaned = input.effectiveDate === null ? '' : String(input.effectiveDate).trim()
      if (cleaned && !effectiveDatePattern.test(cleaned)) {
        throw new ArchiveImageError('invalid_request', '生效日期格式须为 YYYY、YYYY-MM 或 YYYY-MM-DD', 400)
      }
      nextEffectiveDate = cleaned || null
    }

    const nextMaskLayout = input.maskLayout !== undefined
      ? validateMaskLayout(input.maskLayout, existing.width, existing.height)
      : existing.maskLayout
    const nextReviewed = input.reviewed !== undefined ? Boolean(input.reviewed) : existing.reviewed

    if (existing.pageKind === 'collective' && nextReviewed && !nextMaskLayout) {
      throw new ArchiveImageError('invalid_request', '已复核的集体审批表必须配置有效的 maskLayout 坐标', 400)
    }

    let normalizedRows: NormalizedArchiveRow[] | null = null
    if (input.rows !== undefined) {
      if (!Array.isArray(input.rows)) {
        throw new ArchiveImageError('invalid_request', 'rows 必须为数组', 400)
      }
      if (existing.pageKind === 'personal' && input.rows.length !== 1) {
        throw new ArchiveImageError('invalid_request', '个人单页档案必须且只能绑定 1 名本校人员', 400)
      }
      if (input.rows.length > 200) {
        throw new ArchiveImageError('invalid_request', '单页最多绑定 200 条人员行记录', 400)
      }
      normalizedRows = resolveRowBindings(schoolUid, input.rows, existing.pageKind, existing.width, existing.height, nextMaskLayout)
    }

    const ts = now()
    db.transaction(() => {
      db.prepare(`
        UPDATE hr_archive_pages
        SET title = ?, doc_number = ?, effective_date = ?, reviewed = ?, mask_layout_json = ?, updated_at = ?
        WHERE page_uid = ? AND school_uid = ?
      `).run(
        nextTitle,
        nextDocNumber,
        nextEffectiveDate,
        nextReviewed ? 1 : 0,
        nextMaskLayout ? JSON.stringify(nextMaskLayout) : null,
        ts,
        pageUid,
        schoolUid,
      )

      if (normalizedRows !== null) {
        db.prepare(`UPDATE hr_archive_page_rows SET status = 'revoked', updated_at = ? WHERE page_uid = ? AND status = 'active'`)
          .run(ts, pageUid)
        if (hasIdentityCipher) {
          const insertRow = db.prepare(`
            INSERT INTO hr_archive_page_rows
              (row_uid, page_uid, school_uid, person_uid, person_name, identity_hmac, identity_cipher, row_index, bands_json, summary, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          `)
          for (const row of normalizedRows) {
            insertRow.run(
              'apr-' + randomUUID(), pageUid, schoolUid, row.personUid, row.personName, row.identityHmac, row.identityCipher,
              row.rowIndex, JSON.stringify(row.bands), row.summary, ts, ts,
            )
          }
        } else if (hasIdentityBinding) {
          const insertRow = db.prepare(`
            INSERT INTO hr_archive_page_rows
              (row_uid, page_uid, school_uid, person_uid, person_name, identity_hmac, row_index, bands_json, summary, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          `)
          for (const row of normalizedRows) {
            insertRow.run(
              'apr-' + randomUUID(), pageUid, schoolUid, row.personUid, row.personName, row.identityHmac,
              row.rowIndex, JSON.stringify(row.bands), row.summary, ts, ts,
            )
          }
        } else {
          const insertRow = db.prepare(`
            INSERT INTO hr_archive_page_rows
              (row_uid, page_uid, school_uid, person_uid, row_index, bands_json, summary, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
          `)
          for (const row of normalizedRows) {
            insertRow.run(
              'apr-' + randomUUID(), pageUid, schoolUid, row.personUid!, row.rowIndex,
              JSON.stringify(row.bands), row.summary, ts, ts,
            )
          }
        }
      }
    })()

    return loadPage(schoolUid, pageUid)!
  }

  async function revokePage(
    schoolUid: string,
    pageUid: string,
    rawReason: string,
    actor: ArchiveActor,
  ): Promise<{ page: ArchivePageInfo; r2Cleaned: boolean }> {
    const activeStore = requirePlatformEnabled()
    const existing = loadPage(schoolUid, pageUid)
    if (!existing) {
      throw new ArchiveImageError('not_found', '未找到对应的档案查验页', 404)
    }
    const reason = rawReason.trim()
    if (reason.length > 300) {
      throw new ArchiveImageError('invalid_request', '撤销原因不能超过 300 个字符', 400)
    }
    assertNoSuspectedIdentity(reason, '撤销原因')

    const ts = now()
    if (existing.status === 'active') {
      db.transaction(() => {
        db.prepare(`
          UPDATE hr_archive_pages
          SET status = 'revoked', revoked_reason = ?, revoked_at = ?,
              revoked_by_account_uid = ?, revoked_by_name = ?, updated_at = ?
          WHERE page_uid = ? AND school_uid = ?
        `).run(reason, ts, actor.accountUid ?? null, actor.name, ts, pageUid, schoolUid)
        db.prepare(`
          UPDATE hr_archive_page_rows
          SET status = 'revoked', updated_at = ?
          WHERE page_uid = ? AND status = 'active'
        `).run(ts, pageUid)
      })()
    }

    // Only delete the R2 object if NO remaining active page references the same object_key.
    const activeRefCount = db.prepare<[string], { n: number }>(
      `SELECT count(*) AS n FROM hr_archive_pages WHERE object_key = ? AND status = 'active'`,
    ).get(existing.objectKey)?.n ?? 0

    let r2Cleaned = false
    if (activeRefCount === 0 && existing.r2DeletedAt === null) {
      try {
        await activeStore.deleteObject(existing.objectKey)
        db.prepare(`UPDATE hr_archive_pages SET r2_deleted_at = ?, updated_at = ? WHERE object_key = ? AND status = 'revoked' AND r2_deleted_at IS NULL`)
          .run(now(), now(), existing.objectKey)
        r2Cleaned = true
      } catch {
        // Page is already revoked in DB and can never be viewed; R2 cleanup can be retried later.
        r2Cleaned = false
      }
    }

    return { page: loadPage(schoolUid, pageUid)!, r2Cleaned }
  }

  function listSchoolPages(
    schoolUid: string,
    filters: { personUid?: string; includeRevoked?: boolean; limit?: number; offset?: number } = {},
  ): { total: number; items: ArchivePageInfo[] } {
    requirePlatformEnabled()
    const limit = Math.max(1, Math.min(filters.limit ?? 50, 200))
    const offset = Math.max(0, filters.offset ?? 0)
    const where: string[] = ['p.school_uid = ?']
    const params: unknown[] = [schoolUid]
    if (!filters.includeRevoked) {
      where.push("p.status = 'active'")
    }
    if (filters.personUid) {
      where.push("EXISTS (SELECT 1 FROM hr_archive_page_rows r WHERE r.page_uid = p.page_uid AND r.person_uid = ? AND r.status = 'active')")
      params.push(filters.personUid)
    }
    const whereSql = where.join(' AND ')
    const total = (db.prepare(`SELECT count(*) AS n FROM hr_archive_pages p WHERE ${whereSql}`).get(...params) as { n: number }).n
    const pageUids = (db.prepare(`
      SELECT p.page_uid AS pageUid FROM hr_archive_pages p
      WHERE ${whereSql}
      ORDER BY p.created_at DESC, p.rowid DESC
      LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as { pageUid: string }[]).map(r => r.pageUid)

    const items = pageUids
      .map(uid => loadPage(schoolUid, uid))
      .filter((item): item is ArchivePageInfo => item !== null)
    return { total, items }
  }

  function issueAdminViewUrl(schoolUid: string, pageUid: string): SignedViewGrant & { pageUid: string } {
    const { store: activeStore } = requireSchoolEnabled(schoolUid)
    const page = loadPage(schoolUid, pageUid)
    if (!page || page.status !== 'active') {
      throw new ArchiveImageError('not_found', '未找到可查看的档案查验页（或已撤销）', 404)
    }
    const signed = activeStore.signViewUrl({
      objectKey: page.objectKey,
      ttlSeconds: viewTtlSeconds,
      nowMs: now(),
    })
    return { pageUid: page.pageUid, ...signed }
  }

  interface TeacherMatcher {
    personUid?: string | null
    identityDigest?: string | null
  }

  function isTeacherEligibleForSchool(schoolUid: string, matcher: TeacherMatcher): boolean {
    const pid = matcher.personUid?.trim() || ''
    const digest = matcher.identityDigest?.trim() || ''
    if (pid) {
      return Boolean(db.prepare<[string, string], { ok: number }>(
        'SELECT 1 AS ok FROM people_school_affiliations WHERE school_uid = ? AND person_uid = ? AND valid_until IS NULL LIMIT 1',
      ).get(schoolUid, pid))
    }
    if (!digest || !hasIdentityBinding) return false
    // Departed staff of this school remain blocked from viewing former school's archive images.
    const departed = db.prepare<[string, string, string], { ok: number }>(`
      SELECT 1 AS ok
      FROM people_persons p
      JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NOT NULL
      WHERE p.identity_digest = ?
        AND NOT EXISTS (
          SELECT 1 FROM people_school_affiliations a2
          WHERE a2.person_uid = p.person_uid AND a2.school_uid = ? AND a2.valid_until IS NULL
        )
      LIMIT 1
    `).get(schoolUid, digest, schoolUid)
    return !departed
  }

  function isTeacherViewablePage(
    page: ArchivePageInfo,
    internalRows: InternalArchiveRow[],
    matcher: TeacherMatcher,
  ): { ok: true; bands: RowBand[]; summary: string } | { ok: false } {
    if (page.status !== 'active') return { ok: false }
    const pid = matcher.personUid?.trim() || ''
    const digest = matcher.identityDigest?.trim() || ''
    const matchingRows = internalRows.filter(r =>
      r.status === 'active'
      && ((pid && r.personUid === pid) || (digest && r.identityHmac === digest)),
    )
    if (matchingRows.length === 0) return { ok: false }
    if (page.pageKind === 'personal') {
      return { ok: true, bands: [], summary: matchingRows[0]!.summary }
    }
    // Collective approval sheet MUST be manually reviewed + have valid maskLayout + non-empty bands.
    if (!page.reviewed || !page.maskLayout) return { ok: false }
    const bands = matchingRows.flatMap(r => r.bands)
    if (bands.length === 0) return { ok: false }
    return { ok: true, bands, summary: matchingRows.map(r => r.summary).filter(Boolean).join('；') }
  }

  function listTeacherPages(
    schoolUid: string,
    matcherOrPersonUid: string | TeacherMatcher,
  ): { enabled: boolean; items: TeacherArchivePageItem[] } {
    const matcher: TeacherMatcher = typeof matcherOrPersonUid === 'string'
      ? { personUid: matcherOrPersonUid }
      : matcherOrPersonUid
    const settings = getSchoolSettings(schoolUid)
    if (!settings.teacherSelfViewEnabled) {
      return { enabled: false, items: [] }
    }
    if (!isTeacherEligibleForSchool(schoolUid, matcher)) {
      return { enabled: true, items: [] }
    }
    const pid = matcher.personUid?.trim() || ''
    const digest = matcher.identityDigest?.trim() || ''
    if (!pid && !digest) return { enabled: true, items: [] }

    let pageUids: string[]
    if (hasIdentityBinding) {
      pageUids = db.prepare<[string, string, string, string, string, string], { pageUid: string }>(`
        SELECT DISTINCT p.page_uid AS pageUid
        FROM hr_archive_pages p
        JOIN hr_archive_page_rows r ON r.page_uid = p.page_uid
        WHERE p.school_uid = ? AND p.status = 'active'
          AND r.school_uid = ? AND r.status = 'active'
          AND ((? <> '' AND r.person_uid = ?) OR (? <> '' AND r.identity_hmac = ?))
        ORDER BY coalesce(p.effective_date, '') DESC, p.created_at DESC
      `).all(schoolUid, schoolUid, pid, pid, digest, digest).map(r => r.pageUid)
    } else {
      if (!pid) return { enabled: true, items: [] }
      pageUids = db.prepare<[string, string, string], { pageUid: string }>(`
        SELECT DISTINCT p.page_uid AS pageUid
        FROM hr_archive_pages p
        JOIN hr_archive_page_rows r ON r.page_uid = p.page_uid
        WHERE p.school_uid = ? AND p.status = 'active'
          AND r.school_uid = ? AND r.person_uid = ? AND r.status = 'active'
        ORDER BY coalesce(p.effective_date, '') DESC, p.created_at DESC
      `).all(schoolUid, schoolUid, pid).map(r => r.pageUid)
    }

    const items: TeacherArchivePageItem[] = []
    for (const uid of pageUids) {
      const page = loadPage(schoolUid, uid)
      if (!page) continue
      const check = isTeacherViewablePage(page, loadPageRowsInternal(uid), matcher)
      if (!check.ok) continue
      items.push({
        pageUid: page.pageUid,
        pageKind: page.pageKind,
        title: page.title,
        docNumber: page.docNumber,
        effectiveDate: page.effectiveDate,
        pageNo: page.pageNo,
        summary: check.summary,
        createdAt: page.createdAt,
      })
    }
    return { enabled: true, items }
  }

  async function renderTeacherMaskedImage(params: {
    schoolUid: string
    personUid?: string | null
    identityDigest?: string | null
    pageUid: string
    schoolName: string
    personName: string
  }): Promise<{ buffer: Buffer; contentType: 'image/jpeg' }> {
    const activeStore = requirePlatformEnabled()
    const settings = getSchoolSettings(params.schoolUid)
    if (!settings.enabled) {
      throw new ArchiveImageError('archive_images_school_disabled', '本校尚未开启档案查验图功能', 403)
    }
    if (!settings.teacherSelfViewEnabled) {
      throw new ArchiveImageError('teacher_self_view_disabled', '本校尚未开放教师自助查档看图', 403)
    }
    const matcher: TeacherMatcher = { personUid: params.personUid, identityDigest: params.identityDigest }
    if (!isTeacherEligibleForSchool(params.schoolUid, matcher)) {
      throw new ArchiveImageError('forbidden', '当前仅限本校在册人员查看本校档案查验图', 403)
    }

    const page = loadPage(params.schoolUid, params.pageUid)
    if (!page || page.status !== 'active') {
      throw new ArchiveImageError('not_found', '未找到该档案查验页（或已撤销）', 404)
    }
    const viewable = isTeacherViewablePage(page, loadPageRowsInternal(page.pageUid), matcher)
    if (!viewable.ok) {
      throw new ArchiveImageError('not_viewable', '该档案页尚未复核确认或未绑定您的行坐标，暂不支持自助查看', 403)
    }

    let rawImage: Buffer
    try {
      rawImage = await activeStore.getObject(page.objectKey, maxBytes)
    } catch (err) {
      if (err instanceof R2StorageError) {
        if (err.code === 'not_found') throw new ArchiveImageError('not_found', err.message, 404)
        throw new ArchiveImageError('storage_unavailable', err.message, 503)
      }
      throw err
    }

    try {
      const buffer = await renderer.render({
        imageBuffer: rawImage,
        pageKind: page.pageKind,
        maskLayout: page.maskLayout,
        bands: viewable.bands,
        schoolName: params.schoolName,
        personName: params.personName,
      })
      return { buffer, contentType: 'image/jpeg' }
    } catch (err) {
      if (err instanceof MaskRendererError) {
        if (err.code === 'mask_busy') throw new ArchiveImageError('mask_busy', err.message, 503)
        throw new ArchiveImageError('not_viewable', err.message, 403)
      }
      throw err
    }
  }

  return {
    platformEnabled,
    supportsIdentityBinding: hasIdentityBinding,
    maxBytes,
    uploadTtlSeconds,
    viewTtlSeconds,
    getSchoolSettings,
    updateSchoolSettings,
    checkHash,
    createUploadGrant,
    registerPage,
    updatePage,
    revokePage,
    listSchoolPages,
    issueAdminViewUrl,
    listTeacherPages,
    renderTeacherMaskedImage,
  }
}

export type ArchiveImageService = ReturnType<typeof createArchiveImageService>
