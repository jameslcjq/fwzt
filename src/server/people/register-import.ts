import { createHash, randomUUID } from 'node:crypto'
import type { PlatformDatabase } from '../database.js'
import { createLookups } from '../admin/lookups.js'
import { definitions, type RecordKind } from '../../shared/profile-fields.js'
import { createCustomFields } from './custom-fields.js'
import { decryptIdentityNumber } from './identity-cipher.js'
import { hasValidIdentityChecksum, identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import { importPeople, type PersonKeys } from './person-import.js'
import { currentActiveTerm } from './academic-terms.js'
import { createProfileRecords, type ProfileRecord, type RecordInput } from './profile-records.js'
import { isSmartTimetableEnabled } from '../timetable/service.js'
import { detectRegisterForm, readDate, readRegister, registerFormLabels, RegisterReadError, resolveRegisterColumns, type Ctx, type ImportChange, type ImportIssue, type PersonDraft, type RegisterColumn, type RegisterForm, type RegisterRow } from './registers.js'

// Importing a bureau register into the HR master file (doc §5). Planning never writes; applying re-plans the same file with
// the person's choices and writes every change through the normal record rules, each with its history.
// - initial (初次导入): every importable column; a person already in the school is skipped (Q9); a new person needs a valid
//   identity number, so only a register with that column can add people. Exact birth date is derived from the 18-digit ID when blank.
// - supplement (初始化补缺): intended for Step 2 (importing 附件4 right after 附件1); fills only blank fields (plus placeholder
//   unverified 编制单位), never overwrites existing values from 附件1, and cleanly skips retired/transferred people not in the school.
// - update (按列更新): find people by identity number, or by school + name when the register has none (A5); only the chosen
//   columns change; a name match never changes 姓名 or 身份证号码 (Q10).
export type ImportMode = 'initial' | 'supplement' | 'update'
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
export interface BatchInputFile { fileName: string; data: Buffer; sheetName?: string }
export interface BatchRecognizedFile {
  fileName: string
  sheetName?: string
  form: RegisterForm
  label: string
  totalRows: number
  matchedRows: number
  discardedRows: number
}
export interface BatchInitPlan {
  files: BatchRecognizedFile[]
  missingOptionalForms: { form: RegisterForm; label: string }[]
  rows: PlannedRow[]
  summary: { create: number; update: number; skip: number; error: number; choose: number }
}
interface Options { mode: ImportMode; columns?: string[]; resolutions?: Record<string, string>; fileName: string }
const periodKinds: RecordKind[] = ['registration', 'teaching', 'employment', 'appointment']
const text = (value: unknown) => value === null || value === undefined ? '' : String(value)
const suspectedIdentity = /(?:^|[^\d])\d{17}[\dXx](?!\d)/
const sameMonthDay = (before: string, after: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(before) && /^\d{4}-\d{2}$/.test(after) && before.slice(0, 7) === after
const resolveImportedPeriod = (target: ProfileRecord | undefined, incoming: ImportChange['period']): ImportChange['period'] => {
  if (!incoming) return undefined
  if (!target) return incoming
  const keepExactFrom = sameMonthDay(text(target.validFrom), text(incoming.validFrom))
  const validFrom = keepExactFrom ? text(target.validFrom) : incoming.validFrom
  const precision = keepExactFrom ? (target.datePrecision === 'day' || target.datePrecision === 'month' || target.datePrecision === 'year' ? target.datePrecision : incoming.precision) : incoming.precision
  // Do not clear an existing validTo when re-importing from a start-date-only template column (e.g. postSince / offDutySince).
  const validTo = incoming.validTo !== null ? incoming.validTo : target.validTo
  if (text(target.validFrom) === validFrom && text(target.validTo) === text(validTo)) return undefined
  return { validFrom, validTo, precision }
}

function toDayDate(raw: string | undefined | null): string | null {
  const s = (raw ?? '').trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  if (/^\d{4}-\d{2}$/.test(s)) return `${s}-01`
  if (/^\d{4}$/.test(s)) return `${s}-01-01`
  return null
}

function birthFromIdentity(identity: string): string | null {
  if (!/^\d{17}[\dX]$/.test(identity)) return null
  const parsed = readDate(identity.slice(6, 14))
  return parsed?.precision === 'day' ? parsed.value : null
}

const scientificNotationPattern = /^[+-]?\d+(\.\d+)?e[+-]?\d+$/i

function findDuplicateIdentityRows(rows: readonly RegisterRow[]): Map<number, number> {
  const firstById = new Map<string, number>()
  const dupByRow = new Map<number, number>()
  for (const row of rows) {
    const norm = normalizeIdentityNumber(row.cells.identity ?? '')
    if (!norm.ok) continue
    const first = firstById.get(norm.value)
    if (first !== undefined) {
      dupByRow.set(row.rowNumber, first)
      if (!dupByRow.has(first)) dupByRow.set(first, row.rowNumber)
    } else {
      firstById.set(norm.value, row.rowNumber)
    }
  }
  return dupByRow
}

function validateStrictRow(
  row: RegisterRow,
  identity: string | null,
  dupRowNumber: number | undefined,
  currentYear: number,
): ImportIssue[] {
  const issues: ImportIssue[] = []
  const name = (row.cells.name ?? '').trim()
  if (name && /[\d()（）\[\]【】]/.test(name)) {
    issues.push({ column: 'name', message: '姓名包含数字或括号备注，请只填写标准姓名' })
  }
  if (dupRowNumber !== undefined) {
    issues.push({ column: 'identity', message: `表格内存在重复的身份证号码（与第 ${dupRowNumber} 行重复）` })
  }
  let idBirth: string | null = null
  if (identity) {
    if (!hasValidIdentityChecksum(identity)) {
      issues.push({ column: 'identity', message: '身份证号码第 18 位校验码不正确，请核对是否录错' })
    }
    idBirth = birthFromIdentity(identity)
    if (!idBirth) {
      issues.push({ column: 'identity', message: '身份证号码中的出生日期无效' })
    } else if (row.cells.birth?.trim()) {
      const parsedBirth = readDate(row.cells.birth.trim())
      if (parsedBirth && idBirth.slice(0, parsedBirth.value.length) !== parsedBirth.value) {
        issues.push({ column: 'birth', message: `出生日期（${parsedBirth.value}）与身份证号码中的出生日期（${idBirth}）不一致` })
      }
    }
    const rawGender = (row.cells.gender ?? '').trim()
    if (rawGender === '男' || rawGender === '女') {
      const idGender = Number(identity[16]) % 2 === 1 ? '男' : '女'
      if (rawGender !== idGender) {
        issues.push({ column: 'gender', message: `性别（${rawGender}）与身份证号码中的性别（${idGender}）不一致` })
      }
    }
  }
  // 联系电话校验（11 位手机号在 Excel 数值精度内无损，允许精确 11 位整数数值自动转文本；仍拦截科学计数法文本、小数及不合法号码）
  if (row.cells.phone !== undefined) {
    const rawPhone = row.cells.phone.trim()
    if (rawPhone) {
      const numericMeta = row.numericCells?.phone
      if (numericMeta !== undefined) {
        const numericText = Number.isInteger(numericMeta.raw) ? String(numericMeta.raw) : ''
        if (/^1[3-9]\d{9}$/.test(numericText)) {
          row.cells.phone = numericText
        } else {
          issues.push({ column: 'phone', message: `联系电话（${rawPhone}）格式不正确，须为 11 位手机号或区号+座机号` })
        }
      } else if (scientificNotationPattern.test(rawPhone)) {
        issues.push({ column: 'phone', message: '联系电话被表格存为科学计数法格式，请设为文本格式后重新填写' })
      } else {
        const cleaned = rawPhone.replace(/[\s-]+/g, '')
        if (!/^1[3-9]\d{9}$/.test(cleaned) && !/^0\d{2,3}\d{7,8}$/.test(cleaned)) {
          issues.push({ column: 'phone', message: `联系电话（${rawPhone}）格式不正确，须为 11 位手机号或区号+座机号` })
        }
      }
    }
  }
  // 证书号防科学计数法/数值丢精度
  for (const certCol of ['certNo', 'certCode'] as const) {
    const rawCert = (row.cells[certCol] ?? '').trim()
    if (rawCert && (row.numericCells?.[certCol] !== undefined || scientificNotationPattern.test(rawCert))) {
      issues.push({ column: certCol, message: '证书号码为数值或科学计数法格式，请设为文本格式后重新填写' })
    }
  }
  // 时间逻辑倒挂校验
  const birthDate = idBirth || (row.cells.birth?.trim() ? readDate(row.cells.birth.trim())?.value ?? null : null)
  const birthYear = birthDate ? Number(birthDate.slice(0, 4)) : null
  const dateCols = ['birth', 'workStart', 'partyJoined', 'gradDate', 'fullTimeGradDate', 'inServiceGradDate', 'titleDate'] as const
  for (const col of dateCols) {
    const raw = (row.cells[col] ?? '').trim()
    if (!raw) continue
    const parsed = readDate(raw)
    if (!parsed) continue
    const yr = Number(parsed.value.slice(0, 4))
    if (yr > currentYear + 1) {
      issues.push({ column: col, message: `日期（${parsed.value}）晚于合理年份，请核对是否录错` })
    }
    if (birthYear && col === 'workStart' && yr < birthYear + 14) {
      issues.push({ column: col, message: `参加工作时间（${parsed.value}）早于出生年份 + 14 年，请核对` })
    }
    if (birthYear && col === 'partyJoined' && yr < birthYear + 18) {
      issues.push({ column: col, message: `入党时间（${parsed.value}）早于出生年份 + 18 年，请核对` })
    }
    if (birthYear && (col === 'gradDate' || col === 'fullTimeGradDate' || col === 'inServiceGradDate') && yr < birthYear + 12) {
      issues.push({ column: col, message: `毕业时间（${parsed.value}）早于出生年份 + 12 年，请核对` })
    }
  }
  return issues
}

export function createRegisterImport(db: PlatformDatabase, keys: PersonKeys | undefined, now: () => number) {
  const lookups = createLookups(db, now)
  const customFields = createCustomFields(db, now)
  const records = createProfileRecords(db, { keys })
  const schoolOf = (schoolUid: string) => db.prepare<[string], { name: string }>('SELECT name FROM org_schools WHERE school_uid = ?').get(schoolUid)
  const activeTerm = (schoolUid: string) => currentActiveTerm(db, schoolUid, now())
  const peopleNamed = (schoolUid: string, name: string) => db.prepare<[string, string], { personUid: string; name: string }>(`
    SELECT p.person_uid AS personUid, p.name FROM people_persons p JOIN people_school_affiliations a ON a.person_uid = p.person_uid AND a.school_uid = ? AND a.valid_until IS NULL
    WHERE p.name = ?`).all(schoolUid, name)
  const byDigest = db.prepare<[string], { personUid: string; name: string }>('SELECT person_uid AS personUid, name FROM people_persons WHERE identity_digest = ?')
  const inSchool = db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL')
  const inOtherSchool = db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND school_uid <> ? AND valid_until IS NULL')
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
    if (!change.key && change.kind === 'appointment') return ofKind.find(record => !record.validTo) ?? ofKind[0]
    if (!change.key) return undefined
    const exact = ofKind.find(record => Object.entries(change.key!).every(([field, value]) => {
      if (field === '@开始') return text(record.validFrom).slice(0, 7) === value.slice(0, 7)
      return text(record.values[field]) === value
    }))
    if (exact) return exact
    if (change.kind === 'appointment') return ofKind.find(record => !record.validTo) ?? ofKind[0]
    return undefined
  }

  async function plan(schoolUid: string, form: RegisterForm, data: Buffer, options: Options): Promise<ImportPlan> {
    if (suspectedIdentity.test(options.fileName)) throw new RegisterReadError('导入文件名中不能包含疑似身份证号码')
    const school = schoolOf(schoolUid)
    if (!school) throw new Error('学校不存在')
    const columns = resolveRegisterColumns(db, form, now)
    const read = await readRegister(form, data, columns)
    const hasIdentity = read.found.includes('identity')
    const defaultCols = columns.filter(column => column.write).map(column => column.id)
    const chosen = new Set(
      options.mode === 'initial'
        ? defaultCols
        : options.mode === 'supplement'
          ? (options.columns?.length ? options.columns : defaultCols)
          : (options.columns ?? []),
    )
    // 姓名 and 身份证号码 identify the person; they are never changed by an import update.
    chosen.delete('name')
    chosen.delete('identity')
    const term = activeTerm(schoolUid)
    const ctx: Ctx = { lookups, customFields: customFields.list().filter(item => item.active), fileName: options.fileName }
    const dupByRow = hasIdentity ? findDuplicateIdentityRows(read.rows) : new Map<number, number>()
    const rows = read.rows.map(row => planRow(schoolUid, school.name, form, columns, row, hasIdentity, chosen, term, ctx, options, dupByRow.get(row.rowNumber)))
    const summary = { create: 0, update: 0, skip: 0, error: 0, choose: 0 }
    for (const row of rows) summary[row.action] += 1
    return { form, mode: options.mode, fileName: options.fileName, fileSha256: createHash('sha256').update(data).digest('hex'), found: read.found, missing: read.missing, rows, summary }
  }

  function planRow(schoolUid: string, schoolName: string, form: RegisterForm, columns: RegisterColumn[], row: RegisterRow, hasIdentity: boolean, chosen: Set<string>,
    term: ReturnType<typeof activeTerm>, ctx: Ctx, options: Options, dupRowNumber?: number): PlannedRow {
    const name = row.cells.name
    const result: PlannedRow = { rowNumber: row.rowNumber, name, action: 'error', personUid: null, changes: [], issues: [] }
    if (suspectedIdentity.test(name)) {
      return { ...result, reason: '姓名列中不能包含疑似身份证号码' }
    }
    // ---- who is it ----
    let identity: string | null = null
    if (hasIdentity) {
      if (row.numericCells?.identity !== undefined) {
        return { ...result, reason: '身份证号码为表格数值格式（可能已丢失精度），请将单元格设为文本格式后重新填写再导入' }
      }
      const normalized = normalizeIdentityNumber(row.cells.identity ?? '')
      if (!normalized.ok) return { ...result, reason: '身份证号码不符合 18 位规则' }
      if (!keys) return { ...result, reason: '本实例未加载地区密钥，不能按身份证号码找人' }
      identity = normalized.value
      const found = byDigest.get(identityNumberDigest(identity, keys.digestKey))
      if (found && !inSchool.get(found.personUid, schoolUid)) {
        if (inOtherSchool.get(found.personUid, schoolUid) || options.mode !== 'initial') {
          return { ...result, reason: '这个身份证号码的人员在别的学校' }
        }
        result.personUid = null
      } else {
        result.personUid = found?.personUid ?? null
      }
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
    } else if (!result.personUid) {
      if (options.mode === 'supplement') {
        return { ...result, action: 'skip', reason: '不在本校现有名册（如已退休或调出），补缺跳过' }
      }
      return { ...result, reason: hasIdentity ? '本校没有这个身份证号码的人员' : '本校没有叫这个名字的人员' }
    }

    const strictIssues = validateStrictRow(row, identity, dupRowNumber, new Date(now()).getFullYear())
    if (strictIssues.length > 0) {
      result.issues.push(...strictIssues)
    }

    // ---- what changes ----
    if ((chosen.has('teaching') || chosen.has('headTeacher')) && term && isSmartTimetableEnabled(db, schoolUid, term.termUid) &&
        ((chosen.has('teaching') && (row.cells.teaching ?? '').trim()) || (chosen.has('headTeacher') && (row.cells.headTeacher ?? '').trim()))) {
      return { ...result, action: 'error', reason: '本校本学期已启用智能排课，任课情况由智能排课自动生成，请前往“智能排课”修改', changes: [] }
    }
    const existing = result.personUid ? records.list(schoolUid, result.personUid) ?? [] : []
    const draft: PersonDraft = { schoolName, activeTerm: term, columns: row.cells, numericCells: row.numericCells, chosen, handled: new Set() }
    const changes: ImportChange[] = []
    for (const column of columns) {
      if (!column.write || !chosen.has(column.id) || row.cells[column.id] === undefined) continue
      const written = column.write(row.cells[column.id], draft, ctx)
      // A link inside one column's changes (a registration to its certificate) is renumbered to the row's whole list.
      const offset = changes.length
      changes.push(...written.changes.map(change => change.link ? { ...change, link: { ...change.link, toColumnChange: change.link.toColumnChange + offset } } : change))
      result.issues.push(...written.issues)
    }
    // Updating only 是否任班主任 when 任教班级、学科、节数 is not in the changes updates the existing active-term teaching record(s).
    if (chosen.has('headTeacher') && !changes.some(change => change.kind === 'teaching')) {
      const rawHead = (row.cells.headTeacher ?? '').trim()
      if (rawHead === '是' || rawHead === '否') {
        const currentTeachings = existing.filter(record => record.kind === 'teaching' && record.status !== 'voided' && (!term || record.values.学期编号 === term.termUid))
        currentTeachings.forEach((record, index) => {
          const nextHead = rawHead === '是' ? (index === 0 ? '是' : '否') : '否'
          changes.push({ column: 'headTeacher', kind: 'teaching', key: { 学期编号: text(record.values.学期编号), 班级: text(record.values.班级), 学科: text(record.values.学科) }, values: { 是否班主任: nextHead } })
        })
      }
    }
    const blockingIssues = result.issues.filter(issue => !issue.warning)
    if (blockingIssues.length > 0) {
      return { ...result, action: 'error', reason: blockingIssues.map(issue => issue.message).join('；'), changes: [] }
    }
    if (!result.personUid) {
      const hasBirthChange = changes.some(change => change.kind === 'basic' && change.values.出生日期)
      const derivedBirth = !hasBirthChange && identity ? birthFromIdentity(identity) : null
      changes.unshift({
        column: 'identity',
        kind: 'basic',
        values: { 姓名: name, 身份证号码: identity as string, ...(derivedBirth ? { 出生日期: derivedBirth } : {}) },
      })
      // Every person created from 在编教职工基本信息登记表 / 事业单位工作人员信息表 / 人事档案总表 gets a confirmed in-service
      // employment record (marked 待核实) so month-end payroll snapshots do not stall on missing employment status.
      if ((form === 'basicInfo' || form === 'staffInfo' || form === 'master') && !changes.some(change => change.kind === 'employment')) {
        changes.push({ column: 'onDuty', kind: 'employment', values: { 编制单位: schoolName, 实际工作单位: schoolName, 人员状态: '在职', 是否在岗: '是', 核实状态: '待核实' } })
      }
    }
    const shift = !result.personUid ? 1 : 0
    // Merge changes that land on the same record (basic, current employment, a keyed record).
    const planned: PlannedChange[] = []
    const indexOf = new Map<number, number>()
    changes.forEach((original, at) => {
      // A linked change (资格注册 → its 教师资格) points at the planned record of the change it links to.
      const linked = original.link ? planned[indexOf.get(original.link.toColumnChange + shift) ?? -1] : undefined
      let linkedRecordUid = linked?.recordUid
      if (original.link && !linkedRecordUid) {
        const refChange = changes[original.link.toColumnChange + shift]
        const existingTarget = refChange ? findRecord(existing, refChange) : undefined
        linkedRecordUid = existingTarget?.recordUid
      }
      if (original.link && !linkedRecordUid) { indexOf.set(at, -1); return }
      let change: ImportChange = linkedRecordUid && original.link ? { ...original, key: { [original.link.field]: linkedRecordUid }, values: { ...original.values, [original.link.field]: linkedRecordUid } } : original
      // The 职称 columns of one row describe one title, found by the 职称 written in the file.
      if (change.kind === 'title' && !change.key && (row.cells.title ?? '').trim()) {
        const rawTitle = row.cells.title.trim()
        const normalizedTitle = ctx.lookups.valueMap('职称简称').standard(rawTitle) ?? rawTitle
        change = { ...change, key: { 职称: normalizedTitle } }
      }
      const target = findRecord(existing, change)
      // In supplement mode (初始化补缺), an existing appointment's 岗位职务 and 职务类别 are never overwritten; only missing
      // fields (such as 岗位等级 / 岗位等级聘用时间 from 附件2) or a missing appointment record are filled.
      const keepExistingPost = target && change.kind === 'appointment' && (options.mode === 'supplement' || !change.key) && target.values.岗位职务
      const keepExistingCategory = target && change.kind === 'appointment' && (options.mode === 'supplement' || !chosen.has('postCategory')) && target.values.职务类别
      const values = target && change.kind === 'appointment'
        ? {
            ...change.values,
            ...(keepExistingPost ? { 岗位职务: String(target.values.岗位职务) } : {}),
            ...(keepExistingCategory ? { 职务类别: String(target.values.职务类别) } : {}),
            ...(options.mode === 'supplement' && target.values.依据 ? { 依据: String(target.values.依据) } : {}),
          }
        : change.values
      const canFillInSupplement = (field: string, before: string) => {
        if (!before.trim()) return true
        if (change.kind === 'employment' && field === '编制单位' && before === schoolName && text(target?.values.核实状态) === '待核实') return true
        return false
      }
      // Several columns can describe one new record: the single ones (basic, current employment) or the same key.
      const same = planned.findIndex(item => item.kind === change.kind && (target ? item.recordUid === target.recordUid
        : item.action === 'new' && (change.kind === 'basic' || change.kind === 'employment' || (change.key !== undefined && JSON.stringify(item.key) === JSON.stringify(change.key)))))
      const effectivePeriod = resolveImportedPeriod(target, change.period)
      const isPlaceholderDowngrade = (field: string, before: string, after: string) => {
        if (!target || !before) return false
        if (field === '核实状态' && after === '待核实') return true
        if (field === '证书状态' && after === '有效') return true
        if (field === '依据' && after.startsWith('导入：')) return true
        return false
      }
      const fields = Object.entries(values)
        .map(([field, value]) => ({ field, before: text(target?.values[field]), after: text(value) }))
        .filter(item =>
          item.before !== item.after
          && !sameMonthDay(item.before, item.after)
          && !isPlaceholderDowngrade(item.field, item.before, item.after)
          && (options.mode !== 'supplement' || !target || canFillInSupplement(item.field, item.before)),
        )
      const periodChanged = Boolean(effectivePeriod && (options.mode !== 'supplement' || !target?.validFrom))
      if (!fields.length && !periodChanged) { indexOf.set(at, same >= 0 ? same : -1); return }
      if (same >= 0) {
        for (const item of fields) if (!planned[same].fields.some(existingField => existingField.field === item.field)) planned[same].fields.push(item)
        if (periodChanged && effectivePeriod) planned[same].period = effectivePeriod
        indexOf.set(at, same)
        return
      }
      planned.push({ kind: change.kind, label: definitions[change.kind].label, action: target ? 'update' : 'new', recordUid: target?.recordUid ?? randomUUID(), fields, draft: Boolean(change.draft), period: periodChanged ? effectivePeriod : undefined, key: change.key })
      indexOf.set(at, planned.length - 1)
    })
    result.changes = planned
    result.action = result.personUid ? (planned.length ? 'update' : 'skip') : 'create'
    if (result.action === 'skip' && !result.reason) result.reason = '没有需要更新的内容'
    return result
  }

  function writePlannedRows(
    schoolUid: string,
    formTag: string,
    fileName: string,
    fileSha256: string,
    rows: PlannedRow[],
    summary: { create: number; update: number; skip: number; error: number; choose: number },
    actor: { accountUid: string; name: string },
  ) {
    if (suspectedIdentity.test(fileName)) throw new RegisterReadError('导入文件名中不能包含疑似身份证号码')
    // 2026-11-22 user decision: any validation error or unresolved choice blocks the entire import.
    const blockedRows = rows.filter(row => row.action === 'error' || row.action === 'choose')
    if (blockedRows.length > 0) {
      const lines = blockedRows.slice(0, 50).map(row => {
        const detail = row.issues.filter(issue => !issue.warning).map(issue => issue.message).join('；') || row.reason || '存在校验错误'
        return `第 ${row.rowNumber} 行（${row.name || '未填姓名'}）：${detail}`
      })
      const suffix = blockedRows.length > 50 ? `\n…其余 ${blockedRows.length - 50} 行错误请修正后重新上传` : ''
      throw new RegisterReadError(`表格存在 ${blockedRows.length} 行错误，已阻拦整表导入：\n${lines.join('\n')}${suffix}`)
    }
    const school = schoolOf(schoolUid) as { name: string }
    const basis = '导入：' + fileName
    const batchUid = 'import-' + randomUUID()
    const stamp = new Date(now()).toISOString()
    let applied = 0
    const failures: { rowNumber: number; message: string }[] = []
    // A legacy-style source for this school, so new people are created through the same rules as every other import.
    if (!db.prepare("SELECT 1 FROM migration_school_id_map WHERE source_system = 'platform' AND source_table = 'org_schools' AND source_id = ?").get(schoolUid)) {
      db.prepare("INSERT INTO migration_school_id_map (source_system, source_table, source_id, target_uid) VALUES ('platform', 'org_schools', ?, ?)").run(schoolUid, schoolUid)
    }
    db.prepare(`INSERT INTO hr_registration_batches (batch_uid, school_uid, form, file_name, file_sha256, status, total_count, applied_count, created_by_account_uid, created_by_name, updated_by_account_uid, updated_by_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'applied', ?, 0, ?, ?, ?, ?, ?, ?)`).run(batchUid, schoolUid, formTag, fileName.slice(0, 200) || '未命名.xlsx', fileSha256, rows.length, actor.accountUid, actor.name, actor.accountUid, actor.name, stamp, stamp)
    const logRow = db.prepare(`INSERT INTO hr_registration_batch_rows (batch_row_uid, batch_uid, row_no, name, person_uid, kind, values_json, outcome, issues_json) VALUES (?, ?, ?, ?, ?, 'person', ?, ?, ?)`)
    for (const row of rows) {
      if (row.action !== 'create' && row.action !== 'update') { logRow.run(randomUUID(), batchUid, row.rowNumber, row.name, row.personUid, JSON.stringify({ action: row.action, reason: row.reason ?? '' }), 'rejected', JSON.stringify(row.issues.map(issue => issue.message))); continue }
      try {
        db.transaction(() => {
          let personUid = row.personUid
          if (!personUid) {
            const identity = row.changes.find(change => change.kind === 'basic')?.fields.find(field => field.field === '身份证号码')?.after ?? ''
            const normalized = normalizeIdentityNumber(identity)
            if (!normalized.ok || !keys) throw new Error('身份证号码不符合 18 位规则')
            const digest = identityNumberDigest(normalized.value, keys.digestKey)
            const existingPerson = byDigest.get(digest)
            if (existingPerson && !db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND valid_until IS NULL').get(existingPerson.personUid)) {
              personUid = existingPerson.personUid
              if (existingPerson.name !== row.name) {
                db.prepare('UPDATE people_persons SET name = ?, revision = revision + 1 WHERE person_uid = ?').run(row.name, personUid)
              }
              const maxFrom = db.prepare<[string, string], number | null>('SELECT max(valid_from) FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ?').pluck().get(personUid, schoolUid)
              const validFrom = maxFrom !== null && maxFrom !== undefined ? Math.max(now(), maxFrom + 1) : now()
              db.prepare('INSERT INTO people_school_affiliations (person_uid, school_uid, valid_from) VALUES (?, ?, ?)').run(personUid, schoolUid, validFrom)
              db.prepare('INSERT INTO people_events (person_uid, action, actor, occurred_at, detail) VALUES (?, ?, ?, ?, ?)')
                .run(personUid, 'affiliate', actor.name, now(), JSON.stringify({ school_uid: schoolUid, source: 'register_import' }))
            } else {
              importPeople(db, { regionUid: regionUidOf(db), rows: [{ source: { system: 'platform-import', table: batchUid, id: String(row.rowNumber) }, schoolSource: { system: 'platform', table: 'org_schools', id: schoolUid }, identity: normalized.value, name: row.name }] }, keys, now(), actor.name)
              personUid = byDigest.get(digest)?.personUid ?? null
            }
            if (!personUid) throw new Error('人员没有建成')
          }
          const existing = records.list(schoolUid, personUid) ?? []
          const basicChange = row.changes.find(change => change.kind === 'basic')
          const basicExisting = existing.find(record => record.kind === 'basic')?.values ?? {}
          const fallbackStart =
            toDayDate(basicChange?.fields.find(f => f.field === '本县入编时间')?.after ?? text(basicExisting.本县入编时间)) ??
            toDayDate(basicChange?.fields.find(f => f.field === '进本单位时间')?.after ?? text(basicExisting.进本单位时间)) ??
            toDayDate(basicChange?.fields.find(f => f.field === '参加工作时间')?.after ?? text(basicExisting.参加工作时间)) ??
            '2020-01-01'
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
              values.核实状态 = values.核实状态 || '待核实'
            }
            let period = change.period ?? (target ? { validFrom: target.validFrom, validTo: target.validTo, precision: target.datePrecision as 'day' } : { validFrom: null, validTo: null, precision: 'unknown' as const })
            if ((change.kind === 'employment' || (change.kind === 'appointment' && !change.draft)) && period.precision !== 'day') {
              period = { validFrom: toDayDate(period.validFrom) ?? fallbackStart, validTo: period.validTo, precision: 'day' }
            }
            // Q8: confirmed, with 核实状态 待核实; a period record needs an exact start date to be confirmed, so otherwise it is a draft.
            const confirmable = !change.draft && (!periodKinds.includes(change.kind) || period.precision === 'day')
            const input: RecordInput = { kind: change.kind, personUid, recordUid: change.recordUid, baseRevision: target?.revision ?? 0, values,
              status: confirmable ? 'confirmed' : 'draft', datePrecision: period.precision, validFrom: period.validFrom, validTo: period.validTo, basis }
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
    return { batchUid, applied, failures, summary }
  }

  // Writes a plan. Only rows planned as create or update are written; everything else is reported unchanged.
  async function apply(schoolUid: string, form: RegisterForm, data: Buffer, options: Options, actor: { accountUid: string; name: string }) {
    const result = await plan(schoolUid, form, data, options)
    return writePlannedRows(schoolUid, form, options.fileName, result.fileSha256, result.rows, result.summary, actor)
  }

  // Multi-table batch onboarding: auto-detects each uploaded file by header, requires 在编教职工基本信息登记表 (or 人事档案总表)
  // as the sole roster anchor, optionally merges 年度考核结果登记表 and 在职人员工资花名册 by fixed field priority, and discards
  // retired/transferred rows absent from the primary roster.
  async function planBatchInit(schoolUid: string, inputs: BatchInputFile[]): Promise<BatchInitPlan> {
    const school = schoolOf(schoolUid)
    if (!school) throw new Error('学校不存在')
    if (!inputs.length) throw new RegisterReadError('请至少选择《在编教职工基本信息登记表》文件')

    const byForm = new Map<RegisterForm, BatchInputFile>()
    for (const item of inputs) {
      if (suspectedIdentity.test(item.fileName)) {
        throw new RegisterReadError('导入文件名中不能包含疑似身份证号码')
      }
      const form = await detectRegisterForm(item.data, item.sheetName)
      if (form === 'staffInfo') {
        throw new RegisterReadError(`《${item.fileName}》被识别为《事业单位工作人员信息表》（仅用于导出），初始化请勿选入该表`)
      }
      if (byForm.has(form) || (form === 'basicInfo' && byForm.has('master')) || (form === 'master' && byForm.has('basicInfo'))) {
        throw new RegisterReadError(`重复选择了《${registerFormLabels[form]}》（${item.fileName}），每种表格只需选一份`)
      }
      byForm.set(form, item)
    }

    const primaryEntry = byForm.has('basicInfo')
      ? { form: 'basicInfo' as const, file: byForm.get('basicInfo')! }
      : byForm.has('master')
        ? { form: 'master' as const, file: byForm.get('master')! }
        : null
    if (!primaryEntry) {
      throw new RegisterReadError('缺少《在编教职工基本信息登记表》作为建档主表；请先选入《在编教职工基本信息登记表》（另两张表可选一起选入）')
    }

    const primaryRead = await readRegister(primaryEntry.form, primaryEntry.file.data, resolveRegisterColumns(db, primaryEntry.form, now), primaryEntry.file.sheetName)
    const payrollFile = byForm.get('payrollRoster')
    const assessmentFile = byForm.get('assessment')
    const payrollRead = payrollFile ? await readRegister('payrollRoster', payrollFile.data, resolveRegisterColumns(db, 'payrollRoster', now), payrollFile.sheetName) : null
    const assessmentRead = assessmentFile ? await readRegister('assessment', assessmentFile.data, resolveRegisterColumns(db, 'assessment', now), assessmentFile.sheetName) : null

    interface PrimaryMeta {
      index: number
      row: RegisterRow
      gender: string
      birthMonth: string
      ambiguousFrom?: string[]
    }
    const primaryMeta: PrimaryMeta[] = primaryRead.rows.map((row, index) => {
      const norm = normalizeIdentityNumber(row.cells.identity ?? '')
      const id = norm.ok ? norm.value : ''
      const birthMonth = (id ? birthFromIdentity(id)?.slice(0, 7) : '') || (readDate(row.cells.birth ?? '')?.value.slice(0, 7) ?? '')
      const genderFromId = id ? (Number(id[16]) % 2 === 1 ? '男' : '女') : ''
      return { index, row, gender: (row.cells.gender ?? '').trim() || genderFromId, birthMonth }
    })

    const matchToPrimary = (auxRow: RegisterRow, sourceLabel: string): PrimaryMeta | null => {
      let cands = primaryMeta.filter(m => m.row.cells.name === auxRow.cells.name)
      if (!cands.length) return null
      if (cands.length === 1) return cands[0]
      const auxGender = (auxRow.cells.gender ?? '').trim()
      if (auxGender) {
        const gFiltered = cands.filter(m => !m.gender || m.gender === auxGender)
        if (gFiltered.length === 1) return gFiltered[0]
        if (gFiltered.length > 1) cands = gFiltered
      }
      const auxBirthMonth = readDate(auxRow.cells.birth ?? '')?.value.slice(0, 7) ?? ''
      if (auxBirthMonth) {
        const bFiltered = cands.filter(m => m.birthMonth === auxBirthMonth)
        if (bFiltered.length === 1) return bFiltered[0]
        if (bFiltered.length > 1) cands = bFiltered
      }
      cands[0].ambiguousFrom = [...(cands[0].ambiguousFrom ?? []), sourceLabel]
      return cands[0]
    }

    const payrollByPrimary = new Map<number, RegisterRow>()
    let payrollMatched = 0
    let payrollDiscarded = 0
    if (payrollRead) {
      for (const prRow of payrollRead.rows) {
        const target = matchToPrimary(prRow, registerFormLabels.payrollRoster)
        if (!target) { payrollDiscarded += 1; continue }
        payrollMatched += 1
        if (!payrollByPrimary.has(target.index)) payrollByPrimary.set(target.index, prRow)
      }
    }

    const assessmentByPrimary = new Map<number, RegisterRow>()
    let assessmentMatched = 0
    let assessmentDiscarded = 0
    if (assessmentRead) {
      for (const asRow of assessmentRead.rows) {
        const target = matchToPrimary(asRow, registerFormLabels.assessment)
        if (!target) { assessmentDiscarded += 1; continue }
        assessmentMatched += 1
        if (!assessmentByPrimary.has(target.index)) assessmentByPrimary.set(target.index, asRow)
      }
    }

    const cleanDash = (raw?: string) => {
      const s = (raw ?? '').trim()
      return !s || s === '--' || s === '—' || s === '-' || s === '.' ? '' : s
    }

    const mergedRows: RegisterRow[] = primaryMeta.map(meta => {
      const cells: Record<string, string> = { ...meta.row.cells }
      const numericCells = { ...(meta.row.numericCells ?? {}) }
      // 任教信息（任教班级、学科、节数及是否任班主任）在初始化建档时弃用，不导入
      delete cells.teaching
      delete cells.headTeacher
      delete numericCells.teaching
      delete numericCells.headTeacher
      const prRow = payrollByPrimary.get(meta.index)
      const pr = prRow?.cells
      if (pr) {
        const prWorkStart = cleanDash(pr.workStart)
        if (prWorkStart) {
          const primaryWorkDate = readDate(cells.workStart ?? '')
          const prWorkDate = readDate(prWorkStart)
          const keepExactPrimaryDay = Boolean(
            primaryWorkDate?.precision === 'day'
            && prWorkDate?.precision === 'month'
            && sameMonthDay(primaryWorkDate.value, prWorkDate.value),
          )
          if (!keepExactPrimaryDay) {
            cells.workStart = prWorkStart
            if (prRow.numericCells?.workStart) numericCells.workStart = prRow.numericCells.workStart
            else delete numericCells.workStart
          }
        }
        if (cleanDash(pr.workingYears)) cells.workingYears = cleanDash(pr.workingYears).replace(/\.0$/, '')
        if (cleanDash(pr.schoolingYears)) cells.schoolingYears = cleanDash(pr.schoolingYears)
        if (cleanDash(pr.postLevel)) cells.postLevel = cleanDash(pr.postLevel)
        if (cleanDash(pr.postLevelSince)) {
          cells.postLevelSince = cleanDash(pr.postLevelSince)
          if (prRow.numericCells?.postLevelSince) numericCells.postLevelSince = prRow.numericCells.postLevelSince
          else delete numericCells.postLevelSince
        }
        if (cleanDash(pr.salaryGrade)) cells.salaryGrade = cleanDash(pr.salaryGrade)
      }
      const asRow = assessmentByPrimary.get(meta.index)
      const as = asRow?.cells
      if (as) {
        if (!cells.putonghua && (as.putonghua ?? '').trim()) cells.putonghua = as.putonghua.trim()
        if (!cells.workNature && (as.workNature ?? '').trim()) cells.workNature = as.workNature.trim()
        if (!cells.establishedSchool && (as.establishedSchool ?? '').trim()) cells.establishedSchool = as.establishedSchool.trim()
        if (!cells.workStart && (as.workStart ?? '').trim()) {
          cells.workStart = as.workStart.trim()
          if (asRow.numericCells?.workStart) numericCells.workStart = asRow.numericCells.workStart
        }
        if (!cells.partyJoined && (as.partyJoined ?? '').trim()) {
          cells.partyJoined = as.partyJoined.trim()
          if (asRow.numericCells?.partyJoined) numericCells.partyJoined = asRow.numericCells.partyJoined
        }
        if (!cells.phone && (as.remark ?? '').trim()) cells.phone = as.remark.trim()
        if (!cells.gender && (as.gender ?? '').trim()) cells.gender = as.gender.trim()
        if (!cells.ethnicity && (as.ethnicity ?? '').trim()) cells.ethnicity = as.ethnicity.trim()
        if (!cells.appointment && (as.job ?? '').trim()) cells.appointment = as.job.trim()
      }
      return { rowNumber: meta.row.rowNumber, cells, ...(Object.keys(numericCells).length ? { numericCells } : {}) }
    })

    const masterColumns = resolveRegisterColumns(db, 'master', now)
    const chosen = new Set(masterColumns.filter(col => col.write).map(col => col.id))
    chosen.delete('name')
    chosen.delete('identity')
    chosen.delete('teaching')
    chosen.delete('headTeacher')
    const term = activeTerm(schoolUid)
    const combinedName = inputs.map(f => f.fileName).join(' + ')
    const ctx: Ctx = { lookups, customFields: customFields.list().filter(item => item.active), fileName: combinedName }

    const dupByRow = findDuplicateIdentityRows(mergedRows)
    const plannedRows = mergedRows.map((row, idx) => {
      const planned = planRow(schoolUid, school.name, 'master', masterColumns, row, true, chosen, term, ctx, { mode: 'initial', fileName: combinedName }, dupByRow.get(row.rowNumber))
      const amb = primaryMeta[idx].ambiguousFrom
      if (amb?.length) {
        planned.issues.push({ column: 'name', message: `《${amb.join('》《')}》中存在同名且性别出生年月一致的人员，已按首条合并，请建档后核对`, warning: true })
      }
      return planned
    })

    const summary = { create: 0, update: 0, skip: 0, error: 0, choose: 0 }
    for (const row of plannedRows) summary[row.action] += 1

    const files: BatchRecognizedFile[] = [
      {
        fileName: primaryEntry.file.fileName,
        ...(primaryEntry.file.sheetName ? { sheetName: primaryEntry.file.sheetName } : {}),
        form: primaryEntry.form,
        label: registerFormLabels[primaryEntry.form],
        totalRows: primaryRead.rows.length,
        matchedRows: primaryRead.rows.length,
        discardedRows: 0,
      },
    ]
    if (assessmentFile && assessmentRead) {
      files.push({
        fileName: assessmentFile.fileName,
        ...(assessmentFile.sheetName ? { sheetName: assessmentFile.sheetName } : {}),
        form: 'assessment',
        label: registerFormLabels.assessment,
        totalRows: assessmentRead.rows.length,
        matchedRows: assessmentMatched,
        discardedRows: assessmentDiscarded,
      })
    }
    if (payrollFile && payrollRead) {
      files.push({
        fileName: payrollFile.fileName,
        ...(payrollFile.sheetName ? { sheetName: payrollFile.sheetName } : {}),
        form: 'payrollRoster',
        label: registerFormLabels.payrollRoster,
        totalRows: payrollRead.rows.length,
        matchedRows: payrollMatched,
        discardedRows: payrollDiscarded,
      })
    }

    const missingOptionalForms: { form: RegisterForm; label: string }[] = []
    if (!assessmentFile) missingOptionalForms.push({ form: 'assessment', label: registerFormLabels.assessment })
    if (!payrollFile) missingOptionalForms.push({ form: 'payrollRoster', label: registerFormLabels.payrollRoster })

    return { files, missingOptionalForms, rows: plannedRows, summary }
  }

  async function applyBatchInit(schoolUid: string, inputs: BatchInputFile[], actor: { accountUid: string; name: string }) {
    const result = await planBatchInit(schoolUid, inputs)
    const combinedHash = createHash('sha256')
    for (const item of inputs) combinedHash.update(item.data)
    const combinedName = result.files.map(f => f.fileName).join(' + ')
    const written = writePlannedRows(schoolUid, 'batchInit', combinedName, combinedHash.digest('hex'), result.rows, result.summary, actor)
    return { ...written, files: result.files }
  }

  return { plan, apply, planBatchInit, applyBatchInit }
}

function regionUidOf(db: PlatformDatabase) {
  return db.prepare<[], string>('SELECT region_uid FROM region_profile').pluck().get() as string
}
