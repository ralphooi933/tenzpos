import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { as, sharedServer } from './harness';
import * as fx from './fixtures';
import {
  cashAction, line, movement, preorder, preorderAction, refundAction, resetReceipts, saleAction, shift, shiftAction,
  stockAction, type Json,
} from './fixtures';

/* What the server refuses or corrects in what a tablet sends. */

let db: PGlite;
let t1: string;
let t2: string;

const push = (user: string, fn: string, p: Json) => fx.push(db, user, fn, p);
const count = (sql: string, params: unknown[] = []) => fx.count(db, sql, params);
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);

const server1 = sharedServer();
beforeEach(async () => {
  resetReceipts();
  db = server1();
  ({ t1, t2 } = await fx.seedPushServer(db));
  await push(t1, 'sync_push_shift', shiftAction(shift(), 0));
});

/** A sale action with its sale fields and first line patched. */
function saleWith(id: string, sale: Json, line0: Json = {}): Json {
  const a = saleAction(id, sale);
  (a.lines as Json[])[0] = { ...(a.lines as Json[])[0]!, ...line0 };
  return a;
}

const BAD_TOTALS = 'rejected: bad totals';

describe('sale totals are checked', () => {
  it('accepts the consistent fixture sale', async () => {
    expect((await push(t1, 'sync_push_sale', saleAction('s1'))).status).toBe('ok');
  });

  it('accepts a sale with promotion, voucher, manual and cart discounts, SST and rounding', async () => {
    // Line 0: 2 × 450 = 900, promo 90, manual 10, cart share 50 -> net 750, SST 6% = 45.
    // Line 1: 450, cart share 25 -> net 425, SST 25.5 -> 26 (half up). SST 71.
    // Sale: promo 90 + 30 (cart promo) = 120, voucher 40, manual 10 + 5 = 15; sum of line
    // discounts 90 + 10 + 50 + 25 = 175 = 120 + 40 + 15. Net 1175 + SST 71 = 1246 -> cash 1245.
    const a = saleAction('s1', {
      subtotal_sen: 1350, promotion_discount_sen: 120, voucher_discount_sen: 40, manual_discount_sen: 15,
      sst_sen: 71, total_before_rounding_sen: 1246, rounding_adjustment_sen: -1, total_sen: 1245,
      tendered_sen: 2000, change_sen: 755,
    });
    a.lines = [
      line('s1', 0, { qty: 2, gross_sen: 900, promotion_discount_sen: 90, manual_discount_sen: 10, cart_discount_sen: 50, net_sen: 750, sst_rate_bp: 600, sst_sen: 45 }),
      line('s1', 1, { cart_discount_sen: 25, net_sen: 425, sst_rate_bp: 600, sst_sen: 26 }),
    ];
    expect((await push(t1, 'sync_push_sale', a)).status).toBe('ok');
  });

  it('accepts a card sale with no tender, and a voucher that zeroes the total', async () => {
    const card = saleAction('s1', { payment_method: 'card', tendered_sen: null, change_sen: null });
    expect((await push(t1, 'sync_push_sale', card)).status).toBe('ok');
    const free = saleAction('s2', {
      voucher_discount_sen: 900, total_before_rounding_sen: 0, total_sen: 0, tendered_sen: 0, change_sen: 0,
    });
    free.lines = [line('s2', 0, { cart_discount_sen: 450, net_sen: 0 }), line('s2', 1, { cart_discount_sen: 450, net_sen: 0 })];
    expect((await push(t1, 'sync_push_sale', free)).status).toBe('ok');
  });

  const badSales: Array<[string, Json, Json?]> = [
    ['a total of 1 sen for RM9.00 of lines', { total_sen: 1, total_before_rounding_sen: 1, change_sen: 999 }],
    ['a line gross that is not qty × unit price', {}, { gross_sen: 400, net_sen: 400 }],
    ['a line net that is not gross minus its discounts', {}, { net_sen: 449 }],
    ['a line SST that is not the rate of the net', {}, { sst_rate_bp: 600, sst_sen: 0 }],
    ['a subtotal that is not the sum of the gross', { subtotal_sen: 800 }],
    ['sale discounts that do not match the line discounts', { promotion_discount_sen: 50 }],
    ['a negative discount', { manual_discount_sen: -10, total_before_rounding_sen: 910, total_sen: 910, change_sen: 90 }],
    ['an SST total that is not the sum of the lines', { sst_sen: 10 }],
    ['a total that is not before-rounding plus the adjustment', { rounding_adjustment_sen: 5 }],
    ['a cash total that is not a multiple of 5 sen', { total_sen: 903, rounding_adjustment_sen: 3, change_sen: 97 }],
    ['a cash rounding of more than 2 sen', { total_sen: 905, rounding_adjustment_sen: 5, change_sen: 95 }],
    ['cash tendered below the total', { tendered_sen: 500, change_sen: 0 }],
    ['change that is not tendered minus total', { change_sen: 50 }],
    ['cash with no tendered amount', { tendered_sen: null, change_sen: null }],
    ['a card sale with a rounding adjustment', { payment_method: 'card', tendered_sen: null, change_sen: null, total_sen: 905, rounding_adjustment_sen: 5 }],
    ['a line discount above its gross', {}, { promotion_discount_sen: 500, net_sen: -50 }],
    ['a fractional line quantity', {}, { qty: 1.5 }],
  ];
  for (const [what, sale, line0] of badSales) {
    it(`rejects ${what}`, async () => {
      await expect(push(t1, 'sync_push_sale', saleWith('s1', sale, line0))).rejects.toThrow(BAD_TOTALS);
      expect(await count('select * from sales')).toBe(0);
    });
  }

  it('leaves the voucher count alone when the totals are bad', async () => {
    await db.exec(`insert into vouchers (id, code, kind, max_uses) values ('vc1', 'SAVE5', '{"type":"amount","sen":500}', 1)`);
    await expect(push(t1, 'sync_push_sale', saleAction('s1', { voucher_code: 'SAVE5', total_sen: 1 }))).rejects.toThrow(BAD_TOTALS);
    expect((await one<{ used_count: number }>(`select used_count from vouchers`)).used_count).toBe(0);
  });
});

describe('payment reference', () => {
  it('stores the pushed payment_ref, and null when the sale has none', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1', { payment_ref: 'AUTH 4821' }));
    await push(t1, 'sync_push_sale', saleAction('s2'));
    expect((await one<{ payment_ref: string | null }>(`select payment_ref from sales where id = 's1'`)).payment_ref).toBe('AUTH 4821');
    expect((await one<{ payment_ref: string | null }>(`select payment_ref from sales where id = 's2'`)).payment_ref).toBeNull();
  });

  it('rejects a payment_ref longer than 60 characters', async () => {
    await expect(push(t1, 'sync_push_sale', saleAction('s1', { payment_ref: 'x'.repeat(61) }))).rejects.toThrow('rejected: bad payload');
  });
});

describe('refund totals are checked', () => {
  beforeEach(async () => {
    await push(t1, 'sync_push_sale', saleAction('s1'));
  });

  it('rejects a refund for RM100 that refunds a 1-unit RM4.50 line', async () => {
    const r = refundAction('r1', 's1', [['s1-l0', 1]], { total_before_rounding_sen: 10000, total_sen: 10000 });
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
  });

  it('rejects a refund line amount above what is still refundable', async () => {
    const r = refundAction('r1', 's1', [['s1-l0', 1]]);
    (r.refund_lines as Json[])[0]!.net_sen = 451;
    Object.assign(r.refund as Json, { total_before_rounding_sen: 451, total_sen: 450, rounding_adjustment_sen: -1 });
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
  });

  it('rejects a refund cost that is not the unit cost times qty', async () => {
    const r = refundAction('r1', 's1', [['s1-l0', 1]]);
    (r.refund_lines as Json[])[0]!.cost_sen = 1;
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
  });

  it('rejects a refund line that names another sale’s line', async () => {
    await push(t1, 'sync_push_sale', saleAction('s2'));
    const r = refundAction('r1', 's1', [['s2-l0', 1]]);
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
    expect(await count('select * from refunds')).toBe(0);
  });

  it('rejects a cash refund that is not rounded to 5 sen, and a card refund with an adjustment', async () => {
    const cash = refundAction('r1', 's1', [['s1-l0', 1]], { total_sen: 452, rounding_adjustment_sen: 2 });
    await expect(push(t1, 'sync_push_refund', cash)).rejects.toThrow(BAD_TOTALS);
    const card = refundAction('r2', 's1', [['s1-l0', 1]], { method: 'card', total_sen: 455, rounding_adjustment_sen: 5 });
    await expect(push(t1, 'sync_push_refund', card)).rejects.toThrow(BAD_TOTALS);
  });

  it('accepts the closing cash refund that pays what is left of the cash taken', async () => {
    // A cash sale of 3 lines at 13 sen: 39 -> 40. Refunds of 13 -> 15 and 15, then the last is 40 - 30 = 10.
    const a = saleAction('s3', {
      subtotal_sen: 39, total_before_rounding_sen: 39, rounding_adjustment_sen: 1, total_sen: 40,
      tendered_sen: 50, change_sen: 10,
    });
    a.lines = [0, 1, 2].map((i) => line('s3', i, { unit_price_sen: 13, gross_sen: 13, net_sen: 13 }));
    a.movements = [0, 1, 2].map((i) => movement(`s3-m${i}`, { ref_id: 's3' }));
    await push(t1, 'sync_push_sale', a);
    const part = (id: string, l: string, over: Json) => {
      const r = refundAction(id, 's3', [[l, 1]], over);
      (r.refund_lines as Json[])[0]!.net_sen = 13;
      return r;
    };
    await push(t1, 'sync_push_refund', part('r1', 's3-l0', { total_before_rounding_sen: 13, rounding_adjustment_sen: 2, total_sen: 15 }));
    await push(t1, 'sync_push_refund', part('r2', 's3-l1', { total_before_rounding_sen: 13, rounding_adjustment_sen: 2, total_sen: 15 }));
    const last = part('r3', 's3-l2', { total_before_rounding_sen: 13, rounding_adjustment_sen: -3, total_sen: 10 });
    expect(await push(t1, 'sync_push_refund', last)).toEqual({ status: 'ok' });
  });

  it('rejects a closing-style amount on a refund that does not empty the sale', async () => {
    const r = refundAction('r1', 's1', [['s1-l0', 1]], { total_sen: 900, rounding_adjustment_sen: 450 });
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
  });
});

describe('cash movements are checked', () => {
  it('rejects a zero or negative amount and an unknown kind', async () => {
    await expect(push(t1, 'sync_push_cash', cashAction('cm1', { sen: 0 }))).rejects.toThrow(BAD_TOTALS);
    await expect(push(t1, 'sync_push_cash', cashAction('cm2', { sen: -5 }))).rejects.toThrow(BAD_TOTALS);
    await expect(push(t1, 'sync_push_cash', cashAction('cm3', { kind: 'cash_gift' }))).rejects.toThrow(BAD_TOTALS);
    await expect(push(t1, 'sync_push_cash', cashAction('cm4', { sen: 2.5 }))).rejects.toThrow(BAD_TOTALS);
    expect(await push(t1, 'sync_push_cash', cashAction('cm5'))).toEqual({ status: 'ok' });
  });
});

describe('stock movements', () => {
  it('rejects a movement for a variant the server does not have, on every RPC', async () => {
    const s = stockAction([movement('in1', { type: 'baked_in', qty: 5, variant_id: 'ghost', request_id: 'req-in1' })]);
    await expect(push(t1, 'sync_push_stock', s)).rejects.toThrow('rejected: unknown variant');
    const sale = saleAction('s1');
    (sale.movements as Json[])[0]!.variant_id = 'ghost';
    await expect(push(t1, 'sync_push_sale', sale)).rejects.toThrow('rejected: unknown variant');
    expect(await count('select * from stock_movements')).toBe(0);
  });

  it('has a foreign key from stock_movements to variants', async () => {
    await expect(
      db.exec(`insert into stock_movements (id, device_id, variant_id, type, qty, created_at, staff_id)
               values ('x', 'T1', 'ghost', 'baked_in', 1, now(), 'stf1')`),
    ).rejects.toThrow(/foreign key/);
  });

  const badSign: Array<[string, number]> = [
    ['baked_in', -1], ['supplier_in', 0], ['disposal', 3], ['adjustment', 0],
  ];
  for (const [type, qty] of badSign) {
    it(`rejects ${type} with qty ${qty}`, async () => {
      const s = stockAction([movement('m1', { type, qty, request_id: 'req-m1' })]);
      await expect(push(t1, 'sync_push_stock', s)).rejects.toThrow('rejected: bad payload');
    });
  }

  it('rejects a device stock adjustment (owner-only, back office)', async () => {
    const s = stockAction([movement('m1', { type: 'adjustment', qty: 5, request_id: 'req-m1' })]);
    await expect(push(t1, 'sync_push_stock', s)).rejects.toThrow('rejected: bad payload');
    expect(await count('select * from stock_movements')).toBe(0);
  });

  it('rejects a sale movement that adds stock, and a refund return that removes it', async () => {
    const sale = saleAction('s1');
    (sale.movements as Json[])[0]!.qty = 1;
    await expect(push(t1, 'sync_push_sale', sale)).rejects.toThrow('rejected: bad payload');
    await push(t1, 'sync_push_sale', saleAction('s2'));
    const r = refundAction('r1', 's2', [['s2-l0', 1]]);
    (r.movements as Json[])[0]!.qty = -1;
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow('rejected: bad payload');
  });

  it('accepts a disposal of 0 (a refund not restocked) and a negative disposal', async () => {
    await push(t1, 'sync_push_sale', saleAction('s1'));
    const r = refundAction('r1', 's1', [['s1-l0', 1]]);
    Object.assign((r.movements as Json[])[0]!, { type: 'disposal', qty: 0 });
    (r.refund_lines as Json[])[0]!.restock = false;
    expect(await push(t1, 'sync_push_refund', r)).toEqual({ status: 'ok' });
    const d = stockAction([movement('d1', { type: 'disposal', qty: -2, request_id: 'req-d1' })]);
    expect(await push(t1, 'sync_push_stock', d)).toEqual({ status: 'ok' });
  });

  it('rejects a negative or fractional cost and accepts a null one', async () => {
    const neg = stockAction([movement('m1', { type: 'baked_in', qty: 1, unit_cost_sen: -1, request_id: 'r-m1' })]);
    await expect(push(t1, 'sync_push_stock', neg)).rejects.toThrow('rejected: bad payload');
    const frac = stockAction([movement('m2', { type: 'baked_in', qty: 1, unit_cost_sen: 2.5, request_id: 'r-m2' })]);
    await expect(push(t1, 'sync_push_stock', frac)).rejects.toThrow('rejected: bad payload');
    const none = stockAction([movement('m3', { type: 'baked_in', qty: 1, unit_cost_sen: null, request_id: 'r-m3' })]);
    expect(await push(t1, 'sync_push_stock', none)).toEqual({ status: 'ok' });
  });

  it('rejects a mark-down whose clearance variant does not exist', async () => {
    const md = stockAction([
      movement('md-out', { type: 'markdown_out', qty: -1, request_id: 'req-md' }),
      movement('md-in', { type: 'markdown_in', variant_id: 'ghost', qty: 1, request_id: 'req-md:in' }),
    ]);
    await expect(push(t1, 'sync_push_stock', md)).rejects.toThrow(/rejected: (bad markdown|unknown variant)/);
    expect(await count('select * from stock_movements')).toBe(0);
  });
});

describe('shift compare-and-swap', () => {
  const closed = (over: Json = {}) =>
    shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 15000, expected_cash_sen: 15000, version: 2, ...over });

  it('stores the version and applies an update built from the current one', async () => {
    expect(await one(`select version from shifts`)).toEqual({ version: 1 });
    expect(await push(t1, 'sync_push_shift', shiftAction(closed(), 1))).toEqual({ status: 'ok' });
    expect(await one(`select version, counted_cash_sen from shifts`)).toEqual({ version: 2, counted_cash_sen: 15000 });
  });

  it('answers a stale update with conflict, keeps the server row and flags it', async () => {
    await push(t1, 'sync_push_shift', shiftAction(closed(), 1));
    const stale = await push(t1, 'sync_push_shift', shiftAction(closed({ counted_cash_sen: 1, version: 2 }), 1));
    expect(stale).toMatchObject({ status: 'conflict', server: { id: 'sh1', version: 2, counted_cash_sen: 15000 } });
    expect(await one(`select counted_cash_sen from shifts`)).toEqual({ counted_cash_sen: 15000 });
    expect(await count(`select * from owner_flags where kind = 'shift_conflict' and record_id = 'sh1'`)).toBe(1);
  });

  it('accepts a legacy update with no base only while the server shift is open', async () => {
    const legacyClose = { action_id: randomUUID(), shift: closed({ version: undefined }) };
    expect(await push(t1, 'sync_push_shift', legacyClose)).toEqual({ status: 'ok' });
    expect(await one(`select version from shifts`)).toEqual({ version: 2 });
    const legacyEdit = { action_id: randomUUID(), shift: closed({ version: undefined, counted_cash_sen: 1, edited_by: 'own1' }) };
    expect((await push(t1, 'sync_push_shift', legacyEdit)).status).toBe('conflict');
    expect(await one(`select counted_cash_sen from shifts`)).toEqual({ counted_cash_sen: 15000 });
  });

  it('inserts a shift first seen closed, legacy or versioned', async () => {
    expect(await push(t1, 'sync_push_shift', shiftAction(shift('sh8', { closed_at: '2026-11-20T10:00:00Z', closed_by: 'stf1', counted_cash_sen: 0, version: 2 }), 1))).toEqual({ status: 'ok' });
    expect(await push(t1, 'sync_push_shift', { action_id: randomUUID(), shift: shift('sh9', { closed_at: '2026-11-20T10:00:00Z', closed_by: 'stf1', counted_cash_sen: 0 }) })).toEqual({ status: 'ok' });
    expect(await one(`select version from shifts where id = 'sh9'`)).toEqual({ version: 1 });
  });
});

describe('a second open shift from the same device', () => {
  it('auto-closes the old shift, flags it and accepts the new one', async () => {
    const r = await push(t1, 'sync_push_shift', shiftAction(shift('sh2', { opened_at: '2026-11-21T05:00:00.000Z', version: 1 }), 0));
    expect(r).toEqual({ status: 'ok' });
    expect(await db.query(`select id, closed_at is not null as closed, counted_cash_sen, version from shifts order by id`).then((x) => x.rows)).toEqual([
      { id: 'sh1', closed: true, counted_cash_sen: null, version: 2 },
      { id: 'sh2', closed: false, counted_cash_sen: null, version: 1 },
    ]);
    expect(await one(`select closed_at = '2026-11-21T05:00:00Z'::timestamptz as at_new_open from shifts where id = 'sh1'`)).toEqual({ at_new_open: true });
    expect(await one(`select record_id, detail->>'new_shift_id' as n from owner_flags where kind = 'auto_closed_shift'`)).toEqual({
      record_id: 'sh1', n: 'sh2',
    });
  });

  it('still rejects an open shift from another device in a shared drawer', async () => {
    await db.query(`insert into device_drawers (shop_id, device_id, outlet_id, drawer_id) select shop_id, 'T2', outlet_id, drawer_id from shifts where id = 'sh1'`);
    await expect(
      push(t2, 'sync_push_shift', shiftAction(shift('sh3', { device_id: 'T2', version: 1 }), 0)),
    ).rejects.toThrow('rejected: shift already open');
    expect(await count(`select * from shifts where closed_at is null`)).toBe(1);
  });
});

describe('changing the opening float needs an owner', () => {
  it('on an open shift too', async () => {
    const edit = shift('sh1', { opening_float_sen: 5000, version: 2 });
    await expect(push(t1, 'sync_push_shift', shiftAction(edit, 1))).rejects.toThrow('rejected: approver not owner');
    await expect(push(t1, 'sync_push_shift', shiftAction({ ...edit, edited_by: 'stf1' }, 1))).rejects.toThrow('rejected: approver not owner');
    expect(await push(t1, 'sync_push_shift', shiftAction({ ...edit, edited_by: 'own1' }, 1))).toEqual({ status: 'ok' });
    expect(await one(`select opening_float_sen as f from shifts`)).toEqual({ f: 5000 });
  });
});

describe('hardening', () => {
  it('every security definer function, and preorder_moves_forward, pins search_path to pg_catalog, public, pg_temp', async () => {
    const r = await db.query<{ name: string; schema: string; config: string[] | null }>(
      `select p.proname as name, n.nspname as schema, p.proconfig as config from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'app') and (p.prosecdef or p.proname = 'preorder_moves_forward') order by 1`,
    );
    expect(r.rows.length).toBeGreaterThan(10);
    // Billing functions that can be called from outside use the stricter empty search_path with fully qualified names.
    const allowed = (f: { name: string; schema: string }) => (f.schema === 'public' && f.name.startsWith('billing_') ? ['search_path=""'] : ['search_path=pg_catalog, public, pg_temp']);
    // The one function that may run long: checking a whole shop moved in from a tablet (PostgREST applies the limit).
    const extra = (name: string) => (name === 'bo_import_commit' ? ['statement_timeout=10min', 'lock_timeout=3s'] : []);
    // Two bookkeeping functions that must be planned for the shop at hand, or they read the journal once for every line.
    const perShop = (name: string) => (name === 'books_cash_before' || name === 'books_pending_drawer_redo' ? ['plan_cache_mode=force_custom_plan'] : []);
    for (const f of r.rows) expect({ name: f.name, config: f.config }).toEqual({ name: f.name, config: [...allowed(f), ...perShop(f.name), ...extra(f.name)] });
  });

  it('config.toml turns sign-up off', () => {
    const toml = readFileSync(join(import.meta.dirname, '..', '..', 'supabase', 'config.toml'), 'utf8');
    expect(toml).not.toMatch(/enable_signup\s*=\s*true/);
    expect(toml.match(/enable_signup\s*=\s*false/g)).toHaveLength(2);
  });
});

describe('sync_pull skips an unknown table', () => {
  it('returns the other changes and moves the cursor past it', async () => {
    const before = (await one<{ m: number }>(`select max(seq)::int as m from change_log`)).m;
    await db.exec(`insert into change_log (shop_id, table_name, row_id, op) values ('00000000-0000-4000-8000-000000000001', 'mystery', 'x1', 'upsert');
                   update categories set name = 'Bread 2' where id = 'c1';`);
    const page = await as(db, t1, async (tx) =>
      (await tx.query<{ r: { changes: Array<{ table: string }>; cursor: number } }>('select sync_pull($1::bigint) as r', [before])).rows[0]!.r,
    );
    expect(page.changes.map((c) => c.table)).toEqual(['categories']);
    expect(page.cursor).toBe(before + 2);
  });
});

describe('a pre-order id owned by another device', () => {
  it('is rejected as wrong device', async () => {
    await db.exec(`
      insert into preorders (id, device_id, customer_name, phone, pickup_at, notes, status, lines, sale_id, version, created_at, updated_at, staff_id)
        values ('po1', 'T2', 'Raj', '0', now(), '', 'open', '[]', 'psT2', 1, now(), now(), 'stf1')`);
    await push(t1, 'sync_push_sale', saleAction('ps1', { source: 'preorder', preorder_id: 'po2' }));
    await expect(push(t1, 'sync_push_preorder', preorderAction(preorder({ status: 'ready', version: 2 })))).rejects.toThrow(
      'rejected: wrong device',
    );
  });
});

describe('any server-side shift update bumps the version', () => {
  it('so a tablet edit built on the older version conflicts', async () => {
    await db.exec(`update shifts set opening_float_sen = 0 where id = 'sh1'`); // an owner edit on the back office
    expect(await one(`select version from shifts`)).toEqual({ version: 2 });
    const r = await push(t1, 'sync_push_shift', shiftAction(shift('sh1', { closed_at: '2026-11-21T10:00:00Z', closed_by: 'stf1', counted_cash_sen: 1, version: 2 }), 1));
    expect(r.status).toBe('conflict');
  });
});

describe('refund amounts are prorated like the client (cumulative floor per unit)', () => {
  // One line of 3 units: gross 1200, manual discount 200 -> net 1000, SST 6% = 60. Cash 1060.
  // Per-unit cumulative floor: 1 unit = 333 + 20; the other 2 = 667 + 40.
  const sale = () => {
    const a = saleAction('p1', {
      subtotal_sen: 1200, manual_discount_sen: 200, sst_sen: 60, total_before_rounding_sen: 1060,
      total_sen: 1060, tendered_sen: 1100, change_sen: 40,
    });
    a.lines = [line('p1', 0, { qty: 3, unit_price_sen: 400, gross_sen: 1200, manual_discount_sen: 200, net_sen: 1000, sst_rate_bp: 600, sst_sen: 60 })];
    a.movements = [movement('p1-m0', { ref_id: 'p1', qty: -3 })];
    return a;
  };
  const refund = (id: string, qty: number, net: number, sst: number, over: Json = {}, method = 'cash'): Json => {
    const r = refundAction(id, 'p1', [['p1-l0', qty]], { method, ...over });
    Object.assign((r.refund_lines as Json[])[0]!, { net_sen: net, sst_sen: sst, cost_sen: 200 * qty });
    return r;
  };
  const first = () => refund('r1', 1, 333, 20, { total_before_rounding_sen: 353, rounding_adjustment_sen: 2, total_sen: 355 });
  beforeEach(async () => {
    await push(t1, 'sync_push_sale', sale());
  });

  it('accepts a partial refund, then the remaining units (closing the cash sale)', async () => {
    expect(await push(t1, 'sync_push_refund', first())).toEqual({ status: 'ok' });
    const rest = refund('r2', 2, 667, 40, { total_before_rounding_sen: 707, rounding_adjustment_sen: -2, total_sen: 705 });
    expect(await push(t1, 'sync_push_refund', rest)).toEqual({ status: 'ok' });
  });

  it('rejects 1 unit refunded for the value of the whole line', async () => {
    const r = refund('r1', 1, 1000, 60, { total_before_rounding_sen: 1060, total_sen: 1060 });
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
  });

  it('rejects a remaining-units refund that is off by one sen, either way', async () => {
    await push(t1, 'sync_push_refund', first());
    const low = refund('r2', 2, 666, 40, { total_before_rounding_sen: 706, rounding_adjustment_sen: -1, total_sen: 705 });
    await expect(push(t1, 'sync_push_refund', low)).rejects.toThrow(BAD_TOTALS);
  });

  it('rejects a refund method that is neither the sale’s own nor cash', async () => {
    const r = refund('r1', 1, 333, 20, { total_before_rounding_sen: 353, total_sen: 353 }, 'tng');
    await expect(push(t1, 'sync_push_refund', r)).rejects.toThrow(BAD_TOTALS);
    const junk = refund('r2', 1, 333, 20, { total_before_rounding_sen: 353, total_sen: 353 }, 'bitcoin');
    await expect(push(t1, 'sync_push_refund', junk)).rejects.toThrow(BAD_TOTALS);
  });

  it('accepts the sale’s own non-cash method, and cash for a non-cash sale', async () => {
    await push(t1, 'sync_push_sale', saleAction('c1', { payment_method: 'card', tendered_sen: null, change_sen: null }));
    const own = refundAction('rc1', 'c1', [['c1-l0', 1]], { method: 'card' });
    expect(await push(t1, 'sync_push_refund', own)).toEqual({ status: 'ok' });
    const cash = refundAction('rc2', 'c1', [['c1-l1', 1]], { method: 'cash' });
    expect(await push(t1, 'sync_push_refund', cash)).toEqual({ status: 'ok' });
  });
});

describe('markdown invariants', () => {
  const out = (over: Json = {}) => movement('md-out', { type: 'markdown_out', qty: -2, request_id: 'req-md', ...over });
  const inn = (over: Json = {}) => movement('md-in', { type: 'markdown_in', variant_id: 'v1c', qty: 2, request_id: 'req-md:in', ...over });

  it('accepts a client-shaped markdown', async () => {
    expect(await push(t1, 'sync_push_stock', stockAction([out(), inn()]))).toEqual({ status: 'ok' });
  });

  it('rejects an unpaired markdown: lone in, two outs, two ins, or an extra movement', async () => {
    for (const ms of [
      [inn()],
      [out(), out({ id: 'md-out2' })],
      [inn(), inn({ id: 'md-in2' })],
      [out(), inn(), movement('x', { type: 'baked_in', qty: 1 })],
    ]) {
      await expect(push(t1, 'sync_push_stock', stockAction(ms))).rejects.toThrow('rejected: bad markdown');
    }
    expect(await count('select * from stock_movements')).toBe(0);
  });

  it('rejects a markdown into a variant that is not the source’s clearance variant', async () => {
    await db.exec(`insert into variants (id, sku, item_id, category_id, name, price_sen, cost_sen)
                   values ('v2', 'LOAF-2', 'i1', 'c1', 'Half', 250, 100)`);
    await expect(push(t1, 'sync_push_stock', stockAction([out(), inn({ variant_id: 'v2' })]))).rejects.toThrow('rejected: bad markdown');
    await expect(push(t1, 'sync_push_stock', stockAction([out({ variant_id: 'v2' }), inn()]))).rejects.toThrow('rejected: bad markdown');
  });

  it('rejects a clearance variant that belongs to another item', async () => {
    // The catalog trigger now refuses this state, so lift it to keep testing the RPC's own check.
    await db.exec(`alter table variants disable trigger variants_check_clearance;
                   insert into items (id, name, category_id) values ('i2', 'Bun', 'c1');
                   update variants set item_id = 'i2' where id = 'v1c'`);
    await expect(push(t1, 'sync_push_stock', stockAction([out(), inn()]))).rejects.toThrow('rejected: bad markdown');
  });

  it('rejects a markdown whose rows use the wrong direction or quantity', async () => {
    await expect(push(t1, 'sync_push_stock', stockAction([out({ qty: 2 }), inn({ qty: -2 })]))).rejects.toThrow('rejected: bad markdown');
    await expect(push(t1, 'sync_push_stock', stockAction([out(), inn({ qty: 3 })]))).rejects.toThrow('rejected: bad markdown');
  });
});
