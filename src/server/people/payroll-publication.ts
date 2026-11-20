import { randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { hashRecord } from './profile-rules.js'

// Server side of the two files the payroll desktop exchanges by file (formats and hashes are unchanged):
//   gongzi.payroll-publication       uploaded by finance, published as an immutable, ordered chain per period
//   gongzi.payroll-personnel-snapshot downloaded by finance, built from the confirmed profile at month end
// Ported from travel-web/payroll-publication.cjs. Permission checks (finance role) belong to the HTTP layer.
export interface SchoolIdentity { schoolUid: string; code: string; name: string }

export interface PublicationRow {
  identity: string
  name: string
  category: string
  batch: string
  values: Record<string, string | number | null>
}

export interface PublicationPackage {
  format: 'gongzi.payroll-publication'
  version: 1
  schoolCode: string
  schoolName: string
  period: string
  source: 'current' | 'sealed-history'
  generatedAt: string
  rows: PublicationRow[]
}

const periodFormat = /^\d{4}-(0[1-9]|1[0-2])$/
function requireText(value: unknown, label: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error(label + '不能为空或过长')
}

export function validatePublication(input: unknown, school: SchoolIdentity): PublicationPackage {
  if (!/^\d{6}$/.test(school.code)) throw new Error('本校尚未配置 6 位财政编码，请先由管理员在“学校与账号”中补填财政编码')
  const p = input as PublicationPackage | null
  if (!p || p.format !== 'gongzi.payroll-publication' || p.version !== 1 || p.schoolCode !== school.code || p.schoolName !== school.name) {
    throw new Error('工资文件版本或学校不一致')
  }
  if (!periodFormat.test(p.period) || !['current', 'sealed-history'].includes(p.source) || !Number.isFinite(Date.parse(p.generatedAt))) {
    throw new Error('工资期间或来源无效')
  }
  if (!Array.isArray(p.rows) || !p.rows.length || p.rows.length > 20000) throw new Error('工资记录数量无效')
  const keys = new Set<string>()
  for (const row of p.rows) {
    for (const field of ['identity', 'name', 'category'] as const) requireText(row[field], field)
    if (typeof row.batch !== 'string' || row.batch.length > 200 || !row.values || Array.isArray(row.values) || typeof row.values !== 'object' ||
        Object.keys(row.values).length > 500) throw new Error('工资字段无效')
    for (const [key, value] of Object.entries(row.values)) {
      if (key.length > 200 || (value !== null && !['string', 'number'].includes(typeof value)) || (typeof value === 'number' && !Number.isFinite(value)) ||
          (typeof value === 'string' && value.length > 10000)) throw new Error('工资字段类型无效')
    }
    const key = JSON.stringify([row.identity, row.category, row.batch])
    if (keys.has(key)) throw new Error('工资记录重复')
    keys.add(key)
  }
  return p
}

export function createPayrollPublications(db: PlatformDatabase) {
  const latest = db.prepare<[string, string], { source_hash: string; data_json: string }>(
    'SELECT source_hash, data_json FROM payroll_web_publications WHERE school_uid = ? AND period = ? ORDER BY rowid DESC LIMIT 1')

  function preview(school: SchoolIdentity, input: unknown) {
    const p = validatePublication(input, school)
    const old = latest.get(school.schoolUid, p.period)
    const sourceHash = hashRecord(p)
    if (old && Date.parse((JSON.parse(old.data_json) as PublicationPackage).generatedAt) > Date.parse(p.generatedAt)) throw new Error('上传文件早于已发布版本，不能倒退')
    return { period: p.period, count: p.rows.length, source: p.source, sourceHash, baseHash: old?.source_hash ?? null, repeated: old?.source_hash === sourceHash }
  }

  // The caller passes the base hash it saw in the preview: if the chain moved in between, publishing is refused.
  function publish(school: SchoolIdentity, actorAccountUid: string | null, input: unknown, baseHash: string | null, now: number) {
    return db.transaction(() => {
      const view = preview(school, input)
      if (view.baseHash !== (baseHash ?? null)) throw new Error('预览后线上工资已变化，请重新预览')
      if (view.repeated) return { repeated: true as const }
      const uid = randomUUID()
      db.prepare('INSERT INTO payroll_web_publications (uid, school_uid, period, source_hash, data_json, actor_account_uid, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uid, school.schoolUid, view.period, view.sourceHash, JSON.stringify(input), actorAccountUid, new Date(now).toISOString())
      db.prepare('INSERT INTO hr_profile_events (event_uid, school_uid, actor_account_uid, kind, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), school.schoolUid, actorAccountUid, 'payroll-published', JSON.stringify({ publicationUid: uid, period: view.period, count: view.count }), new Date(now).toISOString())
      return { repeated: false as const, publicationUid: uid, count: view.count }
    }).immediate()
  }

  // The newest publication of each period, optionally limited to one period.
  function publications(school: SchoolIdentity, period?: string) {
    const seen = new Set<string>()
    const result: { period: string; source: string; generatedAt: string; publishedAt: string; rows: PublicationRow[] }[] = []
    for (const record of db.prepare<[string], { period: string; data_json: string; created_at: string }>(
      'SELECT period, data_json, created_at FROM payroll_web_publications WHERE school_uid = ? ORDER BY rowid DESC').all(school.schoolUid)) {
      if ((period && record.period !== period) || seen.has(record.period)) continue
      seen.add(record.period)
      const p = JSON.parse(record.data_json) as PublicationPackage
      result.push({ period: record.period, source: p.source, generatedAt: p.generatedAt, publishedAt: record.created_at, rows: p.rows })
    }
    return result
  }

  return { preview, publish, publications }
}

export interface SnapshotPackage {
  format: 'gongzi.payroll-personnel-snapshot'
  version: 1
  schoolCode: string
  schoolName: string
  period: string
  asOf: string
  rows: { identity: string; name: string; code: string; status: string }[]
}

interface EmploymentValues { 人员状态?: string }

// Month-end personnel snapshot. For each person of the school the confirmed employment record that was in force on the
// last day of the period is used; a person whose status is missing or still "待确认" stops the whole snapshot (legacy rule),
// because the payroll desktop must never be given a guess. Person codes come from the latest publication up to the period.
export function buildPersonnelSnapshot(db: PlatformDatabase, school: SchoolIdentity, period: string, now: number): SnapshotPackage {
  if (!/^\d{6}$/.test(school.code)) throw new Error('本校尚未配置 6 位财政编码，请先由管理员在“学校与账号”中补填财政编码')
  if (!periodFormat.test(period)) throw new Error('请选择工资办理月份')
  const asOf = new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 0)).toISOString().slice(0, 10)
  const asOfEndMs = Date.parse(asOf + 'T23:59:59.999Z')
  const people = db.prepare<[string, number], { person_uid: string }>(`
    SELECT DISTINCT a.person_uid FROM people_school_affiliations a
    JOIN hr_records b ON b.person_uid = a.person_uid AND b.school_uid = a.school_uid AND b.kind = 'basic'
    WHERE a.school_uid = ? AND (a.valid_until IS NULL OR a.valid_until > ?) ORDER BY a.person_uid`).all(school.schoolUid, asOfEndMs)
  const basic = db.prepare<[string, string], { record_uid: string; values_json: string }>(
    "SELECT record_uid, values_json FROM hr_records WHERE school_uid = ? AND person_uid = ? AND kind = 'basic'",
  )
  const publications = createPayrollPublications(db).publications(school).filter(item => item.period <= period)

  const rows: SnapshotPackage['rows'] = []
  for (const { person_uid: personUid } of people) {
    const basicRow = basic.get(school.schoolUid, personUid)
    const values = JSON.parse(basicRow?.values_json ?? '{}') as Record<string, string>
    const records = db.prepare<[string, string], { record_uid: string }>(
      "SELECT record_uid FROM hr_records WHERE school_uid = ? AND person_uid = ? AND kind = 'employment' AND status <> 'voided' ORDER BY coalesce(valid_from, '') DESC, revision DESC",
    ).all(school.schoolUid, personUid)
    const matchedVersions: { validFrom: string; validTo: string | null; status: string }[] = []
    let hasRecordOnOrBeforeAsOf = false
    let hasConfirmedFutureStart = false
    for (const { record_uid: recordUid } of records) {
      const versions = db.prepare<[string], { after_json: string }>('SELECT after_json FROM hr_record_versions WHERE record_uid = ? ORDER BY revision DESC').all(recordUid)
        .map(row => JSON.parse(row.after_json) as { status: string; datePrecision: string; validFrom: string | null; validTo: string | null; values: EmploymentValues })
      const latest = versions[0]
      if (!latest || !latest.validFrom || latest.validFrom <= asOf || versions.some(v => !v.validFrom || v.validFrom <= asOf)) {
        hasRecordOnOrBeforeAsOf = true
      }
      if (latest && latest.status === 'confirmed' && latest.datePrecision === 'day' && latest.validFrom && latest.validFrom > asOf && latest.values.人员状态 && latest.values.人员状态 !== '待确认') {
        hasConfirmedFutureStart = true
      }
      const known = versions.find(version => version.status !== 'draft' && version.datePrecision === 'day' && Boolean(version.validFrom) && (version.validFrom as string) <= asOf)
      if (known && known.status === 'confirmed' && (!known.validTo || asOf < known.validTo) && known.values.人员状态) {
        matchedVersions.push({ validFrom: known.validFrom as string, validTo: known.validTo, status: known.values.人员状态 })
      }
    }
    matchedVersions.sort((a, b) => ((b.validTo ? '0' : '1') + b.validFrom).localeCompare((a.validTo ? '0' : '1') + a.validFrom))
    const status = matchedVersions[0]?.status
    // Staff whose earliest confirmed employment at this school starts after asOf (e.g. hired in November when generating
    // October's snapshot) were not employed during the snapshot period and should be omitted rather than failing the batch.
    if (!status && !hasRecordOnOrBeforeAsOf && hasConfirmedFutureStart) continue
    if (!status || status === '待确认') throw new Error((values.姓名 ?? '人员') + ' 的期间人员状态尚未核实')
    const allPubRows = publications.flatMap(item => item.rows)
    let code = allPubRows.find(row => row.identity === values.身份证号码 && row.values.人员编号)?.values.人员编号
    if (!code && basicRow?.record_uid) {
      const historyIdentities = db.prepare<[string], { after_json: string }>('SELECT after_json FROM hr_record_versions WHERE record_uid = ? ORDER BY revision DESC')
        .all(basicRow.record_uid)
        .map(r => (JSON.parse(r.after_json) as { values?: { 身份证号码?: string } }).values?.身份证号码)
        .filter((id): id is string => Boolean(id))
      for (const oldId of historyIdentities) {
        code = allPubRows.find(row => row.identity === oldId && row.values.人员编号)?.values.人员编号
        if (code) break
      }
    }
    rows.push({ identity: values.身份证号码, name: values.姓名, code: String(code ?? ''), status })
  }
  if (!rows.length) throw new Error('暂无确认人员')
  rows.sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0))
  const snapshot: SnapshotPackage = { format: 'gongzi.payroll-personnel-snapshot', version: 1, schoolCode: school.code, schoolName: school.name, period, asOf, rows }
  db.prepare('INSERT INTO hr_profile_events (event_uid, school_uid, actor_account_uid, kind, data_json, created_at) VALUES (?, ?, NULL, ?, ?, ?)')
    .run(randomUUID(), school.schoolUid, 'payroll-personnel-snapshot', JSON.stringify({ hash: hashRecord(snapshot), count: rows.length, period }), new Date(now).toISOString())
  return snapshot
}
