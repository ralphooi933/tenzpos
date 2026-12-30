import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import {
  addLines, linesTotalSen, mergeOrders, moveOrder, newOrder, openLines, payLines, voidLine, type OpenOrder, type OrderLine,
} from '../../src/domain';
import { addShop, addUser, as, sharedServer } from './harness';
import * as fx from './fixtures';
import { line, resetReceipts, saleAction, shift, shiftAction, T0, type Json } from './fixtures';

/* Stage 5b: tables and open orders. */
let db: PGlite;
let owner: string;
let t1: string;
let t2: string;
let outlet: string;
let area: string;
let tables: string[];
const server = sharedServer({ supabaseDefaults: true });
const one = <T>(sql: string, params: unknown[] = []) => fx.one<T>(db, sql, params);
const user = (dev: string) => (dev === 'T2' ? t2 : t1);
const push = (fn: string, p: Json, dev = 'T1') => fx.push(db, user(dev), fn, p);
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

const orderLine = (id: string, qty = 1, over: Json = {}, dev = 'T1'): Json => ({
  id, device_id: dev, variant_id: 'v1', item_name: 'Loaf', variant_name: 'Whole', qty, unit_price_sen: 450, addons: [],
  staff_id: 'stf1', added_at: T0, ...over,
});
const voidRow = (id: string, lineId: string, qty = 1, over: Json = {}, dev = 'T1'): Json => ({
  id, device_id: dev, line_id: lineId, qty, reason: 'spilt', staff_id: 'stf1', created_at: T0, ...over,
});
const orderAction = (id: string, lines: Json[] = [], voids: Json[] = [], dev = 'T1', table = tables[0]!): Json => ({
  action_id: randomUUID(), order: { id, device_id: dev, table_id: table, opened_by: 'stf1', created_at: T0 }, lines, voids,
});
const send = (id: string, lines: Json[] = [], voids: Json[] = [], dev = 'T1', table?: string) =>
  push('sync_push_order', orderAction(id, lines, voids, dev, table), dev);

/** A card sale of `items` (order line id, quantity) at RM4.50 a unit, paying the order. */
function payment(id: string, orderId: string, items: Array<[string, number]>, dev = 'T1'): Json {
  const units = items.reduce((a, [, q]) => a + q, 0);
  const total = 450 * units;
  const a = saleAction(id, {
    device_id: dev, shift_id: dev === 'T1' ? 'sh1' : null, payment_method: 'card', tendered_sen: null,
    change_sen: null, subtotal_sen: total, total_before_rounding_sen: total, total_sen: total,
    open_order_id: orderId, open_order_items: items.map(([line_id, qty]) => ({ line_id, qty })),
  });
  const sale = a.sale as Json;
  sale.receipt_no = (sale.receipt_no as string).replace('T1-', `${dev}-`);
  a.lines = [line(id, 0, { device_id: dev, qty: units, gross_sen: total, net_sen: total })];
  a.movements = [];
  return a;
}
const pay = (id: string, orderId: string, items: Array<[string, number]>, dev = 'T1') =>
  push('sync_push_sale', payment(id, orderId, items, dev), dev);

interface Floor {
  tables: Json[];
  areas: Json[];
  orders: Array<{ id: string; table_id: string; version: number; device_id: string; lines: Json[]; voids: Json[]; paid: Record<string, number> }>;
}
const floor = (dev = 'T1') =>
  as(db, user(dev), async (tx) => (await tx.query<{ r: Floor }>('select sync_floor() as r')).rows[0]!.r);
const status = async (id: string) => (await one<{ status: string }>(`select status from open_orders where id = $1`, [id])).status;
const flags = async (sale: string) =>
  (await one<{ review_flags: string[] }>(`select review_flags from sales where id = $1`, [sale])).review_flags;

describe('open orders on the server', () => {
  it('adds each line once, and two tablets adding to one order merge', async () => {
    const a = orderAction('o1', [orderLine('l1', 2)]);
    await push('sync_push_order', a);
    expect((await push('sync_push_order', a)).status).toBe('duplicate');
    await send('o1', [orderLine('l1', 2), orderLine('l2')]);
    await send('o1', [orderLine('l3', 1, {}, 'T2')], [], 'T2');
    const f = await floor('T2');
    expect(f.orders).toHaveLength(1);
    expect(f.orders[0]!.lines.map((l) => l.id)).toEqual(['l1', 'l2', 'l3']);
    expect(f.orders[0]!.device_id).toBe('T1');
  });

  it('voids with a reason, permission and an audit row, never more than is left', async () => {
    await send('o1', [orderLine('l1', 2)]);
    await expect(send('o1', [], [voidRow('v0', 'l1', 3)])).rejects.toThrow(/nothing left/);
    await expect(send('o1', [], [voidRow('v0', 'l1', 1, { reason: ' ' })])).rejects.toThrow(/bad payload/);
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) select 'r-sell', id, 'Sell only', '{sell}' from shops limit 1;
      insert into staff (id, name, role, pin, role_id) values ('nobody', 'Sell only', 'staff', '{}', 'r-sell')`);
    await expect(send('o1', [], [voidRow('v0', 'l1', 1, { staff_id: 'nobody' })])).rejects.toThrow(/void_line/);
    await send('o1', [], [voidRow('v1', 'l1', 1)]);
    await send('o1', [], [voidRow('v1', 'l1', 1)]);
    expect(await fx.count(db, `select 1 from open_order_voids`)).toBe(1);
    expect(await fx.count(db, `select 1 from audit_log where action = 'order.void'`)).toBe(1);
    await send('o1', [], [voidRow('v2', 'l1', 1)]);
    expect(await status('o1')).toBe('closed');
  });

  it('closes an order when it is paid, and keeps and flags a second payment', async () => {
    await send('o1', [orderLine('l1', 2)]);
    await pay('s1', 'o1', [['l1', 1]]);
    expect(await status('o1')).toBe('open');
    expect((await floor()).orders[0]!.paid).toEqual({ l1: 1 });
    await pay('s2', 'o1', [['l1', 1]]);
    expect(await status('o1')).toBe('closed');
    expect(await flags('s1')).toEqual([]);
    expect(await flags('s2')).toEqual([]);
    expect((await pay('s3', 'o1', [['l1', 2]], 'T2')).status).toBe('ok');
    // (T2 has no shift of its own here, which is said too.)
    expect(await flags('s3')).toEqual(['paid_twice', 'no_shift']);
    await pay('s4', 'nowhere', [['l1', 1]]);
    expect(await flags('s4')).toEqual(['open_order_unknown']);
    expect(await fx.count(db, `select 1 from sales`)).toBe(4);
  });

  it('refuses a stale move or merge, and counts a payment against the merged order', async () => {
    await send('o1', [orderLine('l1')]);
    await send('o2', [orderLine('l2')], [], 'T1', tables[1]);
    const v = async (id: string) => (await one<{ version: number }>(`select version from open_orders where id = $1`, [id])).version;
    await expect(push('order_move', { order_id: 'o1', table_id: tables[2], base_version: 1, staff_id: 'stf1' })).rejects.toThrow(/order changed/);
    await push('order_move', { order_id: 'o1', table_id: tables[2], base_version: await v('o1'), staff_id: 'stf1' });
    await expect(push('order_merge', { source_id: 'o1', target_id: 'o2', source_version: 0, target_version: await v('o2'), staff_id: 'stf1' }))
      .rejects.toThrow(/order changed/);
    await push('order_merge', { source_id: 'o1', target_id: 'o2', source_version: await v('o1'), target_version: await v('o2'), staff_id: 'stf1' });
    expect(await status('o1')).toBe('merged');
    // A tablet that was offline still names the old order: its line and its payment go to the merged one.
    await send('o1', [orderLine('l3')]);
    expect((await floor()).orders.map((o) => [o.id, o.lines.length])).toEqual([['o2', 3]]);
    await pay('s1', 'o1', [['l1', 1], ['l2', 1], ['l3', 1]]);
    expect(await flags('s1')).toEqual([]);
    expect(await status('o2')).toBe('closed');
  });

  it('moves and merges only for a staff member who may sell', async () => {
    await send('o1', [orderLine('l1')]);
    await send('o2', [orderLine('l2')], [], 'T1', tables[1]);
    await db.exec(`insert into shop_roles (id, shop_id, name, permissions) select 'r-none', id, 'Stock only', '{stock_in}' from shops limit 1;
      insert into staff (id, name, role, pin, role_id) values ('idle', 'Stock only', 'staff', '{}', 'r-none')`);
    for (const staff_id of [undefined, '', 'ghost', 'idle']) {
      await expect(push('order_move', { order_id: 'o1', table_id: tables[2], base_version: 2, staff_id })).rejects.toThrow(/no permission/);
      await expect(push('order_merge', { source_id: 'o1', target_id: 'o2', source_version: 2, target_version: 2, staff_id }))
        .rejects.toThrow(/no permission/);
    }
    expect(await status('o1')).toBe('open');
  });

  it('keeps both orders two offline tablets opened on one table, each payable and mergeable', async () => {
    await send('o1', [orderLine('l1')]);
    await send('o2', [orderLine('l2', 1, {}, 'T2')], [], 'T2');
    const f = await floor();
    expect(f.orders.map((o) => [o.id, o.table_id, o.lines.length])).toEqual([['o1', tables[0], 1], ['o2', tables[0], 1]]);
    await push('order_merge', { source_id: 'o2', target_id: 'o1', source_version: 2, target_version: 2, staff_id: 'stf1' });
    expect((await floor()).orders.map((o) => [o.id, o.lines.length])).toEqual([['o1', 2]]);
  });

  it("refuses another shop's table, order and item ids", async () => {
    const other = await addShop(db);
    const otherDevice = await addUser(db, 'device', 'X1', other);
    const otherOutlet = (await one<{ id: string }>(`select id from outlets where shop_id = $1`, [other])).id;
    await db.query(`insert into floor_areas (shop_id, id, outlet_id, name) values ($1, 'xa', $2, 'X')`, [other, otherOutlet]);
    await db.query(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) values ($1, 'xt', $2, 'xa', 'X')`, [other, otherOutlet]);
    await expect(send('o1', [orderLine('l1')], [], 'T1', 'xt')).rejects.toThrow(/unknown table/);
    await send('o1', [orderLine('l1')]);
    await expect(push('order_move', { order_id: 'o1', table_id: 'xt', base_version: 2, staff_id: 'stf1' })).rejects.toThrow(/unknown table/);
    await db.query(`insert into staff (id, shop_id, name, role, pin) values ('xown', $1, 'X owner', 'owner', '{}')`, [other]);
    await expect(fx.push(db, otherDevice, 'order_move', { order_id: 'o1', table_id: 'xt', base_version: 2, staff_id: 'xown' })).rejects.toThrow(/unknown order/);
    const seen = await as(db, otherDevice, async (tx) => (await tx.query<{ r: Floor }>('select sync_floor() as r')).rows[0]!.r);
    expect(seen.orders).toEqual([]);
    await db.query(`insert into categories (shop_id, id, name) values ($1, 'xc', 'X')`, [other]);
    await db.query(`insert into items (shop_id, id, name, category_id) values ($1, 'xi', 'X', 'xc')`, [other]);
    await db.query(`insert into variants (shop_id, id, sku, item_id, category_id, name, price_sen, cost_sen)
      values ($1, 'xv', 'X', 'xi', 'xc', 'X', 1, 1)`, [other]);
    await expect(send('o1', [orderLine('l2', 1, { variant_id: 'xv' })])).rejects.toThrow(/unknown item/);
    await expect(bo('bo_save_table', { area_id: 'xa', name: '9' })).rejects.toThrow(/unknown area/);
    await expect(bo('bo_save_table', { id: 'xt', area_id: area, name: '9' })).rejects.toThrow(/unknown table/);
    await expect(bo('bo_save_floor_area', { id: 'xa', name: 'Mine' })).rejects.toThrow(/unknown area/);
    await expect(bo('bo_save_floor_area', { outlet_id: otherOutlet, name: 'Mine' })).rejects.toThrow(/rejected/);
  });

  it('keeps a table or outlet with an open order switched on', async () => {
    const second = (await bo('bo_save_outlet', { name: 'Two', code: 'TWO' })).id as string;
    const a2 = (await bo('bo_save_floor_area', { outlet_id: second, name: 'Yard' })).id as string;
    const tb = (await bo('bo_save_table', { area_id: a2, name: '1' })).id as string;
    await db.query(`insert into open_orders (shop_id, id, outlet_id, table_id, device_id, opened_by, created_at)
      select shop_id, 'ox', outlet_id, id, 'T9', 'stf1', now() from dining_tables where id = $1`, [tb]);
    const off = () => as(db, owner, async (tx) => tx.query(`select bo_set_outlet_active($1::uuid, false)`, [second]));
    await expect(off()).rejects.toThrow(/open table orders/);
    await expect(bo('bo_save_table', { id: tb, area_id: a2, name: '1', active: false })).rejects.toThrow(/open order/);
    await expect(bo('bo_save_floor_area', { id: a2, name: 'Yard', active: false })).rejects.toThrow(/open order/);
    await db.query(`update open_orders set status = 'closed' where id = 'ox'`);
    await off();
  });

  const closeOverOpenTable = async (over: Json, approver?: string) => {
    await send('o1', [orderLine('l1')]);
    await db.exec(`insert into staff (id, name, role, pin) values ('cas', 'Cashier', 'staff', '{}');
      update staff set role_id = (select id from shop_roles r where r.shop_id = staff.shop_id and r.preset = 'cashier') where id = 'cas'`);
    let action: Json = {
      ...shiftAction(shift('sh1', { closed_at: '2026-11-21T10:00:00.000Z', closed_by: 'stf1', counted_cash_sen: 10000, version: 2 }), 1), ...over,
    };
    if (approver) {
      await fx.enrollKeys(db, approver);
      action = { ...action, orders_override_proof: fx.approve(action, 'shift', approver).approval_proof };
    }
    const res = await push('sync_push_shift', action);
    expect(res.status).toBe('ok');
    expect(await fx.count(db, `select 1 from shifts where id = 'sh1' and closed_at is not null and counted_cash_sen = 10000`)).toBe(1);
    expect(await fx.count(db, `select 1 from audit_log where action = 'shift.close_with_open_orders'`)).toBe(1);
    return fx.count(db, `select 1 from owner_flags where kind = 'shift_open_orders' and record_id = 'sh1'`);
  };

  // The tablet has already closed the shift and counted the cash, perhaps offline: refusing would leave it open here for good.
  // A manager's id is no proof that the manager was there: it takes their PIN, as a refund does.
  it.each([['nobody', {}], ['a cashier', { orders_override_by: 'cas' }], ["a manager's bare id", { orders_override_by: 'stf1' }]])(
    'accepts a shift closed over open tables allowed by %s, and flags it', async (_who, over) => {
      expect(await closeOverOpenTable(over)).toBe(1);
    });

  it('does not flag a shift closed over open tables with a manager and their PIN', async () => {
    expect(await closeOverOpenTable({ orders_override_by: 'stf1' }, 'stf1')).toBe(0);
  });

  it('gives neither tablets nor anon the tables directly', async () => {
    await send('o1', [orderLine('l1')]);
    const read = (who: string | null) => as(db, who, async (tx) => (await tx.query('select 1 from open_orders')).rows.length);
    expect(await read(owner)).toBe(1);
    expect(await read(t1)).toBe(0);
    await expect(read(null)).rejects.toThrow(/permission denied/);
  });

  it('agrees with the model over random adds, voids, moves, merges and payments on two tablets', async () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const model = new Map<string, OpenOrder>();
    let n = 0;
    let paidSen = 0;
    let paidLinesSen = 0;
    for (let step = 0; step < 120; step++) {
      const dev = rnd(2) ? 'T2' : 'T1';
      const open = [...model.values()].filter((o) => o.status === 'open');
      const o = open.length ? open[rnd(open.length)]! : undefined;
      const op = o ? rnd(6) : 0;
      if (op <= 1) {
        const id = !o || (op === 0 && open.length < 3) ? `o${++n}` : o.id;
        const table = model.get(id)?.tableId ?? tables[rnd(3)]!;
        const l: OrderLine = { id: `l${++n}`, variantId: 'v1', name: 'Loaf', qty: 1 + rnd(3), unitPriceSen: 450, addons: [], addedAt: T0 };
        await send(id, [orderLine(l.id, l.qty, {}, dev)], [], dev, table);
        model.set(id, addLines(model.get(id) ?? newOrder(id, table), [l]));
        continue;
      }
      const current = o!;
      const lines = openLines(current);
      const l = lines[rnd(lines.length)]!;
      const version = async (id: string) => (await one<{ version: number }>(`select version from open_orders where id = $1`, [id])).version;
      if (op === 2) {
        const qty = 1 + rnd(l.qty);
        await send(current.id, [], [voidRow(`v${++n}`, l.id, qty, {}, dev)], dev);
        model.set(current.id, voidLine(current, { id: `v${n}`, lineId: l.id, qty, reason: 'x', staffId: 'stf1', at: T0 }));
      } else if (op === 3) {
        const table = tables[rnd(3)]!;
        await push('order_move', { order_id: current.id, table_id: table, base_version: await version(current.id), staff_id: 'stf1' }, dev);
        model.set(current.id, moveOrder(current, table, current.version));
      } else if (op === 4 && open.length > 1) {
        const target = open.find((x) => x.id !== current.id)!;
        await push('order_merge', { staff_id: 'stf1',
          source_id: current.id, target_id: target.id, source_version: await version(current.id), target_version: await version(target.id),
        }, dev);
        const m = mergeOrders(current, target, current.version, target.version);
        model.set(current.id, m.source);
        model.set(target.id, m.target);
      } else {
        const items: Array<[string, number]> = rnd(2) ? [[l.id, 1 + rnd(l.qty)]] : lines.map((x) => [x.id, x.qty]);
        const sale = `s${++n}`;
        await pay(sale, current.id, items, dev);
        expect(await flags(sale)).toEqual(dev === 'T1' ? [] : ['no_shift']);
        paidSen += (await one<{ t: number }>(`select total_sen as t from sales where id = $1`, [sale])).t;
        const after = payLines(current, items.map(([lineId, qty]) => ({ lineId, qty })));
        paidLinesSen += linesTotalSen(openLines(current)) - linesTotalSen(openLines(after));
        model.set(current.id, after);
      }
    }
    const f = await floor();
    const want = [...model.values()].filter((o) => o.status === 'open');
    expect(f.orders.map((o) => o.id).sort()).toEqual(want.map((o) => o.id).sort());
    for (const w of want) {
      const got = f.orders.find((o) => o.id === w.id)!;
      expect(got.table_id).toBe(w.tableId);
      const left = got.lines.map((l) => [
        l.id as string,
        (l.qty as number) - got.voids.filter((v) => v.line_id === l.id).reduce((a, v) => a + (v.qty as number), 0) - (got.paid[l.id as string] ?? 0),
      ]).filter(([, q]) => (q as number) > 0).sort();
      expect(left).toEqual(openLines(w).map((l) => [l.id, l.qty]).sort());
    }
    expect(paidSen).toBe(paidLinesSen);
    expect(paidSen).toBeGreaterThan(0);
  }, 60_000);
});
