import Database from 'better-sqlite3'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:https'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { importAccounts } from './auth/account-preview.js'
import { createBackupService } from './backup.js'
import { createDesktopReportWriter, desktopReportDigest, type DesktopReportPayload } from './bureau/desktop-report.js'
import { importBureauReports } from './bureau/report-import.js'
import { latestMigrationVersion, openPlatformDatabase, type PlatformDatabase } from './database.js'
import { createPlatformApp } from './http/app.js'
import { initializeRegion } from './regions.js'
import { importPeople } from './people/person-import.js'
import { deriveRegionKeys } from './people/region-keys.js'
import { registerSchool } from './schools.js'

// Ephemeral keys for the in-memory preview only; they exist to let the profile pages verify identity numbers.
const previewKeys = deriveRegionKeys(randomBytes(32), 'preview-district')

function seed(db: PlatformDatabase, mustChangePassword: boolean) {
  const regionUid = 'preview-district'
  initializeRegion(db, { uid: regionUid, name: '示例教育局', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const primary = { system: 'preview', table: 'schools', id: '000001' }
  const secondary = { system: 'preview', table: 'schools', id: '000002' }
  registerSchool(db, { uid: 'preview-primary', name: '示例第一小学',
    identifiers: [{ scheme: 'finance_code', value: '000001' }, { scheme: 'bureau_code', value: '000001' }], sources: [primary] })
  registerSchool(db, { uid: 'preview-secondary', name: '示例第二中学',
    identifiers: [{ scheme: 'finance_code', value: '000002' }, { scheme: 'bureau_code', value: '000002' }], sources: [secondary] })

  const report: DesktopReportPayload = {
    school_code: '000001', school_name: '示例第一小学', month: '2026-10',
    period_status: 'closed', submitted_at: '2026-11-01T02:00:00Z',
    expense_detail: {
      current: { rows: [{ key: 'grain', label: '示例食材支出', amount: '100.00', student: '100.00' }] },
      cumulative: { grain: { amount: '300.00', student: '300.00' } },
    },
    income_expense: {
      current: { income: { student: '600.00' }, expense: { student: '100.00' } },
      cumulative: { income: { student: '900.00' }, expense: { student: '300.00' } },
    },
    meal_fee: { current: { opening_balance: '20.00', payments_school: '10.00', closing_balance: '10.00' } },
    balance_sheet: [{ account_code: '0101', account_name: '示例科目', opening_debit: '20.00', closing_debit: '10.00' }],
  }
  importBureauReports(db, { regionUid, rows: [
    { ...report, sourceId: 'preview-report', report_source: 'api', received_at: '2026-11-01T02:01:00Z' },
  ] }, 'preview-batch')
  const writer = createDesktopReportWriter(db, () => Date.UTC(2026, 10, 2, 2, 1))
  const updated = writer.write({
    schoolUid: 'preview-primary', schoolCode: primary.id,
    keyDigest: desktopReportDigest('fictional-preview-bureau'), reportMode: 'api',
  }, { ...report, period_status: 'open', submitted_at: '2026-11-02T02:00:00Z' })
  if (updated.status !== 'accepted') throw new Error('Unable to seed current report preview')

  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync('fictional-portal-preview', salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid, rows: [{
    source: { system: 'preview', table: 'users', id: 'demo' }, loginName: 'portal-preview', displayName: '示例账号',
    passwordHash, disabled: false, mustChangePassword,
    grants: [
      { scope: 'school', schoolSource: primary, role: 'school_hr' },
      { scope: 'school', schoolSource: primary, role: 'school_academic' },
      { scope: 'school', schoolSource: primary, role: 'approver' },
      { scope: 'school', schoolSource: primary, role: 'school_finance' },
      { scope: 'school', schoolSource: primary, role: 'school_admin' },
      { scope: 'school', schoolSource: secondary, role: 'school_finance' },
      { scope: 'region', role: 'bureau_operator' },
    ],
  }, {
    source: { system: 'preview', table: 'users', id: 'collect-admin' }, loginName: 'portal-collect-admin', displayName: '示例报表管理员',
    passwordHash, disabled: false, mustChangePassword, grants: [{ scope: 'region', role: 'bureau_admin' }],
  }, {
    source: { system: 'preview', table: 'users', id: 'teacher' }, loginName: 'portal-teacher', displayName: '虚构甲老师',
    passwordHash, disabled: false, mustChangePassword, grants: [{ scope: 'school', schoolSource: primary, role: 'teacher' }],
  }, {
    source: { system: 'preview', table: 'users', id: 'vendor' }, loginName: 'portal-vendor', displayName: '示例厂商',
    passwordHash, disabled: false, mustChangePassword, grants: [{ scope: 'platform', role: 'platform_admin' }],
  }] })

  // A fictional school opened by a licence claim that did not match the region's list, waiting for the vendor's confirmation.
  registerSchool(db, { uid: 'preview-applied', name: '示例申请学校',
    identifiers: [{ scheme: 'finance_code', value: '000003' }, { scheme: 'license_school_uid', value: 'GS-PREVIEW-3' }], sources: [] })
  db.prepare("INSERT INTO school_provisioning (school_uid, verification, created_at) VALUES ('preview-applied', 'unverified', ?)").run(Date.UTC(2026, 10, 1))

  // Fictional staff for the school pages: a person list, confirmed employment status and one published payroll code.
  const staff = [
    ['虚构甲老师', '11010119900101004X', '在职'], ['虚构乙老师', '110101199001010015', '在职'], ['虚构丙老师', '110101198505050012', '退休'],
  ] as const
  importPeople(db, { regionUid, rows: staff.map(([name, identity], index) => ({ source: { system: 'preview', table: 'people', id: String(index) },
    schoolSource: primary, identity, name })) }, previewKeys, Date.UTC(2026, 10, 1), 'preview')
  let n = 0
  for (const [name, identity, status] of staff) {
    const personUid = db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid
    if (!personUid) throw new Error('Preview person was not created')
    for (const [kind, values] of [['basic', { 姓名: name, 身份证号码: identity }], ['employment', { 人员状态: status }]] as const) {
      n += 1
      db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
        VALUES (?, ?, 'preview-primary', ?, 1, 'confirmed', 'day', '2020-01-01', NULL, ?, '[]', '示例依据')`).run('preview-r' + n, personUid, kind, JSON.stringify(values))
      db.prepare("INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_name, recorded_at, payload_hash) VALUES (?, ?, 1, NULL, ?, '示例', '2026-01-01', ?)")
        .run('preview-v' + n, 'preview-r' + n, JSON.stringify({ kind, values, status: 'confirmed', datePrecision: 'day', validFrom: '2020-01-01', validTo: null }), '0'.repeat(64))
    }
  }
  // A fictional 片区 with the first school, a county-wide viewer and a district viewer, and 人事信息 rows for 统计分析.
  db.prepare("INSERT INTO org_districts (district_uid, name, created_at) VALUES ('preview-east', '示例东片', 0)").run()
  db.prepare("INSERT INTO org_district_schools (district_uid, school_uid) VALUES ('preview-east', 'preview-primary')").run()
  importAccounts(db, { regionUid, rows: [{ source: { system: 'preview', table: 'users', id: 'viewer' }, loginName: 'portal-viewer', displayName: '示例教育局浏览员',
    passwordHash, disabled: false, mustChangePassword, grants: [{ scope: 'region', role: 'bureau_viewer' }] },
  { source: { system: 'preview', table: 'users', id: 'district' }, loginName: 'portal-district', displayName: '示例片区浏览员', passwordHash, disabled: false, mustChangePassword,
    grants: [{ scope: 'region', role: 'bureau_viewer' }] }] })
  // A legacy account package cannot carry district posts, so the district viewer's post is set directly for the preview.
  db.prepare(`UPDATE auth_memberships SET scope = 'district', district_uid = 'preview-east', role = 'district_viewer'
    WHERE account_uid = (SELECT account_uid FROM auth_accounts WHERE login_name = 'portal-district')`).run()
  const hrInfo = [
    ['preview-primary', '虚构甲老师', '女', '本科', '1990-01-01', '一级教师', '在职'], ['preview-primary', '虚构乙老师', '男', '专科', '1985-06-01', '二级教师', '在职'],
    ['preview-primary', '虚构丙老师', '男', '本科', '1960-03-01', '高级教师', '退休'], ['preview-secondary', '虚构丁老师', '女', '硕士研究生', '1993-09-01', '一级教师', '在职'],
    ['preview-secondary', '虚构戊老师', '女', '本科', '1988-11-01', '高级教师', '在职'],
  ]
  hrInfo.forEach(([school, name, gender, education, birth, title, status], index) => db.prepare(`INSERT INTO hr_worksheet_rows (uid, school_uid, table_name, row_uid, base_json, values_json, revision, updated_by, updated_at)
    VALUES (?, ?, '人事信息', ?, NULL, ?, 1, 'preview', '2026-11-01')`).run('preview-hr-' + index, school, 'r' + index,
    JSON.stringify({ 姓名: name, 性别: gender, 最高学历: education, 出生日期: birth, 职称: title, 人员状态: status, 民族: '汉族', 政治面貌: index % 2 ? '中共党员' : '群众', 参加工作时间: '2012-09-01' })))

  // A fictional published payroll month and the teacher account tied to 虚构甲老师, for the "我的工资" page.
  const rows = staff.map(([name, identity], index) => ({ identity, name, category: '在职', batch: '第一批', values: { 人员编号: 'P00' + (index + 1), 应发工资: 6200 - index * 300, 实发工资: 5000 - index * 250 } }))
  db.prepare("INSERT INTO payroll_web_publications (uid, school_uid, period, source_hash, data_json, actor_account_uid, created_at) VALUES ('preview-pub', 'preview-primary', '2026-10', ?, ?, NULL, '2026-11-01T02:00:00.000Z')")
    .run('0'.repeat(64), JSON.stringify({ format: 'gongzi.payroll-publication', version: 1, schoolCode: '000001', schoolName: '示例第一小学', period: '2026-10', source: 'current', generatedAt: '2026-10-31T00:00:00.000Z', rows }))
  db.prepare(`INSERT INTO auth_person_bindings (account_uid, school_uid, person_uid, bound_by_account_uid, bound_at)
    SELECT t.account_uid, 'preview-primary', p.person_uid, t.account_uid, 0 FROM auth_accounts t, people_persons p WHERE t.login_name = 'portal-teacher' AND p.name = '虚构甲老师'`).run()

  // Seed sample teaching records for the active autumn term so 任课情况 and 智能排课 have ready-to-try data in preview.
  db.prepare(`INSERT OR IGNORE INTO acad_terms (
    term_uid, school_uid, term_name, school_year, start_date, end_date, active,
    created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at
  ) VALUES ('preset-preview-primary-2026-autumn', 'preview-primary', '2026 年秋季学期', '2026', '2026-09-01', '2027-01-31', 1, NULL, '系统预设', NULL, '系统预设', '2026-09-01', '2026-09-01')`).run()
  for (const [name, subject, head] of [['虚构甲老师', '语文', '是'], ['虚构乙老师', '数学', '否']] as const) {
    const personUid = db.prepare<[string], { person_uid: string }>('SELECT person_uid FROM people_persons WHERE name = ?').get(name)?.person_uid
    if (!personUid) continue
    n += 1
    const values = { 学期编号: 'preset-preview-primary-2026-autumn', 任教学校: '示例第一小学', 年级: '一年级', 班级: '1班', 学科: subject, 周课时: 6, 是否班主任: head, 核实状态: '已核实' }
    db.prepare(`INSERT INTO hr_records (record_uid, person_uid, school_uid, kind, revision, status, date_precision, valid_from, valid_to, values_json, attachments_json, basis)
      VALUES (?, ?, 'preview-primary', 'teaching', 1, 'confirmed', 'day', '2026-09-01', '2027-01-31', ?, '[]', '示例任课')`).run('preview-r' + n, personUid, JSON.stringify(values))
    db.prepare("INSERT INTO hr_record_versions (event_uid, record_uid, revision, before_json, after_json, actor_name, recorded_at, payload_hash) VALUES (?, ?, 1, NULL, ?, '示例', '2026-09-01', ?)")
      .run('preview-v' + n, 'preview-r' + n, JSON.stringify({ kind: 'teaching', values, status: 'confirmed', datePrecision: 'day', validFrom: '2026-09-01', validTo: '2027-01-31' }), '0'.repeat(64))
  }
}

const { values } = parseArgs({
  options: { cert: { type: 'string' }, key: { type: 'string' }, port: { type: 'string', default: '8443' },
    'force-change': { type: 'boolean', default: false }, http: { type: 'boolean', default: false } },
})
const port = Number(values.port)
if ((!values.http && (!values.cert || !values.key)) || !Number.isInteger(port) || port < 1024 || port > 65_535) {
  throw new Error('Usage: npm run preview:web -- --cert <127.0.0.1-cert> --key <127.0.0.1-key> [--port <1024–65535>] [--force-change]')
}

const tls = values.http ? undefined : { cert: readFileSync(values.cert!), key: readFileSync(values.key!) }
const webDirectory = resolve('dist/web')
const origin = new URL(`https://127.0.0.1:${port}`).origin
const db = openPlatformDatabase(':memory:', latestMigrationVersion)
const backupDirectory = mkdtempSync(join(tmpdir(), 'platform-preview-backup-'))
const backup = createBackupService(db, { directory: backupDirectory, intervalHours: 24, retention: 5, now: Date.now })
const attachmentDirectory = mkdtempSync(join(tmpdir(), 'platform-preview-attachments-'))
seed(db, values['force-change'])
const formKey = process.env.BUREAU_PUBLIC_FORM_PREVIEW_KEY
const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3_600_000, webDirectory, bureauArchive: true, bureauCollect: true,
  bureauSchools: true, bureauBackup: backup, bureauRegistryAuth: true, hr: true, attachmentDir: attachmentDirectory, identityKeys: previewKeys, travel: true, travelIntegrationToken: 'preview-integration-token-0123456789',
  fund: { apiToken: 'preview-fund-operator-token-0123456789' },
  invoices: { db: new Database(':memory:') as never, sessionSecret: 'preview-invoice-session-secret-0123456789', desktopToken: 'preview-invoice-desktop-token-0123', webBridgeSecret: 'preview-invoice-bridge-secret-0123456789', attachmentDir: tmpdir() },
  bureauPublicFormPreview: formKey ? [
    { schoolUid: 'preview-secondary', schoolCode: '000002', keyDigest: desktopReportDigest(formKey) },
  ] : undefined,
  bureauSupervision: {
    schoolReportModes: [{ schoolUid: 'preview-primary', mode: 'api' }, { schoolUid: 'preview-secondary', mode: 'form' }],
    deadline: { dayOfMonth: 15, timeZone: 'Asia/Shanghai' },
  },
})
// --http is for a browser that does not trust the self-signed certificate: plain HTTP on the loopback address only; the
// Origin header is rewritten to the canonical HTTPS origin so the write checks behave exactly as they do behind TLS.
const server = tls ? createServer(tls, app) : createHttpServer((request, response) => { if (request.headers.origin) request.headers.origin = origin; app(request, response) })
server.on('error', error => {
  console.error('Unable to start the local preview:', error.message)
  process.exitCode = 1
})
server.on('close', () => { db.close(); rmSync(backupDirectory, { recursive: true, force: true }); rmSync(attachmentDirectory, { recursive: true, force: true }) })
process.once('SIGINT', () => server.close())
server.listen(port, '127.0.0.1', () => console.log('Local portal preview: ' + (tls ? origin : `http://127.0.0.1:${port} (preview only)`)))
