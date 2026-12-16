import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { localText } from '../travel/applications.js'
import { normalizeSchoolStage, numericControlKeys, toggleControlKeys } from './fields.js'
import type { Controls, SubmissionMeta } from './validation.js'

// Fund annual report collection. One roster per collection year (= current year - 1), schools fill key figures, the
// desktop software pulls the latest submission per school (merge groups summed into their centre) and can write back.
// Merge groups are data (fund_schools.merge_center / is_center), edited by the region administrator; there are no built-in groups.
export interface FundSchool {
  uid: string; year: number; unit_name: string; fill_code: string; school_uid: string | null; school_code: string | null; stage: string | null
  merge_center: string | null; is_center: number; contact: string | null; staff_count: number | null; active: number; collect_enabled: number; collect_scope: string; created_at: string
}
export interface RosterEntry {
  unitName: string; isCenter?: boolean; schoolCode?: string | null; stage?: string | null; contact?: string | null; staffCount?: number | null
  mergeCenter?: string | null; collectEnabled?: boolean; collectScope?: 'full' | 'people'; schoolUid?: string | null
}
interface SubmissionRow {
  rowid: number; fund_school_uid: string; year: number; payload_json: string; filler_name: string | null; filler_phone: string | null; note: string | null
  version: number; created_at: string; source: string; unit_name: string; merge_center: string | null; is_center: number; stage: string | null; collect_scope: string
}

export const compactName = (value: unknown) => String(value ?? '').replace(/\s+/g, '').trim()
const parse = (text: string): Record<string, unknown> => { try { const value: unknown = JSON.parse(text); return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {} } catch { return {} } }

export function createFundService(db: PlatformDatabase, now: () => number, secrets: { apiToken?: string; schoolTokenSecret?: string } = {}) {
  const collectionYear = () => new Date(now()).getFullYear() - 1
  const stamp = () => localText(now())
  const newFillCode = () => randomBytes(16).toString('hex')

  // ---- tokens: the operator token, and per-school tokens `sch.<unit name>.<signature>` (same derivation as the legacy service)
  const tokenSecret = () => secrets.schoolTokenSecret || (secrets.apiToken ? createHmac('sha256', 'gznb-school-token-v1').update(secrets.apiToken).digest('hex') : '')
  const signature = (name: string) => createHmac('sha256', tokenSecret()).update('school:' + compactName(name)).digest('hex').slice(0, 40)
  const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y) }
  const issueSchoolToken = (unitName: string) => {
    const name = compactName(unitName)
    return name && tokenSecret() ? `sch.${Buffer.from(name, 'utf8').toString('base64url')}.${signature(name)}` : ''
  }
  type Scope = { role: 'operator' } | { role: 'school'; unitName: string }
  function readToken(token: string): Scope | null {
    if (secrets.apiToken && safeEqual(token, secrets.apiToken)) return { role: 'operator' }
    const match = /^sch\.([A-Za-z0-9_-]+)\.([0-9a-f]{40})$/.exec(token)
    if (!match || !tokenSecret()) return null
    const name = compactName(Buffer.from(match[1], 'base64url').toString('utf8'))
    return name && safeEqual(match[2], signature(name)) ? { role: 'school', unitName: name } : null
  }
  const allows = (scope: Scope, unitName: string) => scope.role === 'operator' || compactName(unitName) === scope.unitName

  // ---- roster
  const byName = db.prepare<[number, string], FundSchool>('SELECT * FROM fund_schools WHERE year = ? AND unit_name = ?')
  const byUid = db.prepare<[string], FundSchool>('SELECT * FROM fund_schools WHERE uid = ?')
  const orgByCode = db.prepare<[string], string>(
    "SELECT DISTINCT i.school_uid FROM org_school_identifiers i JOIN org_schools s ON s.school_uid = i.school_uid WHERE i.value = ? AND s.status <> 'inactive'",
  ).pluck()
  const orgByName = db.prepare<[string], string>(
    "SELECT school_uid FROM org_schools WHERE REPLACE(name, ' ', '') = ? AND status <> 'inactive'",
  ).pluck()
  function resolvePlatformSchoolUid(entry: RosterEntry, name: string): string | null {
    if (entry.schoolUid) return entry.schoolUid
    const code = typeof entry.schoolCode === 'string' ? entry.schoolCode.trim() : ''
    if (code) {
      const byCode = orgByCode.all(code)
      if (byCode.length === 1) return byCode[0]!
    }
    const byCompactName = orgByName.all(compactName(name))
    if (byCompactName.length === 1) return byCompactName[0]!
    return null
  }
  function upsert(year: number, entry: RosterEntry, options: { allowCreate: boolean; allowReactivate: boolean }): FundSchool | null {
    const name = String(entry.unitName ?? '').trim()
    if (!name) throw new Error('学校名称不能为空')
    const resolvedSchoolUid = resolvePlatformSchoolUid(entry, name)
    const merge = Object.hasOwn(entry, 'mergeCenter') ? (entry.mergeCenter ? String(entry.mergeCenter).trim() || null : null) : undefined
    const staff = Number.isFinite(Number(entry.staffCount)) && Number(entry.staffCount) > 0 ? Math.round(Number(entry.staffCount)) : null
    const existing = byName.get(year, name)
    if (existing) {
      if (!existing.active && !options.allowReactivate) return null
      const nextMerge = merge === undefined ? existing.merge_center : merge
      const enabled = entry.collectEnabled !== undefined ? Number(entry.collectEnabled) : existing.collect_enabled
      db.prepare('UPDATE fund_schools SET school_code = COALESCE(?, school_code), stage = COALESCE(?, stage), merge_center = ?, is_center = ?, contact = ?, staff_count = COALESCE(?, staff_count), collect_enabled = ?, collect_scope = ?, school_uid = COALESCE(?, school_uid)'
        + (options.allowReactivate ? ', active = 1' : '') + ' WHERE uid = ?')
        .run(entry.schoolCode ?? null, entry.stage ?? null, nextMerge, merge === undefined ? existing.is_center : Number(Boolean(entry.isCenter)), entry.contact || null, staff, enabled, entry.collectScope ?? existing.collect_scope, resolvedSchoolUid, existing.uid)
      return byUid.get(existing.uid) ?? null
    }
    if (!options.allowCreate) return null
    const uid = 'fund_' + randomUUID()
    db.prepare('INSERT INTO fund_schools (uid, year, unit_name, fill_code, school_uid, school_code, stage, merge_center, is_center, contact, staff_count, active, collect_enabled, collect_scope, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
      .run(uid, year, name, newFillCode(), resolvedSchoolUid, entry.schoolCode ?? null, entry.stage ?? null, merge ?? null, Number(Boolean(entry.isCenter)), entry.contact || null, staff,
        entry.collectEnabled !== undefined ? Number(entry.collectEnabled) : merge ? 1 : 0, entry.collectScope ?? 'full', stamp())
    return byUid.get(uid) ?? null
  }

  // Validate the whole list first, write in one transaction: any invalid entry rejects the batch.
  function syncRoster(entries: unknown, options: { allowCreate: boolean; allowReactivate: boolean }, year = collectionYear()) {
    if (!Array.isArray(entries) || entries.length === 0) throw new Error('名单为空')
    const seen = new Set<string>()
    const list: RosterEntry[] = []
    entries.forEach((item: unknown, index) => {
      if (item === null || typeof item !== 'object') throw new Error(`名单第 ${index + 1} 项格式不正确`)
      const raw = item as Record<string, unknown>
      const name = String(raw.unitName ?? raw.unit_name ?? '').trim()
      if (!name) throw new Error(`名单第 ${index + 1} 项缺少学校名称`)
      if (seen.has(name)) return
      seen.add(name)
      const entry: RosterEntry = { unitName: name, isCenter: Boolean(raw.isCenter ?? raw.is_center), schoolCode: (raw.schoolCode ?? raw.school_code ?? null) as string | null,
        stage: (raw.stage ?? raw.schoolStage ?? raw.school_stage ?? null) as string | null, contact: (raw.contact ?? null) as string | null, staffCount: (raw.staffCount ?? raw.staff_count ?? null) as number | null }
      if (Object.hasOwn(raw, 'mergeCenter') || Object.hasOwn(raw, 'merge_center')) entry.mergeCenter = (raw.mergeCenter ?? raw.merge_center ?? null) as string | null
      if (Object.hasOwn(raw, 'collectEnabled')) entry.collectEnabled = Boolean(raw.collectEnabled)
      if (raw.collectScope === 'full' || raw.collectScope === 'people') entry.collectScope = raw.collectScope
      list.push(entry)
    })
    return db.transaction(() => {
      const schools: FundSchool[] = []
      const ignoredUnitNames: string[] = []
      for (const entry of list) { const school = upsert(year, entry, options); if (school) schools.push(school); else ignoredUnitNames.push(entry.unitName) }
      return { year, schools, ignoredUnitNames }
    })()
  }

  const orderBy = "ORDER BY COALESCE(stage, ''), merge_center IS NULL, merge_center, is_center DESC, unit_name"
  function listSchools(year: number, options: { includeInactive?: boolean; collectableOnly?: boolean } = {}) {
    return db.prepare<[number], FundSchool>(`SELECT * FROM fund_schools WHERE year = ? ${options.includeInactive ? '' : 'AND active = 1'} ${options.collectableOnly ? 'AND collect_enabled = 1' : ''} ${orderBy}`).all(year)
  }
  const activeByName = (year: number, unitName: string) =>
    db.prepare<[number, string], FundSchool>("SELECT * FROM fund_schools WHERE year = ? AND active = 1 AND REPLACE(unit_name, ' ', '') = ?").get(year, compactName(unitName))

  // Collection flag: the scope is per merge group (one scope for the whole group), the on/off switch is per school.
  function setCollect(uid: string, change: { enabled: boolean; scope?: 'full' | 'people' }) {
    const school = byUid.get(uid)
    if (!school) return null
    if (!school.active && change.enabled) throw new Error('已停用的学校不能开启采集，请先恢复启用')
    const scope = change.scope ?? (school.collect_scope === 'people' ? 'people' : 'full')
    db.transaction(() => {
      if (school.merge_center) {
        db.prepare('UPDATE fund_schools SET collect_scope = ? WHERE year = ? AND active = 1 AND merge_center = ?').run(scope, school.year, school.merge_center)
        db.prepare('UPDATE fund_schools SET collect_enabled = ? WHERE uid = ?').run(Number(change.enabled), uid)
      } else db.prepare('UPDATE fund_schools SET collect_enabled = ?, collect_scope = ? WHERE uid = ?').run(Number(change.enabled), scope, uid)
    })()
    return byUid.get(uid) ?? null
  }

  // Roster changes and submissions share one monotonic sequence, including across collection years.
  const nextChangeId = db.prepare<[], number>(`
    SELECT 1 + max(
      coalesce((SELECT max(rowid) FROM fund_submissions), 0),
      coalesce((SELECT max(json_extract(extra_json, '$.mergeChangeId')) FROM fund_schools), 0)
    )`).pluck()

  function setActive(uid: string, active: boolean) {
    return db.transaction(() => {
      const school = byUid.get(uid)
      if (!school || Boolean(school.active) === active) return school ?? null
      if (!active && school.merge_center && school.collect_enabled) {
        // Mark all members so the surviving group can be delivered with its corrected totals.
        const changeId = nextChangeId.get()
        db.prepare(`UPDATE fund_schools SET extra_json = json_set(coalesce(extra_json, '{}'), '$.mergeChangeId', ?, '$.mergeChangedAt', ?)
          WHERE year = ? AND merge_center = ?`).run(changeId, stamp(), school.year, school.merge_center)
      }
      db.prepare('UPDATE fund_schools SET active = ?, collect_enabled = CASE WHEN ? = 0 THEN 0 ELSE collect_enabled END WHERE uid = ?')
        .run(Number(active), Number(active), uid)
      return byUid.get(uid) ?? null
    }).immediate()
  }

  // Merge group maintenance (region configuration): a school joins a centre, or stands alone, or becomes a centre itself.
  function setMerge(uid: string, change: { mergeCenter: string | null; isCenter: boolean }) {
    const school = byUid.get(uid)
    if (!school) return null
    const center = change.mergeCenter?.trim() || null
    if (center) {
      const target = byName.get(school.year, center)
      if (!target?.active) throw new Error('合并中心园不在本年度名单中')
    }
    const asCenter = center !== null && change.isCenter
    if (asCenter && center !== school.unit_name) throw new Error('中心园的合并中心必须是它自己')
    db.prepare('UPDATE fund_schools SET merge_center = ?, is_center = ? WHERE uid = ?').run(center, Number(asCenter), uid)
    return byUid.get(uid) ?? null
  }

  // ---- submissions (immutable; the newest version of a school counts)
  const latestOf = db.prepare<[string], { version: number; created_at: string } | undefined>('SELECT version, created_at FROM fund_submissions WHERE fund_school_uid = ? ORDER BY version DESC LIMIT 1')
  function insertSubmission(school: FundSchool, controls: Controls, meta: SubmissionMeta, source: 'web' | 'desktop') {
    return db.transaction(() => {
      const version = (db.prepare<[string], { v: number }>('SELECT COALESCE(MAX(version), 0) AS v FROM fund_submissions WHERE fund_school_uid = ?').get(school.uid)?.v ?? 0) + 1
      const uid = 'fsub_' + randomUUID()
      const info = db.prepare('INSERT INTO fund_submissions (rowid, uid, fund_school_uid, year, payload_json, filler_name, filler_phone, note, source, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(nextChangeId.get(), uid, school.uid, school.year, JSON.stringify(controls), meta.filler_name || null, meta.filler_phone || null, meta.note || null, source, version, stamp())
      return { uid, version, submissionId: Number(info.lastInsertRowid) }
    }).immediate()
  }

  function mapRow(row: SubmissionRow) {
    const controls = parse(row.payload_json) as Record<string, unknown>
    const stage = normalizeSchoolStage(controls.schoolStage || row.stage)
    if (stage) controls.schoolStage = stage
    return { submissionId: row.rowid, unitName: row.unit_name, mergeCenter: row.merge_center, isCenter: Boolean(row.is_center), year: row.year, version: row.version,
      collectScope: row.collect_scope === 'people' ? 'people' : 'full', source: row.source === 'desktop' ? 'desktop' : 'web', submittedAt: row.created_at,
      filler: { name: row.filler_name, phone: row.filler_phone }, note: row.note, controls }
  }

  // Sums in whole cents so 0.1 + 0.2 never drifts; toggles are OR-ed.
  function mergeControls(rows: SubmissionRow[]) {
    const numeric = numericControlKeys(), toggles = toggleControlKeys()
    const cents = Object.fromEntries(numeric.map(key => [key, 0])) as Record<string, number>
    const controls: Record<string, unknown> = Object.fromEntries(toggles.map(key => [key, false]))
    const stages = new Set<string>()
    for (const row of rows) {
      const source = parse(row.payload_json)
      const stage = normalizeSchoolStage(source.schoolStage || row.stage)
      if (stage) stages.add(stage)
      for (const key of numeric) { const value = Number(source[key] ?? 0); if (Number.isFinite(value)) cents[key] += Math.round(value * 100) }
      for (const key of toggles) controls[key] = controls[key] === true || Boolean(source[key])
    }
    for (const key of numeric) controls[key] = cents[key] / 100
    if (stages.size === 1) controls.schoolStage = [...stages][0]
    return controls
  }

  function latestRows(year: number): SubmissionRow[] {
    return db.prepare<[number, number], SubmissionRow>(`
      SELECT sub.rowid AS rowid, sub.fund_school_uid, sub.year, sub.payload_json, sub.filler_name, sub.filler_phone, sub.note, sub.version, sub.created_at, sub.source,
             sc.unit_name, sc.merge_center, sc.is_center, sc.stage, sc.collect_scope
      FROM fund_submissions sub
      JOIN fund_schools sc ON sc.uid = sub.fund_school_uid AND sc.active = 1 AND sc.collect_enabled = 1
      JOIN (SELECT fund_school_uid, MAX(version) AS v FROM fund_submissions WHERE year = ? GROUP BY fund_school_uid) latest ON latest.fund_school_uid = sub.fund_school_uid AND latest.v = sub.version
      WHERE sub.year = ? ORDER BY sub.created_at DESC, sub.rowid DESC`).all(year, year)
  }

  function listLatest(year: number, options: { raw?: boolean; since?: string | null; sinceId?: number | null } = {}) {
    const rows = latestRows(year)
    const since = options.since ?? null, sinceId = options.sinceId && options.sinceId > 0 ? options.sinceId : null
    if (options.raw) return rows.filter(row => (!since || row.created_at > since) && (!sinceId || row.rowid > sinceId)).map(mapRow)
    const groups = new Map<string, SubmissionRow[]>()
    const out: Record<string, unknown>[] = []
    for (const row of rows) {
      if (row.merge_center) { const list = groups.get(row.merge_center) ?? []; list.push(row); groups.set(row.merge_center, list) }
      else if ((!since || row.created_at > since) && (!sinceId || row.rowid > sinceId)) out.push({ ...mapRow(row), aggregated: false })
    }
    const groupMetadata = new Map(db.prepare<[number], { center: string; memberCount: number; changeId: number | null; changedAt: string | null }>(`
      SELECT merge_center AS center, count(*) AS memberCount,
        max(json_extract(extra_json, '$.mergeChangeId')) AS changeId,
        max(json_extract(extra_json, '$.mergeChangedAt')) AS changedAt
      FROM fund_schools WHERE year = ? AND active = 1 AND collect_enabled = 1 AND merge_center IS NOT NULL
      GROUP BY merge_center`).all(year).map(group => [group.center, group]))
    for (const [center, members] of groups) {
      const metadata = groupMetadata.get(center)
      if (!metadata) throw new Error('经费年报合并组缺少在册成员')
      const submittedAt = members.reduce((max, row) => row.created_at > max ? row.created_at : max, '')
      if (since && submittedAt <= since && (!metadata.changedAt || metadata.changedAt <= since)
        && !(sinceId && metadata.changeId && metadata.changeId > sinceId)) continue
      if (sinceId && Math.max(metadata.changeId ?? 0, ...members.map(row => row.rowid)) <= sinceId) continue
      const scopes = new Set(members.map(row => row.collect_scope === 'people' ? 'people' : 'full'))
      const latestText = (key: 'filler_name' | 'filler_phone') => [...members].sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.[key] ?? null
      out.push({ unitName: center, mergeCenter: center, isCenter: true, year, version: Math.max(...members.map(row => row.version)), submittedAt,
        filler: { name: latestText('filler_name'), phone: latestText('filler_phone') }, note: members.filter(row => row.note).map(row => `${row.unit_name}：${row.note}`).join('\n'),
        controls: mergeControls(members), collectScope: scopes.size === 1 ? [...scopes][0] : 'mixed', scopeConflict: scopes.size > 1, aggregated: true,
        memberCount: metadata.memberCount, submittedMemberCount: members.length, sourceUnitNames: members.map(row => row.unit_name),
        members: members.map(mapRow), centerSubmitted: members.some(row => row.unit_name === center) })
    }
    return out.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))
  }

  const cursor = (year: number) => db.prepare<[number, number], number>(`
    SELECT max(coalesce((SELECT max(rowid) FROM fund_submissions WHERE year = ?), 0),
      coalesce((SELECT max(json_extract(extra_json, '$.mergeChangeId')) FROM fund_schools WHERE year = ?), 0))`).pluck().get(year, year)

  function progress(year: number, options: { includeInactive?: boolean } = {}) {
    return listSchools(year, { includeInactive: options.includeInactive }).map(school => ({ ...school, latest: latestOf.get(school.uid) ?? null, token: issueSchoolToken(school.unit_name) }))
  }

  return { collectionYear, issueSchoolToken, readToken, allows, syncRoster, upsert, listSchools, activeByName, byUid: (uid: string) => byUid.get(uid) ?? null, setCollect, setActive, setMerge, insertSubmission,
    listLatest, cursor, progress, latestVersion: (uid: string) => latestOf.get(uid)?.version ?? 0, tokensConfigured: () => tokenSecret() !== '' }
}

export type FundService = ReturnType<typeof createFundService>
