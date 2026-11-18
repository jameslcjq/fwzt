import { createHash, randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { createLookups } from '../admin/lookups.js'
import { definitions, type RecordKind } from '../../shared/profile-fields.js'
import { decryptIdentityNumber } from './identity-cipher.js'
import { identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import { importPeople, type PersonKeys } from './person-import.js'
import { createProfileRecords, type ProfileRecord, type RecordInput } from './profile-records.js'
import { readRegister, registerForms, type ImportChange, type ImportIssue, type PersonDraft, type RegisterForm, type RegisterRow } from './registers.js'

// Importing a bureau register into the HR master file (doc §5). Planning never writes; applying re-plans the same file with
// the person's choices and writes every change through the normal record rules, each with its history.
// - initial (初次导入): every importable column; a person already in the school is skipped (Q9); a new person needs a valid
//   identity number, so only a register with that column can add people.
// - update (更新): find people by identity number, or by school + name when the register has none (A5); only the chosen
//   columns change; a name match never changes 姓名 or 身份证号码 (Q10).
export type ImportMode = 'initial' | 'update'
export interface PlannedChange { kind: RecordKind; label: string; action: 'new' | 'update'; recordUid: string; fields: { field: string; before: string; after: string }[]; draft: boolean
  period?: ImportChange['period']; key?: Record<string, string> }
export interface PlannedRow {
  rowNumber: number
  name: string
  action: 'create' | 'update' | 'skip' | 'error' | 'choose'
  personUid: string | null
  reason?: string
  candidates?: { personUid: string; name: string; hint: string }[]
  changes: PlannedChange[]
  issues: ImportIssue[]
}
export interface ImportPlan { form: RegisterForm; mode: ImportMode; fileName: string; fileSha256: string; found: string[]; missing: string[]; rows: PlannedRow[]
  summary: { create: number; update: number; skip: number; error: number; choose: number } }
interface Options { mode: ImportMode; columns?: string[]; resolutions?: Record<string, string>; fileName: string }
const periodKinds: RecordKind[] = ['registration', 'teaching', 'employment', 'appointment']
const text = (value: unknown) => value === null || value === undefined ? '' : String(value)

export function createRegisterImport(db: PlatformDatabase, keys: PersonKeys | undefined, now: () => number) {
  const lookups = createLookups(db, now)
  const records = createProfileRecords(db, { keys })
  const schoolOf = (schoolUid: string) => db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
  const activeTerm = (schoolUid: string) => db.prepare<[string], { termUid: string; startDate: string | null; endDate: string | null }>(
    'SELECT term_uid AS termUid, start_date AS startDate, end_date AS endDate FROM acad_terms WHERE school_uid = ? AND active = 1 ORDER BY school_year DESC, start_date DESC LIMIT 1').get(schoolUid) ?? null
  const peopleNamed = (schoolUid: string, name: string) => db.prepare<[string, string], { personUid: string; name: string }>(`
    SELECT p.person_uid AS personUid, p.name FROM people_persons p JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    WHERE p.name = ?`).all(schoolUid, name)
  const byDigest = db.prepare<[string], { personUid: string }>('SELECT person_uid AS personUid FROM people_persons WHERE identity_digest = ?')
  const inSchool = db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL')
  const hint = (schoolUid: string, personUid: string) => {
    const values = (records.list(schoolUid, personUid) ?? []).find(record => record.kind === 'basic')?.values ?? {}
    return [values.出生日期 ? '出生 ' + text(values.出生日期) : '', values.参加工作时间 ? '参加工作 ' + text(values.参加工作时间) : ''].filter(Boolean).join('，')
  }

  // Matches one change to an existing record of the person (A6), or none.
  function findRecord(existing: ProfileRecord[], change: ImportChange) {
    const ofKind = existing.filter(record => record.kind === change.kind && record.status !== 'voided')
    if (change.kind === 'basic') return ofKind[0]
    if (change.kind === 'employment') return ofKind.find(record => !record.validTo) ?? ofKind[0]
    // 职称 without a 职称 in the file (only 学科 or 获得时间 chosen) is the current one, the latest obtained.
    if (!change.key && change.kind === 'title') return [...ofKind].sort((a, b) => text(b.values.获得日期).localeCompare(text(a.values.获得日期)))[0]
    if (!change.key) return undefined
    return ofKind.find(record => Object.entries(change.key!).every(([field, value]) => {
      if (field === '@开始') return text(record.validFrom).slice(0, 7) === value.slice(0, 7)
      return text(record.values[field]) === value
    }))
  }

  async function plan(schoolUid: string, form: RegisterForm, data: Buffer, options: Options): Promise<ImportPlan> {
    const school = schoolOf(schoolUid)
    if (!school) throw new Error('学校不存在')
    const read = await readRegister(form, data)
    const spec = registerForms[form]
    const hasIdentity = read.found.includes('identity')
    const chosen = new Set(options.mode === 'initial' ? spec.columns.filter(column => column.write).map(column => column.id) : (options.columns ?? []))
    // 姓名 and 身份证号码 identify the person; they are never changed by an import update.
    chosen.delete('name')
    chosen.delete('identity')
    const term = activeTerm(schoolUid)
    const ctx = { lookups, fileName: options.fileName }
    const rows = read.rows.map(row => planRow(schoolUid, school.name, form, row, hasIdentity, chosen, term, ctx, options))
    const summary = { create: 0, update: 0, skip: 0, error: 0, choose: 0 }
    for (const row of rows) summary[row.action] += 1
    return { form, mode: options.mode, fileName: options.fileName, fileSha256: createHash('sha256').update(data).digest('hex'), found: read.found, missing: read.missing, rows, summary }
  }

  function planRow(schoolUid: string, schoolName: string, form: RegisterForm, row: RegisterRow, hasIdentity: boolean, chosen: Set<string>,
    term: ReturnType<typeof activeTerm>, ctx: { lookups: typeof lookups; fileName: string }, options: Options): PlannedRow {
    const name = row.cells.name
    const result: PlannedRow = { rowNumber: row.rowNumber, name, action: 'error', personUid: null, changes: [], issues: [] }
    // ---- who is it ----
    let identity: string | null = null
    if (hasIdentity) {
      const normalized = normalizeIdentityNumber(row.cells.identity ?? '')
      if (!normalized.ok) return { ...result, reason: '身份证号码不符合 18 位规则' }
      if (!keys) return { ...result, reason: '本实例未加载地区密钥，不能按身份证号码找人' }
      identity = normalized.value
      const found = byDigest.get(identityNumberDigest(identity, keys.digestKey))
      if (found && !inSchool.get(found.personUid, schoolUid)) return { ...result, reason: '这个身份证号码的人员在别的学校' }
      result.personUid = found?.personUid ?? null
    } else {
      const named = peopleNamed(schoolUid, name)
      const picked = options.resolutions?.[String(row.rowNumber)]
      if (picked && named.some(person => person.personUid === picked)) result.personUid = picked
      else if (named.length === 1) result.personUid = named[0].personUid
      else if (named.length > 1) return { ...result, action: 'choose', reason: '本校有 ' + named.length + ' 个同名人员，请选择', candidates: named.map(person => ({ ...person, hint: hint(schoolUid, person.personUid) })) }
    }
    if (options.mode === 'initial') {
      if (result.personUid) return { ...result, action: 'skip', reason: '本校已有此人，初次导入跳过' }
      if (!identity) return { ...result, reason: '这张表没有身份证号码，不能新建人员' }
    } else if (!result.personUid) return { ...result, reason: hasIdentity ? '本校没有这个身份证号码的人员' : '本校没有叫这个名字的人员' }

    // ---- what changes ----
    const existing = result.personUid ? records.list(schoolUid, result.personUid) ?? [] : []
    const draft: PersonDraft = { schoolName, activeTerm: term, columns: row.cells }
    const changes: ImportChange[] = []
    for (const column of registerForms[form].columns) {
      if (!column.write || !chosen.has(column.id) || row.cells[column.id] === undefined) continue
      const written = column.write(row.cells[column.id], draft, ctx)
      // A link inside one column's changes (a registration to its certificate) is renumbered to the row's whole list.
      const offset = changes.length
      changes.push(...written.changes.map(change => change.link ? { ...change, link: { ...change.link, toColumnChange: change.link.toColumnChange + offset } } : change))
      result.issues.push(...written.issues)
    }
    if (!result.personUid) changes.unshift({ column: 'identity', kind: 'basic', values: { 姓名: name, 身份证号码: identity as string } })
    const shift = !result.personUid ? 1 : 0
    // Merge changes that land on the same record (basic, current employment, a keyed record).
    const planned: PlannedChange[] = []
    const indexOf = new Map<number, number>()
    changes.forEach((original, at) => {
      // A linked change (資格注册 → its 教师资格) points at the planned record of the change it links to.
      const linked = original.link ? planned[indexOf.get(original.link.toColumnChange + shift) ?? -1] : undefined
      if (original.link && !linked) { indexOf.set(at, -1); return }
      let change: ImportChange = linked && original.link ? { ...original, key: { [original.link.field]: linked.recordUid }, values: { ...original.values, [original.link.field]: linked.recordUid } } : original
      // The 职称 columns of one row describe one title, found by the 职称 written in the file.
      if (change.kind === 'title' && !change.key && (row.cells.title ?? '').trim()) change = { ...change, key: { 职称: row.cells.title.trim() } }
      const target = findRecord(existing, change)
      // Several columns can describe one new record: the single ones (basic, current employment) or the same key.
      const same = planned.findIndex(item => item.kind === change.kind && (target ? item.recordUid === target.recordUid
        : item.action === 'new' && (change.kind === 'basic' || change.kind === 'employment' || (change.key !== undefined && JSON.stringify(item.key) === JSON.stringify(change.key)))))
      const values = change.values
      const fields = Object.entries(values).map(([field, value]) => ({ field, before: text(target?.values[field]), after: text(value) })).filter(item => item.before !== item.after)
      const periodChanged = change.period && (!target || text(target.validFrom) !== text(change.period.validFrom) || text(target.validTo) !== text(change.period.validTo))
      if (!fields.length && !periodChanged) { indexOf.set(at, same >= 0 ? same : -1); return }
      if (same >= 0) {
        for (const item of fields) if (!planned[same].fields.some(existingField => existingField.field === item.field)) planned[same].fields.push(item)
        indexOf.set(at, same)
        return
      }
      planned.push({ kind: change.kind, label: definitions[change.kind].label, action: target ? 'update' : 'new', recordUid: target?.recordUid ?? randomUUID(), fields, draft: Boolean(change.draft), period: change.period, key: change.key })
      indexOf.set(at, planned.length - 1)
    })
    result.changes = planned
    result.action = result.personUid ? (planned.length ? 'update' : 'skip') : 'create'
    if (result.action === 'skip' && !result.reason) result.reason = '没有需要更新的内容'
    return result
  }

  // Writes a plan. Only rows planned as create or update are written; everything else is reported unchanged.
  async function apply(schoolUid: string, form: RegisterForm, data: Buffer, options: Options, actor: { accountUid: string; name: string }) {
    const result = await plan(schoolUid, form, data, options)
    const school = schoolOf(schoolUid) as { name: string }
    const basis = '导入：' + options.fileName
    const batchUid = 'import-' + randomUUID()
    const stamp = new Date(now()).toISOString()
    let applied = 0
    const failures: { rowNumber: number; message: string }[] = []
    // A legacy-style source for this school, so new people are created through the same rules as every other import.
    if (!db.prepare("SELECT 1 FROM migration_school_id_map WHERE source_system = 'platform' AND source_table = 'org_schools' AND source_id = ?").get(schoolUid)) {
      db.prepare("INSERT INTO migration_school_id_map (source_system, source_table, source_id, target_uid) VALUES ('platform', 'org_schools', ?, ?)").run(schoolUid, schoolUid)
    }
    db.prepare(`INSERT INTO hr_registration_batches (batch_uid, school_uid, form, file_name, file_sha256, status, total_count, applied_count, created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'applied', ?, 0, ?, ?, ?, ?, ?, ?)`).run(batchUid, schoolUid, form, options.fileName.slice(0, 200) || '未命名.xlsx', result.fileSha256, result.rows.length, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, stamp)
    const logRow = db.prepare(`INSERT INTO hr_registration_batch_rows (batch_row_uid, batch_uid, row_no, name, person_uid, kind, values_json, outcome, issues_json) VALUES (?, ?, ?, ?, ?, 'person', ?, ?, ?)`)
    for (const row of result.rows) {
      if (row.action !== 'create' && row.action !== 'update') { logRow.run(randomUUID(), batchUid, row.rowNumber, row.name, row.personUid, JSON.stringify({ action: row.action, reason: row.reason ?? '' }), 'rejected', JSON.stringify(row.issues.map(issue => issue.message))); continue }
      try {
        db.transaction(() => {
          let personUid = row.personUid
          if (!personUid) {
            const identity = row.changes.find(change => change.kind === 'basic')?.fields.find(field => field.field === '身份证号码')?.after ?? ''
            const normalized = normalizeIdentityNumber(identity)
            if (!normalized.ok || !keys) throw new Error('身份证号码不符合 18 位规则')
            importPeople(db, { regionUid: regionUidOf(db), rows: [{ source: { system: 'platform-import', table: batchUid, id: String(row.rowNumber) }, schoolSource: { system: 'platform', table: 'org_schools', id: schoolUid }, identity: normalized.value, name: row.name }] }, keys, now(), actor.name)
            personUid = byDigest.get(identityNumberDigest(normalized.value, keys.digestKey))?.personUid ?? null
            if (!personUid) throw new Error('人员没有建成')
          }
          const existing = records.list(schoolUid, personUid) ?? []
          for (const change of row.changes) {
            const target = existing.find(record => record.recordUid === change.recordUid)
            const values: Record<string, string | number> = { ...Object.fromEntries(Object.entries(target?.values ?? {}).filter(([, value]) => value !== null && value !== '').map(([key, value]) => [key, value as string | number])) }
            for (const field of change.fields) values[field.field] = field.after
            // A person brought in earlier without 基本资料 gets one now, with the name and identity number already held for them.
            if (change.kind === 'basic' && !target) {
              const holder = db.prepare<[string], { name: string; identity_cipher: string }>('SELECT name, identity_cipher FROM people_persons WHERE person_uid = ?').get(personUid)
              if (!holder || !keys) throw new Error('本实例未加载地区密钥，不能建基本资料')
              values.姓名 = holder.name
              values.身份证号码 = values.身份证号码 || decryptIdentityNumber(holder.identity_cipher, keys.encryptionKey)
            }
            if (change.kind === 'employment' && !target) {
              values.编制单位 = values.编制单位 || school.name
              values.实际工作单位 = values.实际工作单位 || school.name
              values.人员状态 = values.人员状态 || '在职'
              values.是否在岗 = values.是否在岗 || '是'
            }
            const period = change.period ?? (target ? { validFrom: target.validFrom, validTo: target.validTo, precision: target.datePrecision as 'day' } : { validFrom: null, validTo: null, precision: 'unknown' as const })
            // Q8: confirmed, with 核实状态 待核实; a period record needs an exact start date to be confirmed, so otherwise it is a draft.
            const confirmable = !change.draft && (!periodKinds.includes(change.kind) || period.precision === 'day')
            const input: RecordInput = { kind: change.kind, personUid, recordUid: change.recordUid, baseRevision: target?.revision ?? 0, values,
              status: confirmable ? (target?.status === 'draft' ? 'draft' : 'confirmed') : 'draft', datePrecision: period.precision, validFrom: period.validFrom, validTo: period.validTo, basis }
            records.write(schoolUid, actor, input, null, now())
          }
          logRow.run(randomUUID(), batchUid, row.rowNumber, row.name, personUid, JSON.stringify({ action: row.action, changes: row.changes.map(change => ({ kind: change.kind, action: change.action, fields: change.fields.map(field => field.field) })) }), 'applied', JSON.stringify(row.issues.map(issue => issue.message)))
        })()
        applied += 1
      } catch (error) {
        const message = error instanceof Error ? error.message : '写入失败'
        failures.push({ rowNumber: row.rowNumber, message })
        logRow.run(randomUUID(), batchUid, row.rowNumber, row.name, row.personUid, JSON.stringify({ action: row.action, failed: message }), 'rejected', JSON.stringify([message]))
      }
    }
    db.prepare('UPDATE hr_registration_batches SET applied_count = ?, updated_at = ? WHERE batch_uid = ?').run(applied, new Date(now()).toISOString(), batchUid)
    return { batchUid, applied, failures, summary: result.summary }
  }
  return { plan, apply }
}

function regionUidOf(db: PlatformDatabase) {
  return db.prepare<[], string>('SELECT region_uid FROM region_profile').pluck().get() as string
}
