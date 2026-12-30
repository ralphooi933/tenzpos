import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, resetReceipts, saleAction, shift, type Json } from './fixtures';

/*
 * A synced sale has already happened. A catalog change made while the tablet was offline never rejects it: the server stores it
 * with server-owned review_flags and an owner_flags row. Inconsistent totals are still rejected.
 */
let db: PGlite;
let owner: string;
let t1: string;
const server = sharedServer({ supabaseDefaults: true });
const push = (fn: string, p: Json) => fx.push(db, t1, fn, p);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const rpc = <T = Json>(user: string, fn: string, arg: unknown) =>
  as(db, user, async (tx) => (await tx.query<{ r: T }>(`select ${fn}($1::jsonb) as r`, [JSON.stringify(arg)])).rows[0]!.r);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
});

/** A card sale of one line (exact, no rounding) with the given line fields. */
function sale(id: string, lineOver: Json = {}, saleOver: Json = {}): Json {
  const unit = (lineOver.unit_price_sen as number | undefined) ?? 450;
  const qty = (lineOver.qty as number | undefined) ?? 1;
  const gross = unit * qty;
  const a = saleAction(id, {
    payment_method: 'card', tendered_sen: null, change_sen: null,
    subtotal_sen: gross, total_before_rounding_sen: gross, total_sen: gross, ...saleOver,
  });
  a.lines = [line(id, 0, { unit_price_sen: unit, qty, gross_sen: gross, net_sen: gross, ...lineOver })];
  a.movements = [];
  return a;
}
const flagsOf = async (id: string) => (await one<{ review_flags: string[] }>(`select review_flags from sales where id = $1`, [id])).review_flags;
const reviewRows = async () => (await db.query<{ record_id: string; detail: { flags: string[] } }>(`select record_id, detail from owner_flags where kind = 'sale_review' order by id`)).rows;

describe('sale review flags', () => {
  it('stores a sale that matches the catalog with no flags and no alert', async () => {
    expect((await push('sync_push_sale', sale('s1'))).status).toBe('ok');
    expect(await flagsOf('s1')).toEqual([]);
    expect(await reviewRows()).toEqual([]);
  });

  it('keeps a sale whose price changed while the tablet was offline, flags it, and tells the owner', async () => {
    await db.query(`update variants set price_sen = 500 where id = 'v1'`);
    expect((await push('sync_push_sale', sale('s1'))).status).toBe('ok');
    expect(await flagsOf('s1')).toEqual(['price_differs']);
    expect(await reviewRows()).toEqual([{ record_id: 's1', detail: { flags: ['price_differs'], receipt_no: expect.any(String) } }]);
  });

  it('flags a changed add-on price and a removed add-on', async () => {
    await db.query(`insert into item_addons (id, item_id, name, price_sen, sort_order, active) values ('a1', 'i1', 'Milk', 100, 0, true)`);
    await push('sync_push_sale', sale('s1', { unit_price_sen: 550, addons: [{ addonId: 'a1', name: 'Milk', priceSen: 100 }] }));
    expect(await flagsOf('s1')).toEqual([]);
    await db.query(`update item_addons set price_sen = 150 where id = 'a1'`);
    await push('sync_push_sale', sale('s2', { unit_price_sen: 550, addons: [{ addonId: 'a1', name: 'Milk', priceSen: 100 }] }));
    expect(await flagsOf('s2')).toEqual(['addon_price_differs']);
    await db.query(`delete from item_addons where id = 'a1'`);
    await push('sync_push_sale', sale('s3', { unit_price_sen: 550, addons: [{ addonId: 'a1', name: 'Milk', priceSen: 100 }] }));
    expect(await flagsOf('s3')).toEqual(['addon_price_differs']);
  });

  it('flags an open price outside the limits that apply now, and accepts one inside', async () => {
    await db.query(`update variants set open_price = true, open_price_min_sen = 100, open_price_max_sen = 1000 where id = 'v1'`);
    await push('sync_push_sale', sale('s1', { unit_price_sen: 700, open_price: true }));
    expect(await flagsOf('s1')).toEqual([]);
    await db.query(`update variants set open_price_max_sen = 600 where id = 'v1'`);
    await push('sync_push_sale', sale('s2', { unit_price_sen: 700, open_price: true }));
    expect(await flagsOf('s2')).toEqual(['open_price_outside_limits']);
    await db.query(`update variants set open_price = false where id = 'v1'`);
    await push('sync_push_sale', sale('s3', { unit_price_sen: 700, open_price: true }));
    expect(await flagsOf('s3')).toEqual(['price_differs']);
  });

  it('accepts an open price of 0 when the variant has no minimum', async () => {
    await db.query(`update variants set open_price = true, open_price_min_sen = null, open_price_max_sen = null where id = 'v1'`);
    await push('sync_push_sale', sale('s1', { unit_price_sen: 0, open_price: true }, { total_sen: 0, subtotal_sen: 0, total_before_rounding_sen: 0 }));
    expect(await flagsOf('s1')).toEqual([]);
  });

  it('flags a bill below the minimum or above the maximum quantity per item', async () => {
    await db.query(`update items set min_qty = 2, max_qty = 3 where id = 'i1'`);
    await push('sync_push_sale', sale('s1', { qty: 2 }));
    expect(await flagsOf('s1')).toEqual([]);
    await push('sync_push_sale', sale('s2', { qty: 1 }));
    expect(await flagsOf('s2')).toEqual(['qty_outside_limits']);
    await push('sync_push_sale', sale('s3', { qty: 4 }));
    expect(await flagsOf('s3')).toEqual(['qty_outside_limits']);
  });

  it('flags a weighed line whose sold-by unit or rate changed', async () => {
    await db.query(`update variants set sold_by = 'kg', price_sen = 1200 where id = 'v1'`);
    const weighed = (id: string, over: Json = {}) => sale(id, { qty: 1, weight_g: 350, sold_by: 'kg', rate_sen: 1200, unit_price_sen: 420, ...over });
    await push('sync_push_sale', weighed('w1'));
    expect(await flagsOf('w1')).toEqual([]);
    await db.query(`update variants set price_sen = 1500 where id = 'v1'`);
    await push('sync_push_sale', weighed('w2'));
    expect(await flagsOf('w2')).toEqual(['price_differs']);
    await db.query(`update variants set sold_by = '100g' where id = 'v1'`);
    await push('sync_push_sale', weighed('w3'));
    expect(await flagsOf('w3')).toEqual(['price_differs', 'sold_by_differs']);
  });

  it('flags a unit line for a variant that is now sold by weight', async () => {
    await db.query(`update variants set sold_by = 'kg' where id = 'v1'`);
    await push('sync_push_sale', sale('s1'));
    expect(await flagsOf('s1')).toContain('sold_by_differs');
  });

  it('accepts a sale paid with a payment type that was switched off, and flags it', async () => {
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'duitnow'`, [DEFAULT_SHOP]);
    expect((await push('sync_push_sale', sale('s1', {}, { payment_method: 'duitnow' }))).status).toBe('ok');
    expect(await flagsOf('s1')).toEqual(['payment_type_inactive']);
    await expect(push('sync_push_sale', sale('s2', {}, { payment_method: 'bitcoin' }))).rejects.toThrow(/bad payment method/);
  });

  it('lists every difference of one sale once, sorted', async () => {
    await db.query(`update variants set price_sen = 500 where id = 'v1'`);
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'card'`, [DEFAULT_SHOP]);
    const a = sale('s1');
    a.lines = [line('s1', 0, { unit_price_sen: 450, gross_sen: 450, net_sen: 450 }), line('s1', 1, { unit_price_sen: 450, gross_sen: 450, net_sen: 450 })];
    Object.assign(a.sale as Json, { subtotal_sen: 900, total_before_rounding_sen: 900, total_sen: 900 });
    await push('sync_push_sale', a);
    expect(await flagsOf('s1')).toEqual(['payment_type_inactive', 'price_differs']);
    expect(await reviewRows()).toHaveLength(1);
  });

  it('still rejects totals that do not add up, flagged or not', async () => {
    await db.query(`update variants set price_sen = 500 where id = 'v1'`);
    const a = sale('s1');
    (a.sale as Json).total_sen = 999;
    await expect(push('sync_push_sale', a)).rejects.toThrow(/bad totals/);
    expect((await one<{ n: number }>(`select count(*)::int as n from sales`)).n).toBe(0);
  });

  it('ignores review_flags sent by a tablet and refuses a later change', async () => {
    const a = sale('s1');
    (a.sale as Json).review_flags = ['price_differs'];
    await push('sync_push_sale', a);
    expect(await flagsOf('s1')).toEqual([]);
    await expect(db.query(`update sales set review_flags = '{x}' where id = 's1'`)).rejects.toThrow(/set by the server/);
  });

  it('does not compare the frozen prices of a pre-order sale', async () => {
    await db.query(`update variants set price_sen = 500 where id = 'v1'`);
    const order = fx.preorder({ sale_id: null, due_sen: 450, lines: [{ variant_id: 'v1', qty: 1, item_name: 'Loaf', variant_name: 'Whole' }],
      frozen_lines: [{ line_id: 'ln0', variant_id: 'v1', qty: 1, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0, item_name: 'Loaf', variant_name: 'Whole' }] });
    await push('sync_push_preorder', fx.preorderAction(order));
    const a = sale('s1', {}, { source: 'preorder', preorder_id: 'po1' });
    await push('sync_push_sale', a);
    expect(await flagsOf('s1')).toEqual([]);
    // One that names no order of the shop is compared like any sale.
    await push('sync_push_sale', sale('s2', {}, { source: 'preorder', preorder_id: 'nope' }));
    expect(await flagsOf('s2')).toEqual(['price_differs']);
  });

  it('the Sales search can show only the flagged sales', async () => {
    await push('sync_push_sale', sale('s1'));
    await db.query(`update variants set price_sen = 500 where id = 'v1'`);
    await push('sync_push_sale', sale('s2'));
    const search = (status: string | null) =>
      as(db, owner, async (tx) =>
        (await tx.query<{ r: { rows: Array<{ id: string; review_flags: string[] }> } }>(
          `select bo_search_sales(null, null, null, false, 50, 0, null, $1) as r`, [status],
        )).rows[0]!.r.rows.map((x) => x.id),
      );
    expect((await search(null)).sort()).toEqual(['s1', 's2']);
    expect(await search('flagged')).toEqual(['s2']);
    expect(await search('completed')).toHaveLength(2);
  });
});

describe('online operations reject a switched-off payment type', () => {
  const boSale = (id: string, method: string): Json => ({
    id, created_at: fx.T0, payment_method: method, tendered_sen: null, change_sen: null,
    subtotal_sen: 900, promotion_discount_sen: 0, voucher_discount_sen: 0, manual_discount_sen: 0, sst_sen: 0,
    total_before_rounding_sen: 900, rounding_adjustment_sen: 0, total_sen: 900, applied_promotion_ids: [], cart_promotion_id: null, manual_discount_reasons: [],
  });
  const create = (id: string, method: string) =>
    rpc(owner, 'bo_create_preorder', {
      request_id: randomUUID(), staff_id: 'own1',
      preorder: { id, customer_name: 'A', phone: '0123', pickup_at: '2026-11-26T02:00:00.000Z', notes: '', lines: [{ variant_id: 'v1', qty: 2, item_name: 'Loaf', variant_name: 'Whole', unit_cost_sen: 200 }] },
      sale: boSale(`s-${id}`, method),
      sale_lines: [line(`s-${id}`, 0, { qty: 2, gross_sen: 900, net_sen: 900 })],
    });
  const cancel = (id: string, method: string) =>
    rpc(owner, 'bo_cancel_preorder', { id, base_version: 1, request_id: randomUUID(), staff_id: 'own1', reason: 'Changed mind', method });

  it('refuses a refund to an inactive type, but allows the sale\'s own type', async () => {
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'cash2', 'Cash USD', 'cash')`, [DEFAULT_SHOP]);
    await create('p1', 'card');
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'cash2'`, [DEFAULT_SHOP]);
    await expect(cancel('p1', 'cash2')).rejects.toThrow(/switched off/);
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'card'`, [DEFAULT_SHOP]);
    expect(await cancel('p1', 'card')).toMatchObject({ status: 'ok' });
  });

  it('refuses a back-office pre-order paid with an inactive type', async () => {
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'duitnow'`, [DEFAULT_SHOP]);
    await expect(create('p2', 'duitnow')).rejects.toThrow(/switched off/);
  });

  it('a tablet top-up with a type switched off meanwhile is kept and flagged, a back-office top-up is refused', async () => {
    await db.query(`insert into members (id, phone, name) values ('m1', '+60123456789', 'Mei')`);
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'bank', 'Bank', 'bank_transfer')`, [DEFAULT_SHOP]);
    await db.query(`update payment_types set active = false where shop_id = $1 and id = 'bank'`, [DEFAULT_SHOP]);
    const r = await push('sync_push_member_topup', {
      action_id: randomUUID(),
      topup: { id: 'tu1', device_id: 'T1', member_id: 'm1', request_id: 'rq1', amount_sen: 1000, method: 'bank', note: '', created_at: fx.T0 },
    });
    expect(r.status).toBe('ok');
    expect((await one<{ n: number }>(`select count(*)::int as n from credit_ledger where id = 'tu1'`)).n).toBe(1);
    expect((await one<{ n: number }>(`select count(*)::int as n from owner_flags where kind = 'topup_payment_type_inactive'`)).n).toBe(1);
    await expect(push('sync_push_member_topup', {
      action_id: randomUUID(),
      topup: { id: 'tu2', device_id: 'T1', member_id: 'm1', request_id: 'rq2', amount_sen: 1000, method: 'bitcoin', note: '', created_at: fx.T0 },
    })).rejects.toThrow(/bad payload/);
  });
});
