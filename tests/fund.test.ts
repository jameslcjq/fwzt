import assert from 'node:assert/strict'
import { createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { validateControls, validateSubmission } from '../src/server/fund/validation.js'
import { request } from './support/http-fixture.js'

const origin = 'https://fund-fixture.invalid'
const apiToken = 'fund-operator-token-for-tests-001'
const day = 86_400_000
const json = { Origin: origin, 'Content-Type': 'application/json' }
const body = (value: unknown) => JSON.stringify(value)
const auth = { Authorization: 'Bearer ' + apiToken }
const jsonAuth = { ...auth, 'Content-Type': 'application/json' }

const people = { staffCount: 12, teacherCount: 9, externalLongTermStaffCount: 0, retiredStaffCount: 1, studentCount: 150 }
const money = { tuitionIncome: 130000.1, fiscalSubsidy: 0, otherIncome: 0, wageTotal: 80000, capitalExpense: 5000, netBalance: -100 }
const kindergarten = (extra: Record<string, unknown> = {}) => ({ ...people, ...money, kindergartenStudentCount: 150, preschoolOneYearEndCount: 60, nurseryEndCount: 0, ...extra })
const meta = { filler_name: '虚构填表人', filler_phone: '13800000000' }

async function setup(t: TestContext, options: { enforcement?: boolean } = {}) {
  const db = openPlatformDatabase(':memory:', 15)
  t.after(() => db.close())
  initializeRegion(db, { uid: 'fund', name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  const password = randomBytes(24).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, { regionUid: 'fund', rows: [['bureau', 'bureau_admin'], ['operator', 'bureau_operator']].map(([name, role]) => ({ source: { system: 'travel', table: 'users', id: name }, loginName: name, displayName: name,
    passwordHash, disabled: false, mustChangePassword: false, grants: [{ scope: 'region' as const, role: role as 'bureau_admin' }] })) })
  const current = Date.parse('2026-11-17T04:00:00Z')
  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: 3650 * day, now: () => current, licenseEnforcement: options.enforcement === true, fund: { apiToken } })
  const login = async (name: string) => {
    const session = await startSession(db, name, password, current, 3650 * day)
    assert.ok(session)
    return { Cookie: '__Host-platform_session=' + session.token }
  }
  return { db, app, login }
}

const roster = [
  { unitName: '虚构中心园', isCenter: true, mergeCenter: '虚构中心园', stage: '幼儿园', schoolCode: 'C1' },
  { unitName: '虚构成员园', mergeCenter: '虚构中心园', stage: '幼儿园' },
  { unitName: '虚构独立园', stage: '幼儿园', collectEnabled: true },
  { unitName: '虚构公办校', stage: '普通小学' },
]

async function seeded(t: TestContext) {
  const ctx = await setup(t)
  const bureau = await ctx.login('bureau')
  const saved = await request(ctx.app, 'POST', '/api/platform/fund/roster', { ...bureau, ...json }, body({ schools: roster }))
  assert.deepEqual([saved.status, saved.body.year, saved.body.count], [200, 2025, 4])
  const list = await request(ctx.app, 'GET', '/api/platform/fund/schools', bureau)
  const uid = (name: string) => list.body.schools.find((school: { unitName: string }) => school.unitName === name).uid as string
  return { ...ctx, bureau, uid }
}

test('validation keeps the legacy rules and messages', () => {
  assert.equal(validateControls(kindergarten(), { stage: '幼儿园' }).ok, true)
  const result = validateControls(kindergarten({ teacherCount: 13, studentCount: 151, preschoolOneYearEndCount: 200, staffCount: '12,0x' }), { stage: '幼儿园' })
  assert.deepEqual(result.errors, { staffCount: '年末在职教职工必须是数字', preschoolOneYearEndCount: '幼儿园：年末学前一年在园儿童人数不能大于幼儿园：年末在园幼儿人数', studentCount: '年末学生数合计必须等于各适用学段学生数之和（当前明细合计 150）' })
  assert.equal(validateControls(kindergarten({ teacherCount: 13 }), { stage: '幼儿园' }).errors.teacherCount, '教学人员不能大于年末在职教职工')
  assert.equal(validateControls(kindergarten(), { stage: '' }).errors.schoolStage, '学校学段未配置或不受支持，请联系管理员维护学校学段后再填报')
  assert.equal(validateControls(kindergarten({ studentCount: 1.5 }), { stage: '幼儿园' }).errors.studentCount, '年末学生数合计必须是整数')
  assert.equal(validateControls(kindergarten({ tuitionIncome: -1 }), { stage: '幼儿园' }).errors.tuitionIncome, '学费 / 保育教育费收入不能为负')
  assert.equal(validateControls(kindergarten({ netBalance: -5 }), { stage: '幼儿园' }).controls.netBalance, -5)
  const toggled = validateControls(kindergarten({ hasRent: '是' }), { stage: '幼儿园' })
  assert.equal(toggled.errors.rentExpense, '房租 / 租赁费金额必填')
  const scoped = validateControls({ ...people, studentCount: 150, kindergartenStudentCount: 150, preschoolOneYearEndCount: 1, nurseryEndCount: 0 }, { stage: '幼儿园', scope: 'people' })
  assert.deepEqual([scoped.ok, scoped.controls.tuitionIncome, scoped.controls.hasRent], [true, 0, false])
  assert.equal(validateControls({ ...kindergarten(), primaryStudentCount: 99 }, { stage: '幼儿园' }).controls.primaryStudentCount, 0)
  assert.deepEqual(Object.keys(validateSubmission(kindergarten({ ...meta, filler_phone: '123' }), { stage: '幼儿园' }).errors), ['filler_phone'])
})

test('the region administrator maintains the roster, collection flags and merge groups', async t => {
  const { app, bureau, login, uid } = await seeded(t)
  const operator = await login('operator')
  assert.equal((await request(app, 'GET', '/api/platform/fund/schools')).status, 401)
  assert.equal((await request(app, 'GET', '/api/platform/fund/schools', operator)).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/fund/roster', { ...bureau, 'Content-Type': 'application/json' }, body({ schools: roster }))).status, 403)
  assert.equal((await request(app, 'POST', '/api/platform/fund/roster', { ...bureau, ...json }, body({ schools: [] }))).body.message, '名单为空')
  assert.equal((await request(app, 'POST', '/api/platform/fund/roster', { ...bureau, ...json }, body({ schools: [{ unitName: '虚构新园' }, { unitName: ' ' }] }))).body.message, '名单第 2 项缺少学校名称')
  const list = await request(app, 'GET', '/api/platform/fund/schools', bureau)
  assert.equal(list.body.schools.length, 4)
  assert.deepEqual([list.body.total, list.body.filled], [3, 0])
  const byName = (name: string) => list.body.schools.find((school: { unitName: string }) => school.unitName === name)
  assert.deepEqual([byName('虚构成员园').collectEnabled, byName('虚构公办校').collectEnabled, byName('虚构独立园').collectEnabled], [true, false, true])
  assert.match(byName('虚构成员园').token, /^sch\./)
  // scope is per merge group, the on/off flag is per school
  const scope = await request(app, 'PUT', `/api/platform/fund/schools/${uid('虚构成员园')}/collect`, { ...bureau, ...json }, body({ enabled: false, scope: 'people' }))
  assert.equal(scope.status, 200)
  const sync = await request(app, 'POST', '/api/v1/schools/sync', jsonAuth, body({ schools: [{ unitName: '虚构成员园' }] }))
  assert.equal(sync.status, 200)
  const after = (await request(app, 'GET', '/api/platform/fund/schools', bureau)).body.schools
  assert.deepEqual(after.filter((school: { mergeCenter: string | null }) => school.mergeCenter).map((school: { collectScope: string; collectEnabled: boolean }) => [school.collectScope, school.collectEnabled]).sort(), [['people', false], ['people', true]])
  assert.equal((await request(app, 'PUT', `/api/platform/fund/schools/${uid('虚构公办校')}/collect`, { ...bureau, ...json }, body({ enabled: 'yes' }))).status, 400)
  assert.equal((await request(app, 'PUT', '/api/platform/fund/schools/nope/collect', { ...bureau, ...json }, body({ enabled: true }))).status, 404)
  // merge groups are configuration
  const merge = (name: string, value: unknown) => request(app, 'PUT', `/api/platform/fund/schools/${uid(name)}/merge`, { ...bureau, ...json }, body(value))
  assert.equal((await merge('虚构独立园', { mergeCenter: '虚构不存在', isCenter: false })).body.message, '合并中心园不在本年度名单中')
  assert.equal((await merge('虚构独立园', { mergeCenter: '虚构中心园', isCenter: true })).body.message, '中心园的合并中心必须是它自己')
  assert.equal((await merge('虚构独立园', { mergeCenter: '虚构中心园', isCenter: false })).status, 200)
  assert.equal((await merge('虚构成员园', { mergeCenter: null, isCenter: false })).status, 200)
  const regrouped = (await request(app, 'GET', '/api/platform/fund/schools', bureau)).body.schools
  assert.deepEqual(regrouped.filter((school: { mergeCenter: string | null }) => school.mergeCenter === '虚构中心园').map((school: { unitName: string }) => school.unitName).sort(), ['虚构中心园', '虚构独立园'])
})

test('schools fill the form on the public page; versions grow and the newest counts; limits and collectability apply', async t => {
  const { app, uid } = await seeded(t)
  const form = await request(app, 'GET', '/api/public/fund/form')
  assert.equal(form.body.year, 2025)
  assert.deepEqual(form.body.schools.map((school: { unitName: string }) => school.unitName).sort(), ['虚构中心园', '虚构成员园', '虚构独立园'])
  assert.equal(JSON.stringify(form.body).includes('fill_code'), false)
  assert.ok(form.body.fields.length > 20 && form.body.sections.length === 5)
  const post = (schoolId: string, extra: Record<string, unknown> = {}) => request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({ school_id: schoolId, ...kindergarten(), ...meta, ...extra }))
  assert.equal((await post(uid('虚构公办校'))).status, 400)
  assert.equal((await post('nope')).body.error, 'school_not_collectable')
  const bad = await post(uid('虚构独立园'), { studentCount: 1 })
  assert.deepEqual([bad.status, bad.body.error, Object.keys(bad.body.errors)], [400, 'validation_failed', ['studentCount']])
  assert.deepEqual([(await post(uid('虚构独立园'))).body.version, (await post(uid('虚构独立园'), { wageTotal: 70000 })).body.version], [1, 2])
  const limited = uid('虚构成员园')
  for (let n = 0; n < 30; n += 1) await post(limited)
  assert.equal((await post(limited)).status, 429)
  assert.equal((await post(uid('虚构中心园'))).status, 201)
})

test('the desktop pulls the newest submission per school, sums merge groups in cents, and writes back', async t => {
  const { app, uid } = await seeded(t)
  const publish = (schoolId: string, extra: Record<string, unknown> = {}) => request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({ school_id: schoolId, ...kindergarten(), ...meta, ...extra }))
  await publish(uid('虚构独立园'), { wageTotal: 1 })
  await publish(uid('虚构独立园'), { wageTotal: 70000 })
  await publish(uid('虚构中心园'), { tuitionIncome: 0.1, netBalance: 10, hasHeating: true, note: '中心备注' })
  await publish(uid('虚构成员园'), { tuitionIncome: 0.2, netBalance: -4, note: '成员备注' })
  assert.equal((await request(app, 'GET', '/api/v1/submissions')).status, 401)
  assert.equal((await request(app, 'GET', '/api/v1/submissions', { Authorization: 'Bearer wrong' })).status, 401)
  const merged = await request(app, 'GET', '/api/v1/submissions', auth)
  assert.deepEqual([merged.body.ok, merged.body.mode, merged.body.year, merged.body.count], [true, 'merged', 2025, 2])
  const group = merged.body.submissions.find((item: { unitName: string }) => item.unitName === '虚构中心园')
  assert.deepEqual([group.aggregated, group.memberCount, group.submittedMemberCount, group.centerSubmitted, group.collectScope], [true, 2, 2, true, 'full'])
  assert.deepEqual([group.controls.tuitionIncome, group.controls.netBalance, group.controls.hasHeating, group.controls.staffCount, group.controls.schoolStage], [0.3, 6, true, 24, '幼儿园'])
  assert.deepEqual(group.note.split('\n').sort(), ['虚构中心园：中心备注', '虚构成员园：成员备注'])
  const solo = merged.body.submissions.find((item: { unitName: string }) => item.unitName === '虚构独立园')
  assert.deepEqual([solo.aggregated, solo.version, solo.controls.wageTotal, solo.source], [false, 2, 70000, 'web'])
  assert.equal((await request(app, 'GET', '/api/v1/submissions?mode=raw', auth)).body.count, 3)
  // incremental pull by cursor
  const cursor = merged.body.cursor
  assert.equal((await request(app, 'GET', '/api/v1/submissions?sinceId=' + cursor, auth)).body.count, 0)
  await publish(uid('虚构独立园'), { wageTotal: 2 })
  const next = await request(app, 'GET', '/api/v1/submissions?sinceId=' + cursor, auth)
  assert.deepEqual([next.body.count, next.body.submissions[0].version, next.body.cursor > cursor], [1, 3, true])
  // write-back goes through the same validation and the same ledger
  const back = await request(app, 'POST', '/api/v1/submissions', jsonAuth, body({ submissions: [
    { unitName: '虚构独立园', filler: { name: '经办员', phone: '13900000000' }, controls: kindergarten() }, { unitName: '虚构公办校', controls: kindergarten() }, { unitName: '不存在', controls: {} },
    { unitName: '虚构成员园', controls: { ...kindergarten(), studentCount: 1 } }, { controls: {} },
  ] }))
  assert.deepEqual([back.body.ok, back.body.saved, back.body.failed], [true, 1, 4])
  assert.deepEqual(back.body.results.map((item: { ok: boolean; message?: string }) => item.message ?? item.ok), [true, '该单位未标注采集，请先由地区管理员标注', '该单位不在服务器当前年度名单中', '年末学生数合计必须等于各适用学段学生数之和（当前明细合计 150）', '缺少单位名称'])
  const again = await request(app, 'GET', '/api/v1/submissions', auth)
  assert.deepEqual(again.body.submissions.find((item: { unitName: string }) => item.unitName === '虚构独立园').source, 'desktop')
  assert.equal((await request(app, 'POST', '/api/v1/submissions', jsonAuth, body({}))).body.message, '缺少提交数据')
})

test('school tokens use the legacy derivation, see only their own unit and cannot manage the roster', async t => {
  const { app, uid } = await seeded(t)
  const listed = await request(app, 'GET', '/api/v1/school-tokens', auth)
  const token = listed.body.tokens.find((item: { unitName: string }) => item.unitName === '虚构独立园').token as string
  const secret = createHmac('sha256', 'gznb-school-token-v1').update(apiToken).digest('hex')
  const name = Buffer.from('虚构独立园').toString('base64url')
  assert.equal(token, `sch.${name}.${createHmac('sha256', secret).update('school:虚构独立园').digest('hex').slice(0, 40)}`)
  const school = { Authorization: 'Bearer ' + token }
  await request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({ school_id: uid('虚构独立园'), ...kindergarten(), ...meta }))
  await request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({ school_id: uid('虚构成员园'), ...kindergarten(), ...meta }))
  assert.deepEqual((await request(app, 'GET', '/api/v1/submissions', school)).body.submissions.map((item: { unitName: string }) => item.unitName), ['虚构独立园'])
  assert.equal((await request(app, 'GET', '/api/v1/school-tokens', school)).status, 403)
  assert.equal((await request(app, 'POST', '/api/v1/schools/sync', { ...school, 'Content-Type': 'application/json' }, body({ schools: roster }))).status, 403)
  const foreign = await request(app, 'POST', '/api/v1/submissions', { ...school, 'Content-Type': 'application/json' }, body({ unitName: '虚构成员园', controls: kindergarten() }))
  assert.equal(foreign.body.results[0].message, '当前令牌只能回传本单位数据')
  assert.equal((await request(app, 'GET', '/api/v1/submissions', { Authorization: 'Bearer ' + token.slice(0, -1) + '0' })).status, 401)
})

test('the operator roster push updates existing schools only and never creates, reactivates or deactivates', async t => {
  const { app, db } = await seeded(t)
  const sync = (schools: unknown) => request(app, 'POST', '/api/v1/schools/sync', jsonAuth, body({ year: 1999, schools }))
  const pushed = await sync([{ unitName: '虚构独立园', staffCount: 18, contact: '1380000', mergeCenter: null }, { unitName: '虚构陌生园' }])
  assert.deepEqual([pushed.body.year, pushed.body.count, pushed.body.ignoredUnitNames, pushed.body.deactivated], [2025, 1, ['虚构陌生园'], 0])
  assert.equal(pushed.body.schools[0].url.endsWith('/fund/fill'), true)
  assert.deepEqual(db.prepare('SELECT staff_count, contact FROM fund_schools WHERE unit_name = ?').get('虚构独立园'), { staff_count: 18, contact: '1380000' })
  assert.equal((await sync([{ unitName: '虚构陌生园' }])).status, 409)
  assert.equal((await sync([])).body.message, '名单为空')
  db.prepare("UPDATE fund_schools SET active = 0 WHERE unit_name = '虚构公办校'").run()
  assert.equal((await sync([{ unitName: '虚构公办校' }])).status, 409)
  assert.equal(db.prepare<[], { active: number }>("SELECT active FROM fund_schools WHERE unit_name = '虚构公办校'").get()?.active, 0)
  assert.equal(db.prepare<[], { n: number }>('SELECT count(*) AS n FROM fund_schools').get()?.n, 4)
})

test('a school linked to a platform school needs its fund licence when enforcement is on; configuration is validated', async t => {
  const spare = openPlatformDatabase(':memory:', 15)
  t.after(() => spare.close())
  const make = (fund: { apiToken: string; schoolTokenSecret?: string }) => () => createPlatformApp({ db: spare, trustedOrigin: origin, sessionTtlMs: 1000, fund })
  assert.throws(make({ apiToken: 'short' }), /at least 24/)
  assert.throws(make({ apiToken, schoolTokenSecret: 'short' }), /at least 32/)
  const old = openPlatformDatabase(':memory:', 12)
  t.after(() => old.close())
  assert.throws(() => createPlatformApp({ db: old, trustedOrigin: origin, sessionTtlMs: 1000, fund: { apiToken } }), /migration 013/)
})

test('the administrator can export the switched-on schools that have not filled yet (D-43)', async t => {
  const { app, uid, bureau, login } = await seeded(t)
  const post = (schoolId: string) => request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({ school_id: schoolId, ...kindergarten(), ...meta }))
  assert.equal((await post(uid('虚构独立园'))).status, 201)
  const path = '/api/platform/fund/schools/unfilled-export'
  assert.equal((await request(app, 'GET', path)).status, 401)
  assert.equal((await request(app, 'GET', path, await login('operator'))).status, 403)
  const exported = await request(app, 'GET', path, bureau)
  assert.equal(exported.status, 200)
  assert.equal(exported.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.ok(Buffer.isBuffer(exported.body))
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(Uint8Array.from(exported.body as Buffer).buffer)
  const sheet = workbook.getWorksheet('未填报')
  assert.ok(sheet)
  const rows = sheet.getSheetValues().slice(1).map(row => (row as ExcelJS.CellValue[]).slice(1))
  assert.deepEqual(rows[0], ['2025 年度经费年报未填报学校（2 家）'])
  assert.deepEqual(rows[1], ['单位', '学段', '合并关系', '采集范围'])
  assert.deepEqual(rows.slice(2).map(row => row[0]).sort(), ['虚构中心园', '虚构成员园'])
  assert.deepEqual(rows.slice(2).find(row => row[0] === '虚构成员园')?.[2], '成员 → 虚构中心园')
})

test('P1-15: roster upsert auto-links school_uid for licence enforcement, branch token sees own submission, and center token redacts branch phone', async t => {
  // 1. Auto-link school_uid & enforce licence on public form
  const ctx = await setup(t, { enforcement: true })
  registerSchool(ctx.db, { uid: 'org-s1', name: '虚构独立园', sources: [], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  const bureau = await ctx.login('bureau')
  const saved = await request(ctx.app, 'POST', '/api/platform/fund/roster', { ...bureau, ...json }, body({
    schools: [{ unitName: '虚构独立园', stage: '幼儿园', collectEnabled: true }],
  }))
  assert.equal(saved.status, 200)
  const linkedUid = ctx.db.prepare<[], string | null>("SELECT school_uid FROM fund_schools WHERE unit_name = '虚构独立园'").pluck().get()
  assert.equal(linkedUid, 'org-s1')
  // Unlicensed linked school is excluded from public form when licenseEnforcement is on
  assert.equal((await request(ctx.app, 'GET', '/api/public/fund/form')).body.schools.length, 0)

  // 2. Branch school token in merged mode sees own submission; center school token gets branch filler.phone redacted to null
  const s = await seeded(t)
  const tokensRes = await request(s.app, 'GET', '/api/v1/school-tokens', auth)
  const memberToken = tokensRes.body.tokens.find((x: { unitName: string }) => x.unitName === '虚构成员园').token as string
  const centerToken = tokensRes.body.tokens.find((x: { unitName: string }) => x.unitName === '虚构中心园').token as string
  await request(s.app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({
    school_id: s.uid('虚构中心园'), ...kindergarten(), filler_name: '中心填表人', filler_phone: '13811111111',
  }))
  await request(s.app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' }, body({
    school_id: s.uid('虚构成员园'), ...kindergarten(), filler_name: '成员填表人', filler_phone: '13922222222',
  }))
  const memberPull = await request(s.app, 'GET', '/api/v1/submissions', { Authorization: 'Bearer ' + memberToken })
  assert.equal(memberPull.status, 200)
  assert.deepEqual(memberPull.body.submissions.map((x: { unitName: string }) => x.unitName), ['虚构成员园'])

  const centerPull = await request(s.app, 'GET', '/api/v1/submissions', { Authorization: 'Bearer ' + centerToken })
  assert.equal(centerPull.status, 200)
  const centerSub = centerPull.body.submissions[0]
  assert.equal(centerSub.aggregated, true)
  const branchMember = centerSub.members.find((m: { unitName: string }) => m.unitName === '虚构成员园')
  const selfMember = centerSub.members.find((m: { unitName: string }) => m.unitName === '虚构中心园')
  assert.equal(branchMember.filler.phone, null)
  assert.equal(selfMember.filler.phone, '13811111111')
})

test('P2-16: desktop school-token POST /api/v1/submissions enforces fund licence and /schools/sync returns absolute fill URL', async t => {
  const ctx = await setup(t, { enforcement: true })
  registerSchool(ctx.db, { uid: 'org-f1', name: '虚构未授权校', sources: [], identifiers: [{ scheme: 'finance_code', value: '100011' }] })
  const bureau = await ctx.login('bureau')
  await request(ctx.app, 'POST', '/api/platform/fund/roster', { ...bureau, ...json }, body({
    schools: [{ unitName: '虚构未授权校', stage: '幼儿园', collectEnabled: true }],
  }))
  const syncRes = await request(ctx.app, 'POST', '/api/v1/schools/sync', jsonAuth, body({
    year: 2025,
    schools: [{ unitName: '虚构未授权校', staffCount: 10 }],
  }))
  assert.equal(syncRes.status, 200)
  assert.equal(syncRes.body.schools[0].url, origin + '/fund/fill')

  const tokRes = await request(ctx.app, 'GET', '/api/v1/school-tokens', auth)
  const schoolToken = tokRes.body.tokens.find((x: { unitName: string }) => x.unitName === '虚构未授权校').token as string
  const writeBack = await request(ctx.app, 'POST', '/api/v1/submissions', { Authorization: 'Bearer ' + schoolToken, 'Content-Type': 'application/json' }, body({
    submissions: [{ unitName: '虚构未授权校', controls: kindergarten() }],
  }))
  assert.equal(writeBack.status, 200)
  assert.equal(writeBack.body.results[0].ok, false)
  assert.match(String(writeBack.body.results[0].message), /授权/)
})

test('2026-11-22: region administrator can deactivate and reactivate a merged/closed school in fund collection', async t => {
  const { app, bureau, uid } = await seeded(t)
  const schoolUid = uid('虚构独立园')
  // Deactivate turns off collection and removes it from public fill and unfilled counts.
  const off = await request(app, 'PUT', `/api/platform/fund/schools/${schoolUid}/active`, { ...bureau, ...json }, body({ active: false }))
  assert.deepEqual([off.status, off.body.active], [200, false])

  const adminList = await request(app, 'GET', '/api/platform/fund/schools', bureau)
  const entry = adminList.body.schools.find((s: { uid: string }) => s.uid === schoolUid)
  assert.deepEqual([entry.active, entry.collectEnabled], [false, false])

  const publicForm = await request(app, 'GET', '/api/public/fund/form')
  assert.equal(publicForm.body.schools.some((s: { schoolId: string }) => s.schoolId === schoolUid), false)

  // Cannot enable collection while inactive.
  const deniedCollect = await request(app, 'PUT', `/api/platform/fund/schools/${schoolUid}/collect`, { ...bureau, ...json }, body({ enabled: true, scope: 'full' }))
  assert.equal(deniedCollect.status, 400)

  // Reactivate restores active=true and allows enabling collection again.
  const on = await request(app, 'PUT', `/api/platform/fund/schools/${schoolUid}/active`, { ...bureau, ...json }, body({ active: true }))
  assert.deepEqual([on.status, on.body.active], [200, true])
  const reCollect = await request(app, 'PUT', `/api/platform/fund/schools/${schoolUid}/collect`, { ...bureau, ...json }, body({ enabled: true, scope: 'full' }))
  assert.equal(reCollect.status, 200)
  const publicFormAfter = await request(app, 'GET', '/api/public/fund/form')
  assert.equal(publicFormAfter.body.schools.some((s: { schoolId: string }) => s.schoolId === schoolUid), true)
})

test('deactivating a member advances the desktop cursor and delivers the corrected group exactly once', async t => {
  const { app, uid, bureau } = await seeded(t)
  for (const name of ['虚构中心园', '虚构成员园']) {
    const result = await request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' },
      body({ school_id: uid(name), ...kindergarten(), ...meta }))
    assert.equal(result.status, 201)
  }
  const pull = async (cursor: number) => (await request(app, 'GET', '/api/v1/submissions?sinceId=' + cursor, auth)).body
  const before = await pull(0)
  assert.equal(before.submissions[0].controls.staffCount, 24)
  assert.equal((await request(app, 'PUT', `/api/platform/fund/schools/${uid('虚构成员园')}/active`,
    { ...bureau, ...json }, body({ active: false }))).status, 200)
  const after = await pull(before.cursor)
  assert.ok(after.cursor > before.cursor)
  assert.equal(after.submissions[0].controls.staffCount, 12)
  assert.equal((await pull(after.cursor)).count, 0)
  const later = await request(app, 'POST', '/api/public/fund/submissions', { 'Content-Type': 'application/json' },
    body({ school_id: uid('虚构独立园'), ...kindergarten(), ...meta }))
  assert.equal(later.status, 201)
  assert.equal((await pull(after.cursor)).submissions[0].unitName, '虚构独立园')
})
