import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { cancelPreorder, createPreorder } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { otherPreorderLogin, otherSaleLogin } from '../../../src/counter/services/tabletLogin';
import { pushOutbox } from '../../../src/counter/sync/push';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { sharedServer } from '../../server/harness';
import { PIN, problemText, pull, push, world, type World } from '../attack/c2-kit';
import { pgliteTransport } from '../sync/pgliteTransport';

/* A sale's loyalty as the server counted it, and what belongs to another tablet login. */
const pg = sharedServer();
const cart = (method: string, extra: object = {}) => ({
  lines: [{ lineId: 'l', variantId: 'muffin', qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: method, ...extra,
});
const open = async () => {
  const w = await world(pg());
  await openShift(w.a, w.cashier, 10_000);
  return w;
};
const member = async (w: World, credit: number) => {
  const { member: m } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
  await topUpCredit(w.a, { memberId: m.id, amountSen: credit, method: 'card', staffId: w.cashier, requestId: randomUUID() });
  return m.id;
};
const seen = async (w: World, id: string) => {
  const v = (await memberView(w.a, id))!;
  return [v.pointsAvailable, v.creditAvailableSen];
};
const sell = (w: World, c: ReturnType<typeof cart>) =>
  completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: c, tenderedSen: c.paymentMethod === 'cash' ? 100_000 : null });
/** The real server, with the sale's answer saying it counted other figures than the tablet did. */
const answering = (w: World, loyalty: object): SyncTransport => {
  const real = pgliteTransport(w.server, w.ua);
  return {
    ...real,
    rpc: async (fn, params) => {
      const answer = await real.rpc(fn, params);
      return fn === 'sync_push_sale' || fn === 'sync_push_preorder' ? { ...(answer as object), loyalty } : answer;
    },
  };
};

describe('the server\'s loyalty figures on a sent sale', () => {
  it('are kept on the sale, and a refund already made gives back what the server counted', async () => {
    const w = await open();
    const id = await member(w, 5_000);
    const { sale, lines } = await sell(w, cart('credit', { memberId: id }));
    const [before] = await seen(w, id);
    await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'credit', lines: [{ saleLineId: lines[0]!.id, qty: 2, restock: true }] });
    // Offline: all of the sale's credit comes back and all of its points are taken back.
    expect(await seen(w, id)).toEqual([0, 5_000]);
    expect(before).toBeGreaterThan(3);
    const credit = sale.summary.totalSen - 100;
    let atRefund: number[] | undefined;
    const faked = answering(w, { points_earned: 3, points_redeemed: 0, credit_used_sen: credit });
    await pushOutbox(w.a, {
      ...faked,
      rpc: async (fn, params) => {
        if (fn === 'sync_push_refund') atRefund = await seen(w, id);
        return faked.rpc(fn, params);
      },
    }, 'T1');
    expect(await w.a.db.sales.get(sale.id)).toMatchObject({ pointsEarned: 3, pointsRedeemed: 0, creditUsedSen: credit });
    // Seen while the refund is still waiting: the 3 counted points and the credit counted as taken are what go back.
    expect(atRefund).toEqual([0, 5_000]);
  });

  it('of a paid pre-order correct the balance kept from the sale sent just before it', async () => {
    const w = await open();
    const id = await member(w, 5_000);
    const q = 15 * 60_000;
    await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart('credit', { memberId: id }), payment: { tenderedSen: null } });
    const sale = (await w.a.db.sales.toArray())[0]!;
    await pushOutbox(w.a, answering(w, { points_earned: 1, points_redeemed: 0, credit_used_sen: sale.summary.totalSen }), 'T1');
    expect(await w.a.db.sales.get(sale.id)).toMatchObject({ pointsEarned: 1 });
    expect(await seen(w, id)).toEqual([1, 5_000 - sale.summary.totalSen]);
  });

  it('that are absent leave the sale as the tablet counted it', async () => {
    const w = await open();
    const id = await member(w, 5_000);
    const { sale } = await sell(w, cart('credit', { memberId: id }));
    const was = await seen(w, id);
    await push(w);
    expect(await w.a.db.sales.get(sale.id)).toMatchObject({ pointsEarned: sale.pointsEarned, creditUsedSen: sale.creditUsedSen });
    expect(await seen(w, id)).toEqual(was);
    await pull(w);
    expect(await problemText(w.a)).toEqual([]);
  });
});

describe('what another tablet login made', () => {
  it('this login\'s own sale and pre-order are refunded and cancelled as before', async () => {
    const w = await open();
    const { sale, lines } = await sell(w, cart('cash'));
    expect(await otherSaleLogin(w.a, sale)).toBeNull();
    await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'cash', lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: false }] });
    const q = 15 * 60_000;
    const p = await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart('cash'), payment: { tenderedSen: 100_000 } });
    await push(w);
    await pull(w);
    expect(await otherPreorderLogin(w.a, p)).toBeNull();
    await cancelPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, preorderId: p.id, reason: 'x' });
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
  });

  it('an unpaid order another tablet took is known by the login the server names', async () => {
    const w = await open();
    await openShift(w.b, w.cashier, 10_000);
    const q = 15 * 60_000;
    const p = await createPreorder(w.b, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Ali', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.b.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart('card'), payment: 'later' });
    await push(w, w.b);
    await pull(w);
    const here = await w.a.db.preorders.get(p.id);
    expect(here && (await otherPreorderLogin(w.a, here))).toBe('T2');
  });
});
