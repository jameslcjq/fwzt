import {
  forcedSubjectForClass,
  isSlotBlockedForClass,
  isTeacherForbiddenAt,
  lookupSubjectRule,
  teacherForbiddenSet,
} from './self-check.js'
import type {
  CandidateSlotEvaluation,
  PlanConflictItem,
  SolveTimetableInput,
  SolveTimetableOutput,
  TimetableCell,
  TimetableConfig,
  WeekType,
} from './types.js'

interface LessonVar {
  id: string
  gradeName: string
  className: string
  classKey: string
  subjectName: string
  personUid: string | null
  teacherName: string
  instanceIndex: number
  weekType: WeekType
  simGroupId: string | null
  locked: boolean
  preSlot: TimeSlot | null
}

interface TimeSlot {
  day: number
  period: number
}

const slotKey = (day: number, period: number) => `${day}|${period}`
const dayNames = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
const slotLabel = (day: number, period: number) => `${dayNames[day] || `周${day}`}第${period}节`

function weekTypesOverlap(a: WeekType, b: WeekType): boolean {
  if (a === 'BOTH' || b === 'BOTH') return true
  return a === b
}

function areConsecutiveInSameSegment(config: TimetableConfig, earlier: number, later: number): boolean {
  if (later !== earlier + 1) return false
  const segA = config.periods.find(p => p.periodNo === earlier)?.segment
  const segB = config.periods.find(p => p.periodNo === later)?.segment
  return Boolean(segA && segB && segA === segB)
}

export function solveTimetable(input: SolveTimetableInput): SolveTimetableOutput {
  const startMs = Date.now()
  const { config, lockedCells } = input
  const totalBudgetMs = Math.max(1000, Math.min(input.timeLimitMs ?? 15_000, 30_000))
  const schedulablePeriods = config.periods.filter(p => p.schedulable).map(p => p.periodNo)

  if (schedulablePeriods.length === 0 || config.assignments.length === 0) {
    return {
      success: false,
      relaxed: false,
      message: '缺少可排课节次或任课任务，无法自动排课',
      bScore: 0,
      cScore: 0,
      totalLessons: 0,
      assignedCount: 0,
      elapsedMs: Date.now() - startMs,
      cells: [],
      violations: ['缺少可排课节次或任课任务'],
    }
  }

  // Simultaneous group lookup: "gradeName||className||subjectName" -> groupId
  const simGroupMap = new Map<string, string>()
  for (const g of config.groups.simultaneousGroups) {
    for (const c of g.classes) {
      simGroupMap.set(`${c.gradeName}||${c.className}||${g.subjectName}`, g.groupId)
    }
  }

  // Build variables from assignments
  const variables: LessonVar[] = []
  const lockedQueue = lockedCells.filter(c => c.locked).map(c => ({ ...c, used: false }))

  for (const a of config.assignments) {
    if (a.weeklyHours <= 0) continue
    const classKey = `${a.gradeName}||${a.className}`
    const simGroupId = simGroupMap.get(`${classKey}||${a.subjectName}`) ?? null

    const mode = a.singleDoubleMode ?? config.weekMode
    const instances: WeekType[] = []
    if (mode === 'MIXED' && (a.singleWeekHours !== undefined || a.doubleWeekHours !== undefined)) {
      const sh = Math.max(0, a.singleWeekHours ?? a.weeklyHours)
      const dh = Math.max(0, a.doubleWeekHours ?? 0)
      for (let i = 0; i < sh; i++) instances.push('SINGLE')
      for (let i = 0; i < dh; i++) instances.push('DOUBLE')
    } else if (mode === 'DOUBLE_WEEK') {
      for (let i = 0; i < a.weeklyHours; i++) instances.push('SINGLE')
      for (let i = 0; i < a.weeklyHours; i++) instances.push('DOUBLE')
    } else {
      for (let i = 0; i < a.weeklyHours; i++) instances.push('BOTH')
    }

    instances.forEach((wt, idx) => {
      const matchedLock = lockedQueue.find(
        l =>
          !l.used
          && l.gradeName === a.gradeName
          && l.className === a.className
          && l.subjectName === a.subjectName
          && weekTypesOverlap(l.weekType, wt),
      )
      if (matchedLock) matchedLock.used = true

      variables.push({
        id: `${classKey}||${a.subjectName}||${wt}||${idx + 1}`,
        gradeName: a.gradeName,
        className: a.className,
        classKey,
        subjectName: a.subjectName,
        personUid: a.personUid || null,
        teacherName: a.teacherName || '',
        instanceIndex: idx + 1,
        weekType: wt,
        simGroupId,
        locked: Boolean(matchedLock),
        preSlot: matchedLock ? { day: matchedLock.dayOfWeek, period: matchedLock.periodNo } : null,
      })
    })
  }

  // Apply FORCED fixed slots to unlocked matching variables
  for (const f of config.fixedSlots) {
    if (f.action !== 'FORCED' || !f.subjectName) continue
    for (const v of variables) {
      if (v.preSlot) continue
      if ((f.gradeName === '*' || f.gradeName === v.gradeName) && (f.className === '*' || f.className === v.className)) {
        if (v.subjectName === f.subjectName) {
          const alreadyPreAssigned = variables.some(
            other =>
              other.classKey === v.classKey
              && other.preSlot?.day === f.dayOfWeek
              && other.preSlot?.period === f.periodNo
              && weekTypesOverlap(other.weekType, v.weekType),
          )
          if (!alreadyPreAssigned) {
            v.preSlot = { day: f.dayOfWeek, period: f.periodNo }
            v.locked = true
          }
        }
      }
    }
  }

  // Precompute teacher forbidden sets & hard mutex map
  const teacherForbidden = new Map<string, Set<string>>()
  const hardMutexPeers = new Map<string, Set<string>>()
  for (const v of variables) {
    if (v.personUid && !teacherForbidden.has(v.personUid)) {
      teacherForbidden.set(v.personUid, teacherForbiddenSet(config, v.personUid))
    }
  }
  for (const mg of config.teacherRules.mutexGroups) {
    if (mg.relationType === 'HARD') {
      for (const uid of mg.personUids) {
        let set = hardMutexPeers.get(uid)
        if (!set) { set = new Set(); hardMutexPeers.set(uid, set) }
        for (const peer of mg.personUids) {
          if (peer !== uid) set.add(peer)
        }
      }
    }
  }

  // Build candidate domains for each variable
  const allClassSlots = new Map<string, TimeSlot[]>()
  const domains = new Map<string, TimeSlot[]>()

  for (const v of variables) {
    if (!allClassSlots.has(v.classKey)) {
      const slots: TimeSlot[] = []
      for (let d = 1; d <= config.daysPerWeek; d++) {
        for (const p of schedulablePeriods) {
          if (!isSlotBlockedForClass(config, v.gradeName, v.className, d, p)) {
            slots.push({ day: d, period: p })
          }
        }
      }
      allClassSlots.set(v.classKey, slots)
    }
    if (v.preSlot) {
      domains.set(v.id, [v.preSlot])
      continue
    }
    const baseSlots = allClassSlots.get(v.classKey) ?? []
    const rule = lookupSubjectRule(config.subjectRules, v.gradeName, v.subjectName)
    const tForbid = v.personUid ? teacherForbidden.get(v.personUid) : undefined

    const strictSlots = baseSlots.filter(s => {
      const forcedSub = forcedSubjectForClass(config, v.gradeName, v.className, s.day, s.period)
      if (forcedSub && forcedSub !== v.subjectName) return false
      if (tForbid && isTeacherForbiddenAt(tForbid, s.day, s.period)) return false
      if (rule) {
        const rv = rule.periodRules[`${s.day}|${s.period}`] ?? rule.periodRules[String(s.period)] ?? 'NORMAL'
        if (rv === 'FORBIDDEN') return false
      }
      return true
    })

    domains.set(v.id, strictSlots.length > 0 ? strictSlots : baseSlots)
  }

  // Helper structures for assignment state
  const assignment = new Map<string, TimeSlot>()

  function checkPlacementViolations(v: LessonVar, slot: TimeSlot, currentMap: Map<string, TimeSlot>): string[] {
    const reasons: string[] = []
    if (isSlotBlockedForClass(config, v.gradeName, v.className, slot.day, slot.period)) {
      reasons.push(`H10:${v.gradeName}${v.className}在${slotLabel(slot.day, slot.period)}已设为禁排/封禁`)
    }
    const forcedSub = forcedSubjectForClass(config, v.gradeName, v.className, slot.day, slot.period)
    if (forcedSub && forcedSub !== v.subjectName) {
      reasons.push(`H10b:${v.gradeName}${v.className}在${slotLabel(slot.day, slot.period)}固定排${forcedSub}`)
    }
    if (v.personUid) {
      const tForbid = teacherForbidden.get(v.personUid)
      if (tForbid && isTeacherForbiddenAt(tForbid, slot.day, slot.period)) {
        reasons.push(`H5:教师${v.teacherName}在${slotLabel(slot.day, slot.period)}设置了禁排`)
      }
    }
    const rule = lookupSubjectRule(config.subjectRules, v.gradeName, v.subjectName)
    if (rule) {
      const rv = rule.periodRules[`${slot.day}|${slot.period}`] ?? rule.periodRules[String(slot.period)] ?? 'NORMAL'
      if (rv === 'FORBIDDEN') {
        reasons.push(`H8:${v.subjectName}在${slotLabel(slot.day, slot.period)}被设为学科禁排`)
      }
    }

    let sameSubjectDayCount = 0
    const sameSubjectPeriods: number[] = [slot.period]
    let teacherDailyCount = 0
    const seenTeacherSimGroupsToday = new Set<string>()
    const roomCounts = new Map<string, number>()

    for (const other of variables) {
      if (other.id === v.id) continue
      const oSlot = currentMap.get(other.id)
      if (!oSlot) continue
      const overlapWeek = weekTypesOverlap(v.weekType, other.weekType)

      // H1: Class collision
      if (other.classKey === v.classKey && overlapWeek && oSlot.day === slot.day && oSlot.period === slot.period) {
        reasons.push(`H1:${v.gradeName}${v.className}在${slotLabel(slot.day, slot.period)}与${other.subjectName}冲突`)
      }

      // H12: Simultaneous group (合班课/同时上课组) hard alignment per instanceIndex
      if (
        v.simGroupId
        && other.simGroupId === v.simGroupId
        && other.instanceIndex === v.instanceIndex
        && other.weekType === v.weekType
        && (oSlot.day !== slot.day || oSlot.period !== slot.period)
      ) {
        reasons.push(`H12:合班课「${v.subjectName}」需与${other.gradeName}${other.className}对齐在${slotLabel(oSlot.day, oSlot.period)}`)
      }

      // H2: Teacher collision (exempt if both belong to the same simultaneous group or both forced to same subject)
      if (
        v.personUid
        && other.personUid === v.personUid
        && overlapWeek
        && oSlot.day === slot.day
        && oSlot.period === slot.period
      ) {
        const sameSimGroup = v.simGroupId && v.simGroupId === other.simGroupId
        if (!sameSimGroup) {
          reasons.push(`H2:教师${v.teacherName}在${slotLabel(slot.day, slot.period)}已排${other.gradeName}${other.className}的${other.subjectName}`)
        }
      }

      // H9: Hard teacher mutex
      if (
        v.personUid
        && other.personUid
        && overlapWeek
        && oSlot.day === slot.day
        && oSlot.period === slot.period
        && hardMutexPeers.get(v.personUid)?.has(other.personUid)
      ) {
        reasons.push(`H9:教师${v.teacherName}与互斥组教师${other.teacherName}在${slotLabel(slot.day, slot.period)}同时上课`)
      }

      // H3 & H4: Same class, same subject, same day
      if (other.classKey === v.classKey && other.subjectName === v.subjectName && overlapWeek && oSlot.day === slot.day) {
        sameSubjectDayCount += 1
        sameSubjectPeriods.push(oSlot.period)
      }

      // H6: Teacher daily max hours
      if (v.personUid && other.personUid === v.personUid && overlapWeek && oSlot.day === slot.day) {
        if (other.simGroupId) {
          const gKey = `${other.simGroupId}|${oSlot.period}`
          if (!seenTeacherSimGroupsToday.has(gKey)) {
            seenTeacherSimGroupsToday.add(gKey)
            teacherDailyCount += 1
          }
        } else {
          teacherDailyCount += 1
        }
      }

      // H7: Special room capacity
      if (overlapWeek && oSlot.day === slot.day && oSlot.period === slot.period) {
        for (const rc of config.roomCaps) {
          if (rc.subjects.includes(v.subjectName) && rc.subjects.includes(other.subjectName)) {
            roomCounts.set(rc.roomType, (roomCounts.get(rc.roomType) ?? 0) + 1)
          }
        }
      }
    }

    const maxDailySub = rule && rule.maxDailyClasses > 0 ? rule.maxDailyClasses : 2
    if (sameSubjectDayCount + 1 > maxDailySub) {
      reasons.push(`H3:${v.gradeName}${v.className}的${v.subjectName}在${dayNames[slot.day]}超过单日上限(${maxDailySub}节)`)
    }

    if (sameSubjectPeriods.length > 1) {
      sameSubjectPeriods.sort((a, b) => a - b)
      const maxConsec = rule && rule.maxConsecutive > 0 ? rule.maxConsecutive : 2
      let run = 1
      for (let i = 1; i < sameSubjectPeriods.length; i++) {
        if (areConsecutiveInSameSegment(config, sameSubjectPeriods[i - 1]!, sameSubjectPeriods[i]!)) {
          run += 1
          if (run > maxConsec) {
            reasons.push(`H4:${v.gradeName}${v.className}的${v.subjectName}在${dayNames[slot.day]}连堂超过${maxConsec}节`)
            break
          }
          if (rule && rule.consecutiveAllowedDays.length > 0 && !rule.consecutiveAllowedDays.includes(slot.day)) {
            reasons.push(`H4b:${v.subjectName}不允许在${dayNames[slot.day]}连堂`)
            break
          }
        } else {
          run = 1
        }
      }
    }

    if (v.personUid) {
      const tMaxDaily = config.teacherRules.maxDailyHours[v.personUid]
      if (tMaxDaily && tMaxDaily > 0 && teacherDailyCount + 1 > tMaxDaily) {
        reasons.push(`H6:教师${v.teacherName}在${dayNames[slot.day]}超过个人单日课时上限(${tMaxDaily}节)`)
      }
    }

    for (const rc of config.roomCaps) {
      if (rc.maxConcurrentClasses > 0 && rc.subjects.includes(v.subjectName)) {
        const used = roomCounts.get(rc.roomType) ?? 0
        if (used + 1 > rc.maxConcurrentClasses) {
          reasons.push(`H7:场地「${rc.roomType}」在${slotLabel(slot.day, slot.period)}超出最大容量(${rc.maxConcurrentClasses}个班)`)
        }
      }
    }

    return reasons
  }

  function violationWeight(reason: string): number {
    if (reason.startsWith('H1:') || reason.startsWith('H10:') || reason.startsWith('H10b:')) return 100
    if (reason.startsWith('H12:')) return 85
    if (reason.startsWith('H2:')) return 80
    if (reason.startsWith('H5:') || reason.startsWith('H9:')) return 40
    if (reason.startsWith('H7:')) return 30
    if (reason.startsWith('H8:')) return 20
    if (reason.startsWith('H3:') || reason.startsWith('H4:') || reason.startsWith('H4b:')) return 10
    return 8
  }

  function spreadCost(v: LessonVar, slot: TimeSlot, currentMap: Map<string, TimeSlot>): number {
    let cost = 0
    const rule = lookupSubjectRule(config.subjectRules, v.gradeName, v.subjectName)
    if (rule) {
      const rv = rule.periodRules[`${slot.day}|${slot.period}`] ?? rule.periodRules[String(slot.period)] ?? 'NORMAL'
      if (rv === 'GUARANTEED') cost -= 40
      else if (rv === 'PREFERRED') cost -= 20
      else if (rv === 'AVOID') cost += 35
    } else {
      // Default common-sense preference: main subjects prefer morning (periods 1-3)
      const isMain = ['语文', '数学', '英语'].includes(v.subjectName)
      if (isMain && slot.period <= 3) cost -= 8
      else if (isMain && slot.period >= 6) cost += 8
    }

    for (const other of variables) {
      if (other.id === v.id) continue
      const oSlot = currentMap.get(other.id)
      if (!oSlot) continue
      // Simultaneous group alignment bonus!
      if (v.simGroupId && other.simGroupId === v.simGroupId) {
        if (oSlot.day === slot.day && oSlot.period === slot.period) cost -= 120
        else cost += 60
      }
      if (other.classKey === v.classKey && other.subjectName === v.subjectName) {
        if (oSlot.day === slot.day) cost += 50
        else if (Math.abs(oSlot.day - slot.day) === 1) cost += 10
      }
      if (v.personUid && other.personUid === v.personUid && oSlot.day === slot.day) {
        cost += 12
      }
    }
    return cost
  }

  // 1. Place locked/pre-assigned variables first
  const searchVars: LessonVar[] = []
  for (const v of variables) {
    if (v.preSlot) {
      assignment.set(v.id, v.preSlot)
    } else {
      searchVars.push(v)
    }
  }

  // Sort search variables by MRV (smallest domain first, simultaneous groups first, main subjects with larger weekly hours first)
  const varHourCount = new Map<string, number>()
  for (const v of variables) {
    const k = `${v.classKey}||${v.subjectName}`
    varHourCount.set(k, (varHourCount.get(k) ?? 0) + 1)
  }

  searchVars.sort((a, b) => {
    if (Boolean(a.simGroupId) !== Boolean(b.simGroupId)) return a.simGroupId ? -1 : 1
    if (a.simGroupId && b.simGroupId) {
      const cmp = a.simGroupId.localeCompare(b.simGroupId) || a.instanceIndex - b.instanceIndex
      if (cmp !== 0) return cmp
    }
    const da = (domains.get(a.id) ?? []).length
    const db = (domains.get(b.id) ?? []).length
    if (da !== db) return da - db
    const ha = varHourCount.get(`${a.classKey}||${a.subjectName}`) ?? 0
    const hb = varHourCount.get(`${b.classKey}||${b.subjectName}`) ?? 0
    return hb - ha
  })

  // Fast strict backtracking attempt (budget: 25% of total time limit, max 2500ms)
  const cspDeadline = startMs + Math.min(2500, Math.floor(totalBudgetMs * 0.25))
  let strictSolved = false
  let backtrackSteps = 0
  const maxBacktrackSteps = 12_000

  function backtrack(idx: number): boolean {
    if (idx >= searchVars.length) return true
    if (++backtrackSteps > maxBacktrackSteps || Date.now() > cspDeadline) return false

    const v = searchVars[idx]!
    const dom = domains.get(v.id) ?? []
    // Filter strictly valid slots
    const validSlots: { slot: TimeSlot; score: number }[] = []
    for (const s of dom) {
      const viols = checkPlacementViolations(v, s, assignment)
      if (viols.length === 0) {
        validSlots.push({ slot: s, score: spreadCost(v, s, assignment) })
      }
    }
    validSlots.sort((a, b) => a.score - b.score)

    for (const cand of validSlots) {
      assignment.set(v.id, cand.slot)
      if (backtrack(idx + 1)) return true
      assignment.delete(v.id)
    }
    return false
  }

  strictSolved = backtrack(0)
  let relaxedUsed = false

  // If strict backtracking did not place everything, use Greedy Min-Violation + Swap Repair
  if (!strictSolved) {
    relaxedUsed = true
    assignment.clear()
    for (const v of variables) {
      if (v.preSlot) assignment.set(v.id, v.preSlot)
    }

    const greedyDeadline = startMs + Math.floor(totalBudgetMs * 0.5)
    for (const v of searchVars) {
      if (Date.now() >= greedyDeadline) break
      const dom = allClassSlots.get(v.classKey) ?? domains.get(v.id) ?? []
      let bestSlot: TimeSlot | null = null
      let bestTotal = Number.POSITIVE_INFINITY

      for (const s of dom) {
        if (Date.now() >= greedyDeadline) break
        const viols = checkPlacementViolations(v, s, assignment)
        let hardCost = 0
        for (const r of viols) hardCost += violationWeight(r)
        const total = hardCost * 1000 + spreadCost(v, s, assignment)
        if (total < bestTotal) {
          bestTotal = total
          bestSlot = s
        }
      }
      if (bestSlot) {
        assignment.set(v.id, bestSlot)
      }
    }

    // Repair pass 1: single-variable move to empty slot or better slot
    const repairDeadline = startMs + Math.floor(totalBudgetMs * 0.65)
    for (let pass = 0; pass < 6 && Date.now() < repairDeadline; pass++) {
      let improved = false
      for (const v of searchVars) {
        const curSlot = assignment.get(v.id)
        if (!curSlot) continue
        assignment.delete(v.id)
        const curViols = checkPlacementViolations(v, curSlot, assignment)
        let curCost = curViols.reduce((acc, r) => acc + violationWeight(r), 0) * 1000 + spreadCost(v, curSlot, assignment)
        let bestSlot = curSlot

        if (curViols.length > 0) {
          const dom = allClassSlots.get(v.classKey) ?? []
          for (const s of dom) {
            const viols = checkPlacementViolations(v, s, assignment)
            const cost = viols.reduce((acc, r) => acc + violationWeight(r), 0) * 1000 + spreadCost(v, s, assignment)
            if (cost < curCost) {
              curCost = cost
              bestSlot = s
              improved = true
            }
          }
        }
        assignment.set(v.id, bestSlot)
      }

      // Repair pass 2: within-class 2-variable swap to resolve teacher collisions & rule violations
      const byClassVars = new Map<string, LessonVar[]>()
      for (const v of searchVars) {
        let list = byClassVars.get(v.classKey)
        if (!list) { list = []; byClassVars.set(v.classKey, list) }
        list.push(v)
      }

      for (const classVars of byClassVars.values()) {
        for (let i = 0; i < classVars.length; i++) {
          const va = classVars[i]!
          const sa = assignment.get(va.id)
          if (!sa) continue
          assignment.delete(va.id)
          const vaViols = checkPlacementViolations(va, sa, assignment)
          assignment.set(va.id, sa)
          if (vaViols.length === 0) continue

          for (let j = 0; j < classVars.length; j++) {
            if (i === j) continue
            const vb = classVars[j]!
            if (va.subjectName === vb.subjectName) continue
            const sb = assignment.get(vb.id)
            if (!sb) continue

            // Evaluate before swap
            assignment.delete(va.id)
            assignment.delete(vb.id)
            const beforeA = checkPlacementViolations(va, sa, assignment).reduce((s, r) => s + violationWeight(r), 0) * 1000 + spreadCost(va, sa, assignment)
            assignment.set(va.id, sa)
            const beforeB = checkPlacementViolations(vb, sb, assignment).reduce((s, r) => s + violationWeight(r), 0) * 1000 + spreadCost(vb, sb, assignment)
            assignment.delete(va.id)

            // Evaluate after swap
            const afterA = checkPlacementViolations(va, sb, assignment).reduce((s, r) => s + violationWeight(r), 0) * 1000 + spreadCost(va, sb, assignment)
            assignment.set(va.id, sb)
            const afterB = checkPlacementViolations(vb, sa, assignment).reduce((s, r) => s + violationWeight(r), 0) * 1000 + spreadCost(vb, sa, assignment)

            if (afterA + afterB < beforeA + beforeB) {
              assignment.set(vb.id, sa)
              improved = true
              break
            } else {
              assignment.set(va.id, sa)
              assignment.set(vb.id, sb)
            }
          }
        }
      }

      if (!improved) break
    }
  }

  // Stage 2: GA + Deterministic Local Search Polish for Soft Constraints (B & C Scores)
  const gaDeadline = startMs + totalBudgetMs
  const byClassUnlockVars = new Map<string, LessonVar[]>()
  for (const v of searchVars) {
    let list = byClassUnlockVars.get(v.classKey)
    if (!list) { list = []; byClassUnlockVars.set(v.classKey, list) }
    list.push(v)
  }

  for (let round = 0; round < 4 && Date.now() < gaDeadline; round++) {
    let polished = false
    for (const classVars of byClassUnlockVars.values()) {
      if (Date.now() >= gaDeadline) break
      for (let i = 0; i < classVars.length; i++) {
        const va = classVars[i]!
        let sa = assignment.get(va.id)
        if (!sa) continue
        for (let j = i + 1; j < classVars.length; j++) {
          const vb = classVars[j]!
          if (va.subjectName === vb.subjectName) continue
          const sb = assignment.get(vb.id)
          if (!sb || (sa.day === sb.day && sa.period === sb.period)) continue

          assignment.delete(va.id)
          assignment.delete(vb.id)

          const violBeforeA = checkPlacementViolations(va, sa, assignment)
          const spreadBeforeA = spreadCost(va, sa, assignment)
          assignment.set(va.id, sa)
          const violBeforeB = checkPlacementViolations(vb, sb, assignment)
          const spreadBeforeB = spreadCost(vb, sb, assignment)
          assignment.delete(va.id)

          const violAfterA = checkPlacementViolations(va, sb, assignment)
          const spreadAfterA = spreadCost(va, sb, assignment)
          assignment.set(va.id, sb)
          const violAfterB = checkPlacementViolations(vb, sa, assignment)
          const spreadAfterB = spreadCost(vb, sa, assignment)

          const hardBefore = [...violBeforeA, ...violBeforeB].reduce((s, r) => s + violationWeight(r), 0)
          const hardAfter = [...violAfterA, ...violAfterB].reduce((s, r) => s + violationWeight(r), 0)

          if (hardAfter < hardBefore || (hardAfter === hardBefore && spreadAfterA + spreadAfterB < spreadBeforeA + spreadBeforeB)) {
            assignment.set(vb.id, sa)
            sa = sb
            polished = true
          } else {
            assignment.set(va.id, sa)
            assignment.set(vb.id, sb)
          }
        }
      }
    }
    if (!polished) break
  }

  // Convert assignment to TimetableCell[] and collect final remaining violations
  const cells: TimetableCell[] = []
  const finalViolations: string[] = []
  for (const v of variables) {
    const s = assignment.get(v.id)
    if (!s) continue
    assignment.delete(v.id)
    const viols = checkPlacementViolations(v, s, assignment)
    assignment.set(v.id, s)
    for (const r of viols) {
      if (!finalViolations.includes(r)) finalViolations.push(r)
    }
    cells.push({
      gradeName: v.gradeName,
      className: v.className,
      subjectName: v.subjectName,
      personUid: v.personUid,
      teacherName: v.teacherName,
      dayOfWeek: s.day,
      periodNo: s.period,
      weekType: v.weekType,
      locked: v.locked,
      remark: null,
    })
  }

  const scores = scoreTimetableCells(config, cells)
  const elapsedMs = Date.now() - startMs
  const hardCount = finalViolations.filter(v => v.startsWith('H1:') || v.startsWith('H2:') || v.startsWith('H12:')).length

  return {
    success: cells.length === variables.length && hardCount === 0,
    relaxed: relaxedUsed && finalViolations.length > 0,
    message:
      finalViolations.length === 0
        ? `智能排课完成：共排定 ${cells.length} 节课，0 硬冲突（偏好满足 ${scores.bScore} 分，排布质量 ${scores.cScore} 分）`
        : `已完成最佳努力排课：共排定 ${cells.length}/${variables.length} 节课，余 ${finalViolations.length} 项规则提醒可手工微调（偏好满足 ${scores.bScore} 分，排布质量 ${scores.cScore} 分）`,
    bScore: scores.bScore,
    cScore: scores.cScore,
    totalLessons: variables.length,
    assignedCount: cells.length,
    elapsedMs,
    cells,
    violations: finalViolations,
  }
}

export function scoreTimetableCells(config: TimetableConfig, cells: readonly TimetableCell[]): { bScore: number; cScore: number; total: number } {
  if (cells.length === 0) return { bScore: 0, cScore: 0, total: 0 }
  let bScore = 100
  let c1 = 100
  let c2 = 100

  // B1: Teacher daily load variance
  const teacherDayLoad = new Map<string, Map<number, number>>()
  for (const c of cells) {
    if (!c.personUid) continue
    let dm = teacherDayLoad.get(c.personUid)
    if (!dm) { dm = new Map(); teacherDayLoad.set(c.personUid, dm) }
    dm.set(c.dayOfWeek, (dm.get(c.dayOfWeek) ?? 0) + 1)
  }
  for (const dm of teacherDayLoad.values()) {
    let total = 0
    for (const cnt of dm.values()) total += cnt
    const avg = total / config.daysPerWeek
    for (let d = 1; d <= config.daysPerWeek; d++) {
      const load = dm.get(d) ?? 0
      if (load > 4) bScore -= (load - 4) * 3
      bScore -= Math.round(Math.abs(load - avg))
    }
  }

  // B2 & B3: Subject daily limit & period preference
  const classDaySubCount = new Map<string, { count: number; gradeName: string; subjectName: string }>()
  for (const c of cells) {
    const key = `${c.gradeName}||${c.className}||${c.dayOfWeek}||${c.subjectName}`
    const cur = classDaySubCount.get(key)
    if (cur) cur.count += 1
    else classDaySubCount.set(key, { count: 1, gradeName: c.gradeName, subjectName: c.subjectName })

    const rule = lookupSubjectRule(config.subjectRules, c.gradeName, c.subjectName)
    if (rule) {
      const rv = rule.periodRules[`${c.dayOfWeek}|${c.periodNo}`] ?? rule.periodRules[String(c.periodNo)] ?? 'NORMAL'
      if (rv === 'PREFERRED' || rv === 'GUARANTEED') bScore += 2
      else if (rv === 'AVOID') bScore -= 5
      else if (rv === 'FORBIDDEN') bScore -= 15
    }
  }
  for (const item of classDaySubCount.values()) {
    const rule = lookupSubjectRule(config.subjectRules, item.gradeName, item.subjectName)
    const maxDaily = rule && rule.maxDailyClasses > 0 ? rule.maxDailyClasses : 2
    if (item.count > maxDaily) bScore -= (item.count - maxDaily) * 8
  }

  // B4: Soft mutex, teacher follow, and subject mutex groups
  const slotTeachers = new Map<string, Set<string>>()
  const teacherSlots = new Map<string, Set<string>>()
  const classDaySubjects = new Map<string, Set<string>>()
  for (const c of cells) {
    const sk = slotKey(c.dayOfWeek, c.periodNo)
    if (c.personUid) {
      let st = slotTeachers.get(sk)
      if (!st) { st = new Set(); slotTeachers.set(sk, st) }
      st.add(c.personUid)

      let ts = teacherSlots.get(c.personUid)
      if (!ts) { ts = new Set(); teacherSlots.set(c.personUid, ts) }
      ts.add(sk)
    }
    const cdk = `${c.gradeName}||${c.className}||${c.dayOfWeek}`
    let ds = classDaySubjects.get(cdk)
    if (!ds) { ds = new Set(); classDaySubjects.set(cdk, ds) }
    ds.add(c.subjectName)
  }

  for (const mg of config.teacherRules.mutexGroups) {
    if (mg.relationType === 'SOFT') {
      const limit = Math.max(1, mg.maxConcurrent ?? 1)
      for (const present of slotTeachers.values()) {
        const count = mg.personUids.filter(u => present.has(u)).length
        if (count > limit) bScore -= (count - limit) * 10
      }
    } else if (mg.relationType === 'FOLLOW' && mg.leaderUid && mg.followerUid) {
      const lSlots = teacherSlots.get(mg.leaderUid)
      const fSlots = teacherSlots.get(mg.followerUid)
      if (lSlots && fSlots && lSlots.size > 0 && fSlots.size > 0) {
        const maxGap = Math.max(0, mg.followMaxGap ?? 1)
        let ok = false
        for (const ls of lSlots) {
          const [dStr, pStr] = ls.split('|')
          const d = Number(dStr)
          const p = Number(pStr)
          for (let g = 1; g <= maxGap + 1; g++) {
            if (fSlots.has(`${d}|${p + g}`)) { ok = true; break }
          }
          if (ok) break
        }
        if (!ok) bScore -= 12
      }
    }
  }

  for (const smg of config.groups.subjectMutexGroups) {
    for (const [cdk, subs] of classDaySubjects.entries()) {
      const grade = cdk.split('||')[0]!
      if (smg.gradeName && smg.gradeName !== '*' && smg.gradeName !== grade) continue
      const hits = smg.subjects.filter(s => subs.has(s)).length
      if (hits >= 2) bScore -= (hits - 1) * 10
    }
  }

  // C1 & C2: Subject dispersal across days & consecutive limit
  const classSubjectDays = new Map<string, Set<number>>()
  const classSubjectTotal = new Map<string, number>()
  const classSubjectDayPeriods = new Map<string, { gradeName: string; subjectName: string; periods: number[] }>()

  for (const c of cells) {
    const csk = `${c.gradeName}||${c.className}||${c.subjectName}`
    let days = classSubjectDays.get(csk)
    if (!days) { days = new Set(); classSubjectDays.set(csk, days) }
    days.add(c.dayOfWeek)
    classSubjectTotal.set(csk, (classSubjectTotal.get(csk) ?? 0) + 1)

    const csdk = `${csk}||${c.dayOfWeek}`
    let dp = classSubjectDayPeriods.get(csdk)
    if (!dp) { dp = { gradeName: c.gradeName, subjectName: c.subjectName, periods: [] }; classSubjectDayPeriods.set(csdk, dp) }
    dp.periods.push(c.periodNo)
  }

  for (const [csk, total] of classSubjectTotal.entries()) {
    const distinctDays = classSubjectDays.get(csk)?.size ?? 0
    const overlap = total - distinctDays
    if (overlap > 0) c1 -= overlap * 3
  }

  // C4: Uniform day interval spacing across the week (ported from TimetableScorer.java C4 week_spread)
  let c4 = 100
  for (const daysSet of classSubjectDays.values()) {
    if (daysSet.size < 2) continue
    const sortedDays = [...daysSet].sort((a, b) => a - b)
    const idealGap = config.daysPerWeek / sortedDays.length
    for (let i = 1; i < sortedDays.length; i++) {
      const gap = sortedDays[i]! - sortedDays[i - 1]!
      const diff = Math.abs(gap - idealGap)
      if (diff > 0.6) c4 -= Math.round(diff * 2)
    }
  }

  for (const dp of classSubjectDayPeriods.values()) {
    if (dp.periods.length <= 1) continue
    dp.periods.sort((a, b) => a - b)
    const rule = lookupSubjectRule(config.subjectRules, dp.gradeName, dp.subjectName)
    const maxConsec = rule && rule.maxConsecutive > 0 ? rule.maxConsecutive : 2
    let consec = 1
    for (let i = 1; i < dp.periods.length; i++) {
      if (areConsecutiveInSameSegment(config, dp.periods[i - 1]!, dp.periods[i]!)) {
        consec += 1
        if (consec > maxConsec) c2 -= 6
      } else {
        consec = 1
      }
    }
  }

  const finalB = Math.max(0, Math.min(100, bScore))
  const finalC = Math.max(0, Math.min(100, Math.round((c1 + c2 + c4) / 3)))
  return { bScore: finalB, cScore: finalC, total: finalB + finalC }
}

export function inspectCellPlacement(
  config: TimetableConfig,
  cell: TimetableCell,
  day: number,
  period: number,
  board: readonly TimetableCell[],
): { teacherCollisions: string[]; hard: string[]; soft: string[] } {
  const teacherCollisions: string[] = []
  const hard: string[] = []
  const soft: string[] = []

  if (isSlotBlockedForClass(config, cell.gradeName, cell.className, day, period)) {
    hard.push(`${slotLabel(day, period)}为班级禁排/封禁时段`)
  }
  const forcedSub = forcedSubjectForClass(config, cell.gradeName, cell.className, day, period)
  if (forcedSub && forcedSub !== cell.subjectName) {
    hard.push(`${slotLabel(day, period)}已固定排「${forcedSub}」`)
  }
  if (cell.personUid) {
    const tForbid = teacherForbiddenSet(config, cell.personUid)
    if (isTeacherForbiddenAt(tForbid, day, period)) {
      hard.push(`教师 ${cell.teacherName} 在${slotLabel(day, period)}设置了禁排`)
    }
  }

  const rule = lookupSubjectRule(config.subjectRules, cell.gradeName, cell.subjectName)
  if (rule) {
    const rv = rule.periodRules[`${day}|${period}`] ?? rule.periodRules[String(period)] ?? 'NORMAL'
    if (rv === 'FORBIDDEN') hard.push(`学科「${cell.subjectName}」在${slotLabel(day, period)}设为禁排`)
    else if (rv === 'AVOID') soft.push(`学科「${cell.subjectName}」在${slotLabel(day, period)}设为尽量不排`)
  }

  let sameDaySubCount = 0
  const sameSubjectPeriods: number[] = [period]
  const roomCounts = new Map<string, number>()
  const sameClassDaySubjects = new Set<string>([cell.subjectName])
  let teacherDailyCount = 0
  const seenTeacherSimGroupsToday = new Set<string>()

  const cellSimGroup = config.groups.simultaneousGroups.find(
    g => g.subjectName === cell.subjectName && g.classes.some(c => c.gradeName === cell.gradeName && c.className === cell.className),
  )

  for (const other of board) {
    if (other === cell) continue
    const overlap = weekTypesOverlap(cell.weekType, other.weekType)
    if (!overlap) continue

    // H1: Same class + same slot + overlapping weekType collision
    if (
      other.gradeName === cell.gradeName
      && other.className === cell.className
      && other.dayOfWeek === day
      && other.periodNo === period
    ) {
      hard.push(`${slotLabel(day, period)}与本班「${other.subjectName}」节次重叠`)
    }

    const otherInSameSimGroup =
      cellSimGroup
      && other.subjectName === cell.subjectName
      && cellSimGroup.classes.some(c => c.gradeName === other.gradeName && c.className === other.className)

    if (
      cell.personUid
      && other.personUid === cell.personUid
      && other.dayOfWeek === day
      && other.periodNo === period
      && !(other.gradeName === cell.gradeName && other.className === cell.className)
      && !otherInSameSimGroup
    ) {
      teacherCollisions.push(`教师 ${cell.teacherName} 在${slotLabel(day, period)}已有 ${other.gradeName}${other.className} 的「${other.subjectName}」`)
    }

    // H6: Teacher daily load count (count simultaneous groups once per period)
    if (cell.personUid && other.personUid === cell.personUid && other.dayOfWeek === day) {
      const otherSim = config.groups.simultaneousGroups.find(
        g => g.subjectName === other.subjectName && g.classes.some(c => c.gradeName === other.gradeName && c.className === other.className),
      )
      if (otherSim) {
        const gKey = `${otherSim.groupId}|${other.periodNo}`
        if (!seenTeacherSimGroupsToday.has(gKey) && !(cellSimGroup && otherSim.groupId === cellSimGroup.groupId && other.periodNo === period)) {
          seenTeacherSimGroupsToday.add(gKey)
          teacherDailyCount += 1
        }
      } else {
        teacherDailyCount += 1
      }
    }

    if (cell.personUid && other.personUid && other.dayOfWeek === day && other.periodNo === period) {
      for (const mg of config.teacherRules.mutexGroups) {
        if (mg.relationType === 'HARD' && mg.personUids.includes(cell.personUid) && mg.personUids.includes(other.personUid) && cell.personUid !== other.personUid) {
          hard.push(`与硬互斥组「${mg.groupName}」中的教师 ${other.teacherName} 同时段冲突`)
        }
      }
    }

    if (other.dayOfWeek === day && other.periodNo === period) {
      for (const rc of config.roomCaps) {
        if (rc.subjects.includes(cell.subjectName) && rc.subjects.includes(other.subjectName)) {
          roomCounts.set(rc.roomType, (roomCounts.get(rc.roomType) ?? 0) + 1)
        }
      }
    }

    if (other.gradeName === cell.gradeName && other.className === cell.className && other.dayOfWeek === day) {
      sameClassDaySubjects.add(other.subjectName)
      if (other.subjectName === cell.subjectName) {
        sameDaySubCount += 1
        sameSubjectPeriods.push(other.periodNo)
      }
    }
  }

  if (cell.personUid) {
    const rawMaxDaily = Number(config.teacherRules.maxDailyHours[cell.personUid])
    if (Number.isFinite(rawMaxDaily) && rawMaxDaily > 0 && teacherDailyCount + 1 > rawMaxDaily) {
      hard.push(`教师 ${cell.teacherName} 在${dayNames[day]}共 ${teacherDailyCount + 1} 节，超过个人单日上限（${rawMaxDaily} 节）`)
    }
  }

  for (const rc of config.roomCaps) {
    if (rc.maxConcurrentClasses > 0 && rc.subjects.includes(cell.subjectName)) {
      const used = roomCounts.get(rc.roomType) ?? 0
      if (used + 1 > rc.maxConcurrentClasses) {
        hard.push(`专用场地「${rc.roomType}」在${slotLabel(day, period)}超出最大容量（${rc.maxConcurrentClasses}个班）`)
      }
    }
  }

  const maxDaily = rule && rule.maxDailyClasses > 0 ? rule.maxDailyClasses : 2
  if (sameDaySubCount + 1 > maxDaily) {
    soft.push(`「${cell.subjectName}」在${dayNames[day]}将达到 ${sameDaySubCount + 1} 节（超出单日上限 ${maxDaily} 节）`)
  }

  if (sameSubjectPeriods.length > 1) {
    sameSubjectPeriods.sort((a, b) => a - b)
    const maxConsec = rule && rule.maxConsecutive > 0 ? rule.maxConsecutive : 2
    let run = 1
    for (let i = 1; i < sameSubjectPeriods.length; i++) {
      if (areConsecutiveInSameSegment(config, sameSubjectPeriods[i - 1]!, sameSubjectPeriods[i]!)) {
        run += 1
        if (run > maxConsec) {
          soft.push(`「${cell.subjectName}」在${dayNames[day]}连堂达到 ${run} 节（超出连堂上限 ${maxConsec} 节）`)
          break
        }
        if (rule && rule.consecutiveAllowedDays.length > 0 && !rule.consecutiveAllowedDays.includes(day)) {
          soft.push(`「${cell.subjectName}」设置了不允许在${dayNames[day]}连堂`)
          break
        }
      } else {
        run = 1
      }
    }
  }

  for (const smg of config.groups.subjectMutexGroups) {
    if (smg.gradeName && smg.gradeName !== '*' && smg.gradeName !== cell.gradeName) continue
    if (!smg.subjects.includes(cell.subjectName)) continue
    const hits = smg.subjects.filter(s => sameClassDaySubjects.has(s))
    if (hits.length >= 2) {
      soft.push(`触发同天互斥学科组「${smg.groupName}」（${hits.join('、')}同在${dayNames[day]}）`)
    }
  }

  return { teacherCollisions, hard, soft }
}

// Red / Yellow / Green evaluation for swapping or moving a cell inside a class timetable
export function evaluateCandidateSlots(
  config: TimetableConfig,
  allCells: readonly TimetableCell[],
  source: { gradeName: string; className: string; dayOfWeek: number; periodNo: number },
): CandidateSlotEvaluation[] {
  const sourceCell = allCells.find(
    c =>
      c.gradeName === source.gradeName
      && c.className === source.className
      && c.dayOfWeek === source.dayOfWeek
      && c.periodNo === source.periodNo,
  )
  if (!sourceCell) return []

  const baselineScore = scoreTimetableCells(config, allCells).total
  const schedulablePeriods = config.periods.filter(p => p.schedulable).map(p => p.periodNo)
  const results: CandidateSlotEvaluation[] = []

  for (let d = 1; d <= config.daysPerWeek; d++) {
    for (const p of schedulablePeriods) {
      const targetCells = allCells.filter(
        c =>
          c.gradeName === source.gradeName
          && c.className === source.className
          && c.dayOfWeek === d
          && c.periodNo === p
          && weekTypesOverlap(sourceCell.weekType, c.weekType),
      )
      const targetCell = targetCells[0] ?? null

      if (d === source.dayOfWeek && p === source.periodNo) {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'GREEN',
          reasons: ['当前所在节次'],
          scoreDelta: 0,
          targetCell,
        })
        continue
      }

      if (sourceCell.locked) {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'RED',
          reasons: ['当前选中的课程已锁定，请先解锁再调课'],
          scoreDelta: 0,
          targetCell,
        })
        continue
      }

      const lockedTarget = targetCells.find(c => c.locked)
      if (lockedTarget) {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'RED',
          reasons: [`目标节次（${lockedTarget.subjectName}）已锁定`],
          scoreDelta: 0,
          targetCell: lockedTarget,
        })
        continue
      }

      // Simulate move/swap on board (moving all overlapping target cells back to source slot)
      const targetSet = new Set(targetCells)
      const simulated: TimetableCell[] = allCells.map(c => {
        if (c === sourceCell) return { ...c, dayOfWeek: d, periodNo: p }
        if (targetSet.has(c)) return { ...c, dayOfWeek: source.dayOfWeek, periodNo: source.periodNo }
        return c
      })

      const movedSource = simulated[allCells.indexOf(sourceCell)]!
      const evalA = inspectCellPlacement(config, movedSource, d, p, simulated)

      let hardReasons = [...evalA.teacherCollisions, ...evalA.hard]
      let softReasons = [...evalA.soft]

      for (const tc of targetCells) {
        const movedTarget = simulated[allCells.indexOf(tc)]!
        const evalB = inspectCellPlacement(config, movedTarget, source.dayOfWeek, source.periodNo, simulated)
        hardReasons.push(...evalB.teacherCollisions, ...evalB.hard)
        softReasons.push(...evalB.soft)
      }

      // Check if vacating a FORCED slot leaves the forced subject absent at source slot
      const forcedAtSource = forcedSubjectForClass(config, source.gradeName, source.className, source.dayOfWeek, source.periodNo)
      if (forcedAtSource) {
        const stillHasForced = simulated.some(
          c => c.gradeName === source.gradeName && c.className === source.className && c.dayOfWeek === source.dayOfWeek && c.periodNo === source.periodNo && c.subjectName === forcedAtSource,
        )
        if (!stillHasForced) {
          hardReasons.push(`${slotLabel(source.dayOfWeek, source.periodNo)}固定排「${forcedAtSource}」，不能移空或替换`)
        }
      }

      // Check simultaneous group misalignment for movedSource and any swapped targetCells
      const checkSimAlignment = (moved: TimetableCell) => {
        for (const g of config.groups.simultaneousGroups) {
          if (g.classes.length < 2 || g.subjectName !== moved.subjectName) continue
          if (!g.classes.some(c => c.gradeName === moved.gradeName && c.className === moved.className)) continue
          const sigOf = (gradeName: string, className: string) =>
            simulated
              .filter(c => c.gradeName === gradeName && c.className === className && c.subjectName === g.subjectName)
              .map(c => `${c.dayOfWeek}|${c.periodNo}|${c.weekType}`)
              .sort()
              .join(',')
          const ownSig = sigOf(moved.gradeName, moved.className)
          const peer = g.classes.find(c => !(c.gradeName === moved.gradeName && c.className === moved.className) && sigOf(c.gradeName, c.className) !== ownSig)
          if (peer) {
            hardReasons.push(`合班课「${g.subjectName}」调动后与 ${peer.gradeName}${peer.className} 时间错位`)
          }
        }
      }
      checkSimAlignment(movedSource)
      for (const tc of targetCells) checkSimAlignment(simulated[allCells.indexOf(tc)]!)

      const newScore = scoreTimetableCells(config, simulated).total
      const scoreDelta = newScore - baselineScore

      if (hardReasons.length > 0) {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'RED',
          reasons: hardReasons,
          scoreDelta,
          targetCell,
        })
      } else if (softReasons.length > 0) {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'YELLOW',
          reasons: softReasons,
          scoreDelta,
          targetCell,
        })
      } else {
        results.push({
          dayOfWeek: d,
          periodNo: p,
          color: 'GREEN',
          reasons: [
            targetCell
              ? `可与「${targetCell.subjectName}」安全互换（质量分 ${scoreDelta >= 0 ? `+${scoreDelta}` : scoreDelta}）`
              : `可安全移至此空节次（质量分 ${scoreDelta >= 0 ? `+${scoreDelta}` : scoreDelta}）`,
          ],
          scoreDelta,
          targetCell,
        })
      }
    }
  }

  return results
}

function expectedCellCountForAssignment(config: TimetableConfig, a: TimetableConfig['assignments'][number]): number {
  if (a.weeklyHours <= 0) return 0
  const mode = a.singleDoubleMode ?? config.weekMode
  if (mode === 'MIXED' && (a.singleWeekHours !== undefined || a.doubleWeekHours !== undefined)) {
    return Math.max(0, a.singleWeekHours ?? a.weeklyHours) + Math.max(0, a.doubleWeekHours ?? 0)
  }
  if (mode === 'DOUBLE_WEEK') return a.weeklyHours * 2
  return a.weeklyHours
}

export function findPlanConflicts(
  config: TimetableConfig,
  cells: readonly TimetableCell[],
): PlanConflictItem[] {
  const conflicts: PlanConflictItem[] = []
  const schedulablePeriodSet = new Set(config.periods.filter(p => p.schedulable).map(p => p.periodNo))

  // 1. Hours missing / extra compared to config.assignments
  const cellsByKey = new Map<string, TimetableCell[]>()
  for (const c of cells) {
    const k = `${c.gradeName}||${c.className}||${c.subjectName}`
    let list = cellsByKey.get(k)
    if (!list) { list = []; cellsByKey.set(k, list) }
    list.push(c)
  }

  const seenAssignmentKeys = new Set<string>()
  for (const a of config.assignments) {
    const k = `${a.gradeName}||${a.className}||${a.subjectName}`
    seenAssignmentKeys.add(k)
    const expected = expectedCellCountForAssignment(config, a)
    const actualList = cellsByKey.get(k) ?? []
    const actual = actualList.length
    if (actual < expected) {
      conflicts.push({
        kind: 'HOURS_MISSING',
        level: 'ERROR',
        message: `${a.gradeName}${a.className}「${a.subjectName}」少排 ${expected - actual} 节（设置 ${expected} 节，课表仅 ${actual} 节）`,
        gradeName: a.gradeName,
        className: a.className,
        subjectName: a.subjectName,
      })
    } else if (actual > expected) {
      const target = actualList.find(c => !c.locked) ?? actualList[0]
      conflicts.push({
        kind: 'HOURS_EXTRA',
        level: 'ERROR',
        message: `${a.gradeName}${a.className}「${a.subjectName}」多排 ${actual - expected} 节（设置 ${expected} 节，课表有 ${actual} 节）`,
        gradeName: a.gradeName,
        className: a.className,
        subjectName: a.subjectName,
        dayOfWeek: target?.dayOfWeek,
        periodNo: target?.periodNo,
        cellUid: target?.cellUid,
      })
    }
  }

  for (const [k, list] of cellsByKey.entries()) {
    if (seenAssignmentKeys.has(k) || list.length === 0) continue
    const target = list.find(c => !c.locked) ?? list[0]!
    conflicts.push({
      kind: 'HOURS_EXTRA',
      level: 'ERROR',
      message: `${target.gradeName}${target.className}「${target.subjectName}」已从任课设置移除，但课表仍有 ${list.length} 节`,
      gradeName: target.gradeName,
      className: target.className,
      subjectName: target.subjectName,
      dayOfWeek: target.dayOfWeek,
      periodNo: target.periodNo,
      cellUid: target.cellUid,
    })
  }

  // 2. Period removed & per-cell placement inspection
  const seenTeacherCollisionKeys = new Set<string>()
  const seenSoftKeys = new Set<string>()

  for (const cell of cells) {
    if (cell.dayOfWeek < 1 || cell.dayOfWeek > config.daysPerWeek || !schedulablePeriodSet.has(cell.periodNo)) {
      conflicts.push({
        kind: 'PERIOD_REMOVED',
        level: 'ERROR',
        message: `${cell.gradeName}${cell.className}「${cell.subjectName}」排在已取消或不可排的节次（${slotLabel(cell.dayOfWeek, cell.periodNo)}）`,
        gradeName: cell.gradeName,
        className: cell.className,
        subjectName: cell.subjectName,
        dayOfWeek: cell.dayOfWeek,
        periodNo: cell.periodNo,
        cellUid: cell.cellUid,
      })
      continue
    }

    const inspected = inspectCellPlacement(config, cell, cell.dayOfWeek, cell.periodNo, cells)

    for (const msg of inspected.teacherCollisions) {
      const ck = `${cell.personUid ?? ''}|${cell.dayOfWeek}|${cell.periodNo}`
      if (seenTeacherCollisionKeys.has(ck)) continue
      seenTeacherCollisionKeys.add(ck)
      conflicts.push({
        kind: 'TEACHER_COLLISION',
        level: 'ERROR',
        message: `${cell.gradeName}${cell.className}·${cell.subjectName}：${msg}`,
        gradeName: cell.gradeName,
        className: cell.className,
        subjectName: cell.subjectName,
        dayOfWeek: cell.dayOfWeek,
        periodNo: cell.periodNo,
        cellUid: cell.cellUid,
      })
    }

    for (const msg of inspected.hard) {
      conflicts.push({
        kind: 'RULE_HARD',
        level: 'ERROR',
        message: `${cell.gradeName}${cell.className}·${cell.subjectName}：${msg}`,
        gradeName: cell.gradeName,
        className: cell.className,
        subjectName: cell.subjectName,
        dayOfWeek: cell.dayOfWeek,
        periodNo: cell.periodNo,
        cellUid: cell.cellUid,
      })
    }

    for (const msg of inspected.soft) {
      const sk = `${cell.gradeName}|${cell.className}|${cell.dayOfWeek}|${cell.subjectName}|${msg}`
      if (seenSoftKeys.has(sk)) continue
      seenSoftKeys.add(sk)
      conflicts.push({
        kind: 'RULE_SOFT',
        level: 'WARN',
        message: `${cell.gradeName}${cell.className}·${cell.subjectName}：${msg}`,
        gradeName: cell.gradeName,
        className: cell.className,
        subjectName: cell.subjectName,
        dayOfWeek: cell.dayOfWeek,
        periodNo: cell.periodNo,
        cellUid: cell.cellUid,
      })
    }
  }

  // 3. Simultaneous groups alignment
  for (const g of config.groups.simultaneousGroups) {
    if (g.classes.length < 2) continue
    const baseCls = g.classes[0]!
    const baseCells = cells.filter(
      c => c.gradeName === baseCls.gradeName && c.className === baseCls.className && c.subjectName === g.subjectName,
    )
    const baseSig = baseCells
      .map(c => `${c.dayOfWeek}|${c.periodNo}|${c.weekType}`)
      .sort()
      .join(',')

    for (let i = 1; i < g.classes.length; i++) {
      const cls = g.classes[i]!
      const clsCells = cells.filter(
        c => c.gradeName === cls.gradeName && c.className === cls.className && c.subjectName === g.subjectName,
      )
      const clsSig = clsCells
        .map(c => `${c.dayOfWeek}|${c.periodNo}|${c.weekType}`)
        .sort()
        .join(',')
      if (clsSig !== baseSig) {
        const first = clsCells[0] ?? baseCells[0]
        conflicts.push({
          kind: 'SIMULTANEOUS_MISALIGNED',
          level: 'ERROR',
          message: `合班课「${g.subjectName}」在 ${cls.gradeName}${cls.className} 与 ${baseCls.gradeName}${baseCls.className} 的上课时间未对齐`,
          gradeName: cls.gradeName,
          className: cls.className,
          subjectName: g.subjectName,
          dayOfWeek: first?.dayOfWeek,
          periodNo: first?.periodNo,
          cellUid: first?.cellUid,
        })
      }
    }
  }

  // 4. Missing FORCED fixed slots (e.g. a forced lesson was removed or moved away)
  const allClasses = new Map<string, { gradeName: string; className: string }>()
  for (const a of config.assignments) {
    const k = `${a.gradeName}||${a.className}`
    if (!allClasses.has(k)) allClasses.set(k, { gradeName: a.gradeName, className: a.className })
  }
  for (const c of cells) {
    const k = `${c.gradeName}||${c.className}`
    if (!allClasses.has(k)) allClasses.set(k, { gradeName: c.gradeName, className: c.className })
  }
  for (const f of config.fixedSlots) {
    if (f.action !== 'FORCED' || !f.subjectName) continue
    for (const cls of allClasses.values()) {
      if ((f.gradeName !== '*' && f.gradeName !== cls.gradeName) || (f.className !== '*' && f.className !== cls.className)) continue
      const hasAssignment = config.assignments.some(
        a => a.gradeName === cls.gradeName && a.className === cls.className && a.subjectName === f.subjectName && a.weeklyHours > 0,
      )
      if (!hasAssignment) continue
      const hasForcedCell = cells.some(
        c => c.gradeName === cls.gradeName && c.className === cls.className && c.dayOfWeek === f.dayOfWeek && c.periodNo === f.periodNo && c.subjectName === f.subjectName,
      )
      if (!hasForcedCell) {
        conflicts.push({
          kind: 'RULE_HARD',
          level: 'ERROR',
          message: `${cls.gradeName}${cls.className} 在${slotLabel(f.dayOfWeek, f.periodNo)}固定排「${f.subjectName}」，但当前课表该节未排此课`,
          gradeName: cls.gradeName,
          className: cls.className,
          subjectName: f.subjectName,
          dayOfWeek: f.dayOfWeek,
          periodNo: f.periodNo,
        })
      }
    }
  }

  const kindOrder: Record<PlanConflictItem['kind'], number> = {
    TEACHER_COLLISION: 1,
    PERIOD_REMOVED: 2,
    HOURS_MISSING: 3,
    HOURS_EXTRA: 4,
    SIMULTANEOUS_MISALIGNED: 5,
    RULE_HARD: 6,
    RULE_SOFT: 7,
  }
  conflicts.sort((a, b) => {
    if (a.level !== b.level) return a.level === 'ERROR' ? -1 : 1
    return kindOrder[a.kind] - kindOrder[b.kind]
  })

  return conflicts
}
