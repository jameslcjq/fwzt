import type { ColumnSpec, TableSpec } from './table-import.js'

// Column mappings from the legacy tables (travel-web, license service, expense-report collect) to platform tables.
// School and account ids are legacy local integers, resolved through the migration maps; legacy text ids that other
// clients already reference (invoices) are kept as the new uid.
const school = (column: string, from: string, system: string, table: string, extra: Partial<ColumnSpec> = {}): ColumnSpec =>
  ({ column, from, kind: 'school', lookup: { system, table }, ...extra })
const account = (column: string, from: string, extra: Partial<ColumnSpec> = {}): ColumnSpec =>
  ({ column, from, kind: 'account', lookup: { system: 'travel', table: 'users' }, ...extra })
const text = (column: string, required = false, from = column): ColumnSpec => ({ column, from, kind: 'text', required })
const int = (column: string, required = false, from = column): ColumnSpec => ({ column, from, kind: 'integer', required })
const real = (column: string, required = false, from = column): ColumnSpec => ({ column, from, kind: 'real', required })
const json = (column: string, required = false, from = column): ColumnSpec => ({ column, from, kind: 'json', required })
const ref = (column: string, from: string, target: string): ColumnSpec => ({ column, from, kind: 'ref', ref: target, required: true })
const travelSchool = (required = true) => school('school_uid', 'school_id', 'travel', 'schools', { required })

const hr = (id: string, key: string[], columns: ColumnSpec[], extra: Partial<TableSpec> = {}): TableSpec =>
  ({ id, system: 'hr', sourceTable: id, sourceKey: key, target: id, columns, ...extra })

export const hrWorksheetSpecs: TableSpec[] = [
  hr('hr_worksheet_rows', ['school_id', 'table_name', 'uid'], [
    travelSchool(), text('table_name', true), text('row_uid', true, 'uid'), json('base_json'), json('values_json', true),
    int('revision', true), text('updated_by', true), text('updated_at', true),
  ], { extraColumn: 'extra_json', allowIdentity: true }),
  hr('hr_worksheet_imports', ['id'], [
    travelSchool(), account('actor_account_uid', 'actor_id', { unmapped: 'null' }), json('package_json', true), json('expected_json', true),
    text('created_at', true), text('applied_at'),
  ], { uidFrom: 'id', extraColumn: 'extra_json', allowIdentity: true }),
  hr('hr_events', ['id'], [
    travelSchool(), text('submission_ref', false, 'submission_id'), account('actor_account_uid', 'actor_id', { unmapped: 'null' }),
    text('actor_name', true), text('action', true), json('detail_json', true), text('created_at', true),
  // D-45 (2026-11-17, user: import as is): worksheet-save events carry the full row, including the identity number the
  // worksheet rows already hold by design, so the event history is imported unchanged.
  ], { extraColumn: 'extra_json', allowIdentity: true }),
  hr('hr_roles', ['user_id', 'school_id'], [
    account('account_uid', 'user_id', { required: true }), travelSchool(), text('role', true), text('created_by', true), text('created_at', true),
  ]),
  hr('hr_profile_roles', ['school_id', 'user_id', 'role'], [
    travelSchool(), account('account_uid', 'user_id', { required: true }), text('role', true), int('active', true),
  ]),
  hr('hr_profile_cutovers', ['school_id'], [
    travelSchool(), text('source_hash', true), account('actor_account_uid', 'actor_id', { unmapped: 'null' }), text('created_at', true),
  ]),
  hr('payroll_web_publications', ['uid'], [
    travelSchool(), text('period', true), text('source_hash', true), json('data_json', true),
    account('actor_account_uid', 'actor_id', { unmapped: 'null' }), text('created_at', true),
  ], { uidFrom: 'uid', allowIdentity: true }),
]

const travel = (id: string, key: string[], columns: ColumnSpec[], extra: Partial<TableSpec> = {}): TableSpec =>
  ({ id, system: 'travel', sourceTable: id, sourceKey: key, target: id, columns, ...extra })

export const travelSpecs: TableSpec[] = [
  travel('travel_settings', ['key'], [text('key', true), text('value', true)]),
  travel('travel_school_settings', ['school_id', 'key'], [travelSchool(), text('key', true), text('value', true)], { sourceTable: 'school_settings' }),
  travel('travel_applications', ['id'], [
    text('application_no', true), travelSchool(false), text('unit_name', true), text('applicant_name', true), text('department'), text('transport'),
    text('status', true), text('source_channel', true), int('traveler_count', true), real('total_days', true), real('total_amount', true),
    text('remark'), text('rejection_reason'), text('batch_no'), int('approval_print_count', true), text('approval_printed_at'),
    int('reimbursement_print_count', true), text('reimbursement_printed_at'), account('created_by_account_uid', 'created_by'),
    text('created_at', true), text('updated_at', true), text('submitted_at'), text('approved_at'), text('archived_at'),
    int('seq', false, 'id'), text('deleted_at'),
  ], { extraColumn: 'extra_json' }),
  travel('travel_trip_lines', ['id'], [
    ref('application_uid', 'application_id', 'travel_applications'), text('travel_date', true), text('start_place', true), text('end_place', true),
    text('purpose', true), real('days', true), real('allowance_standard', true), real('allowance_amount', true), real('transport_fee', true),
    real('hotel_fee', true), real('meal_allowance', true), real('city_transport_fee', true), real('insurance_fee', true), real('ticket_fee', true),
    real('line_amount', true), int('sort_order', true), { ...real('meeting_fee'), defaultValue: 0 }, { ...real('hotel_nights'), defaultValue: 0 },
  ], { extraColumn: 'extra_json' }),
  travel('travel_approval_logs', ['id'], [
    ref('application_uid', 'application_id', 'travel_applications'), text('step_name', true), text('approver_name', true), text('decision', true),
    text('comment'), text('created_at', true),
  ]),
]

const invoice = (id: string, table: string, columns: ColumnSpec[], extra: Partial<TableSpec> = {}): TableSpec =>
  ({ id, system: 'fpgl', sourceTable: table, sourceKey: ['id'], uidFrom: 'id', target: id, columns, allowIdentity: true, ...extra })
const unit = (from = 'tenant_id') => ref('unit_uid', from, 'fin_units')
const stamps = [text('created_at', true), text('updated_at', true)]
const invoiceFields = ['qr_raw', 'invoice_type', 'invoice_code', 'invoice_no', 'issue_date', 'check_code', 'seller_name', 'seller_tax_no',
  'buyer_name', 'buyer_tax_no', 'remark'].map(name => text(name))
const amounts = ['total_amount', 'amount_without_tax', 'tax_amount'].map(name => real(name))
const verification = ['verify_status', 'verify_provider', 'verify_message', 'verify_raw', 'verified_at'].map(name => text(name))

// Invoice rows are not personal-identity data; bank accounts and tax numbers are long digit strings, so the identity
// scan is switched off for these tables on purpose.
export const invoiceSpecs: TableSpec[] = [
  invoice('fin_units', 'fpgl_units', [school('school_uid', 'id', 'fpgl', 'units', { unmapped: 'null' }), text('name', true), text('code'), text('status', true), ...stamps], { extraColumn: 'extra_json' }),
  invoice('fin_users', 'fpgl_users', [text('wechat_openid', true), text('wechat_unionid'), text('name'), text('phone'), text('status', true),
    text('account_ref', false, 'account_id'), ...stamps], { extraColumn: 'extra_json' }),
  invoice('fin_unit_members', 'fpgl_unit_members', [unit(), ref('user_uid', 'user_id', 'fin_users'), text('role', true), text('status', true), ...stamps]),
  invoice('fin_mobile_accounts', 'fpgl_mobile_accounts', [text('username', true), text('password_hash', true), text('display_name'), text('status', true), ...stamps]),
  invoice('fin_mobile_account_units', 'fpgl_mobile_account_units', [ref('account_uid', 'account_id', 'fin_mobile_accounts'), unit(), text('role', true), text('status', true), ...stamps]),
  invoice('fin_invoice_facts', 'fpgl_invoice_facts', [text('invoice_key', true), ...invoiceFields, ...amounts, ...verification,
    text('first_capture_ref', false, 'first_capture_id'), text('first_unit_ref', false, 'first_tenant_id'), ...stamps], { extraColumn: 'extra_json' }),
  invoice('fin_invoice_captures', 'fpgl_invoice_captures', [unit(), text('created_by_ref', true, 'created_by'), text('source', true), text('status', true),
    ...invoiceFields, ...amounts, text('client_request_id', true), text('desktop_invoice_id'), text('desktop_result'), text('duplicate_reason'),
    int('version', true), text('global_invoice_id'), ...verification, text('account_subject'), ...stamps], { extraColumn: 'extra_json' }),
  invoice('fin_account_subjects', 'fpgl_account_subjects', [unit(), text('name', true), text('dept_eco_class'), text('default_summary'),
    int('sort_order'), int('is_common', true), text('updated_at', true)]),
  invoice('fin_sync_events', 'fpgl_sync_events', [unit(), text('entity_type', true), text('entity_id', true), text('event_type', true), json('payload_json'), text('created_at', true)]),
]

export const fundSpecs: TableSpec[] = [
  { id: 'fund_schools', system: 'fund', sourceTable: 'schools', sourceKey: ['id'], target: 'fund_schools', extraColumn: 'extra_json', columns: [
    int('year', true), text('unit_name', true), text('fill_code', true), school('school_uid', 'unit_name', 'fund', 'schools', { unmapped: 'null' }),
    text('school_code'), text('stage'), text('merge_center'), int('is_center', true), text('contact'), int('staff_count'), int('active', true),
    int('collect_enabled', true), text('collect_scope', true), text('created_at', true),
  ] },
  { id: 'fund_submissions', system: 'fund', sourceTable: 'submissions', sourceKey: ['id'], target: 'fund_submissions', extraColumn: 'extra_json', columns: [
    ref('fund_school_uid', 'school_id', 'fund_schools'), int('year', true), json('payload_json', true), text('filler_name'), text('filler_phone'),
    text('note'), text('source', true), int('version', true), text('created_at', true),
  ] },
]
