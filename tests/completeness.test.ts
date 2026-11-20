import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { createAcademicTerms } from '../src/server/people/academic-terms.js'
import { importPeople } from '../src/server/people/person-import.js'
import { createProfileRecords } from '../src/server/people/profile-records.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://completeness-fixture.invalid'
const regionUid = 'completeness-reg'
const day = 86_400_000
const now = Date.parse('2026-11-19T00:00:00Z')
const schoolSrc = (id: string) => ({ system: 'fixture', table: 'schools', id })

const id1 = '110101199001010015'
const id2 = '11010119880506002X'
const id3 = '110101196003040031'
const id4 = '110101199207080048'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 33)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构县', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构第一小学', sources: [schoolSrc('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构第二小学', sources: [schoolSrc('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })

  // Create two districts: d1 -> s1, d2 -> s2
  db.prepare('INSERT INTO org_districts (district_uid, name, created_at) VALUES (?, ?, ?)').run('d1', '城关片区', now)
  db.prepare('INSERT INTO org_districts (district_uid, name, created_at) VALUES (?, ?, ?)').run('d2', '山区片区', now)
  db.prepare('INSERT INTO org_district_schools (district_uid, school_uid) VALUES (?, ?)').run('d1', 's1')
  db.prepare('INSERT INTO org_district_schools (district_uid, school_uid) VALUES (?, ?)').run('d2', 's2')

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'users', id: 'hr1' },
        loginName: 'hr1',
        displayName: '一校人事',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: schoolSrc('1'), role: 'school_hr' }],
      },
    ],
  })
  db.prepare(`INSERT INTO auth_accounts (account_uid, login_name, display_name, password_algorithm, password_hash, disabled, must_change_password)
    VALUES ('acc-bureau', 'bureau_viewer', '教育局浏览员', 'travel-pbkdf2-sha256', ?, 0, 0)`).run(passwordHash)
  db.prepare("INSERT INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from) VALUES ('acc-bureau', 'region', NULL, NULL, 'bureau_viewer', ?)").run(now)
  db.prepare(`INSERT INTO auth_accounts (account_uid, login_name, display_name, password_algorithm, password_hash, disabled, must_change_password)
    VALUES ('acc-dist1', 'dist1_viewer', '城关片区浏览员', 'travel-pbkdf2-sha256', ?, 0, 0)`).run(passwordHash)
  db.prepare("INSERT INTO auth_memberships (account_uid, scope, school_uid, district_uid, role, valid_from) VALUES ('acc-dist1', 'district', NULL, 'd1', 'district_viewer', ?)").run(now)

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(db, {
    regionUid,
    rows: [
      { source: { system: 'fixture', table: 'people', id: 'p1' }, schoolSource: schoolSrc('1'), name: '张党员', identity: id1 },
      { source: { system: 'fixture', table: 'people', id: 'p2' }, schoolSource: schoolSrc('1'), name: '李群众', identity: id2 },
      { source: { system: 'fixture', table: 'people', id: 'p3' }, schoolSource: schoolSrc('1'), name: '王退休', identity: id3 },
      { source: { system: 'fixture', table: 'people', id: 'p4' }, schoolSource: schoolSrc('2'), name: '赵二校', identity: id4 },
    ],
  }, keys, now, 'fixture')

  const uidOf = (name: string) => db.prepare('SELECT person_uid FROM people_persons WHERE name = ?').pluck().get(name) as string
  const p1 = uidOf('张党员')
  const p2 = uidOf('李群众')
  const p3 = uidOf('王退休')
  const p4 = uidOf('赵二校')

  const records = createProfileRecords(db, { keys })
  const actor = { accountUid: null, name: '初始导入' }
  const terms = createAcademicTerms(db, () => now)
  terms.create('s1', actor, { schoolYear: '2026-2027', termName: '2026年秋', startDate: '2026-09-01', endDate: '2027-01-31' })

  // p1: 中共党员，在岗教学岗，缺入党时间、普通话等级、任教等
  records.write('s1', actor, {
    kind: 'basic', personUid: p1, baseRevision: 0,
    values: { 姓名: '张党员', 身份证号码: id1, 性别: '男', 出生日期: '1990-01-01', 民族: '汉族', 政治面貌: '中共党员', 联系电话: '13800000001', 现住址: '虚构路1号' },
    status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '初始',
  }, null, now)
  records.write('s1', actor, {
    kind: 'employment', personUid: p1, baseRevision: 0,
    values: { 编制单位: '虚构第一小学', 实际工作单位: '虚构第一小学', 人员状态: '在职', 是否在岗: '是', 岗位类别: '教学岗' },
    status: 'confirmed', datePrecision: 'day', validFrom: '2020-09-01', validTo: null, basis: '初始',
  }, null, now)

  // p2: 群众，不在岗工勤岗（不查入党时间、不查任教、不查教资，但须查不在岗原因与现在何处）
  records.write('s1', actor, {
    kind: 'basic', personUid: p2, baseRevision: 0,
    values: { 姓名: '李群众', 身份证号码: id2, 性别: '女', 政治面貌: '群众', 联系电话: '13800000002' },
    status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '初始',
  }, null, now)
  records.write('s1', actor, {
    kind: 'employment', personUid: p2, baseRevision: 0,
    values: { 编制单位: '虚构第一小学', 实际工作单位: '虚构第一小学', 人员状态: '在职', 是否在岗: '否', 岗位类别: '工勤岗' },
    status: 'confirmed', datePrecision: 'day', validFrom: '2026-03-01', validTo: null, basis: '借调',
  }, null, now)

  // p3: 退休人员（默认 active 范围排除）
  records.write('s1', actor, {
    kind: 'basic', personUid: p3, baseRevision: 0,
    values: { 姓名: '王退休', 身份证号码: id3 },
    status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '初始',
  }, null, now)
  records.write('s1', actor, {
    kind: 'employment', personUid: p3, baseRevision: 0,
    values: { 编制单位: '虚构第一小学', 实际工作单位: '虚构第一小学', 人员状态: '退休', 是否在岗: '否' },
    status: 'confirmed', datePrecision: 'day', validFrom: '2025-01-01', validTo: null, basis: '退休',
  }, null, now)

  // p4: 第二小学在职教师
  records.write('s2', actor, {
    kind: 'basic', personUid: p4, baseRevision: 0,
    values: { 姓名: '赵二校', 身份证号码: id4, 性别: '女', 联系电话: '13800000004' },
    status: 'confirmed', datePrecision: 'unknown', validFrom: null, validTo: null, basis: '初始',
  }, null, now)
  records.write('s2', actor, {
    kind: 'employment', personUid: p4, baseRevision: 0,
    values: { 编制单位: '虚构第二小学', 实际工作单位: '虚构第二小学', 人员状态: '在职', 是否在岗: '是', 岗位类别: '教学岗' },
    status: 'confirmed', datePrecision: 'day', validFrom: '2022-09-01', validTo: null, basis: '初始',
  }, null, now)

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const sHr = await startSession(db, 'hr1', password, now, day)
  const sBureau = await startSession(db, 'bureau_viewer', password, now, day)
  const sDist1 = await startSession(db, 'dist1_viewer', password, now, day)
  assert.ok(sHr && sBureau && sDist1)

  const headersOf = (token: string) => ({ Cookie: '__Host-platform_session=' + token, Origin: origin, 'Content-Type': 'application/json' })
  return {
    db, app, p1, p2, p3, p4,
    hrHeaders: headersOf(sHr.token),
    bureauHeaders: headersOf(sBureau.token),
    dist1Headers: headersOf(sDist1.token),
  }
}

test('conditional completeness rules, scope filtering, privacy masking, school config and self-service linkage', async t => {
  const { app, hrHeaders, p1, p2 } = await setup(t)

  // 1. Default active scope excludes retired p3
  const res = await request(app, 'GET', '/api/schools/s1/completeness', hrHeaders)
  assert.equal(res.status, 200)
  const body = res.body
  const rawText = JSON.stringify(body)
  assert.equal(body.summary.totalPeople, 2)
  assert.ok(!rawText.includes(id1) && !rawText.includes('13800000001') && !rawText.includes('虚构路1号'), 'must not leak sensitive fields')

  const row1 = body.people.find((p: { personUid: string }) => p.personUid === p1)
  const row2 = body.people.find((p: { personUid: string }) => p.personUid === p2)
  assert.ok(row1 && row2)
  const keys1 = new Set(row1.missingFields.map((m: { key: string }) => m.key))
  const keys2 = new Set(row2.missingFields.map((m: { key: string }) => m.key))

  // Conditional applicability checks
  assert.ok(keys1.has('basic.入党时间'), 'party member missing party join date must be flagged')
  assert.ok(!keys1.has('employment.不在岗原因'), 'on-duty person must not be flagged for off-duty reason')
  assert.ok(keys1.has('teaching.当前学期任教'), 'on-duty teaching post with active term must be flagged')

  assert.ok(!keys2.has('basic.入党时间'), 'non-party member must not be flagged for party join date')
  assert.ok(keys2.has('employment.不在岗原因'), 'off-duty person missing off-duty reason must be flagged')
  assert.ok(keys2.has('employment.现在何处'), 'off-duty person missing off-duty location must be flagged')
  assert.ok(!keys2.has('teaching.当前学期任教'), 'off-duty logistics post must not be flagged for teaching')
  assert.ok(!keys2.has('credential.教师资格证'), 'logistics post must not be flagged for teacher credential')

  // Scope=all includes retired p3
  const allRes = await request(app, 'GET', '/api/schools/s1/completeness?scope=all', hrHeaders)
  assert.equal(allRes.body.summary.totalPeople, 3)

  // 2. Save school custom checklist config -> drives both school report and teacher self-service reminder
  const saveCfg = await request(app, 'PUT', '/api/schools/s1/completeness/config', hrHeaders,
    JSON.stringify({ fieldKeys: ['basic.普通话等级', 'basic.现住址', 'employment.是否在编'], excludeRetired: true }))
  assert.equal(saveCfg.status, 200)

  const afterCfg = await request(app, 'GET', '/api/schools/s1/completeness', hrHeaders)
  const cfgBody = afterCfg.body
  assert.deepEqual(cfgBody.activeFieldKeys, ['basic.普通话等级', 'basic.现住址', 'employment.是否在编'])
  const p1After = cfgBody.people.find((p: { personUid: string }) => p.personUid === p1)
  // p1 already has 现住址, misses 普通话等级 and 是否在编
  assert.equal(p1After.missingCount, 2)

  // Teacher self-service linkage
  const linkRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', hrHeaders)
  const slug = linkRes.body.slug as string
  const selfQuery = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' },
    JSON.stringify({ slug, name: '张党员', identity: id1.slice(-6) }))
  assert.equal(selfQuery.status, 200)
  const selfBody = selfQuery.body
  assert.equal(selfBody.missingItems.length, 2)
  const putonghuaItem = selfBody.missingItems.find((i: { key: string }) => i.key === 'basic.普通话等级')
  const estItem = selfBody.missingItems.find((i: { key: string }) => i.key === 'employment.是否在编')
  assert.equal(putonghuaItem.selfEditable, true)
  assert.equal(putonghuaItem.pendingApproval, false)
  assert.equal(estItem.selfEditable, false)

  // Teacher submits basic change request -> pendingApproval flips to true in both self-service & school completeness
  const submitReq = await request(app, 'POST', '/api/public/hr/requests', { 'Content-Type': 'application/json' },
    JSON.stringify({ slug, name: '张党员', identity: id1.slice(-6), kind: 'basic', values: { 普通话等级: '二级甲等' } }))
  assert.equal(submitReq.status, 201)

  const selfQuery2 = await request(app, 'POST', '/api/public/hr/query', { 'Content-Type': 'application/json' },
    JSON.stringify({ slug, name: '张党员', identity: id1.slice(-6) }))
  const putonghua2 = selfQuery2.body.missingItems.find((i: { key: string }) => i.key === 'basic.普通话等级')
  assert.equal(putonghua2.pendingApproval, true)

  const schoolCheck2 = await request(app, 'GET', '/api/schools/s1/completeness', hrHeaders)
  const p1Check2 = schoolCheck2.body.people.find((p: { personUid: string }) => p.personUid === p1)
  assert.equal(p1Check2.hasPendingSelfRequest, true)

  // Reset school config back to default
  const resetCfg = await request(app, 'PUT', '/api/schools/s1/completeness/config', hrHeaders, JSON.stringify({ reset: true }))
  assert.equal(resetCfg.status, 200)
  assert.equal(resetCfg.body.config, null)
})

test('single-field quick batch fill enforces validation, guards against suspected IDs, and keeps audit history', async t => {
  const { db, app, hrHeaders, p1, p2, p4 } = await setup(t)

  // Valid batch fill for 普通话等级 on p1 & p2
  const fillRes = await request(app, 'POST', '/api/schools/s1/completeness/batch-fill', hrHeaders, JSON.stringify({
    fieldKey: 'basic.普通话等级',
    basis: '2026年补录普通话证书',
    items: [
      { personUid: p1, value: '二级甲等' },
      { personUid: p2, value: '二级乙等' },
    ],
  }))
  assert.equal(fillRes.status, 200)
  assert.equal(fillRes.body.updatedCount, 2)

  // Verify audit versions exist
  const verCount = db.prepare("SELECT count(*) FROM hr_record_versions WHERE actor_name = '一校人事'").pluck().get() as number
  assert.equal(verCount, 2)

  // Suspected 18-digit ID in 现住址 must be rejected atomically
  const badId = await request(app, 'POST', '/api/schools/s1/completeness/batch-fill', hrHeaders, JSON.stringify({
    fieldKey: 'basic.现住址',
    items: [
      { personUid: p1, value: '合法新住址' },
      { personUid: p2, value: '错填身份证110101199001010015在这里' },
    ],
  }))
  assert.equal(badId.status, 400)
  // Atomic rollback check: p1 address unchanged
  const p1Addr = db.prepare("SELECT json_extract(values_json, '$.现住址') FROM hr_records WHERE person_uid = ? AND kind = 'basic'").pluck().get(p1)
  assert.equal(p1Addr, '虚构路1号')

  // Cross-school person p4 must be rejected
  const crossSchool = await request(app, 'POST', '/api/schools/s1/completeness/batch-fill', hrHeaders, JSON.stringify({
    fieldKey: 'basic.普通话等级',
    items: [{ personUid: p4, value: '一级乙等' }],
  }))
  assert.equal(crossSchool.status, 400)
})

test('bureau and district viewers see county/district completeness rollups, person details, scope isolation and 3-sheet Excel export', async t => {
  const { app, bureauHeaders, dist1Headers, hrHeaders } = await setup(t)

  // 1. Overview includes completeness per school & total
  const ovRes = await request(app, 'GET', '/api/platform/view/overview', bureauHeaders)
  assert.equal(ovRes.status, 200)
  const ov = ovRes.body
  assert.equal(ov.schools.length, 2)
  assert.equal(ov.total.completeness.checked, 3) // p1, p2 in s1 + p4 in s2 (p3 retired excluded)
  assert.equal(ov.total.completeness.incomplete, 3)

  // 2. Bureau viewer gets county-wide rollup + person details (no sensitive fields)
  const regRes = await request(app, 'GET', '/api/platform/view/completeness', bureauHeaders)
  assert.equal(regRes.status, 200)
  const reg = regRes.body
  const regRaw = JSON.stringify(reg)
  assert.equal(reg.summary.schoolCount, 2)
  assert.equal(reg.summary.totalPeople, 3)
  assert.equal(reg.bySchool.length, 2)
  assert.equal(reg.people.length, 3)
  assert.ok(!regRaw.includes(id1) && !regRaw.includes(id4) && !regRaw.includes('13800000001'))

  // 3. District 1 viewer cannot see school 2 even if explicitly passing schoolUid=s2 or districtUid=d2
  const distRes = await request(app, 'GET', '/api/platform/view/completeness?schoolUid=s2', dist1Headers)
  assert.equal(distRes.status, 200)
  const dist = distRes.body
  assert.equal(dist.summary.schoolCount, 0)
  assert.equal(dist.people.length, 0)

  const distOwn = await request(app, 'GET', '/api/platform/view/completeness', dist1Headers)
  assert.equal(distOwn.status, 200)
  const distOwnBody = distOwn.body
  assert.equal(distOwnBody.summary.schoolCount, 1)
  assert.equal(distOwnBody.bySchool[0].schoolName, '虚构第一小学')
  assert.equal(distOwnBody.people.length, 2)

  // 4. Region Excel export produces 3 valid worksheets without sensitive fields
  const expRes = await request(app, 'GET', '/api/platform/view/completeness/export', bureauHeaders)
  assert.equal(expRes.status, 200)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(expRes.body as unknown as Parameters<typeof wb.xlsx.load>[0])
  assert.deepEqual(wb.worksheets.map(w => w.name), ['按学校汇总', '按字段统计', '人员缺漏明细'])
  assert.equal(wb.getWorksheet('按学校汇总')!.rowCount, 3) // header + 2 schools
  assert.equal(wb.getWorksheet('人员缺漏明细')!.rowCount, 4) // header + 3 people

  // 5. School Excel export produces 2 valid worksheets
  const sExp = await request(app, 'GET', '/api/schools/s1/completeness/export', hrHeaders)
  assert.equal(sExp.status, 200)
  const wb2 = new ExcelJS.Workbook()
  await wb2.xlsx.load(sExp.body as unknown as Parameters<typeof wb2.xlsx.load>[0])
  assert.deepEqual(wb2.worksheets.map(w => w.name), ['按人缺漏清单', '按字段缺漏统计'])
})
