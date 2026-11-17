import type { PlatformDatabase } from '../database.js'
import { activeBureauSchool, bureauReportRows, withBureauReadConnection, type BureauReportView } from './report-read-source.js'

export type ArchiveStatus = 'none' | 'submitted' | 'closed'

export function archiveStatus(report: { periodStatus: string | null } | null): ArchiveStatus {
  if (!report) return 'none'
  return report.periodStatus?.trim().toLowerCase() === 'closed' ? 'closed' : 'submitted'
}

export function summarizeMonthlyStatus(statuses: readonly ArchiveStatus[]) {
  let submittedSchools = 0
  let closedSchools = 0
  for (const status of statuses) {
    if (status === 'submitted') submittedSchools++
    if (status === 'closed') closedSchools++
  }
  const totalSchools = statuses.length
  const archivedSchools = closedSchools + submittedSchools
  const ratio = (count: number) => totalSchools ? Number(((count / totalSchools) * 100).toFixed(1)) : 0
  return {
    totalSchools, archivedSchools, submittedSchools, closedSchools,
    missingArchiveSchools: totalSchools - archivedSchools,
    archiveRate: ratio(archivedSchools), closeRate: ratio(closedSchools),
  }
}

export function bureauMonthsEndingAt(month: string, count: number) {
  const last = Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1
  const first = last - count + 1
  if (first < 0) return null
  return Array.from({ length: count }, (_, offset) => {
    const index = first + offset
    return String(Math.floor(index / 12)).padStart(4, '0') + '-' + String(index % 12 + 1).padStart(2, '0')
  })
}

interface StatusRow {
  schoolUid: string
  schoolName: string
  codesJson: string
  monthIndex: number
  reportUid: string | null
  periodStatus: string | null
}

type SchoolHistory = {
  schoolUid: string; schoolName: string; schoolCodes: string[]
  statusHistory: { month: string; status: ArchiveStatus; reportUid: string | null }[]
}

function readMatrix(db: PlatformDatabase, months: readonly string[], view: BureauReportView) {
  const rows = db.prepare<[string], StatusRow>(`
    WITH roster AS MATERIALIZED (
      SELECT s.school_uid AS schoolUid, s.name AS schoolName, (
        SELECT json_group_array(value) FROM (
          SELECT value FROM org_school_identifiers
          WHERE school_uid = s.school_uid AND scheme = 'bureau_code' ORDER BY value
        )
      ) AS codesJson
      FROM org_schools AS s
      WHERE ${activeBureauSchool(db)}
    )
    SELECT s.*, m.key AS monthIndex, r.report_uid AS reportUid,
           json_extract(r.original_payload, '$.period_status') AS periodStatus
    FROM roster AS s CROSS JOIN json_each(?) AS m
    LEFT JOIN (${bureauReportRows(db, view)}) AS r ON r.school_uid = s.schoolUid AND r.month = m.value
    ORDER BY json_extract(s.codesJson, '$[0]'), s.schoolUid, m.key
  `).iterate(JSON.stringify(months))
  const schools = new Map<string, SchoolHistory>()
  const statuses = months.map((): ArchiveStatus[] => [])
  for (const { schoolUid, schoolName, codesJson, monthIndex, reportUid, periodStatus } of rows) {
    let school = schools.get(schoolUid)
    if (!school) {
      const schoolCodes: unknown = JSON.parse(codesJson)
      if (!Array.isArray(schoolCodes) || !schoolCodes.every(code => typeof code === 'string')) {
        throw new Error('Invalid bureau school codes')
      }
      school = { schoolUid, schoolName, schoolCodes, statusHistory: [] }
      schools.set(schoolUid, school)
    }
    const status = archiveStatus(reportUid === null ? null : { periodStatus })
    school.statusHistory.push({ month: months[monthIndex], status, reportUid })
    statuses[monthIndex].push(status)
  }
  return {
    months,
    stats: months.map((month, index) => ({ month, ...summarizeMonthlyStatus(statuses[index]) })),
    schools: [...schools.values()],
  }
}

export function readBureauStatusMatrix(db: PlatformDatabase, months: readonly string[], view: BureauReportView = 'archive') {
  return withBureauReadConnection(db, reader => readMatrix(reader, months, view))
}

export function readBureauMonthlyStatus(db: PlatformDatabase, month: string, view: BureauReportView = 'archive') {
  const { stats, schools } = readBureauStatusMatrix(db, [month], view)
  const { month: selectedMonth, ...summary } = stats[0]
  return {
    month: selectedMonth, summary,
    schools: schools.map(({ statusHistory: [{ reportUid, status }], ...school }) => ({ ...school, reportUid, status })),
  }
}
