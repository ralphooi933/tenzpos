import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pointsValueSen, type CartInput, type CartLineInput } from '../../../src/domain';
import { loadLoyalty, memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { cancelPreorder, createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { dismissProblem, retryProblems } from '../../../src/counter/sync/problems';
import { pushOutbox } from '../../../src/counter/sync/push';
import { RejectedSyncError } from '../../../src/counter/sync/transport';
import { balance, enable, postAll, unbalanced } from '../../server/books-kit';
import { addUser, as, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { pgliteTransport } from '../sync/pgliteTransport';
import { flagText, PIN, problemText, pull, push, rows, world, type Tab, type World } from './c2-kit';

/* Attack: refunds made in two places, members short of points or credit, expiry and refused actions. */
const pg = sharedServer();
const cart = (lines: Array<Partial<CartLineInput> & { variantId: string }>, method = 'cash', extra: Partial<CartInput> = {}): CartInput => ({
  lines: lines.map((l, i) => ({ lineId: `l${i}`, qty: 1, manualDiscount: null, ...l })), cartManualDiscount: null, voucherCode: null, paymentMethod: method, ...extra,
});
const sell = (w: World, c: CartInput, t: Tab = w.a) =>
  completeSale(t, { requestId: randomUUID(), staffId: w.cashier, cart: c, tenderedSen: c.paymentMethod === 'cash' ? 1_000_000 : null });
const open = async (o = {}) => { const w = await world(pg(), o); await openShift(w.a, w.cashier, 10_000); return w; };
const give = async (w: World, t: Tab, saleId: string, qty: number, method: string) => {
  const l = (await t.db.saleLines.where('saleId').equals(saleId).toArray())[0]!;
  return refundSale(t, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId, reason: 'x', method, lines: [{ saleLineId: l.id, qty, restock: true }] });
};
const bo = async (w: World, fn: string, p: object) => {
  const user = await addUser(w.server, 'owner');
  return (await as(w.server, user, (tx) => tx.query<{ r: Record<string, unknown> }>(`select ${fn}($1::jsonb) r`, [JSON.stringify(p)]))).rows[0]!.r;
};
const books = async (w: World) => {
  await w.server.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
  const b = { db: w.server, owner: await addUser(w.server, 'owner'), t1: w.ua, t2: w.ub };
  await enable(b, 5);
  expect(await postAll(b)).toBe(0);
  expect(await unbalanced(b)).toEqual([]);
  return b;
};
const member = async (w: World, credit = 0) => {
  const { member: m } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
  if (credit) await topUpCredit(w.a, { memberId: m.id, amountSen: credit, method: 'card', staffId: w.cashier, requestId: randomUUID() });
  return m.id;
};
const seen = async (t: Tab, id: string) => { const v = (await memberView(t, id))!; return [v.pointsAvailable, v.creditAvailableSen]; };
const server = async (w: World) => (await rows<{ p: number; c: number }>(w, 'select points_balance p, credit_balance_sen c from members')).map((x) => [x.p, x.c])[0]!;
/** The same sale on the second tablet, as after a backup of the first was restored on it. */
const copySale = async (w: World, saleId: string) => {
  await w.b.db.sales.add((await w.a.db.sales.get(saleId))!);
  await w.b.db.saleLines.bulkAdd(await w.a.db.saleLines.where('saleId').equals(saleId).toArray());
  await w.b.db.shifts.add({ ...(await w.a.db.shifts.toArray())[0]!, id: 'b-shift', deviceId: 'T2' } as never);
};

describe('one sale refunded at two tablets, both offline', () => {
  // The second tablet refuses it itself, before any cash, instead of the server refusing it later.
  it('a refund of a sale of another tablet login is refused on that tablet, before any cash', async () => {
    const w = await open();
    const { sale } = await sell(w, cart([{ variantId: 'milk', qty: 3 }]));
    await push(w);
    await copySale(w, sale.id);
    await give(w, w.a, sale.id, 3, 'cash');
    await expect(give(w, w.b, sale.id, 3, 'cash')).rejects.toThrow(/made on tablet login T1/);
    expect(await w.b.db.refunds.count()).toBe(0);
    await push(w);
    await push(w, w.b);
    expect(await problemText(w.b)).toEqual([]);
    expect(await rows(w, `select sum(qty)::int q from stock_movements where variant_id = 'milk'`)).toEqual([{ q: 0 }]);
  });
});

describe('the office and the tablet', () => {
  const paid = async (w: World, extra: Partial<CartInput> = {}) => {
    const q = 15 * 60_000;
    await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: cart([{ variantId: 'muffin', qty: 3 }], 'cash', extra), payment: { tenderedSen: 1_000_000 } });
    return (await w.a.db.preorders.toArray())[0]!;
  };
  const office = (w: World, id: string) => bo(w, 'bo_cancel_preorder', { id, base_version: 1, request_id: randomUUID(), staff_id: w.owner, reason: 'x', method: 'cash' });

  it('cancelled at the office while the tablet, offline, hands it over: said, and the points and books stay right', async () => {
    const w = await open();
    const id = await member(w);
    const p = await paid(w, { memberId: id });
    await push(w);
    expect(await office(w, p.id)).toMatchObject({ status: 'ok' });
    await setPreorderStatus(w.a, { staffId: w.cashier, preorderId: p.id, to: 'collected', expectedVersion: p.version });
    await push(w);
    await pull(w);
    expect((await flagText(w)).join()).toContain('preorder_conflict');
    expect(await seen(w.a, id)).toEqual(await server(w));
    expect((await server(w))[0]).toBe(0);
    await books(w);
  });

  it('cancelled at both: the tablet refund, whose cash left the drawer, is reported', async () => {
    const w = await open();
    const p = await paid(w);
    await push(w);
    await office(w, p.id);
    await cancelPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, preorderId: p.id, reason: 'x' });
    await push(w);
    const told = [...(await problemText(w.a)), ...(await flagText(w))].join();
    expect(told).toContain('over-refund');
    await pull(w);
    expect((await w.a.db.preorders.get(p.id))!.status).toBe('cancelled');
  });
});

describe('a member short of credit or points', () => {
  it('store credit spent at two tablets offline: each refund gives back only what was taken', async () => {
    const w = await open();
    const id = await member(w, 1000);
    await push(w); await pull(w); await pull(w, w.b);
    const { sale } = await sell(w, cart([{ variantId: 'misc', openPriceSen: 800 }], 'credit', { memberId: id }));
    await openShift(w.b, w.cashier, 0);
    const second = await sell(w, cart([{ variantId: 'misc', openPriceSen: 300, qty: 3 }], 'credit', { memberId: id }), w.b);
    await push(w); await push(w, w.b);
    expect((await flagText(w)).join()).toContain('"credit_short_sen":700');
    await give(w, w.b, second.sale.id, 1, 'credit');
    await give(w, w.b, second.sale.id, 2, 'credit');
    await give(w, w.a, sale.id, 1, 'credit');
    await push(w); await push(w, w.b); await pull(w); await pull(w, w.b);
    expect(await server(w)).toEqual([0, 1000]);
    expect([await seen(w.a, id), await seen(w.b, id)]).toEqual([[0, 1000], [0, 1000]]);
    const b = await books(w);
    expect(await balance(b, 'store_credit')).toBe(-1000);
    expect(await balance(b, 'suspense')).toBe(0);
  });

  it('points used at two tablets offline: the refunds give back only what was taken', async () => {
    const w = await open();
    const id = await member(w);
    await push(w);
    await bo(w, 'bo_member_points_adjust', { member_id: id, points: 1000, note: 'gift', request_id: randomUUID() });
    await pull(w); await pull(w, w.b);
    const spend = { memberId: id, redeemPoints: 900, pointsDiscountSen: 1000 };
    const one = await sell(w, cart([{ variantId: 'misc', openPriceSen: 700, qty: 3 }], 'card', spend));
    await openShift(w.b, w.cashier, 0);
    const two = await sell(w, cart([{ variantId: 'misc', openPriceSen: 700, qty: 3 }], 'card', spend), w.b);
    await push(w); await push(w, w.b);
    expect((await flagText(w)).join()).toContain('"points_short":723');
    for (const q of [1, 2]) { w.a.advance(1000); w.b.advance(1000); await give(w, w.a, one.sale.id, q, 'card'); await give(w, w.b, two.sale.id, q, 'card'); }
    await push(w); await push(w, w.b); await pull(w); await pull(w, w.b);
    expect(await server(w)).toEqual([1000, 0]);
    expect([await seen(w.a, id), await seen(w.b, id)]).toEqual([[1000, 0], [1000, 0]]);
  });
});

describe('a tier reached by a sale the tablet had not sent yet', () => {
  it('after everything was synced, a refund leaves the balance the server has, and spending it raises no alert', async () => {
    const w = await open({ tiers: true });
    const id = await member(w);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 30_000 }], 'card', { memberId: id })); // reaches gold
    w.a.advance(60_000);
    const second = await sell(w, cart([{ variantId: 'misc', openPriceSen: 30_000 }], 'card', { memberId: id })); // still silver here
    await push(w); await pull(w);
    expect(await seen(w.a, id)).toEqual(await server(w));
    w.a.advance(60_000);
    await give(w, w.a, second.sale.id, 1, 'card');
    const [points] = await seen(w.a, id);
    w.a.advance(60_000);
    const { settings } = await loadLoyalty(w.a);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 40_000 }], 'card', { memberId: id, redeemPoints: points!, pointsDiscountSen: pointsValueSen(points!, settings) }));
    await push(w);
    expect(await flagText(w)).toEqual([]);
    const lines = await rows<{ points: number }>(w, `select -points as points from points_ledger where kind = 'redeem'`);
    expect(lines).toEqual([{ points }]);
  });
});

describe('points that expire', () => {
  const expire = (w: World) => rows(w, `select app.expire_points_members($1::uuid, null)`, [DEFAULT_SHOP]);

  it('a refund after the points of that sale expired does not take them a second time', async () => {
    const w = await open();
    const id = await member(w);
    const { sale } = await sell(w, cart([{ variantId: 'misc', openPriceSen: 10_000 }], 'card', { memberId: id }));
    await push(w);
    expect(await server(w)).toEqual([700, 0]);
    await w.server.exec(`set session_replication_role = replica; update points_ledger set created_at = now() - interval '40 days', expires_at = now() - interval '1 day'; set session_replication_role = origin`);
    await expire(w);
    expect(await server(w)).toEqual([0, 0]);
    w.a.advance(60_000);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 5_000 }], 'card', { memberId: id }));
    await give(w, w.a, sale.id, 1, 'card');
    await push(w);
    expect(await server(w)).toEqual([350, 0]);
  });

  it('points spent and given back by a void live on; the rest of the old ones expire once', async () => {
    const w = await open();
    const id = await member(w);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 20_000 }], 'card', { memberId: id }));
    await push(w); await pull(w);
    await w.server.exec(`set session_replication_role = replica; update points_ledger set created_at = now() - interval '40 days', expires_at = now() - interval '1 day'; set session_replication_role = origin`);
    w.a.advance(60_000);
    const s = await sell(w, cart([{ variantId: 'misc', openPriceSen: 2_000 }], 'card', { memberId: id, redeemPoints: 900, pointsDiscountSen: 1000 }));
    w.a.advance(60_000);
    await give(w, w.a, s.sale.id, 1, 'card');
    await push(w); await pull(w);
    expect(await seen(w.a, id)).toEqual([1400, 0]);
    await expire(w); await expire(w);
    expect(await server(w)).toEqual([900, 0]);
    await pull(w);
    expect(await seen(w.a, id)).toEqual([900, 0]);
  });
});

describe('refused actions and the balance shown', () => {
  const refusing = (w: World, name: string) => {
    const inner = pgliteTransport(w.server, w.ua);
    return { rpc: async (n: string, args: Record<string, unknown>) => { if (n === name) throw new RejectedSyncError('rejected: x'); return inner.rpc(n, args); } };
  };

  it('credit spent on a sale the server refused is not offered again while the problem is open', async () => {
    const w = await open();
    const id = await member(w, 1000);
    await push(w); await pull(w);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 800 }], 'credit', { memberId: id }));
    expect((await seen(w.a, id))[1]).toBe(200);
    await pushOutbox(w.a, refusing(w, 'sync_push_sale'), 'T1');
    expect(await w.a.db.syncProblems.count()).toBe(1);
    expect((await seen(w.a, id))[1]).toBe(200);
  });

  it('retried, or dismissed, the balance ends as the server has it', async () => {
    const w = await open();
    const id = await member(w, 1000);
    await push(w); await pull(w);
    await sell(w, cart([{ variantId: 'misc', openPriceSen: 800 }], 'credit', { memberId: id }));
    await pushOutbox(w.a, refusing(w, 'sync_push_sale'), 'T1');
    await retryProblems(w.a, PIN.owner);
    expect((await seen(w.a, id))[1]).toBe(200);
    await push(w); await pull(w);
    expect(await seen(w.a, id)).toEqual(await server(w));
    await topUpCredit(w.a, { memberId: id, amountSen: 500, method: 'card', staffId: w.cashier, requestId: randomUUID() });
    await pushOutbox(w.a, refusing(w, 'sync_push_member_topup'), 'T1');
    await dismissProblem(w.a, PIN.owner, (await w.a.db.syncProblems.toArray())[0]!.id!);
    expect(await seen(w.a, id)).toEqual(await server(w));
  });
});
