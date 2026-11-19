import type { SelfCheckIssue, SubjectRuleItem, TimetableConfig } from './timetable-types.js'

export function lookupSubjectRule(
  rules: readonly SubjectRuleItem[],
  gradeName: string,
  subjectName: string,
): SubjectRuleItem | null {
  return (
    rules.find(r => r.gradeName === gradeName && r.subjectName === subjectName)
    ?? rules.find(r => r.gradeName === '*' && r.subjectName === subjectName)
    ?? null
  )
}

export function isSlotBlockedForClass(
  config: TimetableConfig,
  gradeName: string,
  className: string,
  day: number,
  period: number,
): boolean {
  return config.fixedSlots.some(
    f =>
      f.action === 'BLOCKED'
      && f.dayOfWeek === day
      && f.periodNo === period
      && (f.gradeName === '*' || f.gradeName === gradeName)
      && (f.className === '*' || f.className === className),
  )
}

export function forcedSubjectForClass(
  config: TimetableConfig,
  gradeName: string,
  className: string,
  day: number,
  period: number,
): string | null {
  const exact = config.fixedSlots.find(
    f =>
      f.action === 'FORCED'
      && f.dayOfWeek === day
      && f.periodNo === period
      && f.gradeName === gradeName
      && f.className === className
      && f.subjectName,
  )
  if (exact?.subjectName) return exact.subjectName
  const gradeLevel = config.fixedSlots.find(
    f =>
      f.action === 'FORCED'
      && f.dayOfWeek === day
      && f.periodNo === period
      && (f.gradeName === gradeName || f.gradeName === '*')
      && f.className === '*'
      && f.subjectName,
  )
  return gradeLevel?.subjectName ?? null
}

export function teacherForbiddenSet(config: TimetableConfig, personUid: string): Set<string> {
  const set = new Set<string>()
  const personal = config.teacherRules.forbiddenSlots[personUid] ?? []
  for (const s of personal) set.add(s)
  for (const g of config.teacherRules.researchGroups) {
    if (g.personUids.includes(personUid)) {
      for (const s of g.forbiddenSlots) set.add(s)
    }
  }
  return set
}

export function isTeacherForbiddenAt(forbidden: Set<string>, day: number, period: number): boolean {
  return forbidden.has(`${day}|${period}`) || forbidden.has(`0|${period}`)
}

export function selfCheckTimetable(config: TimetableConfig): SelfCheckIssue[] {
  const issues: SelfCheckIssue[] = []
  const schedulablePeriods = config.periods.filter(p => p.schedulable).map(p => p.periodNo)
  if (schedulablePeriods.length === 0) {
    issues.push({
      level: 'ERROR',
      code: 'NO_PERIODS',
      target: '作息节次',
      message: '当前没有启用任何可排课节次，请先在“作息与教学任务”中开启可排课节次。',
    })
    return issues
  }
  if (config.assignments.length === 0) {
    issues.push({
      level: 'ERROR',
      code: 'NO_ASSIGNMENTS',
      target: '教学任务',
      message: '当前学期尚未配置任何班级的任课与周课时，请先核对或导入任课任务。',
    })
    return issues
  }

  // Group assignments by class
  const byClass = new Map<string, { gradeName: string; className: string; totalHours: number; items: typeof config.assignments }>()
  for (const a of config.assignments) {
    if (a.weeklyHours <= 0) continue
    const key = `${a.gradeName}||${a.className}`
    let entry = byClass.get(key)
    if (!entry) {
      entry = { gradeName: a.gradeName, className: a.className, totalHours: 0, items: [] }
      byClass.set(key, entry)
    }
    entry.totalHours += a.weeklyHours
    entry.items.push(a)
  }

  for (const cls of byClass.values()) {
    let availableSlots = 0
    for (let d = 1; d <= config.daysPerWeek; d++) {
      for (const p of schedulablePeriods) {
        if (!isSlotBlockedForClass(config, cls.gradeName, cls.className, d, p)) {
          availableSlots += 1
        }
      }
    }
    const label = `${cls.gradeName}${cls.className}`
    if (cls.totalHours > availableSlots) {
      issues.push({
        level: 'ERROR',
        code: 'CLASS_OVERLOAD',
        target: label,
        message: `${label} 本周共需排 ${cls.totalHours} 节课，但可用排课节次仅有 ${availableSlots} 节（超出 ${cls.totalHours - availableSlots} 节）。`,
      })
    } else if (cls.totalHours < availableSlots) {
      issues.push({
        level: 'WARN',
        code: 'CLASS_UNDERFILLED',
        target: label,
        message: `${label} 已配 ${cls.totalHours} 节课，每周可用节次为 ${availableSlots} 节（将留有 ${availableSlots - cls.totalHours} 节自习/空堂）。`,
      })
    }

    // Subject rule checks per class
    for (const item of cls.items) {
      const rule = lookupSubjectRule(config.subjectRules, cls.gradeName, item.subjectName)
      if (!rule) continue
      const maxDaily = rule.maxDailyClasses > 0 ? rule.maxDailyClasses : 2
      if (maxDaily * config.daysPerWeek < item.weeklyHours) {
        issues.push({
          level: 'WARN',
          code: 'SUBJECT_DAILY_CAP_TIGHT',
          target: `${label}·${item.subjectName}`,
          message: `${label} 的 ${item.subjectName} 周课时为 ${item.weeklyHours} 节，但学科规则限制每天最多 ${maxDaily} 节（${config.daysPerWeek} 天最多 ${maxDaily * config.daysPerWeek} 节），排课时将自动放宽该单日上限。`,
        })
      }
      // Count non-forbidden slots for this subject in this class
      let allowedSubjectSlots = 0
      for (let d = 1; d <= config.daysPerWeek; d++) {
        for (const p of schedulablePeriods) {
          if (isSlotBlockedForClass(config, cls.gradeName, cls.className, d, p)) continue
          const ruleVal = rule.periodRules[`${d}|${p}`] ?? rule.periodRules[String(p)] ?? 'NORMAL'
          if (ruleVal !== 'FORBIDDEN') allowedSubjectSlots += 1
        }
      }
      if (item.weeklyHours > allowedSubjectSlots) {
        issues.push({
          level: 'ERROR',
          code: 'SUBJECT_FORBIDDEN_OVERLOAD',
          target: `${label}·${item.subjectName}`,
          message: `${label} 的 ${item.subjectName} 需排 ${item.weeklyHours} 节，但扣除学科禁排节次后全周仅剩 ${allowedSubjectSlots} 个可排节次。`,
        })
      }
    }
  }

  // Build simultaneous group index so parallel classes taught by the same teacher don't double-count teacher load
  const simGroupByClassSubject = new Map<string, string>()
  for (const g of config.groups.simultaneousGroups) {
    for (const c of g.classes) {
      simGroupByClassSubject.set(`${c.gradeName}||${c.className}||${g.subjectName}`, g.groupId)
    }
  }

  // Group assignments by teacher
  const byTeacher = new Map<string, { teacherName: string; rawHours: number; effectiveHours: number; seenSimGroups: Map<string, number> }>()
  for (const a of config.assignments) {
    if (!a.personUid || a.weeklyHours <= 0) continue
    let entry = byTeacher.get(a.personUid)
    if (!entry) {
      entry = { teacherName: a.teacherName || a.personUid, rawHours: 0, effectiveHours: 0, seenSimGroups: new Map() }
      byTeacher.set(a.personUid, entry)
    }
    entry.rawHours += a.weeklyHours
    const simId = simGroupByClassSubject.get(`${a.gradeName}||${a.className}||${a.subjectName}`)
    if (simId) {
      const prev = entry.seenSimGroups.get(simId) ?? 0
      if (a.weeklyHours > prev) {
        entry.effectiveHours += a.weeklyHours - prev
        entry.seenSimGroups.set(simId, a.weeklyHours)
      }
    } else {
      entry.effectiveHours += a.weeklyHours
    }
  }

  for (const [personUid, info] of byTeacher.entries()) {
    const forbidden = teacherForbiddenSet(config, personUid)
    const rawMax = Number(config.teacherRules.maxDailyHours[personUid])
    const maxDaily = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : schedulablePeriods.length
    let teacherAvailable = 0
    for (let d = 1; d <= config.daysPerWeek; d++) {
      let dayAvail = 0
      for (const p of schedulablePeriods) {
        if (!isTeacherForbiddenAt(forbidden, d, p)) dayAvail += 1
      }
      teacherAvailable += Math.min(dayAvail, maxDaily)
    }
    if (info.effectiveHours > teacherAvailable) {
      issues.push({
        level: 'ERROR',
        code: 'TEACHER_OVERLOAD',
        target: info.teacherName,
        message: `教师 ${info.teacherName} 本周需上 ${info.effectiveHours} 节课，但扣除个人/教研组禁排与单日上限后全周仅剩 ${teacherAvailable} 个可用时段。`,
      })
    }
  }

  // Hard teacher mutex group capacity check
  const totalWeekSlots = config.daysPerWeek * schedulablePeriods.length
  for (const mg of config.teacherRules.mutexGroups) {
    if (mg.relationType === 'HARD' && mg.personUids.length > 1) {
      let sumHours = 0
      const names: string[] = []
      for (const uid of mg.personUids) {
        const t = byTeacher.get(uid)
        if (t) {
          sumHours += t.effectiveHours
          names.push(t.teacherName)
        }
      }
      if (sumHours > totalWeekSlots) {
        issues.push({
          level: 'ERROR',
          code: 'HARD_MUTEX_OVERLOAD',
          target: mg.groupName,
          message: `教师硬互斥组「${mg.groupName}」（${names.join('、')}）要求组内教师不能同一时段上课，但组内合计周课时达 ${sumHours} 节，超过全周总节次 ${totalWeekSlots} 节。`,
        })
      }
    }
  }

  // Room capacity check
  for (const rc of config.roomCaps) {
    if (rc.maxConcurrentClasses <= 0 || rc.subjects.length === 0) continue
    let subjectHoursSum = 0
    for (const a of config.assignments) {
      if (rc.subjects.includes(a.subjectName)) subjectHoursSum += a.weeklyHours
    }
    const maxWeekCapacity = totalWeekSlots * rc.maxConcurrentClasses
    if (subjectHoursSum > maxWeekCapacity) {
      issues.push({
        level: 'ERROR',
        code: 'ROOM_CAPACITY_OVERLOAD',
        target: rc.roomType,
        message: `专用场地「${rc.roomType}」（每节最多同时容纳 ${rc.maxConcurrentClasses} 个班）关联学科全校共需 ${subjectHoursSum} 节，超过全周最大容量 ${maxWeekCapacity} 节。`,
      })
    }
  }

  return issues
}
