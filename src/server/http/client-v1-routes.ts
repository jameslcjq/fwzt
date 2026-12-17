import { createHash, randomUUID } from 'node:crypto'
import express from 'express'
import { createLookups } from '../admin/lookups.js'
import {
  ArchiveImageError,
  type ArchiveImageService,
  type RegisterArchivePageInput,
  type UpdateArchivePageInput,
} from '../archive-images/service.js'
import { clientAppModule, ClientGatewayError, compareSemver, isClientAppCode } from '../client/gateway.js'
import { hasPlatformMigration } from '../database.js'
import { activeModules, expiredModules, licenseGraceMs, type ModuleName } from '../licensing/claims.js'
import { decryptIdentityNumber } from '../people/identity-cipher.js'
import type { PersonKeys } from '../people/person-import.js'
import {
  clientContextOf,
  createClientGate,
  sendClientError,
  sendClientOk,
  type ClientGateOptions,
} from './client-gate.js'

// Desktop Client Gateway v1 HTTP routes (/api/client/v1/*), requires migration 045 (HR event acks require 046).
// Endpoints:
// - GET  /bootstrap                                    (Tier A or B): handshake, school info, license status, min version
// - POST /auth/login                                   (Tier A): authenticate a school user and issue Tier B Bearer token
// - POST /auth/logout                                  (Tier B): revoke the current Tier B user Bearer token
// - GET  /standards                                    (Tier A or B): list policy standard (reference) tables & version metadata
// - GET  /standards/:tableUid                          (Tier A or B): fetch standard rows asOf a date/period, or allVersions=1
// - GET  /schools/:schoolUid/hr/roster                 (Tier A or B, payroll/hr): school staff master roster (identity masked by default)
// - GET  /schools/:schoolUid/hr/changes                (Tier A or B, payroll/hr): monotonic seq cursor HR change feed
// - POST /schools/:schoolUid/hr/events/:eventUid/ack   (Tier B, hr/finance, idempotent): record desktop handling acknowledgement

export interface ClientV1RouterOptions extends ClientGateOptions {
  userTokenTtlMs?: number
  identityKeys?: PersonKeys
  archiveImages?: ArchiveImageService
  licenseVerifyUrl?: string
  fetchImpl?: typeof fetch
}

const asOfPattern = /^\d{4}-\d{2}(?:-\d{2})?$/
const ackStatuses = ['handled', 'not_applicable', 'pending_material', 'needs_review'] as const
type AckStatus = (typeof ackStatuses)[number]
const suspectedIdentityPattern = /(?<!\d)\d{17}[\dXx](?!\d)/

const maskIdentity = (value: unknown): string | null =>
  typeof value === 'string' && value.length === 18
    ? value.slice(0, 3) + '*'.repeat(11) + value.slice(-4)
    : null

function maskSnapshotIdentity(snapshot: Record<string, unknown>, allowPlain: boolean): Record<string, unknown> {
  if (allowPlain) return snapshot
  const out: Record<string, unknown> = { ...snapshot }
  if ('身份证号码' in out) {
    out['身份证号码'] = maskIdentity(out['身份证号码'])
  }
  if (out.values && typeof out.values === 'object' && !Array.isArray(out.values)) {
    const vals = { ...(out.values as Record<string, unknown>) }
    if ('身份证号码' in vals) {
      vals['身份证号码'] = maskIdentity(vals['身份证号码'])
    }
    out.values = vals
  }
  return out
}

export function createClientV1Router(options: ClientV1RouterOptions) {
  const { db, now } = options
  const router = express.Router()
  const gate = createClientGate(options)
  const lookups = createLookups(db, now)
  const hasPolicyVersions = hasPlatformMigration(db, 44)
  const hasHrTables = hasPlatformMigration(db, 9)
  const hasHrEventAcks = hasPlatformMigration(db, 46)
  const json = express.json({ limit: '64kb', inflate: false })
  const archiveJson = express.json({ limit: '256kb', inflate: false })
  const userTokenTtlMs = options.userTokenTtlMs ?? 12 * 3_600_000
  const archiveImages = options.archiveImages
  const licenseVerifyUrl = (options.licenseVerifyUrl ?? process.env.STCW_LICENSE_VERIFY_URL ?? 'http://127.0.0.1:13800/api/license/v2/verify').trim()
  const fetchFn = options.fetchImpl ?? fetch

  // Per-principal sliding-window rate limiter for R2 presign & Worker view URL issuance (spec §6.2).
  const rateBuckets = new Map<string, number[]>()
  const checkArchiveRate = (key: string, maxRequests: number, windowMs: number, response: express.Response): boolean => {
    const ts = now()
    const stamps = (rateBuckets.get(key) ?? []).filter(t => ts - t < windowMs)
    if (stamps.length >= maxRequests) {
      sendClientError(response, now, 429, 'rate_limited', '请求过于频繁，请稍后再试', true)
      return false
    }
    stamps.push(ts)
    rateBuckets.set(key, stamps)
    if (rateBuckets.size > 4096) {
      const oldest = rateBuckets.keys().next().value
      if (oldest !== undefined) rateBuckets.delete(oldest)
    }
    return true
  }

  const handleArchiveError = (error: unknown, response: express.Response, next: express.NextFunction): void => {
    if (error instanceof ArchiveImageError) {
      sendClientError(response, now, error.statusCode, error.code, error.message, error.statusCode >= 500)
      return
    }
    next(error)
  }

  const latestRecordStmt = hasHrTables
    ? db.prepare<[string, string, string], {
      recordUid: string
      status: string
      validFrom: string | null
      validTo: string | null
      revision: number
      valuesJson: string
    }>(`
      SELECT record_uid AS recordUid, status, valid_from AS validFrom, valid_to AS validTo,
             revision, values_json AS valuesJson
      FROM hr_records
      WHERE school_uid = ? AND person_uid = ? AND kind = ? AND status <> 'voided'
      ORDER BY CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END,
               CASE WHEN valid_to IS NULL THEN 0 ELSE 1 END,
               coalesce(valid_from, '') DESC,
               revision DESC
      LIMIT 1
    `)
    : null

  const latestAckStmt = hasHrEventAcks
    ? db.prepare<[string, string], {
      ackUid: string
      eventVersion: number
      status: AckStatus
      handledAt: number
      note: string
      localRefNo: string
      actorName: string
      createdAt: number
    }>(`
      SELECT ack_uid AS ackUid, event_version AS eventVersion, status, handled_at AS handledAt,
             note, local_ref_no AS localRefNo, actor_name AS actorName, created_at AS createdAt
      FROM hr_client_event_acks
      WHERE school_uid = ? AND event_uid = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `)
    : null

  router.get('/bootstrap', gate.requireClient({ tier: 'any' }), (_request, response) => {
    const ctx = clientContextOf(response)
    const { principal } = ctx
    sendClientOk(response, {
      school: {
        schoolUid: principal.schoolUid,
        name: principal.schoolName,
        financeCode: principal.financeCode,
      },
      appCode: principal.appCode,
      instanceUid: principal.instanceUid,
      tier: principal.tier,
      account: principal.tier === 'user' && principal.accountUid
        ? {
          accountUid: principal.accountUid,
          loginName: principal.loginName,
          displayName: principal.displayName,
          roles: principal.roles,
        }
        : null,
      modules: {
        required: clientAppModule[principal.appCode],
        active: ctx.activeModules,
        expired: ctx.expiredModules,
      },
      minClientVersion: gate.minVersions[principal.appCode],
      capabilities: {
        standards: true,
        policyStandardVersions: hasPolicyVersions,
        userAuth: true,
        hrRoster: hasHrTables && principal.appCode === 'payroll',
        hrChanges: hasHrTables && principal.appCode === 'payroll',
        hrEventAcks: hasHrEventAcks && principal.appCode === 'payroll',
        archiveImages: principal.appCode === 'payroll' && archiveImages
          ? (() => {
            const settings = archiveImages.getSchoolSettings(principal.schoolUid)
            return {
              platformEnabled: settings.platformEnabled,
              schoolEnabled: settings.enabled,
              teacherSelfViewEnabled: settings.teacherSelfViewEnabled,
              supportsIdentityBinding: archiveImages.supportsIdentityBinding,
              maxBytes: archiveImages.maxBytes,
            }
          })()
          : { platformEnabled: false, schoolEnabled: false, teacherSelfViewEnabled: false, maxBytes: 0 },
      },
    }, now)
  })

  router.post('/auth/license-session', json, async (request, response, next) => {
    try {
      const protocolHeader = (request.get('X-Protocol-Version') ?? '').trim()
      if (protocolHeader !== '1') {
        sendClientError(response, now, 400, 'protocol_version_unsupported', '不支持的客户端协议版本，请使用 X-Protocol-Version: 1')
        return
      }
      const appHeader = (request.get('X-Client-App') ?? '').trim()
      if (!isClientAppCode(appHeader) || appHeader !== 'payroll') {
        sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）支持授权码直连')
        return
      }
      const versionHeader = (request.get('X-Client-Version') ?? '').trim()
      const minVer = gate.minVersions[appHeader]
      const cmp = compareSemver(versionHeader, minVer)
      if (cmp === null) {
        sendClientError(response, now, 400, 'invalid_client_version', '请提供标准语义化版本号')
        return
      }
      if (cmp < 0) {
        sendClientError(response, now, 426, 'client_upgrade_required', `当前客户端版本过低，请升级至 ${minVer} 及以上`)
        return
      }

      const body = (request.body ?? {}) as Record<string, unknown>
      const financeCode = typeof body.financeCode === 'string' ? body.financeCode.trim() : ''
      const licenseKey = typeof body.licenseKey === 'string' ? body.licenseKey.trim() : ''
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      const deviceName = typeof body.deviceName === 'string' ? body.deviceName.trim() : ''
      const hardware = typeof body.hardware === 'string' ? body.hardware.trim() : ''

      if (!/^\d{6}$/.test(financeCode)) {
        sendClientError(response, now, 400, 'invalid_finance_code', '请先在本机「单位设置」中配置 6 位财政编码')
        return
      }
      if (!licenseKey || !deviceId) {
        sendClientError(response, now, 401, 'license_required', '当前客户端未激活有效软件授权，无法连接服务中台')
        return
      }
      if (!checkArchiveRate(`lic-sess:${financeCode}:${deviceId.slice(0, 24)}`, 30, 60_000, response)) return

      const school = db.prepare<[string], { schoolUid: string; name: string; status: string }>(`
        SELECT s.school_uid AS schoolUid, s.name, s.status
        FROM org_schools s
        JOIN org_school_identifiers i ON i.school_uid = s.school_uid
        WHERE i.scheme = 'finance_code' AND i.value = ?
        LIMIT 1
      `).get(financeCode)

      if (!school || school.status === 'inactive') {
        sendClientError(response, now, 404, 'school_not_found', `服务中台未找到财政编码 ${financeCode} 对应的启用学校`)
        return
      }

      if (options.licenseEnforcement && Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'school_modules'").get())) {
        const ts = now()
        const grace = options.graceMs ?? licenseGraceMs
        const activeMods = activeModules(db, school.schoolUid, ts, grace)
        const expiredMods = expiredModules(db, school.schoolUid, ts, grace)
        const hasHrMod = (list: readonly ModuleName[]) => list.some(m => m === 'hr' || m === 'academic' || m === 'verify')
        if (!hasHrMod(activeMods) && !hasHrMod(expiredMods)) {
          sendClientError(response, now, 403, 'module_inactive', '本校尚未开通该客户端对应的服务模块', false, { requiredModule: 'hr' })
          return
        }
      }

      let verifyRes: Response
      try {
        verifyRes = await fetchFn(licenseVerifyUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            product_key: 'payroll',
            license_key: licenseKey,
            device_id: deviceId,
            device_name: deviceName || undefined,
            hardware: hardware || undefined,
          }),
          signal: AbortSignal.timeout(10_000),
        })
      } catch {
        sendClientError(response, now, 503, 'license_service_unavailable', '授权校验服务暂不可达，请稍后重试', true)
        return
      }

      const verifyData = (await verifyRes.json().catch(() => null)) as Record<string, unknown> | null
      if (!verifyRes.ok || !verifyData || verifyData.valid !== true) {
        const msg = typeof verifyData?.message === 'string' && verifyData.message.trim()
          ? verifyData.message.trim()
          : '软件授权无效、已到期或已停用，禁止连接服务中台'
        sendClientError(response, now, 403, 'license_invalid', msg)
        return
      }

      const normalizeName = (v: unknown) => String(v ?? '').replace(/\s+/g, '').toLowerCase()
      const licCode = typeof verifyData.customer_code === 'string' ? verifyData.customer_code.trim() : ''
      if (licCode) {
        if (licCode !== financeCode) {
          sendClientError(response, now, 403, 'license_school_mismatch', `当前软件授权归属财政编码 ${licCode}，与所填 ${financeCode} 不一致`)
          return
        }
      } else {
        const licName = normalizeName(verifyData.customer_name)
        const schName = normalizeName(school.name)
        const knownAliases = db
          .prepare<[string], string>("SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme IN ('legacy_name', 'license_customer')")
          .pluck()
          .all(school.schoolUid)
          .map(normalizeName)
        if (!licName || (licName !== schName && !knownAliases.includes(licName))) {
          sendClientError(
            response,
            now,
            403,
            'license_school_mismatch',
            licName
              ? `当前软件授权归属「${String(verifyData.customer_name)}」，与「${school.name}」不一致`
              : '当前旧版软件授权缺少归属单位信息，无法核验学校归属',
          )
          return
        }
      }

      const deviceIdPrefix = createHash('sha256').update(deviceId).digest('hex').slice(0, 8)
      const safeDeviceName = (deviceName || 'PC').trim().slice(0, 48)
      let session: ReturnType<typeof gate.gateway.issueLicenseSession>
      try {
        session = gate.gateway.issueLicenseSession({
          schoolUid: school.schoolUid,
          appCode: 'payroll',
          deviceLabel: `${safeDeviceName}-${deviceIdPrefix}`,
          deviceIdPrefix,
        }, userTokenTtlMs)
      } catch (err) {
        if (err instanceof ClientGatewayError) {
          sendClientError(response, now, err.code === 'not_found' ? 404 : 403, err.clientErrorCode ?? err.code, err.message)
          return
        }
        throw err
      }

      const archiveCap = archiveImages
        ? (() => {
          const settings = archiveImages.getSchoolSettings(school.schoolUid)
          return {
            platformEnabled: settings.platformEnabled,
            schoolEnabled: settings.enabled,
            teacherSelfViewEnabled: settings.teacherSelfViewEnabled,
            supportsIdentityBinding: archiveImages.supportsIdentityBinding,
            maxBytes: archiveImages.maxBytes,
          }
        })()
        : { platformEnabled: false, schoolEnabled: false, teacherSelfViewEnabled: false, supportsIdentityBinding: false, maxBytes: 0 }

      sendClientOk(response, {
        instanceUid: session.instanceUid,
        token: session.token,
        tokenType: 'Bearer',
        expiresAt: session.expiresAt,
        school: {
          schoolUid: school.schoolUid,
          name: school.name,
          financeCode,
        },
        account: session.account,
        capabilities: {
          archiveImages: archiveCap,
        },
      }, now)
    } catch (error) {
      next(error)
    }
  })

  router.post('/auth/login', json, gate.requireClient({ tier: 'instance', write: false }), async (request, response, next) => {
    try {
      const ctx = clientContextOf(response)
      const body = (request.body ?? {}) as Record<string, unknown>
      const loginName = typeof body.loginName === 'string' ? body.loginName.trim() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      if (!loginName || !password) {
        sendClientError(response, now, 400, 'invalid_body', '请输入登录名和密码')
        return
      }
      const result = await gate.gateway.loginUserToken({
        instanceUid: ctx.principal.instanceUid,
        schoolUid: ctx.principal.schoolUid,
        appCode: ctx.principal.appCode,
        loginName,
        password,
      }, userTokenTtlMs)

      if (!result.ok) {
        const map: Record<typeof result.code, { status: number; message: string }> = {
          invalid_credentials: { status: 401, message: '登录名或密码不正确' },
          password_change_required: { status: 403, message: '该账号需先在网页端修改初始密码后再登录客户端' },
          role_not_allowed: { status: 403, message: '该账号在本校没有可用岗位权限' },
          instance_revoked: { status: 401, message: '客户端实例已被吊销' },
        }
        const fail = map[result.code]
        sendClientError(response, now, fail.status, result.code, fail.message)
        return
      }

      sendClientOk(response, {
        token: result.token,
        tokenType: 'Bearer',
        expiresAt: result.expiresAt,
        account: result.account,
      }, now)
    } catch (error) {
      next(error)
    }
  })

  router.post('/auth/logout', gate.requireClient({ tier: 'user', write: false, skipModuleCheck: true }), (_request, response) => {
    const ctx = clientContextOf(response)
    const revoked = gate.gateway.revokeTokenByHash(ctx.principal.tokenHash)
    sendClientOk(response, { revoked }, now)
  })

  router.get('/standards', gate.requireClient({ tier: 'any' }), (_request, response) => {
    const referenceTables = lookups.tables().filter(table => table.kind === 'reference')
    const tables = referenceTables.map(table => ({
      tableUid: table.tableUid,
      name: table.name,
      columns: table.columns,
      description: table.description,
      rowCount: table.rows,
      versionCount: table.versionCount ?? 0,
      versions: hasPolicyVersions
        ? lookups.listVersions(table.tableUid).map(version => ({
          versionUid: version.versionUid,
          effectiveFrom: version.effectiveFrom,
          effectiveTo: version.effectiveTo,
          policyDoc: version.policyDoc,
          rowCount: version.rows.length,
          updatedAt: version.updatedAt,
        }))
        : [],
    }))
    sendClientOk(response, { tables }, now)
  })

  router.get('/standards/:tableUid', gate.requireClient({ tier: 'any' }), (request, response) => {
    const tableUid = String(request.params.tableUid ?? '')
    const table = lookups.tables().find(item => item.tableUid === tableUid && item.kind === 'reference')
    if (!table) {
      sendClientError(response, now, 404, 'standard_not_found', '未找到该政策标准表')
      return
    }
    const allVersionsFlag = String(request.query.allVersions ?? '').trim()
    if (allVersionsFlag === '1' || allVersionsFlag === 'true') {
      const versions = hasPolicyVersions ? lookups.listVersions(tableUid) : []
      sendClientOk(response, {
        table,
        versions,
        currentRows: lookups.rows(tableUid).map(row => row.values),
      }, now)
      return
    }

    const rawAsOf = typeof request.query.asOf === 'string' ? request.query.asOf.trim() : ''
    if (rawAsOf && !asOfPattern.test(rawAsOf)) {
      sendClientError(response, now, 400, 'invalid_as_of', 'asOf 参数格式须为 YYYY-MM 或 YYYY-MM-DD')
      return
    }
    const resolved = lookups.resolveVersion(tableUid, rawAsOf || undefined)
    sendClientOk(response, {
      table,
      asOf: rawAsOf || null,
      version: resolved.version
        ? {
          versionUid: resolved.version.versionUid,
          effectiveFrom: resolved.version.effectiveFrom,
          effectiveTo: resolved.version.effectiveTo,
          policyDoc: resolved.version.policyDoc,
          rowCount: resolved.rows.length,
          updatedAt: resolved.version.updatedAt,
        }
        : null,
      rows: resolved.rows.map(row => row.values),
      fallback: resolved.fallback,
    }, now)
  })

  if (hasHrTables && latestRecordStmt) {
    // Template B.1: School staff master roster for desktop client person_uid mapping.
    router.get('/schools/:schoolUid/hr/roster', gate.requireClient({ tier: 'any' }), (request, response) => {
      const ctx = clientContextOf(response)
      const { principal } = ctx
      if (principal.appCode !== 'payroll') {
        sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可拉取人事主数据')
        return
      }
      const includeDeparted = String(request.query.includeDeparted ?? request.query.includeLeft ?? '').trim() === '1'
      const wantPlainIdentity = String(request.query.includeIdentity ?? '').trim() === '1'
      const canSeePlainIdentity = principal.tier === 'user' && principal.roles.includes('school_hr')
      if (wantPlainIdentity && !canSeePlainIdentity) {
        sendClientError(response, now, 403, 'role_not_allowed', '仅已实名登录的本校人事（school_hr）可按需获取明文证件号')
        return
      }

      const schoolUid = principal.schoolUid
      const rawRows = db.prepare<[string], {
        personUid: string
        name: string
        identityCipher: string
        validFrom: number
        validUntil: number | null
        basicValuesJson: string | null
      }>(`
        SELECT p.person_uid AS personUid, p.name, p.identity_cipher AS identityCipher,
               a.valid_from AS validFrom, a.valid_until AS validUntil,
               b.values_json AS basicValuesJson
        FROM people_persons p
        JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ?
        LEFT JOIN hr_records b ON b.person_uid = p.person_uid AND b.school_uid = a.school_uid AND b.kind = 'basic' AND b.status <> 'voided'
        ${includeDeparted ? '' : 'WHERE a.valid_until IS NULL'}
        ORDER BY p.name, p.person_uid, CASE WHEN a.valid_until IS NULL THEN 0 ELSE 1 END, a.valid_from DESC
      `).all(schoolUid)
      const seenPersonUids = new Set<string>()
      const rows = rawRows.filter(row => {
        if (seenPersonUids.has(row.personUid)) return false
        seenPersonUids.add(row.personUid)
        return true
      })

      const readSummary = (personUid: string, kind: 'employment' | 'appointment' | 'title' | 'education') => {
        const rec = latestRecordStmt.get(schoolUid, personUid, kind)
        if (!rec) return null
        return {
          recordUid: rec.recordUid,
          status: rec.status,
          validFrom: rec.validFrom,
          validTo: rec.validTo,
          revision: rec.revision,
          values: JSON.parse(rec.valuesJson) as Record<string, unknown>,
        }
      }

      const items = rows.map(row => {
        const basic = row.basicValuesJson ? (JSON.parse(row.basicValuesJson) as Record<string, unknown>) : null
        let rawIdentity: string | null = typeof basic?.['身份证号码'] === 'string' ? String(basic['身份证号码']) : null
        if (!rawIdentity && options.identityKeys) {
          try {
            rawIdentity = decryptIdentityNumber(row.identityCipher, options.identityKeys.encryptionKey)
          } catch {
            rawIdentity = null
          }
        }
        const employment = readSummary(row.personUid, 'employment')
        const appointment = readSummary(row.personUid, 'appointment')
        const title = readSummary(row.personUid, 'title')
        const education = readSummary(row.personUid, 'education')
        const staffStatus = typeof employment?.values['人员状态'] === 'string' ? String(employment.values['人员状态']) : null

        const item: Record<string, unknown> = {
          personUid: row.personUid,
          name: row.name,
          inSchool: row.validUntil === null,
          validFrom: row.validFrom,
          validUntil: row.validUntil,
          staffStatus,
          identityMasked: maskIdentity(rawIdentity),
          gender: typeof basic?.['性别'] === 'string' ? basic['性别'] : null,
          birthDate: typeof basic?.['出生日期'] === 'string' ? basic['出生日期'] : null,
          employment,
          appointment,
          title,
          education,
        }
        if (wantPlainIdentity && canSeePlainIdentity) {
          item.identity = rawIdentity
        }
        return item
      })

      sendClientOk(response, { total: items.length, items }, now)
    })

    // Template B.2: Strictly monotonic integer cursor (hr_record_versions.rowid) HR change feed.
    router.get('/schools/:schoolUid/hr/changes', gate.requireClient({ tier: 'any' }), (request, response) => {
      const ctx = clientContextOf(response)
      const { principal } = ctx
      if (principal.appCode !== 'payroll') {
        sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可拉取人事变动增量')
        return
      }
      const rawSince = String(request.query.sinceSeq ?? '0').trim()
      if (!/^\d+$/.test(rawSince)) {
        sendClientError(response, now, 400, 'invalid_request', 'sinceSeq 必须为非负整数')
        return
      }
      const sinceSeq = Number(rawSince)
      if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) {
        sendClientError(response, now, 400, 'invalid_request', 'sinceSeq 必须为合法的非负整数')
        return
      }

      const rawLimit = String(request.query.limit ?? '100').trim()
      if (!/^\d+$/.test(rawLimit)) {
        sendClientError(response, now, 400, 'invalid_request', 'limit 必须为 1 到 200 之间的整数')
        return
      }
      const limit = Number(rawLimit)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
        sendClientError(response, now, 400, 'invalid_request', 'limit 必须为 1 到 200 之间的整数')
        return
      }

      const wantPlainIdentity = String(request.query.includeIdentity ?? '').trim() === '1'
      const canSeePlainIdentity = principal.tier === 'user' && principal.roles.includes('school_hr')
      if (wantPlainIdentity && !canSeePlainIdentity) {
        sendClientError(response, now, 403, 'role_not_allowed', '仅已实名登录的本校人事（school_hr）可按需获取明文证件号')
        return
      }
      const allowPlain = wantPlainIdentity && canSeePlainIdentity

      const schoolUid = principal.schoolUid
      const rows = db.prepare<[string, number, number], {
        seq: number
        eventUid: string
        recordUid: string
        version: number
        beforeJson: string | null
        afterJson: string
        actorName: string
        occurredAt: string
        personUid: string
        recordKind: string
        personName: string
      }>(`
        SELECT v.rowid AS seq, v.event_uid AS eventUid, v.record_uid AS recordUid,
               v.revision AS version, v.before_json AS beforeJson, v.after_json AS afterJson,
               v.actor_name AS actorName, v.recorded_at AS occurredAt,
               r.person_uid AS personUid, r.kind AS recordKind, p.name AS personName
        FROM hr_record_versions v
        JOIN hr_records r ON r.record_uid = v.record_uid
        JOIN people_persons p ON p.person_uid = r.person_uid
        WHERE r.school_uid = ? AND v.rowid > ?
        ORDER BY v.rowid ASC
        LIMIT ?
      `).all(schoolUid, sinceSeq, limit + 1)

      const hasMore = rows.length > limit
      const page = hasMore ? rows.slice(0, limit) : rows

      const items = page.map(row => {
        const afterParsed = JSON.parse(row.afterJson) as Record<string, unknown>
        const eventType = afterParsed.status === 'voided'
          ? 'revoked'
          : row.beforeJson === null
            ? 'created'
            : 'updated'
        const latestAck = latestAckStmt ? latestAckStmt.get(schoolUid, row.eventUid) ?? null : null
        return {
          seq: row.seq,
          eventUid: row.eventUid,
          recordUid: row.recordUid,
          personUid: row.personUid,
          personName: row.personName,
          recordKind: row.recordKind,
          eventType,
          version: row.version,
          occurredAt: row.occurredAt,
          actorName: row.actorName,
          payload: maskSnapshotIdentity(afterParsed, allowPlain),
          latestAck,
        }
      })

      const nextSeq = items.length > 0 ? items[items.length - 1]!.seq : sinceSeq
      sendClientOk(response, { sinceSeq, nextSeq, hasMore, items }, now)
    })
  }

  if (hasHrTables && hasHrEventAcks) {
    // Template B.3: Idempotent handling acknowledgement for an HR change event.
    router.post(
      '/schools/:schoolUid/hr/events/:eventUid/ack',
      json,
      gate.requireClient({
        tier: 'user',
        roles: ['school_hr', 'school_finance'],
        write: true,
        requireIdempotency: true,
      }),
      (request, response) => {
        const ctx = clientContextOf(response)
        const { principal } = ctx
        if (principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可提交人事变动回执')
          return
        }
        const eventUid = String(request.params.eventUid ?? '').trim()
        const target = db.prepare<[string, string], { eventUid: string; revision: number }>(`
          SELECT v.event_uid AS eventUid, v.revision
          FROM hr_record_versions v
          JOIN hr_records r ON r.record_uid = v.record_uid
          WHERE v.event_uid = ? AND r.school_uid = ?
        `).get(eventUid, principal.schoolUid)
        if (!target) {
          sendClientError(response, now, 404, 'event_not_found', '未找到本校对应的人事变动事件')
          return
        }

        const body = (request.body ?? {}) as Record<string, unknown>
        const rawStatus = body.status
        if (typeof rawStatus !== 'string' || !(ackStatuses as readonly string[]).includes(rawStatus)) {
          sendClientError(
            response,
            now,
            400,
            'invalid_request',
            'status 必须为 handled、not_applicable、pending_material 或 needs_review',
          )
          return
        }
        const status = rawStatus as AckStatus

        const rawVersion = body.eventVersion
        let eventVersion = target.revision
        if (rawVersion !== undefined && rawVersion !== null) {
          if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 1) {
            sendClientError(response, now, 400, 'invalid_request', 'eventVersion 必须为正整数')
            return
          }
          if (rawVersion !== target.revision) {
            sendClientError(
              response,
              now,
              409,
              'conflict',
              `提交的 eventVersion（${rawVersion}）与事件版本（${target.revision}）不一致`,
            )
            return
          }
          eventVersion = rawVersion
        }

        const ts = now()
        const rawHandledAt = body.handledAt
        let handledAt = ts
        if (rawHandledAt !== undefined && rawHandledAt !== null) {
          if (typeof rawHandledAt !== 'number' || !Number.isSafeInteger(rawHandledAt) || rawHandledAt < 0) {
            sendClientError(response, now, 400, 'invalid_request', 'handledAt 必须为毫秒时间戳')
            return
          }
          handledAt = rawHandledAt
        }

        const note = typeof body.note === 'string' ? body.note.trim() : ''
        if (note.length > 500) {
          sendClientError(response, now, 400, 'invalid_request', 'note 不能超过 500 个字符')
          return
        }
        if (suspectedIdentityPattern.test(note)) {
          sendClientError(response, now, 400, 'invalid_request', '回执备注中不得包含疑似 18 位身份证号码')
          return
        }

        const localRefNo = typeof body.localRefNo === 'string' ? body.localRefNo.trim() : ''
        if (localRefNo.length > 100) {
          sendClientError(response, now, 400, 'invalid_request', 'localRefNo 不能超过 100 个字符')
          return
        }
        if (suspectedIdentityPattern.test(localRefNo)) {
          sendClientError(response, now, 400, 'invalid_request', '本地单据编号中不得包含疑似 18 位身份证号码')
          return
        }

        const ackUid = 'cack-' + randomUUID()
        db.prepare(`
          INSERT INTO hr_client_event_acks
            (ack_uid, school_uid, app_code, instance_uid, event_uid, event_version, status, handled_at, note, local_ref_no, actor_account_uid, actor_name, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          ackUid,
          principal.schoolUid,
          principal.appCode,
          principal.instanceUid,
          eventUid,
          eventVersion,
          status,
          handledAt,
          note,
          localRefNo,
          principal.accountUid!,
          principal.displayName ?? principal.loginName ?? '客户端经办人',
          ts,
        )

        sendClientOk(response, {
          ack: {
            ackUid,
            eventUid,
            eventVersion,
            status,
            handledAt,
            note,
            localRefNo,
            actorName: principal.displayName ?? principal.loginName ?? '客户端经办人',
            createdAt: ts,
          },
        }, now, 201)
      },
    )
  }

  // Section 6: Optional archive inspection image upload, registration, coordinate updates, revocation & admin viewing.
  // Always mounted so disabled instances deterministically return 404 archive_images_disabled (spec §6.1).
  const archiveRoles = ['school_hr', 'school_finance', 'school_admin'] as const
  const requireArchiveEnabled = (response: express.Response): ArchiveImageService | null => {
    if (!archiveImages || !archiveImages.platformEnabled) {
      sendClientError(response, now, 404, 'archive_images_disabled', '平台未开启档案查验图功能')
      return null
    }
    return archiveImages
  }

  router.get(
    '/schools/:schoolUid/archive-images/check',
    gate.requireClient({ tier: 'any' }),
    async (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        const cloudSha256 = typeof request.query.cloudSha256 === 'string' ? request.query.cloudSha256 : ''
        const result = await svc.checkHash(ctx.principal.schoolUid, cloudSha256)
        sendClientOk(response, result, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.post(
    '/schools/:schoolUid/archive-images/upload-url',
    json,
    gate.requireClient({ tier: 'user', roles: archiveRoles, write: true }),
    async (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        if (!checkArchiveRate(`upload:${ctx.principal.schoolUid}:${ctx.principal.accountUid}`, 60, 60_000, response)) return
        const body = (request.body ?? {}) as Record<string, unknown>
        const result = await svc.createUploadGrant(ctx.principal.schoolUid, {
          cloudSha256: typeof body.cloudSha256 === 'string' ? body.cloudSha256 : '',
          contentLength: typeof body.contentLength === 'number' ? body.contentLength : -1,
          contentType: typeof body.contentType === 'string' ? body.contentType : 'image/jpeg',
        })
        sendClientOk(response, result, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.post(
    '/schools/:schoolUid/archive-images/pages',
    archiveJson,
    gate.requireClient({ tier: 'user', roles: archiveRoles, write: true, requireIdempotency: true }),
    async (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        const page = await svc.registerPage(
          ctx.principal.schoolUid,
          (request.body ?? {}) as RegisterArchivePageInput,
          {
            accountUid: ctx.principal.accountUid,
            instanceUid: ctx.principal.instanceUid,
            name: ctx.principal.displayName ?? ctx.principal.loginName ?? '客户端经办人',
          },
        )
        sendClientOk(response, { page }, now, 201)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.get(
    '/schools/:schoolUid/archive-images/pages',
    gate.requireClient({ tier: 'any' }),
    (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        const personUid = typeof request.query.personUid === 'string' && request.query.personUid.trim()
          ? request.query.personUid.trim()
          : undefined
        const includeRevoked = String(request.query.includeRevoked ?? '').trim() === '1'
        const limit = typeof request.query.limit === 'string' && /^\d+$/.test(request.query.limit) ? Number(request.query.limit) : 50
        const offset = typeof request.query.offset === 'string' && /^\d+$/.test(request.query.offset) ? Number(request.query.offset) : 0
        const result = svc.listSchoolPages(ctx.principal.schoolUid, { personUid, includeRevoked, limit, offset })
        sendClientOk(response, result, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.patch(
    '/schools/:schoolUid/archive-images/pages/:pageUid',
    archiveJson,
    gate.requireClient({ tier: 'user', roles: archiveRoles, write: true }),
    (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        const page = svc.updatePage(
          ctx.principal.schoolUid,
          String(request.params.pageUid ?? ''),
          (request.body ?? {}) as UpdateArchivePageInput,
        )
        sendClientOk(response, { page }, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.post(
    '/schools/:schoolUid/archive-images/pages/:pageUid/revoke',
    json,
    gate.requireClient({ tier: 'user', roles: archiveRoles, write: true, requireIdempotency: true }),
    async (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        const body = (request.body ?? {}) as Record<string, unknown>
        const reason = typeof body.reason === 'string' ? body.reason : ''
        const result = await svc.revokePage(
          ctx.principal.schoolUid,
          String(request.params.pageUid ?? ''),
          reason,
          {
            accountUid: ctx.principal.accountUid,
            instanceUid: ctx.principal.instanceUid,
            name: ctx.principal.displayName ?? ctx.principal.loginName ?? '客户端经办人',
          },
        )
        sendClientOk(response, result, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.get(
    '/schools/:schoolUid/archive-images/pages/:pageUid/view-url',
    gate.requireClient({ tier: 'user', roles: archiveRoles }),
    (request, response, next) => {
      try {
        const ctx = clientContextOf(response)
        if (ctx.principal.appCode !== 'payroll') {
          sendClientError(response, now, 403, 'app_not_allowed', '仅工资及档案客户端（payroll）可使用档案查验图接口')
          return
        }
        const svc = requireArchiveEnabled(response)
        if (!svc) return
        if (!checkArchiveRate(`view:${ctx.principal.schoolUid}:${ctx.principal.accountUid}`, 60, 60_000, response)) return
        const grant = svc.issueAdminViewUrl(ctx.principal.schoolUid, String(request.params.pageUid ?? ''))
        sendClientOk(response, grant, now)
      } catch (error) {
        handleArchiveError(error, response, next)
      }
    },
  )

  router.use(gate.errorHandler)
  return router
}
