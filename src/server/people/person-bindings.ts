import type { PlatformDatabase } from '../database.js'
import { identityNumberDigest, normalizeIdentityNumber } from './identity-number.js'
import type { PersonKeys } from './person-import.js'
import type { createPayrollPublications, SchoolIdentity } from './payroll-publication.js'

// D-17 (decided 2026-11-17): a school's HR or administrator binds a school account to one person of that school, and the
// bound account sees only that person's rows of the published payroll. The match is by the keyed identity digest, so no
// identity number is compared or returned in clear; the rows shown carry no identity number.
export interface BindingRow { accountUid: string; loginName: string; displayName: string; personUid: string | null; personName: string | null }

export class BindingError extends Error {
  constructor(readonly code: 'account_not_in_school' | 'person_not_in_school' | 'person_taken' | 'not_bound', message: string) { super(message) }
}

export function createPersonBindings(db: PlatformDatabase, now: () => number) {
  // Accounts holding any post at the school, plus any disabled or departed account that still holds a binding here so HR
  // can view and unbind stale links instead of being deadlocked.
  function list(schoolUid: string): BindingRow[] {
    return db.prepare<[string, string], BindingRow>(`
      SELECT a.account_uid AS accountUid, a.login_name AS loginName, a.display_name AS displayName,
             b.person_uid AS personUid, p.name AS personName
      FROM auth_accounts a
      LEFT JOIN auth_person_bindings b ON b.account_uid = a.account_uid AND b.school_uid = ?
      LEFT JOIN people_persons p ON p.person_uid = b.person_uid
      WHERE b.person_uid IS NOT NULL
         OR (a.disabled = 0 AND EXISTS (SELECT 1 FROM auth_memberships m WHERE m.account_uid = a.account_uid AND m.scope = 'school' AND m.school_uid = ?))
      ORDER BY a.login_name`).all(schoolUid, schoolUid)
  }

  function set(schoolUid: string, accountUid: string, personUid: string | null, actor: { accountUid: string; name: string }) {
    return db.transaction(() => {
      const current = db.prepare<[string, string], { person_uid: string }>('SELECT person_uid FROM auth_person_bindings WHERE account_uid = ? AND school_uid = ?').get(accountUid, schoolUid)
      const log = db.prepare(`INSERT INTO audit_person_binding (account_uid, school_uid, person_uid, action, actor_account_uid, actor_name, occurred_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`)
      if (personUid === null) {
        if (!current) {
          if (!db.prepare("SELECT 1 FROM auth_memberships WHERE account_uid = ? AND scope = 'school' AND school_uid = ?").get(accountUid, schoolUid)) {
            throw new BindingError('account_not_in_school', '这个账号不属于本校')
          }
          throw new BindingError('not_bound', '这个账号还没有绑定人员')
        }
        db.prepare('DELETE FROM auth_person_bindings WHERE account_uid = ? AND school_uid = ?').run(accountUid, schoolUid)
        log.run(accountUid, schoolUid, current.person_uid, 'unbind', actor.accountUid, actor.name, now())
        return list(schoolUid)
      }
      if (!db.prepare("SELECT 1 FROM auth_memberships WHERE account_uid = ? AND scope = 'school' AND school_uid = ?").get(accountUid, schoolUid)) {
        throw new BindingError('account_not_in_school', '这个账号不属于本校')
      }
      if (current?.person_uid === personUid) return list(schoolUid)
      if (!db.prepare('SELECT 1 FROM people_school_affiliations WHERE person_uid = ? AND school_uid = ? AND valid_until IS NULL').get(personUid, schoolUid)) {
        throw new BindingError('person_not_in_school', '这个人员不在本校')
      }
      const holder = db.prepare<[string, string], { account_uid: string }>('SELECT account_uid FROM auth_person_bindings WHERE school_uid = ? AND person_uid = ?').get(schoolUid, personUid)
      if (holder) throw new BindingError('person_taken', '这个人员已绑定到另一个账号，请先解除')
      if (current) {
        db.prepare('DELETE FROM auth_person_bindings WHERE account_uid = ? AND school_uid = ?').run(accountUid, schoolUid)
        log.run(accountUid, schoolUid, current.person_uid, 'unbind', actor.accountUid, actor.name, now())
      }
      db.prepare('INSERT INTO auth_person_bindings (account_uid, school_uid, person_uid, bound_by_account_uid, bound_at) VALUES (?, ?, ?, ?, ?)')
        .run(accountUid, schoolUid, personUid, actor.accountUid, now())
      log.run(accountUid, schoolUid, personUid, 'bind', actor.accountUid, actor.name, now())
      return list(schoolUid)
    }).immediate()
  }

  // The signed-in account's own payroll rows at this school, newest period first.
  function ownPayroll(school: SchoolIdentity, accountUid: string, keys: PersonKeys, publications: ReturnType<typeof createPayrollPublications>) {
    const bound = db.prepare<[string, string], { name: string; identity_digest: string }>(`
      SELECT p.name, p.identity_digest FROM auth_person_bindings b JOIN people_persons p ON p.person_uid = b.person_uid
      WHERE b.account_uid = ? AND b.school_uid = ?`).get(accountUid, school.schoolUid)
    if (!bound) return null
    const items = publications.publications(school).flatMap(publication => publication.rows
      .filter(row => {
        const normalized = normalizeIdentityNumber(row.identity)
        return normalized.ok && identityNumberDigest(normalized.value, keys.digestKey) === bound.identity_digest
      })
      .map(row => ({ period: publication.period, publishedAt: publication.publishedAt, category: row.category, batch: row.batch, values: row.values })))
    return { name: bound.name, items }
  }

  return { list, set, ownPayroll }
}
