import assert from 'node:assert/strict'
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { createMaskRenderer, MaskRendererError } from '../src/server/archive-images/mask-renderer.js'
import {
  buildArchiveObjectKey,
  presignR2PutUrl,
  R2StorageError,
  signWorkerImageUrl,
  type ArchiveObjectStore,
} from '../src/server/archive-images/r2-client.js'
import { createClientGateway } from '../src/server/client/gateway.js'
import { latestMigrationVersion, openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { createHrSelfService } from '../src/server/people/self-service.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://archive-img-fixture.invalid'
const regionUid = 'arch-fixture'
const day = 86_400_000
const baseTime = Date.parse('2026-12-16T08:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

const testR2Config = {
  accountId: '2f8bad76f2644a19fa0b8ff6145c5d65',
  bucket: 'payroll-archive-media',
  accessKeyId: 'AKIAFICTIONALTESTKEY1234',
  secretAccessKey: 'fictional-secret-access-key-0123456789abcdef',
  signingSecret: 'fictional-worker-signing-secret-0123456789abcdef',
  imageBaseUrl: 'https://archive-img.yunbg.vip',
}

function createMemoryR2Store() {
  const objects = new Map<string, Buffer>()
  const deletedKeys: string[] = []
  const store: ArchiveObjectStore = {
    presignPut({ objectKey, contentType, contentLength, ttlSeconds, nowMs }) {
      return presignR2PutUrl({
        accountId: testR2Config.accountId,
        bucket: testR2Config.bucket,
        accessKeyId: testR2Config.accessKeyId,
        secretAccessKey: testR2Config.secretAccessKey,
        objectKey,
        contentType,
        contentLength,
        ttlSeconds,
        nowMs,
      })
    },
    signViewUrl({ objectKey, ttlSeconds, nowMs }) {
      return signWorkerImageUrl({
        imageBaseUrl: testR2Config.imageBaseUrl,
        signingSecret: testR2Config.signingSecret,
        objectKey,
        ttlSeconds,
        nowMs,
      })
    },
    async headObject(objectKey) {
      const buf = objects.get(objectKey)
      if (!buf) return { exists: false }
      return { exists: true, contentLength: buf.length, contentType: 'image/jpeg' }
    },
    async getObject(objectKey, maxBytes) {
      const buf = objects.get(objectKey)
      if (!buf) throw new R2StorageError('not_found', '云端未找到该档案图片')
      if (buf.length > maxBytes) throw new R2StorageError('too_large', '档案图片体积超出安全上限')
      return buf
    },
    async deleteObject(objectKey) {
      objects.delete(objectKey)
      deletedKeys.push(objectKey)
    },
  }
  return { store, objects, deletedKeys }
}

// Synthetic 600x400 collective approval sheet JPEG with distinct colored horizontal bands:
//   0..60   : Blue letterhead (outside tableArea)
//   60..110 : Dark green table header (headerArea)
//   110..170: Red row (Teacher A)
//   170..230: Purple row (Teacher B — sensitive other person)
//   230..290: Orange row (Teacher C — sensitive other person)
//   290..400: Yellow footer / official seal (outside tableArea)
async function buildSyntheticCollectiveSheet(): Promise<{ buffer: Buffer; sha256: string; width: number; height: number }> {
  const width = 600
  const height = 400
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
    `<rect x="0" y="0" width="600" height="60" fill="#1d4ed8"/>`,
    `<rect x="0" y="60" width="600" height="50" fill="#15803d"/>`,
    `<rect x="0" y="110" width="600" height="60" fill="#dc2626"/>`,
    `<rect x="0" y="170" width="600" height="60" fill="#7e22ce"/>`,
    `<rect x="0" y="230" width="600" height="60" fill="#ea580c"/>`,
    `<rect x="0" y="290" width="600" height="110" fill="#eab308"/>`,
    `</svg>`,
  ].join('')
  const buffer = await sharp(Buffer.from(svg, 'utf8')).jpeg({ quality: 92 }).toBuffer()
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  return { buffer, sha256, width, height }
}

async function sampleAvgRgb(jpegBuffer: Buffer, x: number, y: number, w = 20, h = 16): Promise<[number, number, number]> {
  const { data } = await sharp(jpegBuffer)
    .extract({ left: x, top: y, width: w, height: h })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  let r = 0
  let g = 0
  let b = 0
  const pixels = w * h
  for (let i = 0; i < data.length; i += 3) {
    r += data[i]!
    g += data[i + 1]!
    b += data[i + 2]!
  }
  return [Math.round(r / pixels), Math.round(g / pixels), Math.round(b / pixels)]
}

function sendJson(app: ReturnType<typeof createPlatformApp>, method: string, path: string, headers: Record<string, string>, payload?: unknown) {
  const hasPayload = payload !== undefined
  return request(
    app,
    method,
    path,
    hasPayload ? { 'Content-Type': 'application/json', ...headers } : headers,
    hasPayload ? JSON.stringify(payload) : '',
  )
}

test('R2 object key, Worker HMAC signature and SigV4 presigned PUT URL match deployed contract', () => {
  const sha = 'a'.repeat(64)
  const key = buildArchiveObjectKey('region-01', 's1', sha)
  assert.equal(key, `archive/region-01/s1/aa/${sha}.jpg`)
  assert.throws(() => buildArchiveObjectKey('../bad', 's1', sha))
  assert.throws(() => buildArchiveObjectKey('region-01', 's1', 'not-a-sha'))

  // Verify exact compatibility with Cloudflare Worker `payroll-archive-img`
  const signed = signWorkerImageUrl({
    imageBaseUrl: 'https://archive-img.yunbg.vip/',
    signingSecret: testR2Config.signingSecret,
    objectKey: key,
    ttlSeconds: 180,
    nowMs: baseTime,
  })
  const parsed = new URL(signed.url)
  assert.equal(parsed.origin, 'https://archive-img.yunbg.vip')
  assert.equal(parsed.pathname, '/archive-img')
  assert.equal(parsed.searchParams.get('k'), key)
  const exp = Number(parsed.searchParams.get('exp'))
  assert.equal(exp, Math.floor(baseTime / 1000) + 180)
  const expectedSig = createHmac('sha256', testR2Config.signingSecret).update(`${key}:${exp}`).digest('hex')
  assert.equal(parsed.searchParams.get('sig'), expectedSig)

  // Verify R2 S3 SigV4 presigned PUT URL locks content-length, content-type, host, and expiry
  const put = presignR2PutUrl({
    accountId: testR2Config.accountId,
    bucket: testR2Config.bucket,
    accessKeyId: testR2Config.accessKeyId,
    secretAccessKey: testR2Config.secretAccessKey,
    objectKey: key,
    contentType: 'image/jpeg',
    contentLength: 123_456,
    ttlSeconds: 300,
    nowMs: baseTime,
  })
  const putUrl = new URL(put.url)
  assert.equal(put.method, 'PUT')
  assert.equal(putUrl.hostname, `${testR2Config.accountId}.r2.cloudflarestorage.com`)
  assert.equal(putUrl.pathname, `/${testR2Config.bucket}/${key}`)
  assert.equal(putUrl.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256')
  assert.equal(putUrl.searchParams.get('X-Amz-Expires'), '300')
  assert.equal(putUrl.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host')
  assert.match(putUrl.searchParams.get('X-Amz-Signature') ?? '', /^[0-9a-f]{64}$/)
  assert.equal(put.headers['Content-Type'], 'image/jpeg')
  assert.equal(put.headers['Content-Length'], '123456')
})

test('In-memory Sharp whitelist pixel masking obliterates other rows while keeping header, own row and seal', async () => {
  const sheet = await buildSyntheticCollectiveSheet()
  const renderer = createMaskRenderer({ maxConcurrency: 2 })

  const masked = await renderer.render({
    imageBuffer: sheet.buffer,
    pageKind: 'collective',
    maskLayout: {
      tableArea: { x1: 0, y1: 60, x2: 600, y2: 290 },
      headerArea: { x1: 0, y1: 60, x2: 600, y2: 110 },
    },
    bands: [{ y1: 110, y2: 170 }], // Teacher A (red row) only
    schoolName: '虚构实验一中',
    personName: '张老师',
  })

  const meta = await sharp(masked).metadata()
  assert.equal(meta.format, 'jpeg')
  assert.equal(meta.width, 600)
  assert.equal(meta.height, 400)

  // Sample corners away from the centered whiteout label text
  const letterhead = await sampleAvgRgb(masked, 30, 20) // Blue (#1d4ed8)
  const header = await sampleAvgRgb(masked, 30, 75)     // Green (#15803d)
  const ownRow = await sampleAvgRgb(masked, 30, 130)    // Red (#dc2626)
  const otherRowB = await sampleAvgRgb(masked, 30, 190) // Was purple -> MUST be white!
  const otherRowC = await sampleAvgRgb(masked, 30, 250) // Was orange -> MUST be white!
  const footer = await sampleAvgRgb(masked, 30, 340)    // Yellow (#eab308)

  assert.ok(letterhead[2] > letterhead[0] + 80, `letterhead blue preserved, got ${letterhead}`)
  assert.ok(header[1] > header[0] + 40, `header green preserved, got ${header}`)
  assert.ok(ownRow[0] > ownRow[1] + 80, `own row red preserved, got ${ownRow}`)
  assert.ok(otherRowB[0] > 230 && otherRowB[1] > 230 && otherRowB[2] > 230, `other row B whited out, got ${otherRowB}`)
  assert.ok(otherRowC[0] > 230 && otherRowC[1] > 230 && otherRowC[2] > 230, `other row C whited out, got ${otherRowC}`)
  assert.ok(footer[0] > 180 && footer[1] > 140 && footer[2] < 80, `footer yellow preserved, got ${footer}`)

  // Concurrency guard rejects when saturated
  const tight = createMaskRenderer({ maxConcurrency: 1, maxQueue: 0 })
  const first = tight.render({
    imageBuffer: sheet.buffer,
    pageKind: 'personal',
    maskLayout: null,
    bands: [],
    schoolName: '虚构一中',
    personName: '张老师',
  })
  await assert.rejects(
    () => tight.render({
      imageBuffer: sheet.buffer,
      pageKind: 'personal',
      maskLayout: null,
      bands: [],
      schoolName: '虚构一中',
      personName: '张老师',
    }),
    (err: unknown) => err instanceof MaskRendererError && err.code === 'mask_busy',
  )
  await first
})

async function setupArchiveFixture(t: TestContext, options: { platformEnabled: boolean }) {
  const now = () => baseTime
  const db = openPlatformDatabase(':memory:', latestMigrationVersion)
  t.after(() => db.close())

  initializeRegion(db, { uid: regionUid, name: '虚构实验区', administrativeCode: '990000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构一中', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '880101' }] })
  registerSchool(db, { uid: 's2', name: '虚构二中', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '880102' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')

  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'u', id: 'admin1' },
        loginName: 'admin1', displayName: '一中管理员', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_admin' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'hr1' },
        loginName: 'hr1', displayName: '一中人事', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
      {
        source: { system: 'fixture', table: 'u', id: 'fin1' },
        loginName: 'fin1', displayName: '一中财务', passwordHash, disabled: false, mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_finance' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  const idA = '11010519491231002X'
  const idB = '440524188001010014'
  const idS2 = '110101199003075436'
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'p', id: 'pA' }, schoolSource: schoolSrc('1'), name: '张明', identity: idA },
      { source: { system: 'fixture', table: 'p', id: 'pB' }, schoolSource: schoolSrc('1'), name: '李华', identity: idB },
      { source: { system: 'fixture', table: 'p', id: 'pS2' }, schoolSource: schoolSrc('2'), name: '王强', identity: idS2 },
    ],
  }, keys, baseTime, 'fixture')
  const personA = db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get('张明')!.person_uid
  const personB = db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get('李华')!.person_uid
  const personS2 = db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get('王强')!.person_uid

  const selfSvc = createHrSelfService(db, { now, keys })
  const linkS1 = selfSvc.updateSettings('s1', { enabled: true })
  const linkS2 = selfSvc.updateSettings('s2', { enabled: true })

  const memR2 = createMemoryR2Store()
  const app = createPlatformApp({
    db,
    trustedOrigin: origin,
    sessionTtlMs: day,
    now,
    hr: true,
    identityKeys: keys,
    archiveImages: options.platformEnabled
      ? { enabled: true, store: memR2.store, maxBytes: 1_048_576, uploadTtlSeconds: 300, viewTtlSeconds: 180, maxMaskConcurrency: 2 }
      : { enabled: false },
  })

  const webHeaders = async (loginName: string) => {
    const s = await startSession(db, loginName, password, now(), day)
    assert.ok(s)
    return { Cookie: `__Host-platform_session=${s.token}`, Origin: origin }
  }

  const adminAccUid = db.prepare<[string], { account_uid: string }>('SELECT account_uid FROM auth_accounts WHERE login_name = ?').get('admin1')!.account_uid
  const gw = createClientGateway(db, now)
  const inst = gw.issueInstance('s1', { appCode: 'payroll', label: '财务室归档机' }, { accountUid: adminAccUid, name: '一中管理员' })
  const userLogin = await gw.loginUserToken({ instanceUid: inst.instance.instanceUid, schoolUid: 's1', appCode: 'payroll', loginName: 'fin1', password })
  assert.equal(userLogin.ok, true)

  const clientHeaders = (token: string, extra?: Record<string, string>) => ({
    Authorization: `Bearer ${token}`,
    'X-Protocol-Version': '1',
    'X-Client-App': 'payroll',
    'X-Client-Version': '1.0.0',
    'X-Client-Instance': inst.instance.instanceUid,
    ...extra,
  })

  return {
    db, app, memR2, webHeaders, clientHeaders,
    instanceToken: inst.token,
    userToken: userLogin.ok ? userLogin.token : '',
    personA, personB, personS2,
    idA, idB, idS2,
    slugS1: linkS1.slug,
    slugS2: linkS2.slug,
  }
}

test('Platform switch OFF deterministically returns 404 archive_images_disabled on all endpoints', async t => {
  const f = await setupArchiveFixture(t, { platformEnabled: false })
  const boot = await sendJson(f.app, 'GET', '/api/client/v1/bootstrap', f.clientHeaders(f.instanceToken))
  assert.equal(boot.status, 200)
  assert.equal(boot.body.data.capabilities.archiveImages.platformEnabled, false)

  const check = await sendJson(
    f.app, 'GET',
    `/api/client/v1/schools/s1/archive-images/check?cloudSha256=${'b'.repeat(64)}`,
    f.clientHeaders(f.instanceToken),
  )
  assert.equal(check.status, 404)
  assert.equal(check.body.error.code, 'archive_images_disabled')

  const pubImg = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images/apg-none/image',
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(pubImg.status, 404)
  assert.equal(pubImg.body.error, 'archive_images_disabled')
})

test('End-to-end archive image lifecycle: two-level switches, presign upload, idempotent register, zero-reupload patch, admin Worker view, teacher masked view & revocation cleanup', async t => {
  const f = await setupArchiveFixture(t, { platformEnabled: true })
  const sheet = await buildSyntheticCollectiveSheet()
  const adminH = await f.webHeaders('admin1')
  const finH = await f.webHeaders('fin1')

  // 1. Platform ON -> schools are enabled by default (both schoolEnabled & teacherSelfViewEnabled = true)
  const bootDefault = await sendJson(f.app, 'GET', '/api/client/v1/bootstrap', f.clientHeaders(f.instanceToken))
  assert.equal(bootDefault.status, 200)
  assert.equal(bootDefault.body.data.capabilities.archiveImages.platformEnabled, true)
  assert.equal(bootDefault.body.data.capabilities.archiveImages.schoolEnabled, true)
  assert.equal(bootDefault.body.data.capabilities.archiveImages.teacherSelfViewEnabled, true)

  // School admin can still explicitly turn OFF school archive images -> client upload refused with 403
  const toggleOff = await sendJson(
    f.app, 'PUT',
    '/api/schools/s1/accounts/archive-image-settings',
    adminH,
    { enabled: false, teacherSelfViewEnabled: false },
  )
  assert.equal(toggleOff.status, 200)
  assert.equal(toggleOff.body.enabled, false)

  const blockedUpload = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/upload-url',
    f.clientHeaders(f.userToken),
    { cloudSha256: sheet.sha256, contentLength: sheet.buffer.length, contentType: 'image/jpeg' },
  )
  assert.equal(blockedUpload.status, 403)
  assert.equal(blockedUpload.body.error.code, 'archive_images_school_disabled')

  // 2. School admin re-enables school archive images (keeping teacherSelfViewEnabled = false initially)
  const toggleOn = await sendJson(
    f.app, 'PUT',
    '/api/schools/s1/accounts/archive-image-settings',
    adminH,
    { enabled: true, teacherSelfViewEnabled: false },
  )
  assert.equal(toggleOn.status, 200)
  assert.equal(toggleOn.body.enabled, true)
  assert.equal(toggleOn.body.teacherSelfViewEnabled, false)

  // 3. Client checks hash (miss) -> gets presigned PUT URL -> simulates direct R2 upload
  const check1 = await sendJson(
    f.app, 'GET',
    `/api/client/v1/schools/s1/archive-images/check?cloudSha256=${sheet.sha256}`,
    f.clientHeaders(f.instanceToken),
  )
  assert.equal(check1.status, 200)
  assert.equal(check1.body.data.exists, false)

  const grantRes = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/upload-url',
    f.clientHeaders(f.userToken),
    { cloudSha256: sheet.sha256, contentLength: sheet.buffer.length, contentType: 'image/jpeg' },
  )
  assert.equal(grantRes.status, 200)
  const grantData = grantRes.body.data as { alreadyExists: boolean; objectKey: string; upload: { url: string; method: string } }
  assert.equal(grantData.alreadyExists, false)
  assert.equal(grantData.upload.method, 'PUT')

  // Registering BEFORE R2 upload fails with 409 not_uploaded
  const registerBody = {
    pageKind: 'collective',
    title: '2026年薪级调资审批花名册',
    docNumber: '教人〔2026〕18号',
    effectiveDate: '2026-09',
    pageNo: 1,
    originalSha256: 'c'.repeat(64),
    cloudSha256: sheet.sha256,
    byteSize: sheet.buffer.length,
    width: sheet.width,
    height: sheet.height,
    reviewed: false,
    maskLayout: {
      tableArea: { x1: 0, y1: 60, x2: 600, y2: 290 },
      headerArea: { x1: 0, y1: 60, x2: 600, y2: 110 },
    },
    rows: [
      { personUid: f.personA, rowIndex: 1, bands: [{ y1: 110, y2: 170 }], summary: '薪级晋升' },
      { personUid: f.personB, rowIndex: 2, bands: [{ y1: 170, y2: 230 }], summary: '薪级晋升' },
    ],
  }
  const notUploaded = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-pre-upload' }),
    registerBody,
  )
  assert.equal(notUploaded.status, 409)
  assert.equal(notUploaded.body.error.code, 'not_uploaded')

  // Reject suspected 18-digit ID number in title/summary
  f.memR2.objects.set(grantData.objectKey, sheet.buffer)
  const badIdTitle = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-bad-id' }),
    { ...registerBody, title: `张明 ${f.idA} 审批表` },
  )
  assert.equal(badIdTitle.status, 400)

  // Reject cross-school personUid binding
  const badSchoolPerson = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-bad-person' }),
    { ...registerBody, rows: [{ personUid: f.personS2, rowIndex: 1, bands: [{ y1: 110, y2: 170 }] }] },
  )
  assert.equal(badSchoolPerson.status, 400)

  // 4. Register uploaded page with idempotency replay verification
  const reg1 = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-page-1' }),
    registerBody,
  )
  assert.equal(reg1.status, 201)
  const pageUid = reg1.body.data.page.pageUid as string

  const regReplay = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-page-1' }),
    registerBody,
  )
  assert.equal(regReplay.status, 201)
  assert.equal(regReplay.body.data.page.pageUid, pageUid)

  // Deduplication check now hits!
  const checkHit = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/upload-url',
    f.clientHeaders(f.userToken),
    { cloudSha256: sheet.sha256, contentLength: sheet.buffer.length, contentType: 'image/jpeg' },
  )
  assert.equal(checkHit.body.data.alreadyExists, true)
  assert.equal(checkHit.body.data.upload, null)

  // 5. School finance gets short-lived Cloudflare Worker full-page view URL
  const viewRes = await sendJson(
    f.app, 'GET',
    `/api/schools/s1/archive-images/pages/${pageUid}/view-url`,
    finH,
  )
  assert.equal(viewRes.status, 200)
  const viewUrl = new URL(viewRes.body.url as string)
  assert.equal(viewUrl.origin, 'https://archive-img.yunbg.vip')
  assert.equal(viewUrl.pathname, '/archive-img')
  assert.equal(viewUrl.searchParams.get('k'), grantData.objectKey)

  // 6. Teacher self-view switch still OFF -> list returns enabled: false
  const pubOff = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images',
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(pubOff.status, 200)
  assert.equal(pubOff.body.enabled, false)

  // Enable teacher self-view; page is still unreviewed -> NOT listed and direct image returns 403 not_viewable
  await sendJson(
    f.app, 'PUT',
    '/api/schools/s1/accounts/archive-image-settings',
    adminH,
    { enabled: true, teacherSelfViewEnabled: true },
  )
  const pubUnreviewed = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images',
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(pubUnreviewed.status, 200)
  assert.deepEqual(pubUnreviewed.body, { enabled: true, items: [] })

  const directUnreviewed = await sendJson(
    f.app, 'POST',
    `/api/public/hr/archive-images/${pageUid}/image`,
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(directUnreviewed.status, 403)
  assert.equal(directUnreviewed.body.error, 'not_viewable')

  // 7. Zero-reupload PATCH marks page as reviewed -> Teacher A sees page & receives real masked JPEG!
  const patchRes = await sendJson(
    f.app, 'PATCH',
    `/api/client/v1/schools/s1/archive-images/pages/${pageUid}`,
    f.clientHeaders(f.userToken),
    { reviewed: true },
  )
  assert.equal(patchRes.status, 200)

  const pubListA = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images',
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(pubListA.status, 200)
  assert.equal(pubListA.body.items[0]?.pageUid, pageUid)

  const maskedResA = await sendJson(
    f.app, 'POST',
    `/api/public/hr/archive-images/${pageUid}/image`,
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(maskedResA.status, 200)
  assert.match(String(maskedResA.headers.get('content-type')), /^image\/jpeg/)
  assert.equal(maskedResA.headers.get('cache-control'), 'private, no-store')
  // Teacher A (red) kept; Teacher B (purple) wiped to white
  const rowAPx = await sampleAvgRgb(maskedResA.raw, 30, 130)
  const rowBPx = await sampleAvgRgb(maskedResA.raw, 30, 190)
  assert.ok(rowAPx[0] > rowAPx[1] + 80, `Teacher A row kept: ${rowAPx}`)
  assert.ok(rowBPx[0] > 230 && rowBPx[1] > 230 && rowBPx[2] > 230, `Teacher B row hidden from A: ${rowBPx}`)

  // Cross-school teacher (S2) cannot fetch S1's page (returns 404 not_found without leaking cross-school existence)
  const crossSchool = await sendJson(
    f.app, 'POST',
    `/api/public/hr/archive-images/${pageUid}/image`,
    {},
    { slug: f.slugS2, name: '王强', identity: f.idS2 },
  )
  assert.equal(crossSchool.status, 404)
  assert.equal(crossSchool.body.error, 'not_found')

  // 8. Revoking page immediately blocks both admin & teacher and cleans R2 object
  const revokeRes = await sendJson(
    f.app, 'POST',
    `/api/client/v1/schools/s1/archive-images/pages/${pageUid}/revoke`,
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'revoke-page-1' }),
    { reason: '扫描件重扫替换' },
  )
  assert.equal(revokeRes.status, 200)
  assert.equal(revokeRes.body.data.r2Cleaned, true)
  assert.equal(f.memR2.objects.has(grantData.objectKey), false)
  assert.deepEqual(f.memR2.deletedKeys, [grantData.objectKey])

  const viewAfterRevoke = await sendJson(
    f.app, 'GET',
    `/api/schools/s1/archive-images/pages/${pageUid}/view-url`,
    finH,
  )
  assert.equal(viewAfterRevoke.status, 404)

  const pubAfterRevoke = await sendJson(
    f.app, 'POST',
    `/api/public/hr/archive-images/${pageUid}/image`,
    {},
    { slug: f.slugS1, name: '张明', identity: f.idA },
  )
  assert.equal(pubAfterRevoke.status, 404)
})

test('Option B (migration 048): schools without HR roster bind archive rows by personName + identityNumber (HMAC only) and teachers view masked images in payrollOnly mode', async t => {
  const f = await setupArchiveFixture(t, { platformEnabled: true })
  const sheet = await buildSyntheticCollectiveSheet()

  // Verify bootstrap advertises supportsIdentityBinding and /roster accepts includeLeft=1 alias
  const boot = await sendJson(f.app, 'GET', '/api/client/v1/bootstrap', f.clientHeaders(f.instanceToken))
  assert.equal(boot.status, 200)
  assert.equal(boot.body.data.capabilities.archiveImages.supportsIdentityBinding, true)

  const rosterLeft = await sendJson(
    f.app, 'GET',
    '/api/client/v1/schools/s1/hr/roster?includeLeft=1',
    f.clientHeaders(f.instanceToken),
  )
  assert.equal(rosterLeft.status, 200)
  assert.equal(rosterLeft.body.data.total, 2)

  // Upload image to memory R2 store
  const grantRes = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/upload-url',
    f.clientHeaders(f.userToken),
    { cloudSha256: sheet.sha256, contentLength: sheet.buffer.length, contentType: 'image/jpeg' },
  )
  assert.equal(grantRes.status, 200)
  const objectKey = grantRes.body.data.objectKey as string
  f.memR2.objects.set(objectKey, sheet.buffer)

  // Register a reviewed collective page with:
  // - Row 1: teacher NOT in HR roster AND NOT in payroll ledger (bound only by personName + identityNumber)
  // - Row 2: existing HR teacher 张明 provided by identityNumber without personUid -> auto-linked to personA
  const unregId = '321322198506150011'
  const regRes = await sendJson(
    f.app, 'POST',
    '/api/client/v1/schools/s1/archive-images/pages',
    f.clientHeaders(f.userToken, { 'X-Idempotency-Key': 'reg-opt-b-1' }),
    {
      pageKind: 'collective',
      title: '2026年调资审批表（无中台人事建档）',
      docNumber: '沭教人〔2026〕9号',
      effectiveDate: '2026-09',
      pageNo: 1,
      originalSha256: 'd'.repeat(64),
      cloudSha256: sheet.sha256,
      byteSize: sheet.buffer.length,
      width: sheet.width,
      height: sheet.height,
      reviewed: true,
      maskLayout: {
        tableArea: { x1: 0, y1: 60, x2: 600, y2: 290 },
        headerArea: { x1: 0, y1: 60, x2: 600, y2: 110 },
      },
      rows: [
        { personName: '虚构未建档老师', identityNumber: unregId, rowIndex: 1, bands: [{ y1: 110, y2: 170 }], summary: '岗位晋档' },
        { personName: '张明', identityNumber: f.idA, rowIndex: 2, bands: [{ y1: 170, y2: 230 }], summary: '薪级晋档' },
      ],
    },
  )
  assert.equal(regRes.status, 201)
  const page = regRes.body.data.page as {
    pageUid: string
    rows: { personUid: string | null; personName: string; identityHmac?: unknown }[]
  }
  assert.equal(page.rows.length, 2)
  assert.equal(page.rows[0]!.personUid, null)
  assert.equal(page.rows[0]!.personName, '虚构未建档老师')
  assert.equal('identityHmac' in page.rows[0]!, false)
  // Row 2 auto-linked to existing HR personA!
  assert.equal(page.rows[1]!.personUid, f.personA)

  // Verify DB never stores plaintext ID number in hr_archive_page_rows
  const rawDbRow = f.db.prepare<[string], { person_name: string; identity_hmac: string | null }>(
    'SELECT person_name, identity_hmac FROM hr_archive_page_rows WHERE page_uid = ? AND row_index = 1',
  ).get(page.pageUid)!
  assert.equal(rawDbRow.person_name, '虚构未建档老师')
  assert.match(rawDbRow.identity_hmac ?? '', /^[0-9a-f]{64}$/)
  assert.notEqual(rawDbRow.identity_hmac, unregId)

  // Unregistered teacher verifies via /api/public/hr/query -> enters read-only (payrollOnly) mode
  const qRes = await sendJson(
    f.app, 'POST',
    '/api/public/hr/query',
    {},
    { slug: f.slugS1, name: '虚构未建档老师', identity: unregId },
  )
  assert.equal(qRes.status, 200)
  assert.equal(qRes.body.payrollOnly, true)
  assert.equal(qRes.body.name, '虚构未建档老师')

  // Unregistered teacher lists & renders their own masked archive JPEG
  const listRes = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images',
    {},
    { slug: f.slugS1, name: '虚构未建档老师', identity: unregId },
  )
  assert.equal(listRes.status, 200)
  assert.equal(listRes.body.enabled, true)
  assert.equal(listRes.body.items.length, 1)
  assert.equal(listRes.body.items[0].pageUid, page.pageUid)

  const imgRes = await sendJson(
    f.app, 'POST',
    `/api/public/hr/archive-images/${page.pageUid}/image`,
    {},
    { slug: f.slugS1, name: '虚构未建档老师', identity: unregId },
  )
  assert.equal(imgRes.status, 200)
  assert.match(String(imgRes.headers.get('content-type')), /^image\/jpeg/)
  // Own row (red, 110..170) preserved; Row 2 (purple, 170..230) hidden to white
  const ownPx = await sampleAvgRgb(imgRes.raw, 30, 130)
  const otherPx = await sampleAvgRgb(imgRes.raw, 30, 190)
  assert.ok(ownPx[0] > ownPx[1] + 80, `Unregistered teacher row kept: ${ownPx}`)
  assert.ok(otherPx[0] > 230 && otherPx[1] > 230 && otherPx[2] > 230, `Other row hidden: ${otherPx}`)

  // Wrong name fails verification
  const wrongName = await sendJson(
    f.app, 'POST',
    '/api/public/hr/archive-images',
    {},
    { slug: f.slugS1, name: '冒名人员', identity: unregId },
  )
  assert.equal(wrongName.status, 400)
})
