import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CartInput, CartLineInput, LineQty } from '../../../src/domain';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, mergeTables, moveTable, orderCart, refreshFloor, voidOrderLine } from '../../../src/counter/services/tableOrders';
import { sharedServer } from '../../server/harness';
import { flags, flagText, problemText, pull, push, rows, world, type Tab, type World } from '../attack/c2-kit';
import { pgliteTransport } from './pgliteTransport';

/* A sale that says it pays part of a table order: checked on the whole order when it does, as any sale when it does not. */
const pg = sharedServer();
const cart = (lines: Array<Partial<CartLineInput> & { variantId: string }>, method: string | null = null): CartInput => ({
  lines: lines.map((l, i) => ({ lineId: `l${i}`, qty: 1, manualDiscount: null, ...l })), cartManualDiscount: null, voucherCode: null, paymentMethod: method,
});
/** Promotions of every kind are running, and muffins are sold 4 to 6 to an order. */
const open = async () => {
  const w = await world(pg(), { promos: true });
  await rows(w, `update items set min_qty = 4, max_qty = 6, updated_at = now() - interval '2 days' where id = 'muffin'`);
  await rows(w, `update app.catalog_history set replaced_at = now() - interval '2 days'`);
  await pull(w);
  await pull(w, w.b);
  await openShift(w.a, w.cashier, 10_000);
  return w;
};
const via = (w: World, t: Tab = w.a) => pgliteTransport(w.server, t === w.a ? w.ua : w.ub);
const round = (w: World, table: string, orderId: string | null, lines: Parameters<typeof cart>[0], t: Tab = w.a) =>
  addRound(t, { tableId: table, orderId, cart: cart(lines), staffId: w.cashier });
const order = async (id: string, t: Tab) => (await t.db.openOrders.get(id))!;
const pay = async (w: World, id: string, picks?: LineQty[], t: Tab = w.a) => {
  const o = await order(id, t);
  const p = picks ?? allPicks(o);
  t.advance(1000);
  return completeSale(t, { requestId: randomUUID(), staffId: w.cashier, cart: { ...orderCart(o, p), paymentMethod: 'card' }, tenderedSen: null, tableOrder: { id, picks: p } });
};
const clean = async (w: World, t: Tab = w.a) => {
  await push(w, t);
  expect({ problems: await problemText(t), flags: await flagText(w), left: await t.db.outbox.count() }).toEqual({ problems: [], flags: [], left: 0 });
};
const some = async (w: World, id: string, variantId: string, qty: number): Promise<LineQty[]> =>
  [{ lineId: (await order(id, w.a)).lines.find((l) => l.variantId === variantId)!.id, qty }];

describe('honest table bills raise no alert', () => {
  it('split by item and by person, with a round added after the first payment', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }, { variantId: 'giftboxM', qty: 1 }, { variantId: 'croissant', qty: 4 }]);
    await pay(w, o.id, await some(w, o.id, 'muffin', 2));
    await pay(w, o.id, await some(w, o.id, 'giftboxM', 1));
    await round(w, 't1', o.id, [{ variantId: 'muffin', qty: 4 }]);
    await pay(w, o.id, await some(w, o.id, 'muffin', 2));
    await pay(w, o.id);
    await clean(w);
  });

  it('equal shares, and a void after a part payment that leaves the order under the minimum', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }, { variantId: 'croissant', qty: 2 }]);
    await pay(w, o.id, [...await some(w, o.id, 'muffin', 1), ...await some(w, o.id, 'croissant', 1)]);
    const line = (await order(o.id, w.a)).lines.find((l) => l.variantId === 'muffin')!;
    await voidOrderLine(w.a, { orderId: o.id, lineId: line.id, qty: 2, reason: 'dropped', staffId: w.manager });
    await pay(w, o.id);
    await clean(w);
  });

  it('tables moved and merged: two orders at the maximum paid on one bill', async () => {
    const w = await open();
    const one = await round(w, 't1', null, [{ variantId: 'muffin', qty: 6 }]);
    const two = await round(w, 't2', null, [{ variantId: 'muffin', qty: 6 }]);
    await push(w);
    await refreshFloor(w.a, via(w));
    await moveTable(w.a, via(w), await order(one.id, w.a), 't3', w.cashier);
    await mergeTables(w.a, via(w), await order(two.id, w.a), await order(one.id, w.a), w.cashier);
    await pay(w, one.id);
    await clean(w);
  });

  it('a price changed after the round was taken', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }, { variantId: 'croissant', qty: 2 }]);
    await push(w);
    await rows(w, `update variants set price_sen = price_sen + 100, updated_at = now() where id in ('muffin', 'croissant')`);
    await pull(w);
    await pay(w, o.id, await some(w, o.id, 'muffin', 2));
    await pay(w, o.id);
    await clean(w);
  });

  it('the most of an item lowered after the round was taken', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 6 }]);
    await push(w);
    await rows(w, `update items set max_qty = 4, updated_at = now() where id = 'muffin'`);
    await pay(w, o.id);
    await clean(w);
  });

  it('two tablets serving one table', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }]);
    await push(w);
    await refreshFloor(w.b, via(w, w.b));
    await round(w, 't1', o.id, [{ variantId: 'croissant', qty: 4 }, { variantId: 'cake8', qty: 1 }], w.b);
    await push(w, w.b);
    await refreshFloor(w.a, via(w));
    await pay(w, o.id);
    await clean(w);
  });
});

type Json = Record<string, any>;
/** What a changed tablet could send instead of its real sale: the queued action is rewritten before it goes. */
const rewrite = async (w: World, change: (sale: Json, lines: Json[]) => void) => {
  const row = (await w.a.db.outbox.toArray()).find((r) => r.kind === 'sale')!;
  const payload = row.payload as unknown as { sale: Json; lines: Json[] };
  change(payload.sale, payload.lines);
  await w.a.db.outbox.put(row);
};
/** The whole bill given away in the name of the buy-X-get-Y promotion. */
const giveAway = (sale: Json, lines: Json[]) => {
  for (const l of lines) Object.assign(l, { promotionId: 'p-mixed', promotionDiscountSen: l.grossSen, netSen: 0, sstSen: 0 });
  Object.assign(sale.summary, { promotionDiscountSen: sale.summary.subtotalSen, sstSen: 0, totalBeforeRoundingSen: 0, roundingAdjustmentSen: 0, totalSen: 0 });
};
const said = async (w: World) => {
  await push(w);
  expect(await problemText(w.a)).toEqual([]);
  return (await flags(w)).flatMap((f) => (f.detail.flags as string[] | undefined) ?? [f.kind]);
};
/** Seven muffins (one over the maximum) rung as a counter sale cannot be; rewritten onto a table claim. */
const counterSale = (w: World, lines: Parameters<typeof cart>[0]) =>
  completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: cart(lines, 'card'), tenderedSen: null });

describe('a claim on a table order does not switch the checks off', () => {
  it('a real order given away in the name of a buy-X-get-Y promotion', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'croissant', qty: 4 }]);
    await pay(w, o.id);
    await rewrite(w, giveAway);
    expect(await said(w)).toContain('promotion_on_table');
  });

  it('an order id that was made up', async () => {
    const w = await open();
    await counterSale(w, [{ variantId: 'croissant', qty: 2 }]);
    await rewrite(w, (sale, lines) => {
      giveAway(sale, lines);
      Object.assign(sale, { openOrderId: randomUUID(), openOrderItems: [{ line_id: randomUUID(), qty: 2 }] });
    });
    expect(await said(w)).toEqual(expect.arrayContaining(['open_order_unknown', 'promotion_over_value']));
  });

  it('the id of another, real order', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'croissant', qty: 1 }]);
    await push(w);
    await counterSale(w, [{ variantId: 'muffin', qty: 4 }, { variantId: 'croissant', qty: 2 }]);
    const theirs = (await order(o.id, w.a)).lines[0]!.id;
    await rewrite(w, (sale, lines) => {
      giveAway(sale, lines);
      Object.assign(sale, { openOrderId: o.id, openOrderItems: [{ line_id: theirs, qty: 1 }] });
    });
    expect(await said(w)).toEqual(expect.arrayContaining(['table_lines_differ', 'promotion_over_value']));
  });

  it('rounds that together pass the maximum, on one tablet', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }]);
    await w.a.db.items.update('muffin', { maxQty: null } as never);
    w.a.advance(1000);
    await round(w, 't1', o.id, [{ variantId: 'muffin', qty: 4 }]);
    await pay(w, o.id);
    expect(await said(w)).toContain('qty_outside_limits');
  });

  it('a made-up price or quantity on an item edited since', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }, { variantId: 'croissant', qty: 1 }]);
    const row = (await w.a.db.outbox.toArray()).find((r) => r.kind === 'order')!;
    for (const l of (row.payload as unknown as { lines: Json[] }).lines) Object.assign(l, l.variantId === 'muffin' ? { qty: 1 } : { unitPriceSen: 1 });
    await w.a.db.outbox.put(row);
    await w.a.db.openOrders.update(o.id, {
      lines: (await order(o.id, w.a)).lines.map((l) => (l.variantId === 'muffin' ? { ...l, qty: 1 } : { ...l, unitPriceSen: 1 })),
    });
    // Neither edit makes the price or the quantity one that was ever allowed.
    await rows(w, `update items set name = name || '!', updated_at = now()`);
    await rows(w, `update variants set price_sen = price_sen + 100, updated_at = now()`);
    await pay(w, o.id);
    expect(await said(w)).toEqual(expect.arrayContaining(['price_differs', 'qty_outside_limits']));
  });

  it('a table order put on the server under the minimum', async () => {
    const w = await open();
    const o = await round(w, 't1', null, [{ variantId: 'muffin', qty: 4 }]);
    const row = (await w.a.db.outbox.toArray()).find((r) => r.kind === 'order')!;
    (row.payload as unknown as { lines: Json[] }).lines[0]!.qty = 1;
    await w.a.db.outbox.put(row);
    await w.a.db.openOrders.update(o.id, { lines: (await order(o.id, w.a)).lines.map((l) => ({ ...l, qty: 1 })) });
    await pay(w, o.id);
    expect(await said(w)).toContain('qty_outside_limits');
  });
});

describe('a promotion on an item edited after the sale', () => {
  const mixedOnly = (w: World, scope: string) => rows(w, `update promotions set scope = '${scope}' where id = 'p-mixed'`);

  it('is not excused for an item it never covered', async () => {
    const w = await open();
    await counterSale(w, [{ variantId: 'milk', qty: 4 }]);
    // One of four free, as p-mixed gives on croissants and muffins.
    await rewrite(w, (sale, lines) => {
      const l = lines[0]!;
      const off = l.grossSen / 4;
      Object.assign(l, { promotionId: 'p-mixed', promotionDiscountSen: off, netSen: l.grossSen - off });
      const total = sale.summary.subtotalSen - off;
      Object.assign(sale.summary, { promotionDiscountSen: off, totalBeforeRoundingSen: total, roundingAdjustmentSen: 0, totalSen: total });
    });
    await rows(w, `update items set name = name || '!', updated_at = now()`);
    expect(await said(w)).toContain('promotion_over_value');
  });

  it('counts the category the item had when it was sold', async () => {
    const w = await open();
    await rows(w, `update items set category_id = 'pastry' where id = 'croissant'`);
    await mixedOnly(w, '{"kind": "items", "variantIds": [], "categoryIds": ["pastry"]}');
    await pull(w);
    const { sale } = await counterSale(w, [{ variantId: 'croissant', qty: 4 }]);
    expect(sale.summary.promotionDiscountSen).toBeGreaterThan(0);
    await rows(w, `update items set category_id = 'cake', updated_at = now() where id = 'croissant'`);
    await clean(w);
  });
});
