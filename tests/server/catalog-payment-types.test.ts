import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { addShop, addUser, as, DEFAULT_SHOP, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, refundAction, resetReceipts, saleAction, shift, type Json } from './fixtures';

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

const saveItem = (over: Json = {}, vOver: Json = {}) =>
  rpc(owner, 'bo_save_item', {
    id: 'i1', name: 'Loaf', category_id: 'c1', ingredients: '', sst_applicable: false, photo_url: null,
    variants: [{ id: 'v1', name: 'Whole', sku: 'LOAF-1', price_sen: 450, cost_sen: 200, low_stock_threshold: 0, clearance_price_sen: null, ...vOver }],
    removed_variant_ids: [], addons: [], ...over,
  });

describe('catalog fields', () => {
  it('saves description, internal name, second-language name and bill limits', async () => {
    await saveItem({ description: ' Soft ', internal_name: 'BR-01', name_alt: '面包', min_qty: 2, max_qty: 10 });
    expect(await one(`select description, internal_name, name_alt, min_qty, max_qty from items where id = 'i1'`)).toEqual({
      description: 'Soft', internal_name: 'BR-01', name_alt: '面包', min_qty: 2, max_qty: 10,
    });
  });

  it('leaves the fields alone when the payload has no such keys, and clears them with null', async () => {
    await saveItem({ name_alt: 'X', min_qty: 3 });
    await saveItem({});
    expect((await one<{ name_alt: string; min_qty: number }>(`select name_alt, min_qty from items where id = 'i1'`))).toEqual({ name_alt: 'X', min_qty: 3 });
    await saveItem({ name_alt: null, min_qty: null });
    expect((await one<{ name_alt: string | null }>(`select name_alt from items where id = 'i1'`)).name_alt).toBeNull();
  });

  it('rejects a minimum above the maximum, a zero limit and an over-long name', async () => {
    await expect(saveItem({ min_qty: 5, max_qty: 2 })).rejects.toThrow(/Minimum quantity cannot exceed/);
    await expect(saveItem({ min_qty: 0 })).rejects.toThrow(/at least 1/);
    await expect(saveItem({ name_alt: 'x'.repeat(81) })).rejects.toThrow(/too long/);
    await expect(saveItem({ description: 'x'.repeat(1001) })).rejects.toThrow(/too long/);
  });

  it('saves open price and weighed variants and refuses both on one variant', async () => {
    await saveItem({}, { open_price: true, open_price_min_sen: 100, open_price_max_sen: 5000 });
    expect(await one(`select open_price, open_price_min_sen, open_price_max_sen, sold_by from variants where id = 'v1'`)).toEqual({
      open_price: true, open_price_min_sen: 100, open_price_max_sen: 5000, sold_by: 'unit',
    });
    await saveItem({}, { open_price: false, sold_by: 'kg' });
    expect((await one<{ sold_by: string }>(`select sold_by from variants where id = 'v1'`)).sold_by).toBe('kg');
    await expect(saveItem({}, { open_price: true, sold_by: '100g' })).rejects.toThrow(/not both/);
    await expect(saveItem({}, { open_price: true, open_price_min_sen: 500, open_price_max_sen: 100 })).rejects.toThrow(/Minimum price/);
    await expect(saveItem({}, { sold_by: 'lb' })).rejects.toThrow(/bad variant/);
  });

  it('imports the fields from a row', async () => {
    await rpc(owner, 'bo_import_items', [{
      line: 2, action: 'create', category: 'Pastry', item: 'Bun', variant: 'Plain', sku: 'BUN-1', price_sen: 200, cost_sen: 80,
      low_stock_threshold: 0, clearance_sen: null, variant_id: null,
      description: 'Sweet', name_alt: '包', min_qty: 1, max_qty: 6, sold_by: '100g',
    }]);
    expect(await one(`select i.description, i.name_alt, i.min_qty, i.max_qty, v.sold_by from items i join variants v on v.item_id = i.id where i.name = 'Bun'`)).toEqual({
      description: 'Sweet', name_alt: '包', min_qty: 1, max_qty: 6, sold_by: '100g',
    });
  });

  it('names the line when an imported field is bad', async () => {
    await expect(rpc(owner, 'bo_import_items', [{
      line: 7, action: 'create', category: 'Pastry', item: 'Bun', variant: 'Plain', sku: 'BUN-1', price_sen: 200, cost_sen: 80,
      low_stock_threshold: 0, clearance_sen: null, variant_id: null, min_qty: 9, max_qty: 2,
    }])).rejects.toThrow(/line 7/);
  });

  it('refuses a receipt QR text longer than the printer command can carry', async () => {
    await db.query(`insert into settings (id) values ('settings')`);
    await expect(db.query(`update settings set receipt_qr_text = repeat('a', 214)`)).rejects.toThrow(/settings_receipt_qr_len/);
  });
});

describe('weighed sale lines', () => {
  // 350 g at RM 12.00/kg = 4.20; the line stores qty 1 and the price of the whole weight.
  const weighed = (over: Json = {}): Json => ({
    qty: 1, weight_g: 350, sold_by: 'kg', rate_sen: 1200, unit_price_sen: 420, gross_sen: 420, net_sen: 420, ...over,
  });
  const sale = (id: string, lineOver: Json, total = 420) => {
    const a = saleAction(id);
    a.lines = [line(id, 0, lineOver)];
    a.movements = [];
    Object.assign(a.sale as Json, {
      subtotal_sen: total, total_before_rounding_sen: total, total_sen: total, tendered_sen: 500, change_sen: 500 - total,
    });
    return a;
  };

  it('accepts a weighed line whose price is the rate times the weight', async () => {
    expect((await push('sync_push_sale', sale('w1', weighed()))).status).toBe('ok');
    expect(await one(`select weight_g, sold_by, rate_sen from sale_lines where id = 'w1-l0'`)).toEqual({ weight_g: 350, sold_by: 'kg', rate_sen: 1200 });
  });

  it('rounds half up and handles per-100 g rates', async () => {
    // 125 g at RM 3.30 per 100 g = 4.125 -> 4.13 (413 sen)
    const a = sale('w2', weighed({ weight_g: 125, sold_by: '100g', rate_sen: 330, unit_price_sen: 413, gross_sen: 413, net_sen: 413 }), 413);
    (a.sale as Json).tendered_sen = 500;
    (a.sale as Json).change_sen = 87;
    // cash rounds to 5 sen
    Object.assign(a.sale as Json, { total_sen: 415, rounding_adjustment_sen: 2, tendered_sen: 500, change_sen: 85 });
    expect((await push('sync_push_sale', a)).status).toBe('ok');
  });

  it('adds add-ons on top of the weight price', async () => {
    const a = sale('w3', weighed({ unit_price_sen: 520, gross_sen: 520, net_sen: 520, addons: [{ addonId: 'a', name: 'Box', priceSen: 100 }] }), 520);
    Object.assign(a.sale as Json, { tendered_sen: 600, change_sen: 80 });
    expect((await push('sync_push_sale', a)).status).toBe('ok');
  });

  it('rejects a price that is not the weight times the rate, a weighed line with qty 2, and a rate with no weight', async () => {
    await expect(push('sync_push_sale', sale('w4', weighed({ unit_price_sen: 430, gross_sen: 430, net_sen: 430 }), 430))).rejects.toThrow(/bad totals/);
    await expect(push('sync_push_sale', sale('w5', weighed({ qty: 2, gross_sen: 840, net_sen: 840 }), 840))).rejects.toThrow(/bad totals/);
    await expect(push('sync_push_sale', sale('w6', { sold_by: 'kg', rate_sen: 1200 }))).rejects.toThrow(/bad totals/);
  });
});

describe('payment types', () => {
  it('seeds the four original types and the members store credit for the shop, with the old ids', async () => {
    const r = await db.query(`select id, name, kind, opens_drawer, needs_reference, active from payment_types where shop_id = $1 order by sort_order`, [DEFAULT_SHOP]);
    expect(r.rows).toEqual([
      { id: 'cash', name: 'Cash', kind: 'cash', opens_drawer: true, needs_reference: false, active: true },
      { id: 'duitnow', name: 'DuitNow', kind: 'ewallet', opens_drawer: false, needs_reference: false, active: true },
      { id: 'tng', name: "Touch 'n Go", kind: 'ewallet', opens_drawer: false, needs_reference: false, active: true },
      { id: 'card', name: 'Card', kind: 'card', opens_drawer: false, needs_reference: false, active: true },
      { id: 'credit', name: 'Store credit', kind: 'store_credit', opens_drawer: false, needs_reference: false, active: true },
    ]);
  });

  it('gives every new shop its own four, and keeps shops apart', async () => {
    const other = await addShop(db);
    expect((await db.query(`select 1 from payment_types where shop_id = $1`, [other])).rows).toHaveLength(5);
    const o2 = await addUser(db, 'owner', undefined, other);
    expect((await as(db, o2, (tx) => tx.query(`select shop_id from payment_types`))).rows.every((x) => (x as { shop_id: string }).shop_id === other)).toBe(true);
  });

  it('lets the owner add, rename and switch off a type, but not change its kind or delete it', async () => {
    await as(db, owner, (tx) => tx.query(
      `insert into payment_types (id, name, kind, opens_drawer, needs_reference, sort_order) values ('bank', 'Bank transfer', 'bank_transfer', false, true, 50)`));
    await as(db, owner, (tx) => tx.query(`update payment_types set name = 'Bank', active = false where id = 'bank'`));
    expect(await one(`select name, active, needs_reference from payment_types where id = 'bank'`)).toEqual({ name: 'Bank', active: false, needs_reference: true });
    await expect(as(db, owner, (tx) => tx.query(`update payment_types set kind = 'cash' where id = 'bank'`))).rejects.toThrow(/kind cannot change/);
    await expect(as(db, owner, (tx) => tx.query(`delete from payment_types where id = 'bank'`))).rejects.toThrow(/permission denied|never deleted/);
    await expect(db.query(`delete from payment_types where id = 'cash'`)).rejects.toThrow(/never deleted/);
  });

  it('refuses a duplicate name, a bad kind and switching off the last active type', async () => {
    await expect(as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('x', ' cash ', 'other')`))).rejects.toThrow(/payment_types_name_idx/);
    await expect(as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('y', 'Gift', 'gift')`))).rejects.toThrow(/payment_types_kind_check/);
    await db.query(`update payment_types set active = false where id <> 'card'`);
    await expect(db.query(`update payment_types set active = false where id = 'card'`)).rejects.toThrow(/at least one/);
  });

  it('is read-only for an owner once the shop has lapsed past its grace period', async () => {
    await db.query(`update shops set plan = 'starter', plan_status = 'canceled', trial_ends_at = null, current_period_end = now() - interval '30 days' where id = $1`, [DEFAULT_SHOP]);
    await expect(as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('late', 'Late', 'other')`))).rejects.toMatchObject({ message: 'shop_read_only' });
  });

  it('stores a name with its spaces collapsed and refuses a repeat that differs only in spacing', async () => {
    await as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('bank', '  Bank   Transfer ', 'bank_transfer')`));
    expect((await one<{ name: string }>(`select name from payment_types where id = 'bank'`)).name).toBe('Bank Transfer');
    await expect(as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('b2', 'bank transfer', 'other')`))).rejects.toThrow(/payment_types_name_idx/);
    await expect(as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('b3', 'BANK' || chr(9) || '  TRANSFER', 'other')`))).rejects.toThrow(/payment_types_name_idx/);
    await expect(as(db, owner, (tx) => tx.query(`update payment_types set name = 'Card  ' where id = 'duitnow'`))).rejects.toThrow(/payment_types_name_idx/);
  });

  it('audits adding and switching off a payment type, and a receipt logo change in settings', async () => {
    await as(db, owner, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('bank', 'Bank', 'bank_transfer')`));
    await as(db, owner, (tx) => tx.query(`update payment_types set active = false where id = 'bank'`));
    await db.query(`insert into settings (id) values ('settings')`);
    await as(db, owner, (tx) => tx.query(`update settings set receipt_logo_url = '${DEFAULT_SHOP}/logo.png', receipt_qr_text = 'https://x.test'`));
    const rows = (await db.query<{ action: string }>(`select action from audit_log where entity in ('payment_type', 'settings') order by id`)).rows.map((r) => r.action);
    expect(rows).toEqual(expect.arrayContaining(['payment_type.create', 'payment_type.update', 'settings.update']));
  });

  it('accepts the reserved store_credit kind', async () => {
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'wallet', 'Wallet credit', 'store_credit')`, [DEFAULT_SHOP]);
  });

  it('a tablet cannot write the table, and pulls it', async () => {
    await expect(as(db, t1, (tx) => tx.query(`insert into payment_types (id, name, kind) values ('z', 'Z', 'other')`))).rejects.toThrow();
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'bank', 'Bank', 'bank_transfer')`, [DEFAULT_SHOP]);
    const r = await as(db, t1, async (tx) => (await tx.query<{ r: { changes: Array<{ table: string; id: string; row: Json }> } }>(`select sync_pull(0, 500) as r`)).rows[0]!.r);
    const pt = r.changes.find((c) => c.table === 'payment_types' && c.id === 'bank');
    expect(pt?.row).toMatchObject({ name: 'Bank', kind: 'bank_transfer', active: true });
    expect(pt?.row).not.toHaveProperty('shop_id');
  });

  it('a sale with a custom cash-kind type rounds to 5 sen, one with a bank type does not', async () => {
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'bank', 'Bank', 'bank_transfer'), ($1, 'cash2', 'Cash USD', 'cash')`, [DEFAULT_SHOP]);
    const odd = (id: string, method: string, adj: number, tendered: number | null) => {
      const a = saleAction(id, { payment_method: method });
      a.lines = [line(id, 0, { qty: 1, unit_price_sen: 453, gross_sen: 453, net_sen: 453 })];
      a.movements = [];
      Object.assign(a.sale as Json, {
        subtotal_sen: 453, total_before_rounding_sen: 453, rounding_adjustment_sen: adj, total_sen: 453 + adj,
        tendered_sen: tendered, change_sen: tendered === null ? null : tendered - (453 + adj),
      });
      return a;
    };
    expect((await push('sync_push_sale', odd('c1', 'cash2', 2, 500))).status).toBe('ok');
    await expect(push('sync_push_sale', odd('c2', 'bank', 2, null))).rejects.toThrow(/bad totals/);
    expect((await push('sync_push_sale', odd('c3', 'bank', 0, null))).status).toBe('ok');
    await expect(push('sync_push_sale', odd('c4', 'cash2', 0, 500))).rejects.toThrow(/bad totals/);
  });

  it('refuses a sale for a payment type the shop does not have', async () => {
    await expect(push('sync_push_sale', saleAction('s9', { payment_method: 'bitcoin' }))).rejects.toThrow(/bad payment method/);
  });

  it('an old sale still resolves after its type is switched off', async () => {
    await push('sync_push_sale', saleAction('s1', { payment_method: 'duitnow', tendered_sen: null, change_sen: null }));
    await db.query(`update payment_types set active = false where id = 'duitnow'`);
    expect((await one<{ name: string }>(`select app.payment_name(shop_id, payment_method) as name from sales where id = 's1'`)).name).toBe('DuitNow');
  });

  it('refunds go back by the sale type or any cash type', async () => {
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'cash2', 'Cash USD', 'cash')`, [DEFAULT_SHOP]);
    await push('sync_push_sale', saleAction('s1', { payment_method: 'card', tendered_sen: null, change_sen: null }));
    const toCash2 = refundAction('r1', 's1', [['s1-l0', 1]], { method: 'cash2' });
    expect((await push('sync_push_refund', toCash2)).status).toBe('ok');
    await expect(push('sync_push_refund', refundAction('r2', 's1', [['s1-l1', 1]], { method: 'tng' }))).rejects.toThrow(/bad totals/);
  });

  it('reports each type by id and name', async () => {
    await push('sync_push_sale', saleAction('s1', { payment_method: 'duitnow', tendered_sen: null, change_sen: null }));
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'bank', 'Bank transfer', 'bank_transfer')`, [DEFAULT_SHOP]);
    const snap = await one<{ r: { summary: { byMethod: Record<string, { salesSen: number }> }; paymentTypes: Array<{ id: string; name: string }>; detail: { payments: Array<{ methodName: string }> } } }>(
      `select report_snapshot($1::uuid, $2::date) as r`, [DEFAULT_SHOP, '2026-11-21'],
    );
    expect(Object.keys(snap.r.summary.byMethod).sort()).toEqual(['bank', 'card', 'cash', 'credit', 'duitnow', 'tng']);
    expect(snap.r.summary.byMethod.duitnow!.salesSen).toBe(900);
    expect(snap.r.paymentTypes.find((t) => t.id === 'bank')!.name).toBe('Bank transfer');
    expect(snap.r.detail.payments[0]!.methodName).toBe('DuitNow');
  });

  it('a member top-up may be paid by any active type except store credit', async () => {
    await db.query(`insert into payment_types (shop_id, id, name, kind) values ($1, 'bank', 'Bank transfer', 'bank_transfer')`, [DEFAULT_SHOP]);
    const ok = (m: string) =>
      one<{ v: boolean }>(`select app.valid_payment_method($1::uuid, $2) as v`, [DEFAULT_SHOP, m]).then((r) => r.v);
    expect(await ok('bank')).toBe(true);
    expect(await ok('cash')).toBe(true);
    expect(await ok('credit')).toBe(false);
    expect(await ok('bitcoin')).toBe(false);
    await db.query(`update payment_types set active = false where id = 'bank'`);
    expect(await ok('bank')).toBe(false);
  });
});
