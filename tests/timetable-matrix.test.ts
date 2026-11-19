import assert from 'node:assert/strict'
import test from 'node:test'
import {
  matchTeacherNames,
  parsePastedBlock,
  teacherWorkload,
} from '../src/shared/timetable-matrix.js'
import { defaultPeriods, type TeachingAssignmentItem } from '../src/shared/timetable-types.js'

test('parsePastedBlock parses TSV rows, handles CRLF/full-width spaces, and optional trailing hours', () => {
  const raw = '张三\t李四 5\r\n　王五　\t\t赵六(3)\n'
  const grid = parsePastedBlock(raw)
  assert.deepEqual(grid, [
    [{ name: '张三' }, { name: '李四', hours: 5 }],
    [{ name: '王五' }, { name: '' }, { name: '赵六', hours: 3 }],
  ])
  assert.deepEqual(parsePastedBlock(''), [])
  assert.deepEqual(parsePastedBlock('\r\n'), [])
})

test('matchTeacherNames distinguishes matched, ambiguous (same name), notFound, and empty', () => {
  const teachers = [
    { personUid: 'p1', name: '张三' },
    { personUid: 'p2', name: '李四' },
    { personUid: 'p3', name: '李四' },
  ]
  const parsed = parsePastedBlock(' 张三 \t李四\t王二麻子\t')
  const res = matchTeacherNames(parsed, teachers)
  assert.equal(res.length, 1)
  const row = res[0]!

  assert.equal(row[0]?.status, 'matched')
  assert.equal(row[0]?.personUid, 'p1')

  assert.equal(row[1]?.status, 'ambiguous')
  assert.equal(row[1]?.candidates?.length, 2)

  assert.equal(row[2]?.status, 'notFound')

  assert.equal(row[3]?.status, 'empty')
})

test('teacherWorkload counts simultaneous group once, flags overloaded teachers first, and sorts', () => {
  const assignments: TeachingAssignmentItem[] = [
    { gradeName: '一年级', className: '1班', subjectName: '体育', personUid: 'p_pe', teacherName: '张体育', weeklyHours: 3 },
    { gradeName: '一年级', className: '2班', subjectName: '体育', personUid: 'p_pe', teacherName: '张体育', weeklyHours: 3 },
    { gradeName: '一年级', className: '1班', subjectName: '语文', personUid: 'p_cn', teacherName: '王语文', weeklyHours: 12 },
    { gradeName: '一年级', className: '2班', subjectName: '语文', personUid: 'p_cn', teacherName: '王语文', weeklyHours: 12 },
  ]
  const simGroups = [
    {
      groupId: 'sim1',
      groupName: '一年级体育合班',
      subjectName: '体育',
      classes: [
        { gradeName: '一年级', className: '1班' },
        { gradeName: '一年级', className: '2班' },
      ],
    },
  ]
  const rows = teacherWorkload(assignments, simGroups, {
    daysPerWeek: 5,
    periods: defaultPeriods(),
    teacherRules: {
      forbiddenSlots: {},
      maxDailyHours: { p_cn: 4 },
      researchGroups: [],
      mutexGroups: [],
    },
  })
  assert.equal(rows.length, 2)
  assert.equal(rows[0]!.personUid, 'p_cn')
  assert.equal(rows[0]!.overloaded, true)
  assert.equal(rows[0]!.totalHours, 24)
  assert.equal(rows[0]!.availableSlots, 20)
  assert.equal(rows[0]!.classes.length, 2)

  // 张体育 teaches 2 classes in simultaneous group -> only 3 totalHours (counted once), 2 classes
  assert.equal(rows[1]!.personUid, 'p_pe')
  assert.equal(rows[1]!.overloaded, false)
  assert.equal(rows[1]!.totalHours, 3)
  assert.equal(rows[1]!.classes.length, 2)
})
