import type { PlatformDatabase } from './database.js'
import { readRegion } from './regions.js'
import { isSchoolIdentifierScheme, type SchoolIdentifier, type SchoolIdentifierScheme, type SchoolSource } from './schools.js'

export interface SchoolImportRow {
  source: SchoolSource
  name: string
  identifiers: SchoolIdentifier[]
}

type IssueCode = 'missing-identifiers' | 'name-only' | 'identity-conflict' |
  'source-conflict' | 'batch-code-conflict' | 'multiple-codes-for-scheme'

interface PreviewIssue {
  code: IssueCode
  rowNumbers?: number[]
  scheme?: SchoolIdentifierScheme
  values?: string[]
}

interface PreviewRecord extends SchoolImportRow {
  rowNumbers: number[]
  status: 'matched' | 'needs-review' | 'unmatched'
  schoolUid: string | null
  displayCode: string | null
  identityCandidateUids: string[]
  nameCandidateUids: string[]
  issues: PreviewIssue[]
}

interface SchoolImportPreview {
  regionUid: string
  preferredScheme: SchoolIdentifierScheme
  summary: {
    inputRows: number
    duplicateRows: number
    matched: number
    needsReview: number
    unmatched: number
  }
  records: PreviewRecord[]
}

interface StagedRecord extends SchoolImportRow {
  rowNumbers: number[]
  identityCandidates: string[]
  issues: PreviewIssue[]
}

function record(value: unknown, location: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(location + ' must be an object')
  }
  return value as Record<string, unknown>
}

function text(value: unknown, location: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(location + ' must be nonempty text')
  }
  return value
}

function sourceKey({ system, table, id }: SchoolSource): string {
  return JSON.stringify([system, table, id])
}

function identifierKey({ scheme, value }: SchoolIdentifier): string {
  return JSON.stringify([scheme, value])
}

function nameKey(name: string): string {
  return name.replace(/\s+/gu, '')
}

function addToGroup<T>(groups: Map<string, T[]>, key: string, value: T): void {
  const group = groups.get(key)
  if (group) group.push(value)
  else groups.set(key, [value])
}

function parseRows(rows: unknown[]): SchoolImportRow[] {
  return rows.map((raw, index) => {
    const path = 'rows[' + index + ']'
    const row = record(raw, path)
    const source = record(row.source, path + '.source')
    const name = text(row.name, path + '.name')
    if (!Array.isArray(row.identifiers)) throw new Error(path + '.identifiers must be an array')
    const identifiers = new Map<string, SchoolIdentifier>()
    for (const [position, rawIdentifier] of row.identifiers.entries()) {
      const field = path + '.identifiers[' + position + ']'
      const identifier = record(rawIdentifier, field)
      if (!isSchoolIdentifierScheme(identifier.scheme)) throw new Error(field + '.scheme is unknown')
      const code = { scheme: identifier.scheme, value: text(identifier.value, field + '.value') }
      identifiers.set(identifierKey(code), code)
    }
    const sortedIdentifiers = [...identifiers].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([, identifier]) => identifier)
    return {
      source: {
        system: text(source.system, path + '.source.system'),
        table: text(source.table, path + '.source.table'),
        id: text(source.id, path + '.source.id'),
      },
      name,
      identifiers: sortedIdentifiers,
    }
  })
}

function positions(entries: StagedRecord[]): number[] {
  return entries.flatMap(entry => entry.rowNumbers).sort((a, b) => a - b)
}

function buildPreview(db: PlatformDatabase, input: unknown): SchoolImportPreview {
  const envelope = record(input, 'package')
  const regionUid = text(envelope.regionUid, 'package.regionUid')
  const region = readRegion(db)
  if (!region || regionUid !== region.uid) throw new Error('Package region does not match the initialized region')
  if (!Array.isArray(envelope.rows)) throw new Error('package.rows must be an array')
  const rows = parseRows(envelope.rows)

  const identifierOwner = new Map<string, string>()
  const codesBySchool = new Map<string, SchoolIdentifier[]>()
  const codes = db.prepare<[], SchoolIdentifier & { schoolUid: string }>(`
    SELECT school_uid AS schoolUid, scheme, value
    FROM org_school_identifiers ORDER BY school_uid, scheme, value
  `).all()
  for (const { schoolUid, scheme, value } of codes) {
    const code = { scheme, value }
    identifierOwner.set(identifierKey(code), schoolUid)
    addToGroup(codesBySchool, schoolUid, code)
  }

  const sourceOwner = new Map(db.prepare<[], SchoolSource & { schoolUid: string }>(`
    SELECT source_system AS system, source_table AS [table], source_id AS id, target_uid AS schoolUid
    FROM migration_school_id_map
  `).all().map(source => [sourceKey(source), source.schoolUid]))
  const names = new Map<string, string[]>()
  for (const school of db.prepare<[], { uid: string; name: string }>(
    'SELECT school_uid AS uid, name FROM org_schools ORDER BY school_uid',
  ).all()) {
    addToGroup(names, nameKey(school.name), school.uid)
  }

  const entries = new Map<string, StagedRecord>()
  const bySource = new Map<string, StagedRecord[]>()
  const byCode = new Map<string, { identifier: SchoolIdentifier; records: StagedRecord[] }>()
  const bySchool = new Map<string, StagedRecord[]>()
  for (const [index, row] of rows.entries()) {
    const source = sourceKey(row.source)
    const signature = JSON.stringify([source, row.name, row.identifiers])
    const repeated = entries.get(signature)
    if (repeated) {
      repeated.rowNumbers.push(index + 1)
      continue
    }

    const candidates = new Set<string>()
    const owner = sourceOwner.get(source)
    if (owner) candidates.add(owner)
    for (const code of row.identifiers) {
      const school = identifierOwner.get(identifierKey(code))
      if (school) candidates.add(school)
    }
    const identityCandidates = [...candidates].sort()
    const entry = { ...row, rowNumbers: [index + 1], identityCandidates, issues: [] }
    entries.set(signature, entry)
    addToGroup(bySource, source, entry)
    for (const identifier of row.identifiers) {
      const key = identifierKey(identifier)
      const group = byCode.get(key)
      if (group) group.records.push(entry)
      else byCode.set(key, { identifier, records: [entry] })
    }
    if (identityCandidates.length === 1) addToGroup(bySchool, identityCandidates[0], entry)
  }

  for (const group of bySource.values()) {
    if (group.length < 2) continue
    const rowNumbers = positions(group)
    for (const entry of group) entry.issues.push({ code: 'source-conflict', rowNumbers })
  }

  for (const { identifier, records: group } of byCode.values()) {
    if (group.length < 2) continue
    const [first] = group
    const sameTarget = first.identityCandidates.length === 1 && group.every(entry =>
      entry.identityCandidates.length === 1 && entry.identityCandidates[0] === first.identityCandidates[0])
    if (sameTarget) continue

    const rowNumbers = positions(group)
    for (const entry of group) {
      entry.issues.push({ code: 'batch-code-conflict', rowNumbers, scheme: identifier.scheme, values: [identifier.value] })
    }
  }

  const proposedCodes = new Map<string, SchoolIdentifier[]>()
  for (const [uid, group] of bySchool) {
    proposedCodes.set(uid, [...(codesBySchool.get(uid) ?? []), ...group.flatMap(entry => entry.identifiers)])
  }

  const records: PreviewRecord[] = [...entries.values()].map(entry => {
    const { identityCandidates, issues, ...row } = entry
    const nameCandidateUids = names.get(nameKey(row.name)) ?? []
    if (row.identifiers.length === 0) issues.push({ code: 'missing-identifiers' })
    if (identityCandidates.length > 1) issues.push({ code: 'identity-conflict' })
    if (identityCandidates.length === 0 && nameCandidateUids.length > 0) issues.push({ code: 'name-only' })

    const target = identityCandidates.length === 1 ? identityCandidates[0] : null
    const byScheme = new Map<SchoolIdentifierScheme, Set<string>>()
    const relatedCodes = target ? proposedCodes.get(target) ?? row.identifiers : row.identifiers
    for (const { scheme, value } of relatedCodes) {
      const values = byScheme.get(scheme) ?? new Set<string>()
      values.add(value)
      byScheme.set(scheme, values)
    }
    for (const [scheme, values] of byScheme) {
      if (values.size > 1) issues.push({ code: 'multiple-codes-for-scheme', scheme, values: [...values].sort() })
    }

    const schoolUid = issues.length === 0 ? target : null
    const preferredCodes = schoolUid
      ? (codesBySchool.get(schoolUid) ?? []).filter(code => code.scheme === region.preferredSchoolScheme)
      : []
    return {
      ...row, identityCandidateUids: identityCandidates, nameCandidateUids, issues, schoolUid,
      status: issues.length > 0 ? 'needs-review' : schoolUid ? 'matched' : 'unmatched',
      displayCode: preferredCodes.length === 1 ? preferredCodes[0].value : null,
    }
  })

  return {
    regionUid,
    preferredScheme: region.preferredSchoolScheme,
    summary: {
      inputRows: rows.length,
      duplicateRows: rows.length - records.length,
      matched: records.filter(entry => entry.status === 'matched').length,
      needsReview: records.filter(entry => entry.status === 'needs-review').length,
      unmatched: records.filter(entry => entry.status === 'unmatched').length,
    },
    records,
  }
}

export function buildSchoolImportPreview(db: PlatformDatabase, input: unknown): SchoolImportPreview {
  return db.transaction(() => buildPreview(db, input))()
}
