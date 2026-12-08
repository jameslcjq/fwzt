import { randomUUID } from 'node:crypto'
import { insertGrants, isRoleForScope, readAccountGrants, type AccountGrant, type GrantScope } from '../auth/accounts.js'
import { hashNewPassword } from '../auth/legacy-passwords.js'
import { hasPlatformMigration, type PlatformDatabase } from '../database.js'

// Administration of the region's directory (2026-11-18): schools and their codes, 片区 (districts), and accounts with
// their posts. Every change writes one row to audit_admin_events (migration 027); no password or hash is ever logged.
// Who may do what is decided by the caller (HTTP layer) through the `Authority` it passes in.

export class DirectoryError extends Error {
  constructor(readonly code: 'not_found' | 'conflict' | 'invalid' | 'forbidden', message: string) { super(message) }
}
export interface Actor { accountUid: string; name: string }

// What the acting administrator may touch.
// - platform: everything, including region, district and platform posts.
// - bureau:   bureau_admin — bureau-level (region) and district viewer accounts only; never platform or school posts.
// - region:   legacy alias for school-scoped grants only.
// - school:   school_admin of one school — accounts whose posts are all at that school, and only that school's posts.
export type Authority = { kind: 'platform' } | { kind: 'bureau' } | { kind: 'region' } | { kind: 'school'; schoolUid: string }

export const editableSchemes = ['finance_code', 'school_id_code', 'bureau_code'] as const
export type EditableScheme = typeof editableSchemes[number]
const legacySchoolRoles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_travel', 'school_invoice'] as const
const v40SchoolRoles = ['school_admin', 'school_hr', 'school_academic', 'school_finance', 'school_cashier', 'school_ledger'] as const

export const defaultInitialPassword = 'admin123'
export const defaultResetPassword = defaultInitialPassword

export function initialPassword() {
  return defaultInitialPassword
}

export function createDirectory(db: PlatformDatabase, now: () => number, invoiceDb?: PlatformDatabase) {
  if (!hasPlatformMigration(db, 27)) throw new Error('Directory administration needs migration 027')
  const invoiceTarget = invoiceDb ?? db
  const hasFpglUnits = () => Boolean(invoiceTarget.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'fpgl_units'").get())
  function findInvoiceUnit(schoolUid: string, oldCode: string | undefined, oldName: string, nextCode: string | undefined) {
    if (!hasFpglUnits()) return undefined
    const mappedIds = db.prepare<[string], string>(
      "SELECT source_id FROM migration_school_id_map WHERE source_system = 'fpgl' AND source_table = 'units' AND target_uid = ?",
    ).pluck().all(schoolUid)
    for (const id of mappedIds) {
      const hit = invoiceTarget.prepare<[string], { id: string; name: string; code: string | null }>(
        "SELECT id, name, code FROM fpgl_units WHERE id = ? AND status = 'active'",
      ).get(id)
      if (hit) return hit
    }
    for (const code of [oldCode, nextCode]) {
      if (!code) continue
      const byCode = invoiceTarget.prepare<[string], { id: string; name: string; code: string | null }>(
        "SELECT id, name, code FROM fpgl_units WHERE code = ? AND status = 'active'",
      ).all(code)
      if (byCode.length === 1) return byCode[0]
    }
    const byOldName = invoiceTarget.prepare<[string], { id: string; name: string; code: string | null }>(
      "SELECT id, name, code FROM fpgl_units WHERE name = ? AND status = 'active'",
    ).get(oldName)
    if (byOldName) return byOldName
    const recentUpdates = db.prepare<[string], string>(
      "SELECT detail_json FROM audit_admin_events WHERE target_type = 'school' AND target_uid = ? AND action = 'update' ORDER BY rowid DESC LIMIT 5",
    ).pluck().all(schoolUid)
    for (const raw of recentUpdates) {
      try {
        const parsed = JSON.parse(raw) as { name?: { from?: unknown } }
        const priorName = typeof parsed.name?.from === 'string' ? parsed.name.from : ''
        if (!priorName || priorName === oldName) continue
        const byPrior = invoiceTarget.prepare<[string], { id: string; name: string; code: string | null }>(
          "SELECT id, name, code FROM fpgl_units WHERE name = ? AND status = 'active'",
        ).get(priorName)
        if (byPrior) return byPrior
      } catch { /* ignore malformed audit detail */ }
    }
    return undefined
  }
  function rememberInvoiceUnit(schoolUid: string, unitId: string) {
    db.prepare("INSERT OR IGNORE INTO migration_school_id_map (source_system, source_table, source_id, target_uid) VALUES ('fpgl', 'units', ?, ?)")
      .run(unitId, schoolUid)
  }
  function syncInvoiceUnit(schoolUid: string, oldCode: string | undefined, oldName: string, nextCode: string | undefined, nextName: string) {
    const target = findInvoiceUnit(schoolUid, oldCode, oldName, nextCode)
    if (!target) return
    rememberInvoiceUnit(schoolUid, target.id)
    const updatedCode = nextCode !== undefined ? nextCode : target.code
    if (target.name === nextName && target.code === updatedCode) return
    invoiceTarget.prepare('UPDATE fpgl_units SET name = ?, code = ?, updated_at = ? WHERE id = ?')
      .run(nextName, updatedCode, new Date(now()).toISOString(), target.id)
  }
  const log = db.prepare(`INSERT INTO audit_admin_events (target_type, target_uid, action, detail_json, actor_account_uid, actor_name, occurred_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const record = (type: 'account' | 'school' | 'district', uid: string, action: string, detail: object, actor: Actor) =>
    log.run(type, uid, action, JSON.stringify(detail), actor.accountUid, actor.name, now())
  const text = (value: unknown, label: string, max = 100) => {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new DirectoryError('invalid', label + '须为 1 到 ' + max + ' 个字')
    return value.trim()
  }

  // ---------------- Schools ----------------
  function setCodes(schoolUid: string, codes: Partial<Record<EditableScheme, string | null>>) {
    for (const scheme of editableSchemes) {
      if (!(scheme in codes)) continue
      const value = codes[scheme]
      if (value === null || value === undefined || !String(value).trim()) {
        if (scheme === 'bureau_code' && hasPlatformMigration(db, 6) && db.prepare('SELECT 1 FROM bureau_school_registry WHERE school_uid = ?').get(schoolUid)) {
          throw new DirectoryError('conflict', '该校已在教育局报表登记，不能清空报表编码（可修改为新的报表编码）')
        }
        db.prepare('DELETE FROM org_school_identifiers WHERE school_uid = ? AND scheme = ?').run(schoolUid, scheme)
        continue
      }
      const code = String(value).trim()
      if (code.length > 32) throw new DirectoryError('invalid', '编码不能超过 32 位')
      const holder = db.prepare<[string, string, string], string>('SELECT school_uid FROM org_school_identifiers WHERE scheme = ? AND value = ? AND school_uid <> ?').pluck().get(scheme, code, schoolUid)
      if (holder) throw new DirectoryError('conflict', '编码 ' + code + ' 已被另一所学校使用')
      db.prepare('DELETE FROM org_school_identifiers WHERE school_uid = ? AND scheme = ?').run(schoolUid, scheme)
      db.prepare('INSERT INTO org_school_identifiers (school_uid, scheme, value) VALUES (?, ?, ?)').run(schoolUid, scheme, code)
    }
  }
  function setDistrict(schoolUid: string, districtUid: string | null) {
    db.prepare('DELETE FROM org_district_schools WHERE school_uid = ?').run(schoolUid)
    if (!districtUid) return
    if (!db.prepare('SELECT 1 FROM org_districts WHERE district_uid = ?').get(districtUid)) throw new DirectoryError('not_found', '片区不存在')
    db.prepare('INSERT INTO org_district_schools (district_uid, school_uid) VALUES (?, ?)').run(districtUid, schoolUid)
  }
  function createSchool(input: { name: unknown; codes?: Partial<Record<EditableScheme, string | null>>; districtUid?: string | null }, actor: Actor) {
    const name = text(input.name, '学校名称')
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM org_schools WHERE name = ?').get(name)) throw new DirectoryError('conflict', '已有同名学校：' + name)
      const schoolUid = randomUUID()
      db.prepare("INSERT INTO org_schools (school_uid, name, status) VALUES (?, ?, 'active')").run(schoolUid, name)
      setCodes(schoolUid, input.codes ?? {})
      setDistrict(schoolUid, input.districtUid ?? null)
      record('school', schoolUid, 'create', { name, codes: input.codes ?? {}, districtUid: input.districtUid ?? null }, actor)
      return schoolUid
    }).immediate()
  }
  function updateSchool(schoolUid: string, input: { name?: unknown; status?: unknown; codes?: Partial<Record<EditableScheme, string | null>>; districtUid?: string | null; ownership?: unknown }, actor: Actor) {
    let invoiceSync: { oldCode: string | undefined; oldName: string; nextCode: string | undefined; nextName: string } | null = null
    const result = db.transaction(() => {
      const current = db.prepare<[string], { name: string; status: string }>('SELECT name, status FROM org_schools WHERE school_uid = ?').get(schoolUid)
      if (!current) throw new DirectoryError('not_found', '学校不存在')
      const oldFinanceCode = db.prepare<[string], string>("SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1").pluck().get(schoolUid)
      let nextName = current.name
      const changes: Record<string, unknown> = {}
      if (input.name !== undefined) {
        const name = text(input.name, '学校名称')
        if (name !== current.name) {
          if (db.prepare('SELECT 1 FROM org_schools WHERE name = ? AND school_uid <> ?').get(name, schoolUid)) throw new DirectoryError('conflict', '已有同名学校：' + name)
          db.prepare('UPDATE org_schools SET name = ?, revision = revision + 1 WHERE school_uid = ?').run(name, schoolUid)
          if (hasPlatformMigration(db, 13)) {
            db.prepare('UPDATE fund_schools SET unit_name = ?, school_uid = COALESCE(school_uid, ?) WHERE school_uid = ? OR unit_name = ?').run(name, schoolUid, schoolUid, current.name)
            db.prepare('UPDATE fund_schools SET merge_center = ? WHERE merge_center = ?').run(name, current.name)
          }
          nextName = name
          changes.name = { from: current.name, to: name }
        }
      }
      if (input.status !== undefined) {
        if (input.status !== 'active' && input.status !== 'inactive') throw new DirectoryError('invalid', '状态只能是启用或停用')
        const verification = hasPlatformMigration(db, 14)
          ? db.prepare<[string], string>('SELECT verification FROM school_provisioning WHERE school_uid = ?').pluck().get(schoolUid)
          : undefined
        if (current.status === 'unverified' || verification === 'unverified') throw new DirectoryError('invalid', '待核实学校请先在“核实”里确认')
        if (input.status !== current.status) {
          db.prepare('UPDATE org_schools SET status = ?, revision = revision + 1 WHERE school_uid = ?').run(input.status, schoolUid)
          changes.status = { from: current.status, to: input.status }
        }
      }
      if (input.ownership !== undefined && hasPlatformMigration(db, 28)) {
        if (input.ownership !== null && input.ownership !== '公办' && input.ownership !== '民办') throw new DirectoryError('invalid', '办学性质只能是公办或民办')
        db.prepare('UPDATE org_schools SET ownership = ? WHERE school_uid = ?').run(input.ownership, schoolUid)
        changes.ownership = input.ownership
      }
      if (input.codes) { setCodes(schoolUid, input.codes); changes.codes = input.codes }
      if (input.districtUid !== undefined) { setDistrict(schoolUid, input.districtUid); changes.districtUid = input.districtUid }
      if (Object.keys(changes).length) record('school', schoolUid, 'update', changes, actor)
      const newFinanceCode = db.prepare<[string], string>("SELECT value FROM org_school_identifiers WHERE school_uid = ? AND scheme = 'finance_code' ORDER BY value LIMIT 1").pluck().get(schoolUid)
      // Always attempt idempotent invoice sync when name or codes are saved so a retry after an invoice.db write error recovers cleanly.
      if (input.name !== undefined || input.codes !== undefined) {
        const linkedUnit = findInvoiceUnit(schoolUid, oldFinanceCode, current.name, newFinanceCode)
        if (linkedUnit) rememberInvoiceUnit(schoolUid, linkedUnit.id)
        invoiceSync = { oldCode: oldFinanceCode, oldName: current.name, nextCode: newFinanceCode, nextName }
      }
      return changes
    }).immediate()
    if (invoiceSync) {
      const sync = invoiceSync as { oldCode: string | undefined; oldName: string; nextCode: string | undefined; nextName: string }
      syncInvoiceUnit(schoolUid, sync.oldCode, sync.oldName, sync.nextCode, sync.nextName)
    }
    return result
  }

  // ---------------- Districts ----------------
  function listDistricts() {
    return db.prepare<[], { districtUid: string; name: string; schools: number; viewers: number }>(`
      SELECT d.district_uid AS districtUid, d.name,
             (SELECT count(*) FROM org_district_schools s WHERE s.district_uid = d.district_uid) AS schools,
             (SELECT count(*) FROM auth_memberships m WHERE m.scope = 'district' AND m.district_uid = d.district_uid) AS viewers
      FROM org_districts d ORDER BY d.name`).all()
  }
  function createDistrict(nameValue: unknown, actor: Actor) {
    const name = text(nameValue, '片区名称', 50)
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM org_districts WHERE name = ?').get(name)) throw new DirectoryError('conflict', '已有同名片区：' + name)
      const districtUid = randomUUID()
      db.prepare('INSERT INTO org_districts (district_uid, name, created_at) VALUES (?, ?, ?)').run(districtUid, name, now())
      record('district', districtUid, 'create', { name }, actor)
      return districtUid
    }).immediate()
  }
  function renameDistrict(districtUid: string, nameValue: unknown, actor: Actor) {
    const name = text(nameValue, '片区名称', 50)
    db.transaction(() => {
      const current = db.prepare<[string], string>('SELECT name FROM org_districts WHERE district_uid = ?').pluck().get(districtUid)
      if (!current) throw new DirectoryError('not_found', '片区不存在')
      if (db.prepare('SELECT 1 FROM org_districts WHERE name = ? AND district_uid <> ?').get(name, districtUid)) throw new DirectoryError('conflict', '已有同名片区：' + name)
      db.prepare('UPDATE org_districts SET name = ? WHERE district_uid = ?').run(name, districtUid)
      record('district', districtUid, 'rename', { from: current, to: name }, actor)
    }).immediate()
  }
  // A district can be removed only when it holds no school and no viewer, so nothing silently loses its scope.
  function deleteDistrict(districtUid: string, actor: Actor) {
    db.transaction(() => {
      const found = listDistricts().find(item => item.districtUid === districtUid)
      if (!found) throw new DirectoryError('not_found', '片区不存在')
      if (found.schools || found.viewers) throw new DirectoryError('conflict', '片区里还有学校或片区浏览账号，请先移出')
      db.prepare('DELETE FROM org_districts WHERE district_uid = ?').run(districtUid)
      record('district', districtUid, 'delete', { name: found.name }, actor)
    }).immediate()
  }
  const schoolsOfDistrict = (districtUid: string) => db.prepare<[string], string>('SELECT school_uid FROM org_district_schools WHERE district_uid = ?').pluck().all(districtUid)

  // ---------------- Accounts ----------------
  function account(accountUid: string) {
    const row = db.prepare<[string], { accountUid: string; loginName: string; displayName: string; disabled: number; mustChangePassword: number }>(`
      SELECT account_uid AS accountUid, login_name AS loginName, display_name AS displayName, disabled, must_change_password AS mustChangePassword
      FROM auth_accounts WHERE account_uid = ?`).get(accountUid)
    if (!row) throw new DirectoryError('not_found', '账号不存在')
    return { ...row, disabled: Boolean(row.disabled), mustChangePassword: Boolean(row.mustChangePassword), grants: readAccountGrants(db, accountUid) }
  }
  function history(type: 'account' | 'school' | 'district', uid: string) {
    return db.prepare<[string, string], { action: string; detail: string; actorName: string; occurredAt: number }>(`
      SELECT action, detail_json AS detail, actor_name AS actorName, occurred_at AS occurredAt FROM audit_admin_events
      WHERE target_type = ? AND target_uid = ? ORDER BY event_id DESC LIMIT 50`).all(type, uid).map(row => ({ ...row, detail: JSON.parse(row.detail) as unknown }))
  }
  // An account the authority may manage at all.
  function assertManageable(authority: Authority, grants: readonly AccountGrant[]) {
    if (authority.kind === 'platform') return
    if (authority.kind === 'bureau') {
      if (grants.some(grant => grant.scope !== 'region' && grant.scope !== 'district')) {
        throw new DirectoryError('forbidden', '这个账号包含平台或学校岗位，请由系统管理员修改')
      }
      return
    }
    if (grants.some(grant => grant.scope !== 'school')) throw new DirectoryError('forbidden', '这个账号有教育局或平台岗位，只有平台管理员能修改')
    if (authority.kind === 'school' && grants.some(grant => grant.schoolUid !== authority.schoolUid)) {
      throw new DirectoryError('forbidden', '这个账号也在别的学校任职，请联系教育局或平台管理员修改')
    }
  }
  function assertGrantable(authority: Authority, grant: { scope: GrantScope; role: string; schoolUid: string | null; districtUid?: string | null }) {
    if (!isRoleForScope(grant.scope, grant.role)) throw new DirectoryError('invalid', '岗位与范围不匹配')
    if (grant.scope === 'school') {
      if (authority.kind === 'bureau') throw new DirectoryError('forbidden', '教育局管理员只能授予教育局本级或片区岗位')
      if (!grant.schoolUid || !db.prepare('SELECT 1 FROM org_schools WHERE school_uid = ?').get(grant.schoolUid)) throw new DirectoryError('not_found', '学校不存在')
      if (authority.kind === 'school' && grant.schoolUid !== authority.schoolUid) throw new DirectoryError('forbidden', '只能给本校岗位')
      return
    }
    if (authority.kind === 'bureau') {
      if (grant.scope !== 'region' && grant.scope !== 'district') throw new DirectoryError('forbidden', '教育局管理员只能授予教育局本级或片区岗位')
      if (grant.scope === 'district' && (!grant.districtUid || !db.prepare('SELECT 1 FROM org_districts WHERE district_uid = ?').get(grant.districtUid))) {
        throw new DirectoryError('not_found', '片区不存在')
      }
      return
    }
    if (authority.kind !== 'platform') throw new DirectoryError('forbidden', '只有平台管理员能授予教育局、片区或平台岗位')
    if (grant.scope === 'district' && (!grant.districtUid || !db.prepare('SELECT 1 FROM org_districts WHERE district_uid = ?').get(grant.districtUid))) {
      throw new DirectoryError('not_found', '片区不存在')
    }
  }
  type GrantInput = { scope: GrantScope; role: string; schoolUid?: string | null; districtUid?: string | null }
  const normalizeGrants = (grants: readonly GrantInput[]): AccountGrant[] => {
    const seen = new Set<string>()
    const result: AccountGrant[] = []
    for (const grant of grants) {
      if (!grant || typeof grant !== 'object' || typeof grant.scope !== 'string' || typeof grant.role !== 'string') throw new DirectoryError('invalid', '岗位格式不正确')
      const normalized: AccountGrant = { scope: grant.scope, role: grant.role, schoolUid: grant.scope === 'school' ? grant.schoolUid ?? null : null,
        ...(grant.scope === 'district' ? { districtUid: grant.districtUid ?? null } : {}), validFrom: 0, validUntil: null }
      const key = JSON.stringify([normalized.scope, normalized.schoolUid, normalized.districtUid ?? null, normalized.role])
      if (!seen.has(key)) { seen.add(key); result.push(normalized) }
    }
    return result
  }
  const enabledPlatformAdmins = (except: string) => db.prepare<[string], number>(`SELECT count(DISTINCT a.account_uid) FROM auth_accounts a
    JOIN auth_memberships m ON m.account_uid = a.account_uid AND m.scope = 'platform' AND m.role = 'platform_admin'
    WHERE a.disabled = 0 AND a.account_uid <> ?`).pluck().get(except) ?? 0

  function createAccount(authority: Authority, input: { loginName: unknown; displayName?: unknown; grants: readonly GrantInput[] }, actor: Actor) {
    const loginName = typeof input.loginName === 'string' ? input.loginName.trim() : ''
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(loginName)) throw new DirectoryError('invalid', '登录名为 3 到 64 位字母、数字或 ._-')
    const displayName = input.displayName === undefined || input.displayName === '' ? loginName : text(input.displayName, '显示名称', 64)
    const grants = normalizeGrants(input.grants)
    if (!grants.length) throw new DirectoryError('invalid', '至少选择一个岗位')
    for (const grant of grants) assertGrantable(authority, grant)
    const password = initialPassword()
    return hashNewPassword(password).then(hash => db.transaction(() => {
      if (db.prepare('SELECT 1 FROM auth_accounts WHERE login_name = ?').get(loginName)) throw new DirectoryError('conflict', '登录名已被使用')
      const accountUid = randomUUID()
      db.prepare(`INSERT INTO auth_accounts (account_uid, login_name, display_name, password_algorithm, password_hash, disabled, must_change_password)
        VALUES (?, ?, ?, 'bcrypt', ?, 0, 1)`).run(accountUid, loginName, displayName, hash)
      db.prepare('INSERT INTO migration_account_id_map (source_system, source_table, source_id, target_uid) VALUES (?, ?, ?, ?)')
        .run('platform', 'auth_accounts', loginName, accountUid)
      insertGrants(db, accountUid, grants)
      record('account', accountUid, 'create', { loginName, displayName, grants: grants.map(({ scope, role, schoolUid, districtUid }) => ({ scope, role, schoolUid, districtUid })) }, actor)
      return { accountUid, loginName, initialPassword: password }
    }).immediate())
  }
  function updateAccount(authority: Authority, accountUid: string, input: { displayName?: unknown; grants?: readonly GrantInput[] }, actor: Actor) {
    return db.transaction(() => {
      const current = account(accountUid)
      assertManageable(authority, current.grants)
      const changes: Record<string, unknown> = {}
      if (input.displayName !== undefined) {
        const displayName = text(input.displayName, '显示名称', 64)
        if (displayName !== current.displayName) {
          db.prepare('UPDATE auth_accounts SET display_name = ? WHERE account_uid = ?').run(displayName, accountUid)
          changes.displayName = { from: current.displayName, to: displayName }
        }
      }
      if (input.grants) {
        let grants = normalizeGrants(input.grants)
        // A school administrator edits only this school's posts; the account's posts elsewhere (there are none, see
        // assertManageable) are never touched.
        if (authority.kind === 'school') grants = grants.filter(grant => grant.scope === 'school' && grant.schoolUid === authority.schoolUid)
        for (const grant of grants) assertGrantable(authority, grant)
        if (!grants.length) throw new DirectoryError('invalid', '至少保留一个岗位；不再使用的账号请禁用')
        if (accountUid === actor.accountUid && current.grants.some(grant => grant.role === 'platform_admin') && !grants.some(grant => grant.role === 'platform_admin')) {
          throw new DirectoryError('forbidden', '不能取消自己的平台管理员岗位')
        }
        if (authority.kind === 'bureau' && accountUid === actor.accountUid && current.grants.some(grant => grant.scope === 'region' && grant.role === 'bureau_admin') && !grants.some(grant => grant.scope === 'region' && grant.role === 'bureau_admin')) {
          throw new DirectoryError('forbidden', '不能取消自己的教育局管理员岗位')
        }
        if (current.grants.some(grant => grant.role === 'platform_admin') && !grants.some(grant => grant.role === 'platform_admin') && !enabledPlatformAdmins(accountUid)) {
          throw new DirectoryError('forbidden', '这是最后一个平台管理员，不能取消')
        }
        db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(accountUid)
        insertGrants(db, accountUid, grants)
        // Posts changed: sessions in use are ended so the new posts take effect at once.
        db.prepare('UPDATE auth_accounts SET credential_version = credential_version + 1 WHERE account_uid = ?').run(accountUid)
        changes.grants = { from: current.grants.map(({ scope, role, schoolUid, districtUid }) => ({ scope, role, schoolUid, districtUid: districtUid ?? null })),
          to: grants.map(({ scope, role, schoolUid, districtUid }) => ({ scope, role, schoolUid, districtUid: districtUid ?? null })) }
      }
      if (Object.keys(changes).length) record('account', accountUid, 'update', changes, actor)
      return account(accountUid)
    }).immediate()
  }
  async function resetPassword(authority: Authority, accountUid: string, actor: Actor) {
    const current = account(accountUid)
    assertManageable(authority, current.grants)
    if (accountUid === actor.accountUid) throw new DirectoryError('forbidden', '自己的密码请在右上角“修改密码”里改')
    const password = defaultResetPassword
    const hash = await hashNewPassword(password)
    const loginName = db.transaction(() => {
      // Re-verify manageability inside the write transaction to close the async bcrypt TOCTOU window.
      const latest = account(accountUid)
      assertManageable(authority, latest.grants)
      if (accountUid === actor.accountUid) throw new DirectoryError('forbidden', '自己的密码请在右上角“修改密码”里改')
      db.prepare(`UPDATE auth_accounts SET password_algorithm = 'bcrypt', password_hash = ?, must_change_password = 1, credential_version = credential_version + 1
        WHERE account_uid = ?`).run(hash, accountUid)
      record('account', accountUid, 'reset_password', {}, actor)
      return latest.loginName
    }).immediate()
    return { loginName, initialPassword: password }
  }
  function setDisabled(authority: Authority, accountUid: string, disabled: boolean, actor: Actor) {
    db.transaction(() => {
      const current = account(accountUid)
      assertManageable(authority, current.grants)
      if (disabled && accountUid === actor.accountUid) throw new DirectoryError('forbidden', '不能禁用自己的账号')
      if (disabled && current.grants.some(grant => grant.role === 'platform_admin') && !enabledPlatformAdmins(accountUid)) {
        throw new DirectoryError('forbidden', '不能禁用最后一个平台管理员')
      }
      if (current.disabled === disabled) return
      db.prepare('UPDATE auth_accounts SET disabled = ?, credential_version = credential_version + 1 WHERE account_uid = ?').run(Number(disabled), accountUid)
      record('account', accountUid, disabled ? 'disable' : 'enable', {}, actor)
    }).immediate()
  }
  // Accounts a school administrator sees: everyone holding a post at the school.
  function accountsOfSchool(schoolUid: string) {
    return db.prepare<[string], string>("SELECT DISTINCT account_uid FROM auth_memberships WHERE scope = 'school' AND school_uid = ? ").pluck().all(schoolUid).map(account)
      .sort((a, b) => a.loginName.localeCompare(b.loginName))
  }
  // Accounts a bureau administrator sees: everyone holding a region or district post.
  function accountsOfBureau() {
    return db.prepare<[], string>("SELECT DISTINCT account_uid FROM auth_memberships WHERE scope IN ('region', 'district')").pluck().all().map(account)
      .sort((a, b) => a.loginName.localeCompare(b.loginName))
  }

  // ---- One-click school post split/merge registry (migrations 040 & 041) ----
  function isLocalSchoolOnly(grants: readonly AccountGrant[], schoolUid: string) {
    return grants.length > 0 && grants.every(g => g.scope === 'school' && g.schoolUid === schoolUid)
  }

  type RoleSplitKey = 'cashier' | 'payroll' | 'academic'
  interface RoleSplitRule {
    key: RoleSplitKey
    title: string
    primaryRole: string
    primaryFallbackRoles?: readonly string[]
    primarySuffix: string
    primaryLabel: string
    splitRole: string
    legacyRolesToStrip?: readonly string[]
    splitSuffix: string
    splitDisplaySuffix: string
    combinedSummary: string
    splitPrimarySummary: string
    splitSecondarySummary: string
    minMigration: 40 | 41
  }

  const ROLE_SPLIT_RULES: readonly RoleSplitRule[] = [
    {
      key: 'cashier',
      title: '现金与总账',
      primaryRole: 'school_ledger',
      primaryFallbackRoles: ['school_finance'],
      primarySuffix: 'cw',
      primaryLabel: '总账',
      splitRole: 'school_cashier',
      legacyRolesToStrip: ['school_invoice', 'school_travel'],
      splitSuffix: 'xj',
      splitDisplaySuffix: '现金',
      combinedSummary: '由总账账号兼办发票登记、差旅初审及执行报账',
      splitPrimarySummary: '负责复核与执行报账',
      splitSecondarySummary: '负责登记发票、初审差旅与四联单打印',
      minMigration: 40,
    },
    {
      key: 'payroll',
      title: '工资管理',
      primaryRole: 'school_ledger',
      primaryFallbackRoles: ['school_finance'],
      primarySuffix: 'cw',
      primaryLabel: '总账',
      splitRole: 'school_finance',
      splitSuffix: 'gz',
      splitDisplaySuffix: '工资',
      combinedSummary: '由总账账号兼办月度工资台账、工资年报与人薪核对',
      splitPrimarySummary: '专注日常报账业务',
      splitSecondarySummary: '专管月度工资台账、工资年报与人薪核对',
      minMigration: 40,
    },
    {
      key: 'academic',
      title: '教务与排课',
      primaryRole: 'school_hr',
      primarySuffix: 'rs',
      primaryLabel: '人事',
      splitRole: 'school_academic',
      splitSuffix: 'jw',
      splitDisplaySuffix: '教务',
      combinedSummary: '由人事账号兼办任课情况、专职教师与智能排课',
      splitPrimarySummary: '专注人事档案、登记表、年度考核与统计',
      splitSecondarySummary: '专管任课情况、专职教师与智能排课',
      minMigration: 41,
    },
  ]

  function findPrimaryAccount(schoolUid: string, rule: RoleSplitRule) {
    const local = accountsOfSchool(schoolUid).filter(a => isLocalSchoolOnly(a.grants, schoolUid))
    const suffixRe = new RegExp(`${rule.primarySuffix}$`, 'i')
    const matchRoles = [rule.primaryRole, ...(rule.primaryFallbackRoles ?? [])]
    return (
      local.find(a => !a.disabled && suffixRe.test(a.loginName)) ??
      local.find(a => !a.disabled && a.grants.some(g => g.role === rule.primaryRole)) ??
      local.find(a => suffixRe.test(a.loginName)) ??
      local.find(a => a.grants.some(g => matchRoles.includes(g.role)))
    )
  }

  function findSplitAccount(schoolUid: string, rule: RoleSplitRule, primaryUid?: string) {
    const local = accountsOfSchool(schoolUid).filter(a => a.accountUid !== primaryUid && isLocalSchoolOnly(a.grants, schoolUid))
    const suffixRe = new RegExp(`${rule.splitSuffix}$`, 'i')
    return (
      local.find(a => suffixRe.test(a.loginName)) ??
      local.find(a => a.grants.some(g => g.role === rule.splitRole) && !a.grants.some(g => g.role === rule.primaryRole))
    )
  }

  function deriveSplitLoginName(primaryLoginName: string, rule: RoleSplitRule): string {
    const suffixRe = new RegExp(`${rule.primarySuffix}$`, 'i')
    const isUpper = primaryLoginName.endsWith(rule.primarySuffix.toUpperCase())
    const suffix = isUpper ? rule.splitSuffix.toUpperCase() : rule.splitSuffix
    const base = suffixRe.test(primaryLoginName)
      ? primaryLoginName.slice(0, -rule.primarySuffix.length) + suffix
      : `${primaryLoginName}_${rule.splitSuffix}`
    if (!db.prepare('SELECT 1 FROM auth_accounts WHERE login_name = ?').get(base)) return base
    for (let i = 2; i <= 99; i += 1) {
      const candidate = `${base}${i}`
      if (!db.prepare('SELECT 1 FROM auth_accounts WHERE login_name = ?').get(candidate)) return candidate
    }
    throw new DirectoryError('conflict', `无法自动生成可用的${rule.splitDisplaySuffix}岗登录名，请手工新增账号`)
  }

  function roleSplitStatus(schoolUid: string, rule: RoleSplitRule) {
    if (!hasPlatformMigration(db, rule.minMigration)) {
      return {
        key: rule.key,
        title: rule.title,
        primaryLabel: rule.primaryLabel,
        splitDisplaySuffix: rule.splitDisplaySuffix,
        combinedSummary: rule.combinedSummary,
        splitPrimarySummary: rule.splitPrimarySummary,
        splitSecondarySummary: rule.splitSecondarySummary,
        available: false,
        separated: false,
        primaryLoginName: null as string | null,
        splitLoginName: null as string | null,
        splitDisabled: null as boolean | null,
        suggestedSplitLoginName: null as string | null,
      }
    }
    const primary = findPrimaryAccount(schoolUid, rule)
    const secondary = findSplitAccount(schoolUid, rule, primary?.accountUid)
    const primaryHasSplit = Boolean(primary?.grants.some(g => g.role === rule.splitRole))
    const secondaryActive = Boolean(secondary && !secondary.disabled && secondary.grants.some(g => g.role === rule.splitRole))
    return {
      key: rule.key,
      title: rule.title,
      primaryLabel: rule.primaryLabel,
      splitDisplaySuffix: rule.splitDisplaySuffix,
      combinedSummary: rule.combinedSummary,
      splitPrimarySummary: rule.splitPrimarySummary,
      splitSecondarySummary: rule.splitSecondarySummary,
      available: Boolean(primary),
      separated: Boolean(primary && !primaryHasSplit && secondaryActive),
      primaryLoginName: primary?.loginName ?? null,
      splitLoginName: secondary?.loginName ?? null,
      splitDisabled: secondary ? secondary.disabled : null,
      suggestedSplitLoginName: secondary?.loginName ?? (primary ? deriveSplitLoginName(primary.loginName, rule) : null),
    }
  }

  function roleSplitsStatus(schoolUid: string) {
    return ROLE_SPLIT_RULES.map(rule => roleSplitStatus(schoolUid, rule))
  }

  async function setRoleSplit(schoolUid: string, key: string, separated: boolean, actor: Actor) {
    const rule = ROLE_SPLIT_RULES.find(item => item.key === key)
    if (!rule) throw new DirectoryError('invalid', '不支持的岗位分工类型')
    if (!hasPlatformMigration(db, rule.minMigration)) {
      throw new DirectoryError('invalid', `当前数据库尚未升级到迁移 0${rule.minMigration}`)
    }
    const password = initialPassword()
    const hash = await hashNewPassword(password)
    const schoolAuthority: Authority = { kind: 'school', schoolUid }

    const issued = db.transaction(() => {
      const schoolRow = db.prepare<[string], { name: string }>(
        "SELECT name FROM org_schools WHERE school_uid = ? AND status <> 'inactive'",
      ).get(schoolUid)
      if (!schoolRow) {
        throw new DirectoryError('not_found', '学校不存在或已停用')
      }
      const primary = findPrimaryAccount(schoolUid, rule)
      if (!primary) {
        throw new DirectoryError('invalid', `本校尚未建立${rule.primaryLabel}主账号（${rule.primarySuffix}），请先新增一个勾选“${rule.primaryLabel}”岗位的账号`)
      }
      assertManageable(schoolAuthority, primary.grants)
      const secondary = findSplitAccount(schoolUid, rule, primary.accountUid)
      if (secondary) assertManageable(schoolAuthority, secondary.grants)

      const stripSet = new Set([rule.splitRole, ...(rule.legacyRolesToStrip ?? [])])
      const splitDisplayName = `${schoolRow.name}${rule.splitDisplaySuffix}`
      let createdCredentials: { loginName: string; initialPassword: string } | null = null

      if (separated) {
        // 1. Strip splitRole from primary account while keeping primaryRole and all other roles intact
        const nextPrimaryRoles = new Set(primary.grants.map(g => g.role).filter(r => !stripSet.has(r)))
        nextPrimaryRoles.add(rule.primaryRole)
        const nextPrimaryGrants = normalizeGrants([...nextPrimaryRoles].map(role => ({ scope: 'school', schoolUid, role })))
        db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(primary.accountUid)
        insertGrants(db, primary.accountUid, nextPrimaryGrants)
        db.prepare('UPDATE auth_accounts SET disabled = 0, credential_version = credential_version + 1 WHERE account_uid = ?').run(primary.accountUid)
        record('account', primary.accountUid, `role_split_${rule.key}_on`, { roles: [...nextPrimaryRoles] }, actor)

        // 2. Enable existing secondary account or create a new one with <schoolName><splitDisplaySuffix>
        if (secondary) {
          const secondaryStrip = new Set([rule.primaryRole, ...(rule.legacyRolesToStrip ?? [])])
          const nextSecRoles = new Set(secondary.grants.map(g => g.role).filter(r => !secondaryStrip.has(r)))
          nextSecRoles.add(rule.splitRole)
          const nextSecGrants = normalizeGrants([...nextSecRoles].map(role => ({ scope: 'school', schoolUid, role })))
          db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(secondary.accountUid)
          insertGrants(db, secondary.accountUid, nextSecGrants)
          db.prepare('UPDATE auth_accounts SET disabled = 0, credential_version = credential_version + 1 WHERE account_uid = ?').run(secondary.accountUid)
          record('account', secondary.accountUid, `role_split_${rule.key}_enable`, { roles: [...nextSecRoles] }, actor)
        } else {
          const loginName = deriveSplitLoginName(primary.loginName, rule)
          const accountUid = randomUUID()
          const grants = normalizeGrants([{ scope: 'school', schoolUid, role: rule.splitRole }])
          db.prepare(`INSERT INTO auth_accounts (account_uid, login_name, display_name, password_algorithm, password_hash, disabled, must_change_password)
            VALUES (?, ?, ?, 'bcrypt', ?, 0, 1)`).run(accountUid, loginName, splitDisplayName, hash)
          db.prepare('INSERT INTO migration_account_id_map (source_system, source_table, source_id, target_uid) VALUES (?, ?, ?, ?)')
            .run('platform', 'auth_accounts', loginName, accountUid)
          insertGrants(db, accountUid, grants)
          record('account', accountUid, 'create', { loginName, displayName: splitDisplayName, grants: [{ scope: 'school', role: rule.splitRole, schoolUid }] }, actor)
          createdCredentials = { loginName, initialPassword: password }
        }
      } else {
        // Merge splitRole back onto primary account
        const legacyStrip = new Set(rule.legacyRolesToStrip ?? [])
        const nextPrimaryRoles = new Set(primary.grants.map(g => g.role).filter(r => !legacyStrip.has(r)))
        nextPrimaryRoles.add(rule.primaryRole)
        nextPrimaryRoles.add(rule.splitRole)
        const nextPrimaryGrants = normalizeGrants([...nextPrimaryRoles].map(role => ({ scope: 'school', schoolUid, role })))
        db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(primary.accountUid)
        insertGrants(db, primary.accountUid, nextPrimaryGrants)
        db.prepare('UPDATE auth_accounts SET disabled = 0, credential_version = credential_version + 1 WHERE account_uid = ?').run(primary.accountUid)
        record('account', primary.accountUid, `role_split_${rule.key}_off`, { roles: [...nextPrimaryRoles] }, actor)

        if (secondary) {
          const remainingRoles = secondary.grants.map(g => g.role).filter(r => !stripSet.has(r))
          if (remainingRoles.length === 0) {
            if (!secondary.disabled && secondary.accountUid !== actor.accountUid) {
              db.prepare('UPDATE auth_accounts SET disabled = 1, credential_version = credential_version + 1 WHERE account_uid = ?').run(secondary.accountUid)
              record('account', secondary.accountUid, 'disable', { reason: `role_split_${rule.key}_off` }, actor)
            }
          } else {
            const nextSecGrants = normalizeGrants(remainingRoles.map(role => ({ scope: 'school', schoolUid, role })))
            db.prepare('DELETE FROM auth_memberships WHERE account_uid = ?').run(secondary.accountUid)
            insertGrants(db, secondary.accountUid, nextSecGrants)
            db.prepare('UPDATE auth_accounts SET credential_version = credential_version + 1 WHERE account_uid = ?').run(secondary.accountUid)
            record('account', secondary.accountUid, 'update', { roles: remainingRoles }, actor)
          }
        }
      }
      return createdCredentials
    }).immediate()

    return { roleSplits: roleSplitsStatus(schoolUid), financeSeparation: financeSeparationStatus(schoolUid), issued }
  }

  function financeSeparationStatus(schoolUid: string) {
    const status = roleSplitStatus(schoolUid, ROLE_SPLIT_RULES[0])
    return {
      available: status.available,
      separated: status.separated,
      ledgerLoginName: status.primaryLoginName,
      cashierLoginName: status.splitLoginName,
      cashierDisabled: status.splitDisabled,
      suggestedCashierLoginName: status.suggestedSplitLoginName,
    }
  }

  async function setFinanceSeparation(schoolUid: string, separated: boolean, actor: Actor) {
    return setRoleSplit(schoolUid, 'cashier', separated, actor)
  }

  const schoolRoles = hasPlatformMigration(db, 40) ? v40SchoolRoles : legacySchoolRoles
  return { createSchool, updateSchool, listDistricts, createDistrict, renameDistrict, deleteDistrict, schoolsOfDistrict,
    account, history, createAccount, updateAccount, resetPassword, setDisabled, accountsOfSchool, accountsOfBureau,
    roleSplitsStatus, setRoleSplit, financeSeparationStatus, setFinanceSeparation, schoolRoles }
}
