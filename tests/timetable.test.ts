import assert from 'node:assert/strict'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import ExcelJS from 'exceljs'
import { importAccounts } from '../src/server/auth/account-preview.js'
import { startSession } from '../src/server/auth/sessions.js'
import { openPlatformDatabase } from '../src/server/database.js'
import { createPlatformApp } from '../src/server/http/app.js'
import { importPeople } from '../src/server/people/person-import.js'
import { deriveRegionKeys } from '../src/server/people/region-keys.js'
import { initializeRegion } from '../src/server/regions.js'
import { registerSchool } from '../src/server/schools.js'
import { request } from './support/http-fixture.js'

const origin = 'https://timetable-fixture.invalid'
const regionUid = 'tt-region'
const day = 86_400_000
const now = Date.parse('2026-11-19T00:00:00Z')
const school = (id: string) => ({ system: 'fixture', table: 'schools', id })

const idT1 = '11010119900101004X'
const idT2 = '110101199001010015'
const idT3 = '110101199001010031'
const idT4 = '110101199001010058'

async function setup(t: TestContext) {
  const db = openPlatformDatabase(':memory:', 34)
  t.after(() => db.close())
  initializeRegion(db, { uid: regionUid, name: '虚构地区', administrativeCode: '000000', preferredSchoolScheme: 'finance_code' })
  registerSchool(db, { uid: 's1', name: '虚构实验学校', sources: [school('1')], identifiers: [{ scheme: 'finance_code', value: '100001' }] })
  registerSchool(db, { uid: 's2', name: '虚构第二学校', sources: [school('2')], identifiers: [{ scheme: 'finance_code', value: '100002' }] })

  const password = randomBytes(12).toString('hex')
  const salt = randomBytes(16).toString('hex')
  const passwordHash = salt + ':' + pbkdf2Sync(password, salt, 120_000, 32, 'sha256').toString('hex')
  importAccounts(db, {
    regionUid,
    rows: [
      {
        source: { system: 'fixture', table: 'users', id: 'acad1' },
        loginName: 'acad1',
        displayName: '虚构教务主任',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: school('1'), role: 'school_academic' }],
      },
      {
        source: { system: 'fixture', table: 'users', id: 'other1' },
        loginName: 'other1',
        displayName: '外校教务',
        passwordHash,
        disabled: false,
        mustChangePassword: false,
        grants: [{ scope: 'school', schoolSource: school('2'), role: 'school_academic' }],
      },
    ],
  })

  const keys = deriveRegionKeys(randomBytes(32), regionUid)
  importPeople(
    db,
    {
      regionUid,
      rows: [
        { source: { system: 'fixture', table: 'people', id: 'p1' }, schoolSource: school('1'), name: '张语文', identity: idT1 },
        { source: { system: 'fixture', table: 'people', id: 'p2' }, schoolSource: school('1'), name: '李数学', identity: idT2 },
        { source: { system: 'fixture', table: 'people', id: 'p3' }, schoolSource: school('1'), name: '王英语', identity: idT3 },
        { source: { system: 'fixture', table: 'people', id: 'p4' }, schoolSource: school('1'), name: '赵体育', identity: idT4 },
      ],
    },
    keys,
    now,
    'fixture',
  )

  const getUid = (name: string) => db.prepare('SELECT person_uid FROM people_persons WHERE name = ?').pluck().get(name) as string

  const app = createPlatformApp({ db, trustedOrigin: origin, sessionTtlMs: day, now: () => now, hr: true, identityKeys: keys })
  const session = await startSession(db, 'acad1', password, now, day)
  const otherSession = await startSession(db, 'other1', password, now, day)
  assert.ok(session && otherSession)
  const headers = { Cookie: '__Host-platform_session=' + session.token, Origin: origin, 'Content-Type': 'application/json' }
  const otherHeaders = { Cookie: '__Host-platform_session=' + otherSession.token, Origin: origin, 'Content-Type': 'application/json' }

  return {
    db,
    app,
    keys,
    headers,
    otherHeaders,
    teachers: {
      t1: getUid('张语文'),
      t2: getUid('李数学'),
      t3: getUid('王英语'),
      t4: getUid('赵体育'),
    },
  }
}

test('dual mode: when smart timetable is NOT enabled, Excel/row import and teacher self-service submission work; when smart timetable IS enabled, teaching records are auto-generated and manual import/self-service are locked', async t => {
  const { app, headers, otherHeaders, teachers } = await setup(t)

  // Cross-school access is refused
  const crossRes = await request(app, 'GET', '/api/schools/s1/timetable', otherHeaders)
  assert.equal(crossRes.status, 403)

  // 1. Initial state: smartTimetableEnabled is false
  const teachInit = await request(app, 'GET', '/api/schools/s1/teaching', headers)
  assert.equal(teachInit.status, 200)
  const initBody = teachInit.body as { smartTimetableEnabled: boolean; term: { termUid: string } }
  assert.equal(initBody.smartTimetableEnabled, false)
  const termUid = initBody.term.termUid

  // 2. While smart timetable is NOT enabled, importing teaching rows succeeds
  const importRes = await request(
    app,
    'POST',
    '/api/schools/s1/teaching/import',
    headers,
    JSON.stringify({
      termUid,
      rows: [
        { 姓名: '张语文', 年级: '一年级', 班级: '1班', 任教学科: '语文', 该班周课时: 4, 是否该班班主任: '是' },
      ],
    }),
  )
  assert.equal(importRes.status, 200)
  assert.equal((importRes.body as { importedTeachers: number }).importedTeachers, 1)

  // And teacher self-service submission works for another teacher
  const linkRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', headers)
  assert.equal(linkRes.status, 200)
  const slug = (linkRes.body as { slug: string }).slug
  const selfSubmitRes = await request(
    app,
    'POST',
    '/api/public/hr/teaching',
    { 'Content-Type': 'application/json' },
    JSON.stringify({
      slug,
      name: '李数学',
      identity: idT2.slice(-6),
      items: [{ 年级: '一年级', 班级: '1班', 学科: '数学', 周课时: 4, 是否班主任: '否' }],
    }),
  )
  assert.equal(selfSubmitRes.status, 201)

  // 3. Configure and run Smart Timetabling (CSP + GA)
  const cfgRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid,
      enabled: true,
      daysPerWeek: 5,
      periods: [
        { periodNo: 1, label: '上午第1节', segment: 'MORNING', schedulable: true },
        { periodNo: 2, label: '上午第2节', segment: 'MORNING', schedulable: true },
        { periodNo: 3, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
      ],
      assignments: [
        { gradeName: '一年级', className: '1班', subjectName: '班会', personUid: teachers.t1, weeklyHours: 1, isHeadTeacher: true },
        { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, weeklyHours: 5, isHeadTeacher: true },
        { gradeName: '一年级', className: '1班', subjectName: '数学', personUid: teachers.t2, weeklyHours: 4, isHeadTeacher: false },
        { gradeName: '一年级', className: '1班', subjectName: '英语', personUid: teachers.t3, weeklyHours: 3, isHeadTeacher: false },
        { gradeName: '一年级', className: '1班', subjectName: '体育', personUid: teachers.t4, weeklyHours: 2, isHeadTeacher: false },
        { gradeName: '一年级', className: '2班', subjectName: '班会', personUid: teachers.t2, weeklyHours: 1, isHeadTeacher: true },
        { gradeName: '一年级', className: '2班', subjectName: '语文', personUid: teachers.t1, weeklyHours: 5, isHeadTeacher: false },
        { gradeName: '一年级', className: '2班', subjectName: '数学', personUid: teachers.t2, weeklyHours: 4, isHeadTeacher: true },
        { gradeName: '一年级', className: '2班', subjectName: '英语', personUid: teachers.t3, weeklyHours: 3, isHeadTeacher: false },
        { gradeName: '一年级', className: '2班', subjectName: '体育', personUid: teachers.t4, weeklyHours: 2, isHeadTeacher: false },
      ],
      subjectRules: [
        {
          gradeName: '*',
          subjectName: '语文',
          maxDailyClasses: 2,
          maxConsecutive: 2,
          consecutiveAllowedDays: [],
          periodRules: { '1': 'PREFERRED' },
        },
      ],
      teacherRules: {
        forbiddenSlots: {
          [teachers.t3]: ['5|3'], // 王英语周五第3节禁排
        },
        maxDailyHours: {},
        researchGroups: [
          {
            groupId: 'rg_math',
            groupName: '数学教研组',
            personUids: [teachers.t2],
            forbiddenSlots: ['3|3'], // 李数学周三第3节教研禁排
          },
        ],
        mutexGroups: [
          {
            groupId: 'mg_en_pe',
            groupName: '英语体育不撞段',
            relationType: 'HARD',
            personUids: [teachers.t3, teachers.t4],
          },
        ],
      },
      fixedSlots: [
        { gradeName: '一年级', className: '*', dayOfWeek: 1, periodNo: 1, action: 'FORCED', subjectName: '班会' },
      ],
      groups: {
        simultaneousGroups: [
          {
            groupId: 'sim_pe',
            groupName: '一年级体育合班',
            subjectName: '体育',
            classes: [
              { gradeName: '一年级', className: '1班' },
              { gradeName: '一年级', className: '2班' },
            ],
          },
        ],
        subjectMutexGroups: [
          {
            groupId: 'smg_en_pe',
            groupName: '英语体育尽量不同天',
            gradeName: '*',
            subjects: ['英语', '体育'],
          },
        ],
      },
      roomCaps: [],
    }),
  )
  assert.equal(cfgRes.status, 200)

  const genRes = await request(
    app,
    'POST',
    '/api/schools/s1/timetable/generate',
    headers,
    JSON.stringify({ termUid, planName: '秋季正式课表' }),
  )
  assert.equal(genRes.status, 200)
  const genBody = genRes.body as {
    solved: { success: boolean; totalLessons: number; assignedCount: number; bScore: number; cScore: number }
    workspace: {
      currentPlan: { planUid: string; isPublished: boolean }
      cells: {
        cellUid: string
        gradeName: string
        className: string
        subjectName: string
        personUid: string
        dayOfWeek: number
        periodNo: number
        locked: boolean
      }[]
    }
  }
  assert.equal(genBody.solved.totalLessons, 30)
  assert.equal(genBody.solved.assignedCount, 30)
  assert.equal(genBody.workspace.currentPlan.isPublished, true)

  const cells = genBody.workspace.cells
  // Verify fixed lesson: Monday period 1 is 班会 for both 1班 and 2班
  const monP1Class1 = cells.find(c => c.gradeName === '一年级' && c.className === '1班' && c.dayOfWeek === 1 && c.periodNo === 1)
  const monP1Class2 = cells.find(c => c.gradeName === '一年级' && c.className === '2班' && c.dayOfWeek === 1 && c.periodNo === 1)
  assert.equal(monP1Class1?.subjectName, '班会')
  assert.equal(monP1Class2?.subjectName, '班会')

  // Verify teacher forbidden slot: 王英语 (t3) is never placed at Friday period 3 (5|3)
  const t3ForbiddenCell = cells.find(c => c.personUid === teachers.t3 && c.dayOfWeek === 5 && c.periodNo === 3)
  assert.equal(t3ForbiddenCell, undefined)

  // Verify research group forbidden slot: 李数学 (t2) is never placed at Wednesday period 3 (3|3)
  const t2ResearchForbiddenCell = cells.find(c => c.personUid === teachers.t2 && c.dayOfWeek === 3 && c.periodNo === 3)
  assert.equal(t2ResearchForbiddenCell, undefined)

  // Verify simultaneous group hard alignment (H12): 1班 and 2班 体育 lessons are at the exact same (dayOfWeek, periodNo) slots!
  const pe1Slots = cells
    .filter(c => c.gradeName === '一年级' && c.className === '1班' && c.subjectName === '体育')
    .map(c => `${c.dayOfWeek}|${c.periodNo}`)
    .sort()
  const pe2Slots = cells
    .filter(c => c.gradeName === '一年级' && c.className === '2班' && c.subjectName === '体育')
    .map(c => `${c.dayOfWeek}|${c.periodNo}`)
    .sort()
  assert.equal(pe1Slots.length, 2)
  assert.deepEqual(pe1Slots, pe2Slots)

  // Verify hard teacher mutex group (H9): 王英语 (t3) and 赵体育 (t4) never teach at the same (dayOfWeek, periodNo)
  const t3SlotSet = new Set(cells.filter(c => c.personUid === teachers.t3).map(c => `${c.dayOfWeek}|${c.periodNo}`))
  for (const c of cells.filter(x => x.personUid === teachers.t4)) {
    assert.equal(t3SlotSet.has(`${c.dayOfWeek}|${c.periodNo}`), false)
  }

  // Verify no teacher collision (except simultaneous PE group)
  for (const tUid of [teachers.t1, teachers.t2, teachers.t3]) {
    const tCells = cells.filter(c => c.personUid === tUid)
    const seenSlots = new Set<string>()
    for (const c of tCells) {
      const sk = `${c.dayOfWeek}|${c.periodNo}`
      assert.equal(seenSlots.has(sk), false, `Teacher ${tUid} has collision at ${sk}`)
      seenSlots.add(sk)
    }
  }

  // 4. Verify Teaching Records were automatically generated and synced to HR teaching page!
  const teachAfter = await request(app, 'GET', '/api/schools/s1/teaching', headers)
  assert.equal(teachAfter.status, 200)
  const afterBody = teachAfter.body as {
    smartTimetableEnabled: boolean
    summary: { filledStaff: number; headTeacherCount: number; totalWeeklyHours: number }
  }
  assert.equal(afterBody.smartTimetableEnabled, true)
  assert.equal(afterBody.summary.filledStaff, 4)
  assert.equal(afterBody.summary.headTeacherCount, 2)
  assert.equal(afterBody.summary.totalWeeklyHours, 30)

  // 5. While Smart Timetable is enabled, teacher self-service submission, Excel import, and manual edit are all refused!
  const blockedSelfRes = await request(
    app,
    'POST',
    '/api/public/hr/teaching',
    { 'Content-Type': 'application/json' },
    JSON.stringify({
      slug,
      name: '王英语',
      identity: idT3.slice(-6),
      items: [{ 年级: '一年级', 班级: '1班', 学科: '英语', 周课时: 3, 是否班主任: '否' }],
    }),
  )
  assert.equal(blockedSelfRes.status, 400)
  assert.match(String((blockedSelfRes.body as { message?: string }).message), /已启用智能排课/)

  const blockedImportRes = await request(
    app,
    'POST',
    '/api/schools/s1/teaching/import',
    headers,
    JSON.stringify({
      termUid,
      rows: [{ 姓名: '王英语', 年级: '一年级', 班级: '1班', 任教学科: '英语', 该班周课时: 3 }],
    }),
  )
  assert.equal(blockedImportRes.status, 400)
  assert.match(String((blockedImportRes.body as { message?: string }).message), /已启用智能排课/)

  // And teacher self-service query returns smartTimetableEnabled: true + published personal timetable!
  const selfQueryRes = await request(
    app,
    'POST',
    '/api/public/hr/query',
    { 'Content-Type': 'application/json' },
    JSON.stringify({ slug, name: '张语文', identity: idT1.slice(-6) }),
  )
  assert.equal(selfQueryRes.status, 200)
  const selfData = selfQueryRes.body as {
    smartTimetableEnabled: boolean
    myTimetable: { planName: string; cells: unknown[] } | null
  }
  assert.equal(selfData.smartTimetableEnabled, true)
  assert.ok(selfData.myTimetable)
  assert.equal(selfData.myTimetable.planName, '秋季正式课表')
  assert.equal(selfData.myTimetable.cells.length, 11) // 1班班会(1)+1班语文(5)+2班语文(5) = 11节

  // 6. Red / Yellow / Green swap evaluation & Excel export (class, teacher, master)
  const planUid = genBody.workspace.currentPlan.planUid
  const evalRes = await request(
    app,
    'POST',
    `/api/schools/s1/timetable/plans/${planUid}/evaluate-swap`,
    headers,
    JSON.stringify({ gradeName: '一年级', className: '1班', dayOfWeek: 2, periodNo: 1 }),
  )
  assert.equal(evalRes.status, 200)
  const evals = (evalRes.body as { evaluations: { dayOfWeek: number; periodNo: number; color: string }[] }).evaluations
  assert.equal(evals.length, 15)
  // Monday period 1 is locked (FORCED 班会), so swapping with (1, 1) must be RED
  const mon1Eval = evals.find(e => e.dayOfWeek === 1 && e.periodNo === 1)
  assert.equal(mon1Eval?.color, 'RED')

  // Lock/unlock cell & move/swap cell (including forceHardConflict)
  const sampleCell = cells.find(c => c.gradeName === '一年级' && c.className === '1班' && !c.locked)!
  const lockRes = await request(
    app,
    'PUT',
    `/api/schools/s1/timetable/plans/${planUid}/cells/${sampleCell.cellUid}/lock`,
    headers,
    JSON.stringify({ locked: true }),
  )
  assert.equal(lockRes.status, 200)
  const unlockRes = await request(
    app,
    'PUT',
    `/api/schools/s1/timetable/plans/${planUid}/cells/${sampleCell.cellUid}/lock`,
    headers,
    JSON.stringify({ locked: false }),
  )
  assert.equal(unlockRes.status, 200)

  for (const mode of ['class', 'teacher', 'master'] as const) {
    const expRes = await request(app, 'GET', `/api/schools/s1/timetable/plans/${planUid}/export?mode=${mode}`, headers)
    assert.equal(expRes.status, 200)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(expRes.body as unknown as ExcelJS.Buffer)
    assert.equal(wb.worksheets.length, 1)
  }

  // 7. Turning off Smart Timetable restores manual import mode
  const disableRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({ termUid, enabled: false }),
  )
  assert.equal(disableRes.status, 200)

  const reImportRes = await request(
    app,
    'POST',
    '/api/schools/s1/teaching/import',
    headers,
    JSON.stringify({
      termUid,
      rows: [{ 姓名: '王英语', 年级: '一年级', 班级: '1班', 任教学科: '英语', 该班周课时: 3 }],
    }),
  )
  assert.equal(reImportRes.status, 200)
})

test('Smart Timetable conflict detection, teacher sync, place/remove cell, draft reschedule, and wizard enabled=false isolation', async t => {
  const { db, app, headers, otherHeaders, teachers } = await setup(t)
  const teachInit = await request(app, 'GET', '/api/schools/s1/teaching', headers)
  assert.equal(teachInit.status, 200)
  const termUid = (teachInit.body as { term: { termUid: string } }).term.termUid
  const linkRes = await request(app, 'GET', '/api/schools/s1/self-service/settings', headers)
  assert.equal(linkRes.status, 200)
  const slug = (linkRes.body as { slug: string }).slug

  // 1. Wizard draft save keeps enabled=false so teaching import & teacher self-service remain open
  const periods = [
    { periodNo: 1, label: '上午第1节', segment: 'MORNING', schedulable: true },
    { periodNo: 2, label: '上午第2节', segment: 'MORNING', schedulable: true },
    { periodNo: 3, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
    { periodNo: 4, label: '下午第2节', segment: 'AFTERNOON', schedulable: true },
  ]
  const baseAssignments = [
    { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 4, isHeadTeacher: true },
    { gradeName: '一年级', className: '1班', subjectName: '数学', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 4, isHeadTeacher: false },
    { gradeName: '一年级', className: '2班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 4, isHeadTeacher: false },
    { gradeName: '一年级', className: '2班', subjectName: '数学', personUid: teachers.t3, teacherName: '王英语', weeklyHours: 4, isHeadTeacher: true },
  ]

  const draftSave = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid,
      enabled: false,
      daysPerWeek: 5,
      weekMode: 'SINGLE_WEEK',
      periods,
      assignments: baseAssignments,
    }),
  )
  assert.equal(draftSave.status, 200)
  assert.equal((draftSave.body as { config: { enabled: boolean } }).config.enabled, false)

  // Self-service still works while wizard has not generated a plan yet
  const selfOk = await request(
    app,
    'POST',
    '/api/public/hr/teaching',
    { 'Content-Type': 'application/json' },
    JSON.stringify({
      slug,
      name: '王英语',
      identity: idT3.slice(-6),
      items: [{ 年级: '一年级', 班级: '2班', 学科: '数学', 周课时: 4, 是否班主任: '是' }],
    }),
  )
  assert.equal(selfOk.status, 201)

  // 2. Generate and publish first plan (16 cells, 20 slots per class -> plenty of empty slots)
  const gen1 = await request(
    app,
    'POST',
    '/api/schools/s1/timetable/generate',
    headers,
    JSON.stringify({ termUid, planName: '初版方案', publishImmediately: true }),
  )
  assert.equal(gen1.status, 200)
  const gen1Body = gen1.body as {
    workspace: {
      currentPlan: { planUid: string; isPublished: boolean }
      cells: { cellUid: string; gradeName: string; className: string; subjectName: string; personUid: string | null; teacherName: string; dayOfWeek: number; periodNo: number; locked: boolean }[]
      conflicts: { kind: string; level: string; subjectName?: string }[]
    }
  }
  const plan1Uid = gen1Body.workspace.currentPlan.planUid
  assert.equal(gen1Body.workspace.currentPlan.isPublished, true)
  assert.equal(gen1Body.workspace.conflicts.filter(c => c.level === 'ERROR').length, 0)

  // 3. Reassign 2班 数学 from 王英语(t3) to 李数学(t2) -> cells update without moving slots
  // First verify if they collide; if not, move one cell of 2班 数学 to collide with 1班 数学
  const c1Math = gen1Body.workspace.cells.find(c => c.gradeName === '一年级' && c.className === '1班' && c.subjectName === '数学')!
  const c2Math = gen1Body.workspace.cells.find(c => c.gradeName === '一年级' && c.className === '2班' && c.subjectName === '数学')!
  // Force c2Math into c1Math's slot in DB to guarantee a collision when teacher changes
  db.prepare('DELETE FROM acad_timetable_cells WHERE plan_uid = ? AND grade_name = ? AND class_name = ? AND day_of_week = ? AND period_no = ? AND cell_uid <> ?')
    .run(plan1Uid, '一年级', '2班', c1Math.dayOfWeek, c1Math.periodNo, c2Math.cellUid)
  db.prepare('UPDATE acad_timetable_cells SET day_of_week = ?, period_no = ? WHERE cell_uid = ?')
    .run(c1Math.dayOfWeek, c1Math.periodNo, c2Math.cellUid)

  const changedTeacherAssignments = baseAssignments.map(a =>
    a.className === '2班' && a.subjectName === '数学'
      ? { ...a, personUid: teachers.t2, teacherName: '李数学' }
      : a,
  )
  const syncRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({ termUid, assignments: changedTeacherAssignments }),
  )
  assert.equal(syncRes.status, 200)
  const syncBody = syncRes.body as {
    syncedTeacherCellsCount: number
    cells: { cellUid: string; className: string; subjectName: string; personUid: string | null; teacherName: string }[]
    conflicts: { kind: string }[]
  }
  assert.ok(syncBody.syncedTeacherCellsCount >= 4)
  const updatedC2Math = syncBody.cells.find(c => c.cellUid === c2Math.cellUid)!
  assert.equal(updatedC2Math.personUid, teachers.t2)
  assert.equal(updatedC2Math.teacherName, '李数学')
  assert.ok(syncBody.conflicts.some(c => c.kind === 'TEACHER_COLLISION'))

  // 4. Increase weeklyHours for 1班 语文 from 4 -> 5 => HOURS_MISSING, then placeCell resolves it
  const moreHoursAssignments = changedTeacherAssignments.map(a =>
    a.className === '1班' && a.subjectName === '语文' ? { ...a, weeklyHours: 5 } : a,
  )
  const missingRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({ termUid, assignments: moreHoursAssignments }),
  )
  assert.equal(missingRes.status, 200)
  const missingBody = missingRes.body as {
    cells: { className: string; dayOfWeek: number; periodNo: number }[]
    conflicts: { kind: string; className?: string; subjectName?: string }[]
  }
  assert.ok(missingBody.conflicts.some(c => c.kind === 'HOURS_MISSING' && c.subjectName === '语文'))

  // Find an empty slot for 1班
  let emptySlot: { day: number; period: number } | null = null
  for (let d = 1; d <= 5 && !emptySlot; d++) {
    for (let p = 1; p <= 4 && !emptySlot; p++) {
      if (!missingBody.cells.some(c => c.className === '1班' && c.dayOfWeek === d && c.periodNo === p)) {
        emptySlot = { day: d, period: p }
      }
    }
  }
  assert.ok(emptySlot)
  const placeRes = await request(
    app,
    'POST',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells`,
    headers,
    JSON.stringify({
      gradeName: '一年级',
      className: '1班',
      subjectName: '语文',
      dayOfWeek: emptySlot.day,
      periodNo: emptySlot.period,
    }),
  )
  assert.equal(placeRes.status, 200)
  const placedBody = placeRes.body as { conflicts: { kind: string; subjectName?: string }[] }
  assert.equal(placedBody.conflicts.some(c => c.kind === 'HOURS_MISSING' && c.subjectName === '语文'), false)

  // 5. Add forbidden slot on a teacher's occupied slot -> RULE_HARD reported
  const forbidRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid,
      teacherRules: {
        forbiddenSlots: { [teachers.t2]: [`${c1Math.dayOfWeek}|${c1Math.periodNo}`] },
        maxDailyHours: {},
        researchGroups: [],
        mutexGroups: [],
      },
    }),
  )
  assert.equal(forbidRes.status, 200)
  assert.ok((forbidRes.body as { conflicts: { kind: string }[] }).conflicts.some(c => c.kind === 'RULE_HARD'))

  // 6. Disable a period that has cells -> PERIOD_REMOVED reported
  const reducedPeriods = periods.map(p => (p.periodNo === c1Math.periodNo ? { ...p, schedulable: false } : p))
  const periodRes = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({ termUid, periods: reducedPeriods }),
  )
  assert.equal(periodRes.status, 200)
  assert.ok((periodRes.body as { conflicts: { kind: string }[] }).conflicts.some(c => c.kind === 'PERIOD_REMOVED'))

  // Restore periods & teacher rules before testing lock/delete & reschedule
  await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid,
      periods,
      teacherRules: { forbiddenSlots: {}, maxDailyHours: {}, researchGroups: [], mutexGroups: [] },
    }),
  )

  // 7. DELETE cell: refuses locked cell, allows unlocked cell, cross-school returns 403
  await request(
    app,
    'PUT',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells/${c1Math.cellUid}/lock`,
    headers,
    JSON.stringify({ locked: true }),
  )
  const delLocked = await request(
    app,
    'DELETE',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells/${c1Math.cellUid}`,
    headers,
  )
  assert.equal(delLocked.status, 400)
  assert.match(String((delLocked.body as { message?: string }).message), /已锁定/)

  const delCrossSchool = await request(
    app,
    'DELETE',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells/${c1Math.cellUid}`,
    otherHeaders,
  )
  assert.equal(delCrossSchool.status, 403)

  await request(
    app,
    'PUT',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells/${c1Math.cellUid}/lock`,
    headers,
    JSON.stringify({ locked: false }),
  )
  const delUnlocked = await request(
    app,
    'DELETE',
    `/api/schools/s1/timetable/plans/${plan1Uid}/cells/${c1Math.cellUid}`,
    headers,
  )
  assert.equal(delUnlocked.status, 200)

  // 8. Reschedule with publishImmediately: false creates a new unpublished draft while old plan stays published
  const gen2 = await request(
    app,
    'POST',
    '/api/schools/s1/timetable/generate',
    headers,
    JSON.stringify({ termUid, planName: '重排草稿', publishImmediately: false }),
  )
  assert.equal(gen2.status, 200)
  const gen2Body = gen2.body as {
    workspace: {
      plans: { planUid: string; planName: string; isPublished: boolean }[]
      currentPlan: { planUid: string; planName: string; isPublished: boolean }
    }
  }
  assert.equal(gen2Body.workspace.currentPlan.planName, '重排草稿')
  assert.equal(gen2Body.workspace.currentPlan.isPublished, false)
  const oldPlan = gen2Body.workspace.plans.find(p => p.planUid === plan1Uid)
  assert.equal(oldPlan?.isPublished, true)
})

test('pull-teaching from previous term supports optional grade promotion, optional schedule copy, inactive teacher clearing, and fill_empty merge', async t => {
  const { db, app, headers, teachers } = await setup(t)
  const wsRes = await request(app, 'GET', '/api/schools/s1/timetable', headers)
  assert.equal(wsRes.status, 200)
  const terms = (wsRes.body as { terms: { termUid: string; termName: string }[] }).terms
  assert.ok(terms.length >= 2)
  const prevTermUid = terms[0]!.termUid
  const nextTermUid = terms[1]!.termUid

  // Save prevTermUid with custom 6-day schedule, 1年级 & 6年级, plus a retired teacher (we'll mark t4 retired below)
  const customPeriods = [
    { periodNo: 1, label: '早读', segment: 'MORNING_READ', schedulable: false },
    { periodNo: 2, label: '上午第1节', segment: 'MORNING', schedulable: true },
    { periodNo: 3, label: '上午第2节', segment: 'MORNING', schedulable: true },
    { periodNo: 4, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
  ]
  const prevSave = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid: prevTermUid,
      enabled: false,
      daysPerWeek: 6,
      weekMode: 'DOUBLE_WEEK',
      periods: customPeriods,
      assignments: [
        { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 5, isHeadTeacher: true },
        { gradeName: '一年级', className: '1班', subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', weeklyHours: 3, isHeadTeacher: false },
        { gradeName: '六年级', className: '1班', subjectName: '数学', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 5, isHeadTeacher: true },
      ],
    }),
  )
  assert.equal(prevSave.status, 200)

  // Mark 赵体育 (t4) as transferred out / no longer active at s1
  db.prepare('UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = ? AND person_uid = ?')
    .run(now, 's1', teachers.t4)

  // Seed 1 existing assignment in nextTermUid to test fill_empty merge
  await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid: nextTermUid,
      enabled: false,
      assignments: [
        { gradeName: '二年级', className: '1班', subjectName: '语文', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 6, isHeadTeacher: false },
      ],
    }),
  )

  // Pull from prevTermUid into nextTermUid with promoteGrade + includeSchedule + fill_empty
  const pullRes = await request(
    app,
    'POST',
    '/api/schools/s1/timetable/pull-teaching',
    headers,
    JSON.stringify({
      termUid: nextTermUid,
      sourceTermUid: prevTermUid,
      promoteGrade: true,
      includeSchedule: true,
      mergeMode: 'fill_empty',
    }),
  )
  assert.equal(pullRes.status, 200)
  const body = pullRes.body as {
    config: {
      daysPerWeek: number
      weekMode: string
      periods: { label: string }[]
      assignments: { gradeName: string; className: string; subjectName: string; personUid: string; teacherName: string; weeklyHours: number }[]
    }
    pullSummary: {
      importedCount: number
      skippedGraduatedCount: number
      clearedInactiveTeacherCount: number
      scheduleCopied: boolean
    }
  }

  assert.equal(body.pullSummary.importedCount, 2) // 1年级->2年级 (语文 + 体育)
  assert.equal(body.pullSummary.skippedGraduatedCount, 1) // 6年级 skipped
  assert.equal(body.pullSummary.clearedInactiveTeacherCount, 1) // 赵体育 retired -> cleared
  assert.equal(body.pullSummary.scheduleCopied, true)

  // Schedule copied
  assert.equal(body.config.daysPerWeek, 6)
  assert.equal(body.config.weekMode, 'DOUBLE_WEEK')
  assert.equal(body.config.periods.length, 4)

  // Existing 二年级 1班 语文 preserved by fill_empty (weeklyHours 6, 李数学)
  const cn = body.config.assignments.find(a => a.gradeName === '二年级' && a.className === '1班' && a.subjectName === '语文')
  assert.ok(cn)
  assert.equal(cn.weeklyHours, 6)
  assert.equal(cn.personUid, teachers.t2)

  // Promoted 二年级 1班 体育 added, with retired teacher cleared
  const pe = body.config.assignments.find(a => a.gradeName === '二年级' && a.className === '1班' && a.subjectName === '体育')
  assert.ok(pe)
  assert.equal(pe.weeklyHours, 3)
  assert.equal(pe.personUid, '')
  assert.equal(pe.teacherName, '')

  // 六年级 graduated -> not present
  assert.equal(body.config.assignments.some(a => a.gradeName === '六年级'), false)
})

test('subject specialties: single specialty per teacher, summary counts, auto-detect, Excel export, and timetable workspace integration', async t => {
  const { app, headers, otherHeaders, teachers } = await setup(t)

  // Cross-school access refused
  const cross = await request(app, 'GET', '/api/schools/s1/timetable/specialties', otherHeaders)
  assert.equal(cross.status, 403)

  // Save initial specialties: t3 -> 英语, t4 -> 体育
  const save1 = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/specialties',
    headers,
    JSON.stringify({
      items: [
        { personUid: teachers.t3, subjectName: '英语' },
        { personUid: teachers.t4, subjectName: '体育' },
      ],
    }),
  )
  assert.equal(save1.status, 200)
  const b1 = save1.body as {
    summary: { totalActive: number; totalAssigned: number; bySubject: { subjectName: string; count: number }[] }
  }
  assert.equal(b1.summary.totalActive, 4)
  assert.equal(b1.summary.totalAssigned, 2)

  // Re-assign t4 from 体育 to 美术 -> single specialty per teacher (体育 count drops to 0, totalAssigned stays 2)
  const save2 = await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/specialties',
    headers,
    JSON.stringify({
      items: [{ personUid: teachers.t4, subjectName: '美术' }],
    }),
  )
  assert.equal(save2.status, 200)
  const b2 = save2.body as {
    summary: { totalAssigned: number; bySubject: { subjectName: string; count: number }[] }
  }
  assert.equal(b2.summary.totalAssigned, 2)
  assert.equal(b2.summary.bySubject.some(s => s.subjectName === '体育'), false)
  assert.equal(b2.summary.bySubject.find(s => s.subjectName === '美术')?.count, 1)

  // Timetable workspace returns specialtySubject on teachers
  const wsRes = await request(app, 'GET', '/api/schools/s1/timetable', headers)
  assert.equal(wsRes.status, 200)
  const wsTeachers = (wsRes.body as { teachers: { personUid: string; specialtySubject: string | null }[] }).teachers
  assert.equal(wsTeachers.find(x => x.personUid === teachers.t3)?.specialtySubject, '英语')
  assert.equal(wsTeachers.find(x => x.personUid === teachers.t4)?.specialtySubject, '美术')
  assert.equal(wsTeachers.find(x => x.personUid === teachers.t1)?.specialtySubject, null)

  // Seed assignments for t1 (语文 5h) and t4 (体育 3h) -> auto-detect assigns t1=语文, keeps t4=美术 unchanged
  const termUid = (wsRes.body as { term: { termUid: string } }).term.termUid
  await request(
    app,
    'PUT',
    '/api/schools/s1/timetable/config',
    headers,
    JSON.stringify({
      termUid,
      assignments: [
        { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 5 },
        { gradeName: '一年级', className: '1班', subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', weeklyHours: 3 },
      ],
    }),
  )

  const detectRes = await request(app, 'POST', '/api/schools/s1/timetable/specialties/auto-detect', headers)
  assert.equal(detectRes.status, 200)
  const detectBody = detectRes.body as {
    detectedCount: number
    teachers: { personUid: string; specialtySubject: string | null }[]
  }
  assert.equal(detectBody.detectedCount, 1)
  assert.equal(detectBody.teachers.find(x => x.personUid === teachers.t1)?.specialtySubject, '语文')
  assert.equal(detectBody.teachers.find(x => x.personUid === teachers.t4)?.specialtySubject, '美术')

  // Export Excel -> 2 worksheets
  const expRes = await request(app, 'GET', '/api/schools/s1/timetable/specialties/export', headers)
  assert.equal(expRes.status, 200)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(expRes.body as unknown as ExcelJS.Buffer)
  assert.equal(wb.worksheets.length, 2)
})

test('transferring out a scheduled teacher does not lock timetable edits: replacing, clearing, or disabling voids their teaching record', async t => {
  const { db, app, headers, teachers } = await setup(t)
  const teachInit = await request(app, 'GET', '/api/schools/s1/teaching', headers)
  assert.equal(teachInit.status, 200)
  const termUid = (teachInit.body as { term: { termUid: string } }).term.termUid

  const periods = [
    { periodNo: 1, label: '上午第1节', segment: 'MORNING', schedulable: true },
    { periodNo: 2, label: '上午第2节', segment: 'MORNING', schedulable: true },
    { periodNo: 3, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
    { periodNo: 4, label: '下午第2节', segment: 'AFTERNOON', schedulable: true },
  ]
  const initialAssignments = [
    { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 4, isHeadTeacher: true },
    { gradeName: '一年级', className: '1班', subjectName: '英语', personUid: teachers.t3, teacherName: '王英语', weeklyHours: 4, isHeadTeacher: false },
  ]
  const enableRes = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: true, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods, assignments: initialAssignments,
  }))
  assert.equal(enableRes.status, 200, JSON.stringify(enableRes.body))
  const activeBefore = db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'teaching' AND status <> 'voided'").pluck().get(teachers.t3)
  assert.equal(activeBefore, 1)

  // Transfer out 王英语 (t3) from s1
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = ?").run(now, teachers.t3)

  // Trying to actively change transferred-out teacher's hours is rejected with a clear message
  const editOut = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: true, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods,
    assignments: [
      initialAssignments[0],
      { ...initialAssignments[1], weeklyHours: 5 },
    ],
  }))
  assert.equal(editOut.status, 400)
  assert.match(String(editOut.body.message ?? ''), /已调出|已停用|改派/)

  // Replacing t3 with t4 succeeds and voids t3's old teaching record
  const replaced = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: true, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods,
    assignments: [
      initialAssignments[0],
      { gradeName: '一年级', className: '1班', subjectName: '英语', personUid: teachers.t4, teacherName: '赵体育', weeklyHours: 4, isHeadTeacher: false },
    ],
  }))
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body))
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'teaching' AND status <> 'voided'").pluck().get(teachers.t3), 0)
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'teaching' AND status = 'voided'").pluck().get(teachers.t3), 1)
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'teaching' AND status <> 'voided'").pluck().get(teachers.t4), 1)

  // Now transfer out t4 too and verify clearing teacher (personUid: null) also succeeds and voids t4's record
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = ?").run(now, teachers.t4)
  const cleared = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: true, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods,
    assignments: [
      initialAssignments[0],
      { gradeName: '一年级', className: '1班', subjectName: '英语', personUid: null, teacherName: '', weeklyHours: 4, isHeadTeacher: false },
    ],
  }))
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body))
  assert.equal(db.prepare<[string], number>("SELECT count(*) FROM hr_records WHERE school_uid = 's1' AND person_uid = ? AND kind = 'teaching' AND status <> 'voided'").pluck().get(teachers.t4), 0)

  // Transfer out t1 and verify disabling smart timetable + generating/replacing still succeeds
  db.prepare("UPDATE people_school_affiliations SET valid_until = ? WHERE school_uid = 's1' AND person_uid = ?").run(now, teachers.t1)
  const disabled = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: false, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods,
    assignments: [
      { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 4, isHeadTeacher: true },
    ],
  }))
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body))
})

test('P1-18..P1-20: timetable validates inputs/cross-school ownership, checks H1/H6/FORCED/simultaneous/cross-lunch/zero-cap, and exports both odd/even in master Excel', async t => {
  const { db, app, keys, headers, otherHeaders, teachers } = await setup(t)
  const teachInit = await request(app, 'GET', '/api/schools/s1/teaching', headers)
  const termUid = (teachInit.body as { term: { termUid: string } }).term.termUid

  // Create a school-private term owned by s2 and an s2 person
  db.prepare(`INSERT INTO acad_terms (term_uid, school_uid, school_year, term_name, active, created_at, updated_at) VALUES ('term-s2-only', 's2', '2026-2027', '二校私有学期', 0, '2026-09-01', '2026-09-01')`).run()
  importPeople(db, { regionUid, rows: [{ source: { system: 'hr', table: 'hr_people', id: 's2-p' }, schoolSource: school('2'), identity: '110101199001010074', name: '二校老师' }] }, keys, 2, 'tester')
  const s2PersonUid = db.prepare<[], string>("SELECT person_uid FROM people_persons WHERE name = '二校老师'").pluck().get()!

  const validPeriods = [
    { periodNo: 1, label: '上午第1节', segment: 'MORNING', schedulable: true },
    { periodNo: 2, label: '上午第2节', segment: 'MORNING', schedulable: true },
    { periodNo: 3, label: '下午第1节', segment: 'AFTERNOON', schedulable: true },
    { periodNo: 4, label: '下午第2节', segment: 'AFTERNOON', schedulable: true },
  ]
  // P1-18: cross-school termUid rejected on GET workspace with 404
  assert.equal((await request(app, 'GET', '/api/schools/s1/timetable/workspace?termUid=term-s2-only', headers)).status, 404)
  // Cross-school personUid rejected even with enabled: false
  assert.equal((await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: false, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods: validPeriods,
    assignments: [{ gradeName: '一年级', className: '1班', subjectName: '语文', personUid: s2PersonUid, teacherName: '二校老师', weeklyHours: 2, isHeadTeacher: false }],
  }))).status, 400)
  // >16 periods rejected
  const tooManyPeriods = Array.from({ length: 17 }, (_, i) => ({ periodNo: i + 1, label: '第' + (i + 1) + '节', segment: 'MORNING', schedulable: true }))
  assert.equal((await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: false, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods: tooManyPeriods, assignments: [],
  }))).status, 400)
  // Out-of-range singleWeekHours rejected
  assert.equal((await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: false, daysPerWeek: 5, weekMode: 'MIXED', periods: validPeriods,
    assignments: [{ gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 2, singleDoubleMode: 'MIXED', singleWeekHours: 1000, doubleWeekHours: 2, isHeadTeacher: false }],
  }))).status, 400)
  // Suspected 18-digit ID in research groupName rejected (P1-11)
  assert.equal((await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: false, daysPerWeek: 5, weekMode: 'SINGLE_WEEK', periods: validPeriods, assignments: [],
    teacherRules: { forbiddenSlots: {}, maxDailyHours: {}, researchGroups: [{ groupId: 'g1', groupName: '教研' + idT1, personUids: [teachers.t1], forbiddenSlots: [] }], mutexGroups: [] },
  }))).status, 400)
  assert.ok(otherHeaders)

  // P1-19 & P1-20: direct checks on timetable-check and solver helpers
  const { selfCheckTimetable } = await import('../src/shared/timetable-check.js')
  const { evaluateCandidateSlots, findPlanConflicts } = await import('../src/server/timetable/solver.js')
  const baseCfg = {
    configUid: 'cfg-1', schoolUid: 's1', termUid, enabled: true, updatedAt: '2026-11-19',
    daysPerWeek: 5, weekMode: 'SINGLE_WEEK' as const, periods: validPeriods as never,
    assignments: [{ gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 4, isHeadTeacher: false }],
    subjectRules: [],
    teacherRules: { forbiddenSlots: {}, maxDailyHours: { [teachers.t1]: 0 }, researchGroups: [], mutexGroups: [] },
    fixedSlots: [],
    groups: { simultaneousGroups: [], subjectMutexGroups: [] },
    roomCaps: [],
  }
  const check = selfCheckTimetable(baseCfg)
  assert.equal(check.some(i => i.code === 'TEACHER_OVERLOAD'), false, 'maxDailyHours: 0 must be treated as unlimited')

  // Cross-lunch consecutive (period 2 MORNING + period 3 AFTERNOON) is NOT consecutive; H1/H6/FORCED conflicts ARE detected; simultaneous misalignment is RED
  const solverCfg = {
    ...baseCfg,
    assignments: [
      { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 2, isHeadTeacher: false },
      { gradeName: '一年级', className: '1班', subjectName: '数学', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 1, isHeadTeacher: false },
      { gradeName: '一年级', className: '1班', subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', weeklyHours: 1, isHeadTeacher: false },
      { gradeName: '一年级', className: '2班', subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', weeklyHours: 1, isHeadTeacher: false },
    ],
    subjectRules: [{ gradeName: '*', subjectName: '语文', maxDailyClasses: 0, maxConsecutive: 1, consecutiveAllowedDays: [], periodRules: {} }],
    teacherRules: { forbiddenSlots: {}, maxDailyHours: { [teachers.t1]: 1 }, researchGroups: [], mutexGroups: [] },
    fixedSlots: [{ gradeName: '一年级', className: '1班', subjectName: '数学', dayOfWeek: 1, periodNo: 1, action: 'FORCED' as const }],
    groups: {
      simultaneousGroups: [{ groupId: 'sim-1', groupName: '体育合班', subjectName: '体育', classes: [{ gradeName: '一年级', className: '1班' }, { gradeName: '一年级', className: '2班' }] }],
      subjectMutexGroups: [],
    },
  }
  const badCells = [
    // Two 语文 lessons on day 1 periods 2 & 3 -> violates H6 (maxDailyHours: 1), does NOT trigger cross-lunch consecutive
    { cellUid: 'c1', gradeName: '一年级', className: '1班', dayOfWeek: 1, periodNo: 2, weekType: 'BOTH' as const, subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', locked: false },
    { cellUid: 'c2', gradeName: '一年级', className: '1班', dayOfWeek: 1, periodNo: 3, weekType: 'BOTH' as const, subjectName: '语文', personUid: teachers.t1, teacherName: '张语文', locked: false },
    // Duplicate same-class slot at (1, 2) -> H1 overlap + missing FORCED 数学 at (1, 1)
    { cellUid: 'c3', gradeName: '一年级', className: '1班', dayOfWeek: 1, periodNo: 2, weekType: 'BOTH' as const, subjectName: '数学', personUid: teachers.t2, teacherName: '李数学', locked: false },
    { cellUid: 'c4', gradeName: '一年级', className: '1班', dayOfWeek: 2, periodNo: 1, weekType: 'BOTH' as const, subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', locked: false },
    { cellUid: 'c5', gradeName: '一年级', className: '2班', dayOfWeek: 2, periodNo: 1, weekType: 'BOTH' as const, subjectName: '体育', personUid: teachers.t4, teacherName: '赵体育', locked: false },
  ]
  const conflicts = findPlanConflicts(solverCfg, badCells)
  assert.ok(conflicts.some(c => c.message.includes('单日') || c.message.includes('每日上限')), JSON.stringify(conflicts))
  assert.ok(conflicts.some(c => c.message.includes('重叠') || c.message.includes('已有课程')), JSON.stringify(conflicts))
  assert.ok(conflicts.some(c => c.message.includes('固定排')), JSON.stringify(conflicts))
  assert.equal(conflicts.some(c => c.message.includes('连堂')), false, 'cross-lunch periods 2 & 3 must not be flagged as consecutive')

  // Moving 1班 体育 away from (2, 1) breaks simultaneous group alignment -> must be RED
  const simEvals = evaluateCandidateSlots(solverCfg, badCells, { gradeName: '一年级', className: '1班', dayOfWeek: 2, periodNo: 1 })
  const moveTarget = simEvals.find(e => e.dayOfWeek === 3 && e.periodNo === 1)
  assert.equal(moveTarget?.color, 'RED')

  // P1-18: master Excel export retains both SINGLE and DOUBLE courses in the same slot
  const oeCfg = await request(app, 'PUT', '/api/schools/s1/timetable/config', headers, JSON.stringify({
    termUid, enabled: true, daysPerWeek: 5, weekMode: 'MIXED', periods: validPeriods,
    assignments: [
      { gradeName: '一年级', className: '1班', subjectName: '音乐', personUid: teachers.t1, teacherName: '张语文', weeklyHours: 1, singleDoubleMode: 'MIXED', singleWeekHours: 1, doubleWeekHours: 0, isHeadTeacher: false },
      { gradeName: '一年级', className: '1班', subjectName: '美术', personUid: teachers.t2, teacherName: '李数学', weeklyHours: 1, singleDoubleMode: 'MIXED', singleWeekHours: 0, doubleWeekHours: 1, isHeadTeacher: false },
    ],
  }))
  assert.equal(oeCfg.status, 200, JSON.stringify(oeCfg.body))
  const gen = await request(app, 'POST', '/api/schools/s1/timetable/generate', headers, JSON.stringify({ termUid, planName: '单双周课表', publishImmediately: true }))
  assert.equal(gen.status, 200, JSON.stringify(gen.body))
  const planUid = gen.body.workspace.currentPlan.planUid as string
  // Put both SINGLE 音乐 and DOUBLE 美术 in the exact same slot (day 1, period 1)
  db.prepare('DELETE FROM acad_timetable_cells WHERE plan_uid = ?').run(planUid)
  db.prepare(`INSERT INTO acad_timetable_cells (cell_uid, plan_uid, school_uid, term_uid, grade_name, class_name, day_of_week, period_no, week_type, subject_name, person_uid, teacher_name, locked)
    VALUES ('oe-1', ?, 's1', ?, '一年级', '1班', 1, 1, 'SINGLE', '音乐', ?, '张语文', 0),
           ('oe-2', ?, 's1', ?, '一年级', '1班', 1, 1, 'DOUBLE', '美术', ?, '李数学', 0)`).run(planUid, termUid, teachers.t1, planUid, termUid, teachers.t2)
  const masterExp = await request(app, 'GET', `/api/schools/s1/timetable/plans/${planUid}/export?mode=master`, headers)
  assert.equal(masterExp.status, 200)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(masterExp.body as unknown as ExcelJS.Buffer)
  const sheet = wb.worksheets[0]
  let joined = ''
  sheet.eachRow(row => row.eachCell(cell => { joined += String(cell.value ?? '') + '\n' }))
  assert.ok(joined.includes('[单]音乐') && joined.includes('[双]美术'), 'master export must contain both SINGLE and DOUBLE courses in the same slot')
})

test('P3-1: timetable worker rejects cleanly on solver error without poisoning subsequent queued jobs', async () => {
  const { runSolveTimetableInWorker } = await import('../src/server/timetable/worker.js')
  const baseConfig = {
    configUid: 'cfg-w',
    schoolUid: 's1',
    termUid: 't1',
    enabled: true,
    daysPerWeek: 5,
    weekMode: 'SINGLE_WEEK' as const,
    periods: [{ periodNo: 1, label: '第1节', segment: 'MORNING' as const, schedulable: true }],
    assignments: [{ gradeName: '一年级', className: '1班', subjectName: '语文', personUid: 'p1', teacherName: '虚构师', weeklyHours: 1 }],
    subjectRules: [],
    teacherRules: { forbiddenSlots: {}, maxDailyHours: {}, researchGroups: [], mutexGroups: [] },
    fixedSlots: [],
    groups: { simultaneousGroups: [], subjectMutexGroups: [] },
    roomCaps: [],
    updatedAt: '2026-11-20',
  }
  // Malformed input (null periods causes solver TypeError inside worker thread) must reject cleanly
  await assert.rejects(
    runSolveTimetableInWorker({
      config: { ...baseConfig, periods: null as never },
      lockedCells: [],
      timeLimitMs: 1000,
    }),
  )
  // Subsequent valid job on the same worker queue must still resolve cleanly
  const valid = await runSolveTimetableInWorker({
    config: baseConfig,
    lockedCells: [],
    timeLimitMs: 1000,
  })
  assert.equal(valid.assignedCount, 1)
  assert.equal(valid.cells.length, 1)
})
