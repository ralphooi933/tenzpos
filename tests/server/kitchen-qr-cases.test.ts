import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { sharedServer } from './harness';
import * as fx from './fixtures';
import { line, resetReceipts, saleAction, shift, T0, type Json } from './fixtures';

/* Kitchen, tables and QR orders on the server: cases that once went wrong. */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let outlet: string;
let area: string;
let tables: string[];
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const push = (fn: string, p: Json, dev = 'T1') => fx.push(db, dev === 'T2' ? t2 : t1, fn, p);
const bo = (fn: string, p: Json) => fx.push(db, owner, fn, p);

beforeEach(async () => {
  resetReceipts();
  db = server();
  ({ owner, t1, t2 } = await fx.seedPushServer(db));
  await push('sync_push_shift', { action_id: randomUUID(), shift: shift() });
  outlet = (await one<{ id: string }>(`select id from outlets where is_default limit 1`)).id;
  area = (await bo('bo_save_floor_area', { outlet_id: outlet, name: 'Inside' })).id as string;
  tables = [];
  for (const name of ['1', '2', '3']) tables.push((await bo('bo_save_table', { area_id: area, name })).id as string);
});

const orderLine = (id: string, over: Json = {}, dev = 'T1'): Json => ({
  id, device_id: dev, variant_id: 'v1', item_name: 'Loaf', variant_name: 'Whole', qty: 1, unit_price_sen: 450, addons: [],
  staff_id: 'stf1', added_at: T0, ...over,
});
const voidRow = (id: string, lineId: string, over: Json = {}): Json => ({
  id, device_id: 'T1', line_id: lineId, qty: 1, reason: 'spilt', staff_id: 'stf1', created_at: T0, ...over,
});
const send = (id: string, lines: Json[] = [], voids: Json[] = [], dev = 'T1', table = tables[0]!, openedBy = 'stf1') =>
  push('sync_push_order', {
    action_id: randomUUID(), order: { id, device_id: dev, table_id: table, opened_by: openedBy, created_at: T0 }, lines, voids,
  }, dev);

/** A card sale of one line of `unit` sen paying order line `l1`. */
function paying(id: string, orderId: string, unit: number, lineOver: Json = {}, saleOver: Json = {}): Json {
  const a = saleAction(id, {
    payment_method: 'card', tendered_sen: null, change_sen: null, subtotal_sen: unit, total_before_rounding_sen: unit,
    total_sen: unit, open_order_id: orderId, open_order_items: [{ line_id: 'l1', qty: 1 }], ...saleOver,
  });
  a.lines = [line(id, 0, { qty: 1, unit_price_sen: unit, gross_sen: unit, net_sen: unit, ...lineOver })];
  a.movements = [];
  return a;
}
const flags = async (sale: string) =>
  (await one<{ review_flags: string[] }>(`select review_flags from sales where id = $1`, [sale])).review_flags;

describe('a price the tablet forged on a table order', () => {
  it('reaches the review flags of the sale that pays it', async () => {
    await send('o1', [orderLine('l1', { unit_price_sen: 1 })]);
    await push('sync_push_sale', paying('s1', 'o1', 1));
    expect(await flags('s1')).toContain('price_differs');
  });

  it('is flagged for an add-on price and for an add-on of another item', async () => {
    await db.exec(`insert into items (id, name, category_id) values ('i2', 'Coffee', 'c1');
      insert into item_addons (id, item_id, name, price_sen) values ('mine', 'i1', 'Butter', 100), ('theirs', 'i2', 'Oat', 100)`);
    for (const [n, addonId, priceSen] of [[1, 'mine', 1], [2, 'theirs', 100]] as const) {
      const addons = [{ addonId, name: 'x', priceSen }];
      await send(`o${n}`, [orderLine(`l1`, { id: `a${n}`, unit_price_sen: 450 + priceSen, addons })], [], 'T1', tables[n]);
      await push('sync_push_sale', paying(`s${n}`, `o${n}`, 450 + priceSen, { addons }, { open_order_items: [{ line_id: `a${n}`, qty: 1 }] }));
      expect(await flags(`s${n}`)).toContain('addon_price_differs');
    }
  });

  it('keeps and flags a weighed line whose price no longer matches the rate', async () => {
    await db.query(`update variants set sold_by = 'kg', price_sen = 1200 where id = 'v1'`);
    // 350 g at RM12/kg was 420 when it was ordered; the price is RM20/kg by the time it is paid.
    await send('o1', [orderLine('l1', { unit_price_sen: 420, weight_g: 350 })]);
    await db.query(`update variants set price_sen = 2000 where id = 'v1'`);
    await push('sync_push_sale', paying('s1', 'o1', 420, { weight_g: 350, sold_by: 'kg', rate_sen: 2000 }));
    expect(await flags('s1')).toContain('price_differs');
  });

  it('is flagged when the weighed price was made up but the rate is right', async () => {
    await db.query(`update variants set sold_by = 'kg', price_sen = 1200 where id = 'v1'`);
    await send('o1', [orderLine('l1', { unit_price_sen: 1, weight_g: 350 })]);
    await push('sync_push_sale', paying('s1', 'o1', 1, { weight_g: 350, sold_by: 'kg', rate_sen: 1200 }));
    expect(await flags('s1')).toContain('price_differs');
  });

  it('still refuses a counter sale whose weighed price does not add up', async () => {
    await db.query(`update variants set sold_by = 'kg', price_sen = 1200 where id = 'v1'`);
    const a = paying('s1', 'o1', 1, { weight_g: 350, sold_by: 'kg', rate_sen: 1200 }, { open_order_id: null, open_order_items: null });
    await expect(push('sync_push_sale', a)).rejects.toThrow(/bad totals/);
  });

  it('cannot escape the check by calling the table payment a pre-order sale', async () => {
    await send('o1', [orderLine('l1', { unit_price_sen: 1 })]);
    await push('sync_push_sale', paying('s1', 'o1', 1, {}, { source: 'preorder', preorder_id: 'nope' }));
    expect(await flags('s1')).toContain('price_differs');
  });
});

describe('the staff id on table orders', () => {
  it('must be a staff member of this shop who may sell', async () => {
    for (const staff_id of ['ghost', '', null]) {
      await expect(send('o1', [orderLine('l1', { staff_id })])).rejects.toThrow(/no permission \(sell\)/);
    }
  });

  it('must be a known one to void, both the cashier and the approver', async () => {
    await send('o1', [orderLine('l1', { qty: 3 })]);
    for (const over of [{ staff_id: 'ghost' }, { staff_id: '' }, { staff_id: 'ghost', approved_by: 'own1' }, { approved_by: 'ghost' }]) {
      await expect(send('o1', [], [voidRow('v1', 'l1', over)])).rejects.toThrow(/no permission \(void_line\)/);
    }
    await send('o1', [], [voidRow('v1', 'l1')]);
    // A retry of what is already there stays harmless.
    await send('o1', [orderLine('l1', { qty: 3, staff_id: 'ghost' })], [voidRow('v1', 'l1', { staff_id: 'ghost' })]);
  });
});

describe('patch_function_text', () => {
  it('fails loudly when the fragment is not there', async () => {
    await expect(db.query(`select app.patch_function_text('app.order_items(jsonb)'::regprocedure, 'no such fragment', 'no such replacement')`))
      .rejects.toThrow(/not found/);
  });

  it('left every stage 5 patch in its function', async () => {
    const want: Array<[string, string]> = [
      ['public.sync_push_sale(jsonb)', 'app.open_order_review_flags(v_shop, s)'],
      ['public.sync_pull(bigint,integer)', 'app.qr_pending(v_shop, cur.outlet_id)'],
      ['public.bo_set_outlet_active(uuid,boolean)', 'it has open table orders'],
      ['public.sync_push_shift(jsonb)', 'shift_open_orders'],
      ['public.bo_dashboard(date,date,text,text)', "'serviceChargeSen'"],
      ['public.bo_dashboard(date,date,text,text,uuid)', "'serviceChargeSen'"],
      ['public.check_sale_totals(jsonb,jsonb)', 'service_charge_sen'],
    ];
    for (const [fn, text] of want) {
      const def = (await one<{ d: string }>(`select pg_get_functiondef($1::regprocedure) as d`, [fn])).d;
      expect(def, fn).toContain(text);
    }
  });
});
