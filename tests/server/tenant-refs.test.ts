import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, sharedServer } from './harness';

/*
 * Every reference from one tenant table to another tenant table's id stays inside one shop.
 * Real foreign keys are composite (shop_id, x); where a real key is impossible (the parent may be missing, an array
 * column, several possible parents) a validation trigger refuses a parent that lives in another shop.
 */
const server = sharedServer();
let db: PGlite;
beforeEach(() => {
  db = server();
});

// Text columns of tenant tables that look like references but are not ids of another tenant table.
const NOT_TENANT_REFS = new Set([
  'device_id', 'request_id', 'line_id', 'action_id', 'row_id', 'record_id', 'location_ids', 'shop_id', 'user_id', 'by_user',
  'invited_by', 'active_shop_id', 'entity_id', 'op_id', 'price_id', 'stripe_session_id', 'last_billing_event_id', 'payment_ref', 'sold_by',
  // Stripe's own ids
  'subscription_id', 'customer_id',
  // auth users, not tenant rows
  'created_by', 'received_by',
  // idempotency keys of transfer and stock-take steps, not ids of another table
  'send_request_id', 'receive_request_id', 'cancel_request_id', 'post_request_id',
  // a sale is never refused over its table order: looked up by shop only, unknown ones flagged (tables.test.ts)
  'open_order_id',
  // the same for a sale's reservation deposit (reservations.test.ts)
  'deposit_id',
  // a tablet's device code, not a row id
  'printer_device_id',
  // the books: the record an entry came from (a sale, a shift, a movement...), by kind, and the auth user who posted it
  'source_id', 'posted_by',
  // bank and cash: an upload's own id, and the receipt photo (no photo table until bill photos are merged)
  'batch_id', 'photo_id',
  'movement_id', // a stock record of an invoice: history clean-up removes old movements
]);
// A column's tenant parent when its name does not say so.
const TABLES_FOR_NAME: Record<string, string[]> = {
  staff_id: ['staff'], approved_by: ['staff'], opened_by: ['staff'], decided_by: ['staff'], closed_by: ['staff'], edited_by: ['staff'],
  cancelled_by: ['staff'], seated_by: ['staff'], no_show_by: ['staff'], taken_by: ['staff'], settled_by: ['staff'], clearance_of_variant_id: ['variants'], sale_line_id: ['sale_lines'], purge_id: ['history_purges'],
  after_shift_id: ['shifts'], proceeds_after_shift_id: ['shifts'], cart_promotion_id: ['promotions'], applied_promotion_ids: ['promotions'], ref_id: ['sales', 'refunds', 'preorders'],
  preorder_id: ['preorders'], promotion_id: ['promotions'], role_id: ['shop_roles'], tier_id: ['member_tiers'],
  account_id: ['books_accounts'], entry_id: ['journal_entries'],
  ap_credit_id: ['ap_bills'],
  from_bank_account_id: ['bank_accounts'], to_bank_account_id: ['bank_accounts'],
  proceeds_bank_id: ['bank_accounts'], short_shift_id: ['shifts'], over_shift_id: ['shifts'], proceeds_over_shift_id: ['shifts'], back_short_shift_id: ['shifts'],
  cash_movement_id: ['cash_movements'], proceeds_movement_id: ['cash_movements'], back_movement_id: ['cash_movements'],
  po_id: ['purchase_orders'], po_line_id: ['purchase_order_lines'], receipt_id: ['purchase_receipts'],
  station_id: ['kitchen_stations'], ticket_id: ['kitchen_tickets'], void_id: ['open_order_voids'],
  area_id: ['floor_areas'], table_id: ['dining_tables'], order_id: ['open_orders'],
  export_id: ['einvoice_exports'], doc_id: ['einvoice_export_docs'],
  drawer_id: ['cash_drawers'],
  transfer_id: ['stock_transfers'], stocktake_id: ['stock_takes'], from_outlet_id: ['outlets'], to_outlet_id: ['outlets'],
};

describe('tenant references', () => {
  it('has no single-column foreign key from one tenant table to another', async () => {
    const r = await db.query<{ child: string; parent: string; def: string }>(
      `select c.conrelid::regclass::text as child, c.confrelid::regclass::text as parent, pg_get_constraintdef(c.oid) as def
         from pg_constraint c
        where c.contype = 'f' and c.connamespace = 'public'::regnamespace
          and exists (select 1 from pg_attribute a where a.attrelid = c.conrelid and a.attname = 'shop_id' and not a.attisdropped)
          and exists (select 1 from pg_attribute a where a.attrelid = c.confrelid and a.attname = 'shop_id' and not a.attisdropped)
          and not (array_length(c.conkey, 1) = 2 and (select attname from pg_attribute where attrelid = c.conrelid and attnum = c.conkey[1]) = 'shop_id'
                   and (select attname from pg_attribute where attrelid = c.confrelid and attnum = c.confkey[1]) = 'shop_id')`,
    );
    expect(r.rows).toEqual([]);
  });

  it('covers every column that references another tenant table: a composite key or a validation trigger', async () => {
    const cols = await db.query<{ t: string; c: string }>(
      `select c.table_name as t, c.column_name as c from information_schema.columns c
         join information_schema.tables x on x.table_schema = c.table_schema and x.table_name = c.table_name and x.table_type = 'BASE TABLE'
        where c.table_schema = 'public' and c.table_name <> 'billing_checkout_ops' and c.table_name <> 'shop_invites' and c.table_name not in ('billing_invoices', 'billing_orders', 'billing_reversals') -- Stripe's ids
          and c.table_name in (select table_name from information_schema.columns where table_schema = 'public' and column_name = 'shop_id')
          and (c.column_name like '%\\_id' or c.column_name like '%\\_ids' or c.column_name like '%\\_by')
        order by 1, 2`,
    );
    const fks = await db.query<{ t: string; c: string }>(
      `select c.conrelid::regclass::text as t, a.attname as c from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[2]
        where c.contype = 'f' and array_length(c.conkey, 1) = 2`,
    );
    const trig = await db.query<{ t: string; args: string }>(
      `select tgrelid::regclass::text as t, pg_get_triggerdef(oid) as args from pg_trigger
        where tgname = 'zz_check_tenant_refs' and not tgisinternal`,
    );
    const covered = new Set<string>();
    for (const f of fks.rows) covered.add(`${f.t}.${f.c}`);
    for (const g of trig.rows) for (const m of g.args.matchAll(/'([a-z_]+):[a-z_|]+(?:\[\])?'/g)) covered.add(`${g.t}.${m[1]}`);

    const found: string[] = [];
    const missing: string[] = [];
    for (const { t, c } of cols.rows) {
      if (NOT_TENANT_REFS.has(c)) continue;
      // Own id columns (items.id) are not listed here; a column named for a tenant table or an alias is a reference.
      const parents = TABLES_FOR_NAME[c] ?? [c.replace(/_ids?$/, '') + 's', c.replace(/_ids?$/, '')];
      const tenant = await db.query<{ n: number }>(
        `select count(*)::int as n from information_schema.columns where table_schema = 'public' and column_name = 'shop_id' and table_name = any ($1)`,
        [parents.concat(parents.map((p) => p.replace(/ys$/, 'ies')))],
      );
      if (tenant.rows[0]!.n === 0 && !(c in TABLES_FOR_NAME)) {
        missing.push(`${t}.${c} (unclassified: add it to NOT_TENANT_REFS or reference a tenant table)`);
        continue;
      }
      found.push(`${t}.${c}`);
      if (!covered.has(`${t}.${c}`)) missing.push(`${t}.${c} has neither a composite foreign key nor a zz_check_tenant_refs entry`);
    }
    expect(found.length).toBeGreaterThan(25);
    expect(missing).toEqual([]);
  });

  it('includes purged_sales.sale_id and purged_sales.purge_id', async () => {
    const trig = await db.query<{ args: string }>(
      `select pg_get_triggerdef(oid) as args from pg_trigger where tgrelid = 'purged_sales'::regclass and tgname = 'zz_check_tenant_refs'`,
    );
    expect(trig.rows[0]!.args).toContain('sale_id:sales');
    const fk = await db.query(`select 1 from pg_constraint where conrelid = 'purged_sales'::regclass and contype = 'f' and pg_get_constraintdef(oid) like 'FOREIGN KEY (shop_id, purge_id)%'`);
    expect(fk.rows).toHaveLength(1);
  });

  describe('a direct insert that points across shops is refused', () => {
    let other: string;
    beforeEach(async () => {
      other = await addShop(db, 'Other');
      await db.query(`insert into staff (shop_id, id, name, role, pin) values ($1, 'stf-other', 'Other staff', 'staff', '{}')`, [other]);
    });

    it('soft reference (shifts.opened_by naming another shop\'s staff)', async () => {
      await expect(
        db.query(`insert into shifts (id, device_id, opened_by, opened_at, opening_float_sen) values ($1, 'T1', 'stf-other', now(), 0)`, [randomUUID()]),
      ).rejects.toThrow(/another shop/);
    });

    it('composite foreign key (items.category_id naming another shop\'s category)', async () => {
      await db.query(`insert into categories (shop_id, id, name) values ($1, 'cat-other', 'Other')`, [other]);
      await expect(db.query(`insert into items (id, name, category_id) values ('i-x', 'X', 'cat-other')`)).rejects.toThrow(/foreign key|violates/);
    });

    it('array reference (sales.applied_promotion_ids naming another shop promotion)', async () => {
      await db.query(
        `insert into campaigns (shop_id, id, name, starts_at, ends_at, time_limitation_type) values ($1, 'camp-other', 'Raya', '2026-11-01T00:00:00Z', '2026-12-01T00:00:00Z', 'all_time')`,
        [other],
      );
      await db.query(
        `insert into promotions (shop_id, id, name, rule, scope, campaign_id, discount_type)
         values ($1, 'promo-other', 'P', '{"type":"percent_off","bp":1000}', '{"kind":"cart"}', 'camp-other', 'bill_discount')`,
        [other],
      );
      const sale = (promos: string) =>
        db.query(
          `insert into sales (id, device_id, request_id, receipt_no, staff_id, created_at, source, payment_method, subtotal_sen,
             promotion_discount_sen, voucher_discount_sen, manual_discount_sen, sst_sen, total_before_rounding_sen,
             rounding_adjustment_sen, total_sen, voucher_status, status, applied_promotion_ids)
           values ('sale-x', 'T1', 'rq-x', 'T1-000009', 'stf1', now(), 'counter', 'cash', 0, 0, 0, 0, 0, 0, 0, 0, 'none', 'completed', ${promos})`,
        );
      await expect(sale(`array['promo-other']`)).rejects.toThrow(/another shop/);
      await sale(`array['promo-unknown']`); // a missing parent is allowed (soft reference)
    });
  });
});
