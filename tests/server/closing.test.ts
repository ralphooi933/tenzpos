// Closing a shop, table by table. Every text and JSON column that can hold a shop's data is classified here; a new column
// fails the first test until someone has decided what closing does with it. The second fills every table of a shop and
// closes it.
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addShop, addUser, as, bootServer, resetServer } from './harness';

/**
 * gone: a person's details; blanked, replaced or deleted when the shop closes.
 * kept: the business record of the sale, purchase, stock, books or invoice (kept 7 years; names and tax numbers on issued
 *       documents, a business's own details and free-text notes are questions for the lawyer), or no personal data at all
 *       (ids, codes, statuses, hashes, settings).
 */
const C: Record<string, { gone?: string; kept?: string }> = {
  'app.ap_photo_limits': { kept: 'source' },
  'app.billing_products': { kept: 'product family' },
  'app.books_account_template': { kept: 'code name type system_key' },
  'app.books_entitlements': { kept: 'source' },
  'app.books_sources': { kept: 'source_type' },
  'app.deployment_config': { kept: 'billing_mode' },
  'app.catalog_history': { kept: 'tbl row_id old_row' }, // earlier prices and limits of the shop's own items
  'app.device_pairings': { gone: 'device_id kind code_hash' },
  'app.help_questions': { kept: 'question' }, // asked without an account or shop
  'app.points_expired': { kept: 'sale_id' },
  'app.promotion_history': { kept: 'tbl row_id old_row' }, // earlier versions of the shop's own promotions
  'app.import_chunks': { gone: 'tbl hash rows' },
  'app.import_jobs': { gone: 'status fingerprint summary switched_key switched_device warnings' },
  'app.import_tables': { kept: 'tbl cols mapped users images' },
  'app.job_runs': { kept: 'job done_on error' },
  'app.rate_counters': { kept: 'key' },
  'app.report_recipients': { gone: 'email token_hash' },
  'public.ap_bill_lines': { kept: 'description' },
  'public.ap_bills': { gone: 'entered_label approved_label cancelled_label', kept: 'kind supplier_name number einvoice_uuid note status request_id request_hash entered_staff cancel_reason' },
  'public.ap_payments': { gone: 'created_label undone_label', kept: 'method reference note after_shift_id request_id request_hash status undone_reason' },
  'public.ap_photo_data': { kept: 'data' }, // the photo of a supplier's bill
  'public.ap_photos': { gone: 'accepted_label added_label removed_label', kept: 'request_id mime quality problem accepted_reason added_staff sha256 removed_sha256' },
  'public.ap_ticks': { gone: 'ticked_label', kept: 'doc_key' },
  'public.app_releases': { kept: 'version bundle_url sha256 apk_url notes' },
  'public.app_users': { gone: 'role device_id' },
  'public.ar_counters': { kept: 'id' },
  'public.ar_credit_notes': { kept: 'reason' },
  'public.ar_customers': { gone: 'address contact_name phone email note', kept: 'name reg_no tin member_id' },
  'public.ar_invoice_lines': { kept: 'description' },
  'public.ar_invoices': { kept: 'status reference note seller_name seller_reg_no seller_sst_no seller_address seller_phone buyer_name buyer_reg_no buyer_tin buyer_address' },
  'public.ar_line_items': { kept: 'variant_id' },
  'public.ar_receipts': { kept: 'method reference cancel_reason after_shift_id' },
  'public.ar_stock_moves': { kept: 'kind movement_id variant_id' },
  'public.ar_writeoffs': { kept: 'reason' },
  'public.audit_log': { gone: 'actor_label before after', kept: 'actor_staff actor_device action entity entity_id approved_by claimed_actor claimed_approver' },
  'public.audit_purge_runs': { kept: 'error' },
  'public.bank_accounts': { kept: 'request_id name bank_name last4 ledger_key' },
  'public.bank_lines': { kept: 'description fingerprint' },
  'public.bank_statement_balances': { gone: 'by_label', kept: 'request_id' },
  'public.billing_checkout_ops': { kept: 'price_id stripe_session_id session_url status family product' },
  'public.billing_events': { kept: 'event_id type status' },
  'public.billing_invoices': { kept: 'invoice_id subscription_id product' },
  'public.billing_orders': { kept: 'product action stripe_invoice_id url' },
  'public.billing_reversals': { kept: 'event_id kind charge_id invoice_id' },
  'public.billing_subscriptions': { kept: 'subscription_id customer_id status status_event plan plan_event family' },
  'public.books_accounts': { kept: 'code name type system_key' },
  'public.books_errors': { kept: 'source_type source_id message' },
  'public.books_period_events': { gone: 'by_label', kept: 'reason' },
  'public.books_settings': { kept: 'id' },
  'public.books_skipped': { kept: 'source_type source_id' },
  'public.cash_drawers': { kept: 'name' },
  'public.device_drawers': { kept: 'device_id' },
  'public.campaigns': { kept: 'id name days_of_week start_time end_time description trigger_type time_limitation_type target_audience_type target_audience_config location_scope location_ids promotion_image' },
  'public.books_links': { kept: 'record_kind item_kind movement_id shift_id' },
  'public.cash_movements': { kept: 'id device_id request_id shift_id kind reason staff_id' },
  'public.categories': { kept: 'id name' },
  'public.change_log': { kept: 'table_name row_id op' },
  'public.credit_ledger': { kept: 'id member_id request_id kind method sale_id refund_id note device_id payload_hash staff_id' },
  'public.deposit_events': { kept: 'id deposit_id kind method shift_id sale_id staff_id approved_by device_id' },
  'public.deposits': { kept: 'id reservation_id method payment_ref receipt_no shift_id device_id status taken_by settled_by sale_id' },
  'public.device_outlet_assignments': { kept: 'device_id' },
  'public.device_receipt_seq': { kept: 'device_id' },
  'public.device_status': { kept: 'device_id app_version' },
  'public.dining_tables': { kept: 'id area_id name' },
  'public.einvoice_export_docs': { kept: 'doc_key doc_no kind content_hash' },
  'public.einvoice_export_items': { kept: 'sale_id refund_id' },
  'public.einvoice_exports': { gone: 'created_by_label' },
  'public.einvoice_outlets': { kept: 'address1 address2 city postcode state_code phone' }, // the shop's own
  'public.einvoice_settings': { kept: 'supplier_name tin reg_type reg_no sst_no ttx_no msic_code business_activity tax_type address1 address2 city postcode state_code email phone' },
  'public.event_items': { kept: 'id event_id variant_id' },
  'public.events': { kept: 'id name status device_id opened_by closed_by' },
  'public.expense_recurring': { kept: 'request_id category paid_from payee note' },
  'public.expenses': { gone: 'created_by_label cancelled_by_label', kept: 'request_id category paid_from after_shift_id event_id payee note cancel_reason' },
  'public.fixed_assets': { gone: 'disposed_by_label cancelled_by_label created_by_label', kept: 'request_id name category paid_from after_shift_id note proceeds_to proceeds_after_shift_id cancel_reason' },
  'public.floor_areas': { kept: 'id name' },
  'public.history_purges': { kept: 'id counts' },
  'public.ingredient_movements': { gone: 'created_by_label', kept: 'type variant_id source_ref ref reason supplier_name request_id request_hash' },
  'public.ingredient_use_carry': { kept: 'variant_id' },
  'public.ingredient_use_log': { kept: 'source_ref variant_id' },
  'public.ingredients': { kept: 'name code base_unit purchase_unit_name' },
  'public.item_addons': { kept: 'id item_id name' },
  'public.items': { kept: 'id name category_id photo_url ingredients description internal_name name_alt' },
  'public.journal_entries': { gone: 'posted_by_label', kept: 'source_type source_id memo' },
  'public.kitchen_category_routes': { kept: 'category_id station_id' },
  'public.kitchen_item_routes': { kept: 'item_id station_id' },
  'public.kitchen_stations': { kept: 'id name printer_device_id' },
  'public.kitchen_ticket_lines': { kept: 'id ticket_id src line_id void_id kind name addons note' },
  'public.kitchen_tickets': { gone: 'staff_name', kept: 'id station_id order_id sale_id kind number order_type table_name from_table_name queue_no staff_id device_id' },
  'public.loyalty_settings': { kept: 'id phone_salt' },
  'public.member_tiers': { kept: 'id name' },
  'public.members': { gone: 'phone name email notes phone_mask phone_hash', kept: 'id tier_id device_id' },
  'public.money_moves': { gone: 'created_by_label cancelled_by_label', kept: 'request_id from_pot to_pot note after_shift_id cancel_reason' },
  'public.open_order_lines': { kept: 'id order_id variant_id item_name variant_name addons note staff_id device_id' },
  'public.open_order_payments': { kept: 'sale_id line_id' },
  'public.open_order_voids': { kept: 'id order_id line_id reason staff_id approved_by device_id' },
  'public.open_orders': { kept: 'id table_id device_id opened_by status merged_into' },
  'public.outlets': { kept: 'name code address phone' }, // the shop's own, on its receipts
  'public.owner_flags': { gone: 'detail', kept: 'kind device_id record_id' },
  'public.payment_types': { gone: 'qr_image_url', kept: 'id name kind' },
  'public.points_ledger': { kept: 'id member_id request_id kind sale_id refund_id note device_id payload_hash' },
  'public.preorders': { gone: 'customer_name phone notes', kept: 'id device_id status lines sale_id staff_id frozen_lines cancel_reason cancelled_by' },
  'public.promotions': { kept: 'id name rule scope campaign_id discount_type optional_settings' },
  'public.purchase_order_lines': { kept: 'line_kind variant_id description sold_by' },
  'public.purchase_orders': { gone: 'created_by_label', kept: 'request_id reference remark status close_reason cancel_reason request_hash' },
  'public.purchase_receipt_lines': { kept: 'line_kind variant_id movement_ref' },
  'public.purchase_receipts': { gone: 'received_by_label', kept: 'request_id payload_hash note' },
  'public.purged_sales': { kept: 'sale_id purge_id' },
  'public.qr_attempts': { kept: 'table_id token_hash' },
  'public.qr_orders': { gone: 'customer_name lines', kept: 'id table_id request_id body_hash status reason decided_by device_id open_order_id' },
  'public.qr_sold_out': { kept: 'variant_id' },
  'public.qr_tables': { kept: 'table_id token' },
  'public.recipes': { kept: 'variant_id use_mode note' },
  'public.refund_lines': { kept: 'refund_id device_id sale_line_id' },
  'public.refunds': { kept: 'id device_id request_id sale_id shift_id staff_id approved_by reason method' },
  'public.report_alerts': { kept: 'id' },
  'public.report_runs': { gone: 'warnings error provider_response', kept: 'kind status data_hash' },
  'public.report_settings': { gone: 'emails', kept: 'id send_time' },
  'public.reservation_settings': { kept: 'id' },
  'public.reservations': { gone: 'name phone phone_mask note', kept: 'id table_id status device_id created_by seated_by no_show_by cancelled_by' },
  'public.sale_buyers': { gone: 'email phone address1 address2 city postcode state_code', kept: 'sale_id name tin id_type id_no country_code source' },
  'public.sale_lines': { kept: 'id device_id sale_id item_name variant_name manual_discount_reason line_id variant_id promotion_id addons sold_by item_name_alt' },
  'public.sales': { kept: 'id device_id request_id receipt_no shift_id staff_id source preorder_id payment_method voucher_code voucher_status applied_promotion_ids cart_promotion_id manual_discount_reasons status payment_ref member_id review_flags order_type queue_no open_order_id open_order_items deposit_id' },
  'public.settings': { kept: 'id business_name ssm_no address phone footer_message sst_no payment_methods closed_weekdays holidays receipt_logo_url receipt_qr_text order_types service_charge_order_types edition' },
  'public.shift_edits': { kept: 'shift_id source edited_by reason' },
  'public.shifts': { kept: 'id device_id opened_by closed_by edited_by' },
  'public.shop_invites': { gone: 'email role' },
  'public.shop_members': { gone: 'role role_id' },
  'public.shop_roles': { kept: 'id name permissions preset' },
  'public.shops': { kept: 'name slug plan plan_status stripe_customer_id stripe_subscription_id last_billing_event_id terms_version next_plan next_books founding_amounts' },
  'public.staff': { gone: 'name pin', kept: 'id role role_id' },
  'public.staff_approval_keys': { gone: 'staff_id key' },
  'public.stock_movements': { kept: 'id device_id variant_id type request_id staff_id ref_id supplier_name reason' },
  'public.stock_take_lines': { gone: 'counted_by_label', kept: 'line_kind variant_id description category_name sold_by note adjustment_movement' },
  'public.stock_takes': { gone: 'created_by_label posted_by_label cancelled_by_label', kept: 'request_id scope scope_label remark status post_request_id cancel_reason request_hash' },
  'public.stock_transfer_lines': { kept: 'line_kind variant_id description sold_by out_movement in_movement return_movement loss_movement' },
  'public.stock_transfers': { gone: 'created_by_label sent_by_label received_by_label cancelled_by_label', kept: 'request_id remark status send_request_id receive_request_id receive_hash receive_note cancel_request_id cancel_reason request_hash' },
  'public.supplier_banks': { gone: 'bank_name account_name account_no' },
  'public.suppliers': { gone: 'contact_person phone email address notes', kept: 'name registration_no tin sst_no' },
  'public.sync_actions': { gone: 'result', kept: 'device_id kind payload_hash' },
  'public.variants': { kept: 'id sku item_id category_id name clearance_of_variant_id sold_by' },
  'public.vouchers': { kept: 'id code kind' },
  'public.year_closes': { gone: 'closed_by_label undone_by_label', kept: 'request_id locked_months undo_reason' },
};
const words = (s?: string) => (s ? s.split(' ') : []);

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
  await db.exec('alter role service_role bypassrls');
}, 120_000);
afterAll(async () => {
  await db.close();
});
const q = async <T = any>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

interface Col { t: string; c: string; type: string; udt: string; nullable: string; def: string | null; generated: string; identity: string }
const columns = () =>
  q<Col>(`select format('%I.%I', c.table_schema, c.table_name) as t, c.column_name as c, c.data_type as type, c.udt_name as udt,
      c.is_nullable as nullable, c.column_default as def, c.is_generated as generated, c.is_identity as identity
    from information_schema.columns c join information_schema.tables x using (table_schema, table_name)
   where c.table_schema in ('public', 'app') and x.table_type = 'BASE TABLE' order by 1, c.ordinal_position`);
const TEXTY = ['text', 'jsonb', 'json', 'ARRAY', 'bytea', 'character varying', 'character'];

describe('closing a shop', () => {
  it('every text and JSON column is classified, and nothing listed is gone from the database', async () => {
    const found = (await columns()).filter((x) => TEXTY.includes(x.type)).map((x) => `${x.t}.${x.c}`);
    const listed = Object.entries(C).flatMap(([t, v]) => [...words(v.gone), ...words(v.kept)].map((c) => `${t}.${c}`));
    expect(found.filter((x) => !listed.includes(x))).toEqual([]);
    expect(listed.filter((x) => !found.includes(x))).toEqual([]);
  });

  it('with every table filled, closes and leaves nothing classified as gone; repeating it changes nothing', async () => {
    await resetServer(db);
    await db.query(`update app.deployment_config set billing_mode = 'hosted'`);
    const shop = await addShop(db, 'Full shop');
    const owner = await addUser(db, 'owner', 'B1', shop);
    const cols = await columns();
    const tables = [...new Set(cols.filter((x) => x.c === 'shop_id').map((x) => x.t))].filter((t) => t !== 'app.shop_deletions');
    for (const r of await q(`select conrelid::regclass::text as t, conname as n from pg_constraint where contype = 'c' and connamespace in ('public'::regnamespace, 'app'::regnamespace)`)) {
      await db.exec(`alter table ${r.t} drop constraint if exists "${r.n}"`);
    }
    // And the references between these tables: the rows are not a consistent shop. References to logins stay, as closing
    // removes logins and Postgres then updates the rows that name them.
    for (const r of await q(`select conrelid::regclass::text as t, conname as n from pg_constraint where contype = 'f' and connamespace in ('public'::regnamespace, 'app'::regnamespace)
        and confrelid <> 'auth.users'::regclass and conrelid <> 'app.import_chunks'::regclass`)) {
      await db.exec(`alter table ${r.t} drop constraint if exists "${r.n}"`);
    }
    const enums = new Map((await q(`select t.typname as n, (array_agg(e.enumlabel order by e.enumsortorder))[1] as v from pg_type t join pg_enum e on e.enumtypid = t.oid group by 1`)).map((r) => [r.n, r.v]));
    const job = '00000000-0000-4000-8000-00000000000a';
    const sale = 'ZQXsale';
    const special: Record<string, Record<string, string>> = {
      'public.audit_log': { entity: `'member'`, before: `'{"name":"ZQX","phone":"ZQX","email":"ZQX"}'`, after: `'{"name":"ZQX","phone_mask":"ZQX"}'` },
      'public.sale_buyers': { sale_id: `'${sale}'` },
      'public.einvoice_export_items': { sale_id: `'${sale}'` },
      'app.import_jobs': { id: `'${job}'` },
      'app.import_chunks': { job_id: `'${job}'` },
    };
    const literal = (x: Col): string => {
      if (x.c === 'shop_id') return `'${shop}'`;
      const own = special[x.t]?.[x.c];
      if (own) return own;
      if (['created_by', 'received_by', 'invited_by'].includes(x.c) && x.type === 'uuid') return `'${owner}'`;
      if (x.type === 'text' || x.type.startsWith('character')) return `'ZQX'`;
      if (x.type === 'jsonb' || x.type === 'json') return `'{"ZQX":"ZQX"}'`;
      if (x.type === 'ARRAY') return ['_text', '_varchar'].includes(x.udt) ? `'{ZQX}'` : `'{}'`;
      if (x.type === 'bytea') return `convert_to('ZQX', 'UTF8')`;
      if (x.type === 'uuid') return 'gen_random_uuid()';
      if (x.type === 'boolean') return 'false';
      if (x.type.startsWith('timestamp')) return 'now()';
      if (x.type === 'date') return 'current_date';
      if (x.type.startsWith('time')) return `'00:00'`;
      if (x.type === 'interval') return `'1 day'`;
      if (x.type === 'USER-DEFINED') return `'${enums.get(x.udt)}'`;
      return '1';
    };
    await db.exec('set session_replication_role = replica'); // one row each, without the references a real row would need
    try {
      for (const t of [...tables, 'app.import_chunks']) {
        if (t !== 'app.import_chunks') await db.query(`delete from ${t} where shop_id = $1`, [shop]);
        const use = cols.filter((x) => x.t === t && x.generated === 'NEVER' && x.identity === 'NO'
          && (x.c === 'shop_id' || special[t]?.[x.c] || TEXTY.includes(x.type) || ['created_by', 'received_by', 'invited_by'].includes(x.c) || (x.nullable === 'NO' && x.def === null)));
        await db.exec(`insert into ${t} (${use.map((x) => `"${x.c}"`).join(', ')}) values (${use.map(literal).join(', ')})`);
      }
    } finally {
      await db.exec('set session_replication_role = origin');
    }
    // Long lapsed, so every guard against writing is up.
    await db.query(`update shops set plan = 'starter', plan_status = 'active', trial_ends_at = null, current_period_end = now() - interval '2 years' where id = $1`, [shop]);
    await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
    const close = async () => {
      await db.exec('set role service_role');
      try {
        return (await db.query<{ r: number }>(`select public.close_shop($1) as r`, [shop])).rows[0]!.r;
      } finally {
        await db.exec('reset role');
      }
    };
    await close();

    const left: string[] = [];
    for (const [t, v] of Object.entries(C)) {
      for (const c of words(v.gone)) {
        if ((await q(`select 1 from ${t} where "${c}"::text ilike '%ZQX%' limit 1`)).length) left.push(`${t}.${c}`);
      }
    }
    expect(left).toEqual([]);
    expect((await q(`select name, tin from sale_buyers where shop_id = $1`, [shop]))[0]).toEqual({ name: 'ZQX', tin: 'ZQX' });
    expect(await q(`select 1 from pg_trigger where not tgisinternal and tgenabled = 'D'`)).toEqual([]);
    expect(await close()).toBe(0);
  });

  it('an erased member does not stop it, and no part of a phone number or its PIN key stays', async () => {
    await resetServer(db);
    const shop = await addShop(db, 'Erased');
    const owner = await addUser(db, 'owner', 'B1', shop);
    await db.query(`insert into members (id, shop_id, phone, name) values ('m-a', $1, '+60123456789', 'Aminah'), ('m-z', $1, '+60198765432', 'Zul')`, [shop]);
    await as(db, owner, (tx) => tx.query(`select bo_erase_member('m-z')`));
    const before = await q(`select phone_hash from members where id = 'm-a'`);
    await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
    await db.query(`select public.close_shop($1)`, [shop]);
    const m = await q(`select id, name, phone, phone_mask, phone_hash from members where shop_id = $1 order by id`, [shop]);
    expect(m.map((x: any) => x.name)).toEqual(['Deleted member', 'Deleted member']);
    expect(new Set(m.map((x: any) => x.phone)).size).toBe(2);
    expect(m.every((x: any) => x.phone.startsWith('+6099') && !x.phone_mask.includes('6789'))).toBe(true);
    expect(m[0].phone_hash).not.toBe(before[0].phone_hash);
  });

  it('a buyer whose sale never went into an e-invoice file is removed altogether', async () => {
    // Covered above for an exported sale; here there is no export.
    await resetServer(db);
    const shop = await addShop(db, 'Buyer');
    const owner = await addUser(db, 'owner', 'B1', shop);
    await db.exec('set session_replication_role = replica');
    try {
      await db.query(`insert into sale_buyers (shop_id, sale_id, name, tin, id_type, id_no, email, phone, source) values ($1, 's1', 'Buyer', 'IG1', 'NRIC', '900101015555', 'b@x.test', '+60123334444', 'backoffice')`, [shop]);
    } finally {
      await db.exec('set session_replication_role = origin');
    }
    await db.query(`insert into app.shop_deletions (shop_id, requested_by, purge_after) values ($1, $2, now() - interval '1 day')`, [shop, owner]);
    await db.query(`select public.close_shop($1)`, [shop]);
    expect(await q(`select 1 from sale_buyers where shop_id = $1`, [shop])).toEqual([]);
  });
});
