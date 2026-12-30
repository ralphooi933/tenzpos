import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { priceCart, type CartInput, type CartLineInput } from '../../../src/domain';
import { discountPercent } from '../../../src/domain/permissions';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { checkDiscount } from '../../../src/counter/services/permissions';
import { memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, orderCart } from '../../../src/counter/services/tableOrders';
import { unlockStaff } from '../../../src/counter/services/pin';
import { sharedServer } from '../../server/harness';
import { flagText, PIN, problemText, pull, push, rng, rows, world, type World } from './c2-kit';

/* Attack: targeted money probes, the real tablet services against the real server functions. */
const pg = sharedServer();
const cart = (lines: Array<Partial<CartLineInput> & { variantId: string }>, method: string | null = 'cash', extra: Partial<CartInput> = {}): CartInput => ({
  lines: lines.map((l, i) => ({ lineId: `l${i}`, qty: 1, manualDiscount: null, ...l })), cartManualDiscount: null, voucherCode: null, paymentMethod: method, ...extra,
});
const sell = (w: World, c: CartInput, staffId = w.cashier, more = {}) =>
  completeSale(w.a, { requestId: randomUUID(), staffId, cart: c, tenderedSen: c.paymentMethod === 'cash' ? 1_000_000 : null, ...more });
const open = async (o = {}) => {
  const w = await world(pg(), o);
  await openShift(w.a, w.cashier, 10_000);
  return w;
};
const sent = async (w: World) => {
  await push(w);
  return { problems: await problemText(w.a), flags: await flagText(w), left: await w.a.db.outbox.count() };
};
const clean = { problems: [], flags: [], left: 0 };

describe('refunds', () => {
  it('a cash sale refunded to store credit, then cash, then the rest in cash is accepted', async () => {
    const w = await open();
    const { member } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
    const { sale } = await sell(w, cart([{ variantId: 'misc', openPriceSen: 102 }, { variantId: 'misc', openPriceSen: 102 }, { variantId: 'misc', openPriceSen: 104 }], 'cash', { memberId: member.id }));
    expect(sale.summary.totalSen).toBe(310);
    const lines = (await w.a.db.saleLines.where('saleId').equals(sale.id).toArray()).sort((x, y) => x.lineIndex - y.lineIndex);
    const back = (i: number, method: string) => refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method, lines: [{ saleLineId: lines[i]!.id, qty: 1, restock: true }] });
    await back(0, 'credit');
    await back(1, 'cash');
    await back(2, 'cash');
    expect(await sent(w)).toEqual(clean);
    expect(await rows(w, 'select count(*)::int n from refunds')).toEqual([{ n: 3 }]);
  });
});

describe('random refunds', () => {
  it.each([['cash', ['cash']], ['card', ['card', 'cash']], ['credit', ['credit', 'cash']]] as const)('40 %s sales given back in random parts (%s): all kept, and exactly the money paid', async (paid, ways) => {
    const w = await open({ sst: true, service: 725, sstOnService: true });
    const r = rng(77);
    const { member } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
    await topUpCredit(w.a, { memberId: member.id, amountSen: 9_000_000, method: 'card', staffId: w.cashier, requestId: randomUUID() });
    const bad: string[] = [];
    for (let i = 0; i < 40; i++) {
      w.a.advance(1000);
      const { sale } = await sell(w, cart(Array.from({ length: 1 + r(3) }, () => ({ variantId: 'misc', openPriceSen: 11 + r(900), qty: 1 + r(4) })), paid, { memberId: member.id, orderType: 'dine_in' }));
      const lines = await w.a.db.saleLines.where('saleId').equals(sale.id).toArray();
      const left = new Map(lines.map((l) => [l.id, l.qty]));
      let given = 0;
      while ([...left.values()].some((n) => n > 0)) {
        w.a.advance(1000);
        const some = lines.filter((l) => left.get(l.id)! > 0);
        const chosen = some.filter(() => r(2) === 0);
        const parts = (chosen.length ? chosen : some).map((l) => ({ saleLineId: l.id, qty: 1 + r(left.get(l.id)!), restock: true }));
        for (const x of parts) left.set(x.saleLineId, left.get(x.saleLineId)! - x.qty);
        const method = ways[r(ways.length)]!;
        const back = await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method, lines: parts });
        given += back.totalSen;
        if (method === 'cash' && back.totalSen % 5 !== 0) bad.push(`cash ${back.totalSen}`);
      }
      if (Math.abs(given - sale.summary.totalSen) > 2) bad.push(`paid ${sale.summary.totalSen}, back ${given}`);
    }
    expect(bad).toEqual([]);
    expect(await sent(w)).toEqual(clean);
  }, 120_000);
});

describe('tables and pre-orders', () => {
  it('splitting a table bill below the item minimum is not flagged', async () => {
    const w = await open();
    await rows(w, `update items set min_qty = 4 where id = 'muffin'`);
    await pull(w);
    const o = await addRound(w.a, { tableId: 't1', orderId: null, cart: cart([{ variantId: 'muffin', qty: 4 }], null), staffId: w.cashier });
    const order = (await w.a.db.openOrders.toArray())[0]!;
    expect(o).toBeTruthy();
    for (let i = 0; i < 2; i++) {
      const now = (await w.a.db.openOrders.get(order.id))!;
      const picks = allPicks(now).map((p) => ({ ...p, qty: 2 }));
      await sell(w, { ...orderCart(now, picks), paymentMethod: 'card' }, w.cashier, { tableOrder: { id: order.id, picks } });
    }
    expect(await sent(w)).toEqual(clean);
  });

  it('a weighed line on a table is paid after the price per kg changed: kept, and the money right', async () => {
    const w = await open();
    await addRound(w.a, { tableId: 't1', orderId: null, cart: cart([{ variantId: 'nuts', weightG: 333 }], null), staffId: w.cashier });
    await push(w);
    await rows(w, `update variants set price_sen = 5000 where id = 'nuts'`);
    await pull(w);
    const order = (await w.a.db.openOrders.toArray())[0]!;
    const picks = allPicks(order);
    const { sale } = await sell(w, { ...orderCart(order, picks), paymentMethod: 'card' }, w.cashier, { tableOrder: { id: order.id, picks } });
    expect(sale.summary.totalSen).toBe(Math.floor((4199 * 333 + 500) / 1000));
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
    expect(await rows(w, 'select total_sen from sales')).toEqual([{ total_sen: sale.summary.totalSen }]);
  });

  const later = async (w: World, lines: Parameters<typeof cart>[0]) => {
    const q = 15 * 60_000;
    return createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart(lines, null), payment: 'later' });
  };
  const collect = async (w: World) => {
    const p = (await w.a.db.preorders.toArray())[0]!;
    return collectAndPay(w.a, { requestId: randomUUID(), staffId: w.cashier, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null });
  };

  it('an unpaid pre-order keyed in under one item limit and collected under another is not flagged', async () => {
    const w = await open();
    await later(w, [{ variantId: 'muffin', qty: 3 }]);
    await push(w);
    await rows(w, `update items set min_qty = 6 where id = 'muffin'`);
    await pull(w);
    await collect(w);
    expect(await sent(w)).toEqual(clean);
  });

  it('an unpaid pre-order collected after the price changed keeps its price and is kept without a flag', async () => {
    const w = await open({ sst: true });
    await later(w, [{ variantId: 'muffin', qty: 3 }]);
    await push(w);
    const due = (await w.a.db.preorders.toArray())[0]!.dueSen;
    await rows(w, `update variants set price_sen = 900 where id = 'muffin'`);
    await pull(w);
    const { sale } = await collect(w);
    expect(sale.summary.totalSen).toBe(due);
    expect(await sent(w)).toEqual(clean);
  });

  it('a pre-order with two whole-bill promotions is keyed in without a flag', async () => {
    const w = await open({ promos: true });
    await rows(w, `insert into campaigns (id, name, starts_at, ends_at, time_limitation_type) values ('a0', 'Early', now() - interval '3 days', now() + interval '3 days', 'all_time')`);
    await later(w, [{ variantId: 'cake8', qty: 2 }]);
    expect(await sent(w)).toEqual(clean);
  });
});

describe('discounts, promotions and credit', () => {
  it('a promotion that was running when an offline sale was made is not flagged after the owner switches it off', async () => {
    const w = await open({ promos: true });
    const { sale } = await sell(w, cart([{ variantId: 'giftboxM' }], 'card'));
    expect(sale.summary.promotionDiscountSen).toBeGreaterThan(0);
    await rows(w, `update campaigns set active = false`);
    expect(await sent(w)).toEqual(clean);
  });

  it('a supervisor may give the 20% their role allows on RM3.33 (67 sen after rounding) without asking a manager', async () => {
    const w = await open();
    const p = priceCart(cart([{ variantId: 'milk', manualDiscount: { kind: 'percent', bp: 2000, reason: 'ok' } }], 'card'), await loadPricingContext(w.a));
    expect(await checkDiscount(w.a, w.supervisor, discountPercent(p.manualDiscountSen, p.subtotalSen), null)).toEqual({ ok: true });
  });

  it('a top-up repeated with another payment method is refused, not answered with the first one', async () => {
    const w = await open();
    const { member } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
    const requestId = randomUUID();
    await topUpCredit(w.a, { memberId: member.id, amountSen: 5000, method: 'cash', staffId: w.cashier, requestId });
    await expect(topUpCredit(w.a, { memberId: member.id, amountSen: 5000, method: 'card', staffId: w.cashier, requestId })).rejects.toThrow();
  });

  it('a member credit sale, refund, lost answers and a pull always show the same balance', async () => {
    const w = await open();
    const { member } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
    await topUpCredit(w.a, { memberId: member.id, amountSen: 5000, method: 'card', staffId: w.cashier, requestId: randomUUID() });
    const { sale } = await sell(w, cart([{ variantId: 'muffin', qty: 3 }], 'credit', { memberId: member.id }));
    const line = (await w.a.db.saleLines.where('saleId').equals(sale.id).toArray())[0]!;
    await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'credit', lines: [{ saleLineId: line.id, qty: 1, restock: true }] });
    const seen = async () => { const v = (await memberView(w.a, member.id))!; return [v.creditAvailableSen, v.pointsAvailable]; };
    const want = await seen();
    expect(want[0]).toBe(5000 - 1100);
    for (let i = 0; i < 5; i++) { await push(w, w.a, i < 3 ? 1 : 0); expect(await seen()).toEqual(want); }
    await pull(w);
    expect(await seen()).toEqual(want);
    expect(await sent(w)).toEqual(clean);
  });
});

describe('PIN', () => {
  it('at most 20 wrong PINs fit in one hour', async () => {
    const w = await open();
    let tries = 0;
    // Only PINs that were really checked count: a try while the pad is shut tells nothing.
    const checked = async () => (((await w.a.db.meta.get('pinWrongHour'))?.value as number[] | undefined) ?? []).length;
    for (let i = 0; i < 60; i++) {
      const before = await checked();
      const e = await unlockStaff(w.a, '999999').then(() => 'ok', (x: Error & { reason?: string }) => x);
      const n = Number(((await w.a.db.meta.get('pinFails'))?.value as number | undefined) ?? 0);
      if (String((e as Error).message).toLowerCase().includes('locked') || n === 0) w.a.advance(5 * 60_000 + 1);
      if ((await checked()) > before) tries += 1;
      if (w.a.now().getTime() - Date.now() > -7 * 3_600_000 - 60_000) break;
    }
    expect(tries).toBeLessThanOrEqual(20);
  });
});
