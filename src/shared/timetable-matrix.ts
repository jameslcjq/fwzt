import { isTeacherForbiddenAt, teacherForbiddenSet } from './timetable-check.js'
import type {
  SimultaneousGroupItem,
  TeachingAssignmentItem,
  TimetableConfig,
} from './timetable-types.js'

export interface ParsedPasteCell {
  name: string
  hours?: number
}

export interface SimpleTeacher {
  personUid: string
  name: string
}

export interface MatchedPasteCell {
  status: 'empty' | 'matched' | 'ambiguous' | 'notFound'
  rawName: string
  personUid?: string
  teacherName?: string
  candidates?: SimpleTeacher[]
  hours?: number
}

export interface TeacherWorkloadItem {
  personUid: string
  teacherName: string
  totalHours: number
  availableSlots: number
  overloaded: boolean
  classes: { gradeName: string; className: string; subjectName: string; weeklyHours: number }[]
}

function normalizeNameText(raw: string): string {
  // Trim standard whitespace and full-width spaces (U+3000)
  return raw.replace(/^[\s\u3000]+|[\s\u3000]+$/g, '')
}

/**
 * Parse a clipboard block pasted from Excel/WPS (TSV: rows separated by newline, columns by tab).
 * Supports cells like "张三", "　张三　", or "张三 5" / "张三·5" / "张三(5)" where trailing integer is weeklyHours.
 */
export function parsePastedBlock(text: string): ParsedPasteCell[][] {
  if (!text) return []
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rawLines = normalized.split('\n')
  // Drop trailing empty lines that Excel appends on copy
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  return rawLines.map(line =>
    line.split('\t').map(rawCell => {
      const cleaned = normalizeNameText(rawCell)
      if (!cleaned) return { name: '' }
      // Match trailing number separated by space, full-width space, middle dot, slash, or parentheses
      const match = /^(.+?)[\s\u3000·/（(]+(\d{1,2})\s*节?[）)]?$/.exec(cleaned)
      if (match) {
        const name = normalizeNameText(match[1]!)
        const hours = Number(match[2])
        if (name && Number.isInteger(hours) && hours > 0 && hours <= 40) {
          return { name, hours }
        }
      }
      return { name: cleaned }
    }),
  )
}

/**
 * Match parsed paste cells against school's active teachers by exact normalized name.
 * Returns matched / ambiguous (shared name) / notFound / empty per cell.
 */
export function matchTeacherNames(
  rows: readonly (readonly ParsedPasteCell[])[],
  teachers: readonly SimpleTeacher[],
): MatchedPasteCell[][] {
  const byName = new Map<string, SimpleTeacher[]>()
  for (const t of teachers) {
    const key = normalizeNameText(t.name)
    if (!key) continue
    let list = byName.get(key)
    if (!list) { list = []; byName.set(key, list) }
    list.push(t)
  }

  return rows.map(row =>
    row.map(cell => {
      const name = normalizeNameText(cell.name)
      if (!name) {
        return { status: 'empty', rawName: '', ...(cell.hours !== undefined ? { hours: cell.hours } : {}) }
      }
      const hits = byName.get(name)
      if (!hits || hits.length === 0) {
        return {
          status: 'notFound',
          rawName: name,
          ...(cell.hours !== undefined ? { hours: cell.hours } : {}),
        }
      }
      if (hits.length > 1) {
        return {
          status: 'ambiguous',
          rawName: name,
          candidates: hits,
          ...(cell.hours !== undefined ? { hours: cell.hours } : {}),
        }
      }
      return {
        status: 'matched',
        rawName: name,
        personUid: hits[0]!.personUid,
        teacherName: hits[0]!.name,
        ...(cell.hours !== undefined ? { hours: cell.hours } : {}),
      }
    }),
  )
}

/**
 * Compute each teacher's effective weekly workload (merging simultaneous groups),
 * available slots (subtracting personal & research-group forbidden slots and daily cap),
 * and overload flag. Overloaded teachers are sorted first, then by totalHours descending.
 */
export function teacherWorkload(
  assignments: readonly TeachingAssignmentItem[],
  simultaneousGroups: readonly SimultaneousGroupItem[],
  config: Pick<TimetableConfig, 'daysPerWeek' | 'periods' | 'teacherRules'>,
): TeacherWorkloadItem[] {
  const schedulablePeriods = config.periods.filter(p => p.schedulable).map(p => p.periodNo)

  const simGroupByClassSubject = new Map<string, string>()
  for (const g of simultaneousGroups) {
    for (const c of g.classes) {
      simGroupByClassSubject.set(`${c.gradeName}||${c.className}||${g.subjectName}`, g.groupId)
    }
  }

  const byTeacher = new Map<
    string,
    {
      personUid: string
      teacherName: string
      totalHours: number
      seenSimGroups: Map<string, number>
      classes: { gradeName: string; className: string; subjectName: string; weeklyHours: number }[]
    }
  >()

  for (const a of assignments) {
    if (!a.personUid || a.weeklyHours <= 0) continue
    let entry = byTeacher.get(a.personUid)
    if (!entry) {
      entry = {
        personUid: a.personUid,
        teacherName: a.teacherName || a.personUid,
        totalHours: 0,
        seenSimGroups: new Map(),
        classes: [],
      }
      byTeacher.set(a.personUid, entry)
    }
    entry.classes.push({
      gradeName: a.gradeName,
      className: a.className,
      subjectName: a.subjectName,
      weeklyHours: a.weeklyHours,
    })

    const simId = simGroupByClassSubject.get(`${a.gradeName}||${a.className}||${a.subjectName}`)
    if (simId) {
      const prev = entry.seenSimGroups.get(simId) ?? 0
      if (a.weeklyHours > prev) {
        entry.totalHours += a.weeklyHours - prev
        entry.seenSimGroups.set(simId, a.weeklyHours)
      }
    } else {
      entry.totalHours += a.weeklyHours
    }
  }

  const result: TeacherWorkloadItem[] = []
  const pseudoConfig = { teacherRules: config.teacherRules } as TimetableConfig

  for (const info of byTeacher.values()) {
    const forbidden = teacherForbiddenSet(pseudoConfig, info.personUid)
    const maxDaily = config.teacherRules.maxDailyHours[info.personUid] ?? schedulablePeriods.length
    let availableSlots = 0
    for (let d = 1; d <= config.daysPerWeek; d++) {
      let dayAvail = 0
      for (const p of schedulablePeriods) {
        if (!isTeacherForbiddenAt(forbidden, d, p)) dayAvail += 1
      }
      availableSlots += Math.min(dayAvail, maxDaily)
    }
    result.push({
      personUid: info.personUid,
      teacherName: info.teacherName,
      totalHours: info.totalHours,
      availableSlots,
      overloaded: info.totalHours > availableSlots,
      classes: info.classes,
    })
  }

  return result.sort((a, b) => {
    if (a.overloaded !== b.overloaded) return a.overloaded ? -1 : 1
    if (a.totalHours !== b.totalHours) return b.totalHours - a.totalHours
    return a.teacherName.localeCompare(b.teacherName, 'zh')
  })
}
