// Merges one invoice unit (fpgl_units) into another in a COPY of the invoice data (D-48). Nothing is deleted:
//   - captures, sync events, mobile-account links and members move to the target unit;
//   - a member that already exists in the target is dropped from the source (the target's row stays);
//   - a source capture whose invoice (global_invoice_id) is already captured in the target is kept but marked 'duplicate',
//     so the same invoice is never counted twice;
//   - fpgl_invoice_facts.first_tenant_id is repointed;
//   - the source unit is set to 'disabled' (history kept; the web path then finds exactly one active unit for the code).
// Usage: node ops/merge-invoice-units.cjs <invoice.db> <from-unit-id> <to-unit-id> [--apply]
// Without --apply it only reports what would change (nothing is written). Run it on a copy, never on the live database.
const D = require('better-sqlite3')
const [file, from, to, flag] = process.argv.slice(2)
if (!file || !from || !to || from === to || (flag !== undefined && flag !== '--apply')) { console.error('usage: merge-invoice-units <invoice.db> <from-unit-id> <to-unit-id> [--apply]'); process.exit(2) }
const apply = flag === '--apply'
const db = new D(file, { readonly: !apply, fileMustExist: true })
const unit = db.prepare('select id, code, status from fpgl_units where id = ?')
const a = unit.get(from), b = unit.get(to)
if (!a || !b) throw new Error('Both units must exist')
if (a.code !== b.code) throw new Error('The two units must have the same code')
const count = (sql, ...args) => db.prepare(sql).get(...args).n

const plan = {
  members_moved: count('select count(*) n from fpgl_unit_members m where tenant_id = ? and not exists (select 1 from fpgl_unit_members t where t.tenant_id = ? and t.user_id = m.user_id)', from, to),
  members_dropped_as_already_in_target: count('select count(*) n from fpgl_unit_members m where tenant_id = ? and exists (select 1 from fpgl_unit_members t where t.tenant_id = ? and t.user_id = m.user_id)', from, to),
  mobile_links_moved: count('select count(*) n from fpgl_mobile_account_units m where tenant_id = ? and not exists (select 1 from fpgl_mobile_account_units t where t.tenant_id = ? and t.account_id = m.account_id)', from, to),
  mobile_links_dropped: count('select count(*) n from fpgl_mobile_account_units m where tenant_id = ? and exists (select 1 from fpgl_mobile_account_units t where t.tenant_id = ? and t.account_id = m.account_id)', from, to),
  captures_moved: count('select count(*) n from fpgl_invoice_captures where tenant_id = ?', from),
  captures_marked_duplicate: count("select count(*) n from fpgl_invoice_captures c where tenant_id = ? and global_invoice_id is not null and exists (select 1 from fpgl_invoice_captures t where t.tenant_id = ? and t.global_invoice_id = c.global_invoice_id)", from, to),
  capture_request_conflicts: count('select count(*) n from fpgl_invoice_captures c where tenant_id = ? and exists (select 1 from fpgl_invoice_captures t where t.tenant_id = ? and t.client_request_id = c.client_request_id)', from, to),
  sync_events_moved: count('select count(*) n from fpgl_sync_events where tenant_id = ?', from),
  facts_repointed: count('select count(*) n from fpgl_invoice_facts where first_tenant_id = ?', from),
}
console.log(apply ? 'Applying:' : 'Dry run (nothing written):', JSON.stringify(plan, null, 1))
if (plan.capture_request_conflicts > 0) throw new Error('Some captures share a client request id with the target; resolve those first')

if (apply) {
  db.transaction(() => {
    db.prepare('delete from fpgl_unit_members where tenant_id = ? and user_id in (select user_id from fpgl_unit_members where tenant_id = ?)').run(from, to)
    db.prepare('update fpgl_unit_members set tenant_id = ? where tenant_id = ?').run(to, from)
    db.prepare('delete from fpgl_mobile_account_units where tenant_id = ? and account_id in (select account_id from fpgl_mobile_account_units where tenant_id = ?)').run(from, to)
    db.prepare('update fpgl_mobile_account_units set tenant_id = ? where tenant_id = ?').run(to, from)
    const reason = JSON.stringify({ layer: 'merged_unit', message: '同一张发票在合并前的另一个单位已登记', merged_from: from, merged_into: to })
    db.prepare("update fpgl_invoice_captures set status = 'duplicate', duplicate_reason = ? where tenant_id = ? and global_invoice_id is not null and global_invoice_id in (select global_invoice_id from fpgl_invoice_captures where tenant_id = ? and global_invoice_id is not null)").run(reason, from, to)
    db.prepare('update fpgl_invoice_captures set tenant_id = ? where tenant_id = ?').run(to, from)
    db.prepare('update fpgl_sync_events set tenant_id = ? where tenant_id = ?').run(to, from)
    db.prepare('update fpgl_invoice_facts set first_tenant_id = ? where first_tenant_id = ?').run(to, from)
    db.prepare("update fpgl_units set status = 'disabled', updated_at = ? where id = ?").run(new Date().toISOString(), from)
  })()
  const left = count("select count(*) n from fpgl_units where code = ? and status = 'active'", a.code)
  console.log('Active units for code', a.code, ':', left)
  if (left !== 1) throw new Error('Expected exactly one active unit after the merge')
}
db.close()
