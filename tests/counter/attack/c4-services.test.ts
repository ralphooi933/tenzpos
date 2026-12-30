import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CartInput, CartLineInput } from '../../../src/domain';
import { endEvent, eventStock, setBrought, startEvent } from '../../../src/counter/services/events';
import { collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { billInput } from '../../../src/counter/services/receipt';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { addRound, allPicks, orderCart } from '../../../src/counter/services/tableOrders';
import { sharedServer } from '../../server/harness';
import { flagText, PIN, problemText, pull, push, rng, rows, world, type World } from './c2-kit';

/* Attack: recipes, the Event edition, printed bills, queue numbers and archived items. */
const pg = sharedServer();
const cart = (lines: Array<Partial<CartLineInput> & { variantId: string }>, method: string | null = 'card', extra: Partial<CartInput> = {}): CartInput => ({
  lines: lines.map((l, i) => ({ lineId: `l${i}`, qty: 1, manualDiscount: null, ...l })), cartManualDiscount: null, voucherCode: null, paymentMethod: method, ...extra,
});
const sell = (w: World, c: CartInput, more = {}) =>
  completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: c, tenderedSen: c.paymentMethod === 'cash' ? 1_000_000 : null, ...more });
const open = async (o = {}) => { const w = await world(pg(), o); await openShift(w.a, w.cashier, 10_000); return w; };
const clean = async (w: World) => { await push(w); expect({ p: await problemText(w.a), f: await flagText(w), n: await w.a.db.outbox.count() }).toEqual({ p: [], f: [], n: 0 }); };
const I = '00000000-0000-4000-8000-000000000001';
const R = '00000000-0000-4000-8000-0000000000a1';
const recipe = async (w: World, yieldQty: number, qty: number) => {
  await w.server.exec(`insert into ingredients (id, name, base_unit) values ('${I}', 'Flour', 'g');
    insert into recipes (id, variant_id, yield_qty, use_mode) values ('${R}', 'muffin', ${yieldQty}, 'when_sold');
    insert into recipe_lines (recipe_id, ingredient_id, qty) values ('${R}', '${I}', ${qty});
    update variants set made_to_order = true where id = 'muffin'`);
  await pull(w);
};
const used = async (w: World) => (await rows<{ n: number }>(w, `select coalesce(-sum(qty), 0)::int n from ingredient_movements`))[0]!.n;

describe('recipes', () => {
  it('split bills, a pre-order, voids and refunds take whole-batch amounts and give back only what a void undoes', async () => {
    const w = await open();
    await recipe(w, 3, 100);
    await addRound(w.a, { tableId: 't1', orderId: null, cart: cart([{ variantId: 'muffin', qty: 5 }], null), staffId: w.cashier });
    const id = (await w.a.db.openOrders.toArray())[0]!.id;
    const parts: string[] = [];
    for (const n of [1, 1, 3]) {
      const o = (await w.a.db.openOrders.get(id))!;
      const picks = allPicks(o).map((p) => ({ ...p, qty: n }));
      parts.push((await sell(w, { ...orderCart(o, picks), paymentMethod: 'card' }, { tableOrder: { id, picks } })).sale.id);
    }
    await push(w);
    expect(await used(w)).toBe(166); // 5 of 3 at 100 g
    await voidSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: parts[2]! });
    await push(w);
    expect(await used(w)).toBe(66); // 2 left
    const o = (await w.a.db.openOrders.get(id))!;
    const picks = allPicks(o);
    expect(picks.map((p) => p.qty)).toEqual([3]);
    const again = await sell(w, { ...orderCart(o, picks), paymentMethod: 'card' }, { tableOrder: { id, picks } });
    await push(w);
    expect(await used(w)).toBe(166);
    // A refund of eaten food returns nothing; a void of what is left after it returns only the rest.
    const line = (await w.a.db.saleLines.where('saleId').equals(again.sale.id).toArray())[0]!;
    await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: again.sale.id, reason: 'x', method: 'card', lines: [{ saleLineId: line.id, qty: 1, restock: false }] });
    await push(w);
    expect(await used(w)).toBe(166);
    await voidSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: again.sale.id });
    await clean(w);
    expect(await used(w)).toBe(100);
  });

  it('a pre-order takes its ingredients when it is collected, once', async () => {
    const w = await open();
    await recipe(w, 1, 50);
    const q = 15 * 60_000;
    await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart([{ variantId: 'muffin', qty: 4 }], null), payment: 'later' });
    await push(w);
    expect(await used(w)).toBe(0);
    const p = (await w.a.db.preorders.toArray())[0]!;
    await collectAndPay(w.a, { requestId: randomUUID(), staffId: w.cashier, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null });
    await push(w, w.a, 1);
    await clean(w);
    expect(await used(w)).toBe(200);
  });
});

describe('an event', () => {
  it.each([1, 2, 3])('a random event day (%i), sent late with lost answers: no flag, and the counts agree', async (seed) => {
    const w = await world(pg(), { sst: seed === 2, promos: true });
    await rows(w, `update settings set edition = 'event', order_types = '{takeaway}'`);
    await pull(w);
    const r = rng(seed);
    const today = new Date(w.a.now().getTime() + 8 * 3_600_000).toISOString().slice(0, 10);
    await startEvent(w.a, { name: 'Bazaar', startsOn: today, endsOn: today, floatSen: 5000, staffId: w.manager });
    w.a.advance(1000);
    await setBrought(w.a, { counts: [{ variantId: 'croissant', brought: 40 }, { variantId: 'muffin', brought: 30 }, { variantId: 'nuts', brought: 5 }], staffId: w.manager });
    w.a.advance(1000);
    await openShift(w.a, w.cashier, 5000);
    let n = 0;
    for (let i = 0; i < 25; i++) {
      w.a.advance(60_000);
      const v = ['croissant', 'muffin', 'nuts', 'milk'][r(4)]!;
      const { sale, lines } = await sell(w, cart([{ variantId: v, ...(v === 'nuts' ? { weightG: 1 + r(400) } : { qty: 1 + r(4) }) }], ['cash', 'duitnow'][r(2)]!, r(5) === 0 ? { cartManualDiscount: { kind: 'percent', bp: 1000, reason: 'x' } } : {}), { staffId: w.supervisor });
      n++;
      w.a.advance(60_000);
      if (r(4) === 0) await refundSale(w.a, { requestId: randomUUID(), staffId: w.supervisor, ownerPin: PIN.supervisor, saleId: sale.id, reason: 'x', method: sale.paymentMethod, lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: r(2) === 0 }] });
      if (i === 12) await setBrought(w.a, { counts: [{ variantId: 'croissant', brought: 55 }], staffId: w.manager });
    }
    const left = await eventStock(w.a);
    await closeShift(w.a, w.manager, 5000);
    await endEvent(w.a, { staffId: w.manager });
    for (let i = 0; i < 8; i++) await push(w, w.a, i < 4 ? 1 : 0);
    await clean(w);
    expect(await rows(w, `select count(*)::int n from sales`)).toEqual([{ n }]);
    const srv = new Map((await rows<{ v: string; q: number }>(w, `select variant_id v, sum(qty)::int q from stock_movements group by 1`)).map((x) => [x.v, x.q]));
    const stock = await currentStock(w.a);
    for (const v of ['croissant', 'muffin', 'nuts']) expect([v, srv.get(v), stock[v]?.onHand]).toEqual([v, left[v]!.left, left[v]!.left]);
    await pull(w);
    expect((await currentStock(w.a)).croissant?.onHand).toBe(srv.get('croissant'));
  }, 60_000);
});

describe('the printed bill, queue numbers and archived items', () => {
  it('the printed bill says what Pay all then takes, after prices, tax and items changed', async () => {
    const w = await open({ sst: true, service: 1000, sstOnService: true, promos: true });
    const r = rng(9);
    const bad: string[] = [];
    for (let i = 0; i < 15; i++) {
      const line = (): Partial<CartLineInput> & { variantId: string } => [
        { variantId: 'croissant', qty: 1 + r(5), addons: [{ addonId: 'ad1', name: 'Cheese', priceSen: 57 }] }, { variantId: 'muffin', qty: 1 + r(6) }, { variantId: 'nuts', weightG: 1 + r(900) },
        { variantId: 'misc', openPriceSen: 10 + r(900) }, { variantId: 'milk', qty: 1 + r(4) }][r(5)]!;
      await addRound(w.a, { tableId: 't1', orderId: null, cart: cart(Array.from({ length: 1 + r(4) }, line), null), staffId: w.cashier });
      const o = (await w.a.db.openOrders.where('status').equals('open').toArray())[0]!;
      const before = (await w.a.db.variants.toArray()).map((v) => ({ ...v }));
      const addons = await w.a.db.itemAddons.toArray();
      if (i % 3 === 1) await w.a.db.variants.toCollection().modify((v) => { v.priceSen += 111; });
      if (i % 3 === 2) { await w.a.db.variants.toCollection().modify((v) => { v.active = false; }); await w.a.db.itemAddons.clear(); }
      const bill = await billInput(w.a, o, 't1');
      const picks = allPicks(o);
      const { sale } = await sell(w, { ...orderCart(o, picks), paymentMethod: 'card' }, { tableOrder: { id: o.id, picks } });
      if (bill.totalSen !== sale.summary.totalSen) bad.push(`${i}: bill ${bill.totalSen}, paid ${sale.summary.totalSen}`);
      const sum = bill.lines.reduce((n, l) => n + l.grossSen, 0) - bill.discountSen + bill.serviceChargeSen + bill.sstSen;
      if (sum !== bill.totalSen || bill.discountSen < 0) bad.push(`${i}: bill does not add up (${sum}, ${bill.discountSen})`);
      await w.a.db.variants.bulkPut(before);
      await w.a.db.itemAddons.bulkPut(addons);
    }
    expect(bad).toEqual([]);
  });

  it('queue numbers never repeat on a business day: a retry, a void, midnight and a clock put back', async () => {
    const w = await open();
    const no = async (requestId = randomUUID()) => (await sell(w, cart([{ variantId: 'milk' }]), { requestId })).sale.queueNo;
    const req = randomUUID();
    const seen = [await no(req)];
    expect(await no(req)).toBe(seen[0]);
    const s = (await w.a.db.sales.toArray())[0]!;
    await voidSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: s.id });
    seen.push(await no());
    w.a.advance(86_400_000);
    const next = [await no()];
    w.a.advance(-86_400_000);
    seen.push(await no());
    w.a.advance(86_400_000);
    next.push(await no());
    expect(seen).toEqual(['T1-001', 'T1-002', 'T1-003']);
    expect(next).toEqual(['T1-001', 'T1-002']);
  });

  it('an item archived after it was ordered is still paid and collected, without a flag', async () => {
    const w = await open({ sst: true });
    await addRound(w.a, { tableId: 't1', orderId: null, cart: cart([{ variantId: 'muffin', qty: 2 }], null), staffId: w.cashier });
    const q = 15 * 60_000;
    await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart([{ variantId: 'muffin', qty: 4 }], null), payment: 'later' });
    await push(w);
    await rows(w, `update variants set active = false where id = 'muffin'`);
    await rows(w, `update items set active = false where id = 'muffin'`);
    await pull(w);
    await expect(sell(w, cart([{ variantId: 'muffin' }]))).rejects.toThrow();
    const o = (await w.a.db.openOrders.toArray())[0]!;
    await sell(w, { ...orderCart(o, allPicks(o)), paymentMethod: 'card' }, { tableOrder: { id: o.id, picks: allPicks(o) } });
    const p = (await w.a.db.preorders.toArray())[0]!;
    await collectAndPay(w.a, { requestId: randomUUID(), staffId: w.cashier, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null });
    await clean(w);
  });
});
