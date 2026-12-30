import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { priceCart, pointsValueSen, maxRedeemablePoints, type CartInput, type CartLineInput } from '../../../src/domain';
import { discountPercent } from '../../../src/domain/permissions';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { loadLoyalty, memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { paymentKindOf } from '../../../src/counter/services/paymentTypes';
import { checkDiscount } from '../../../src/counter/services/permissions';
import { cancelPreorder, collectAndPay, collectCart, createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale, remainingQty, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, openShift, shiftCashEvents } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { addRound, allPicks, orderCart, voidOrderLine } from '../../../src/counter/services/tableOrders';
import { expectedCash } from '../../../src/domain/cash';
import { balance, enable, postAll, unbalanced } from '../../server/books-kit';
import { addUser, DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { flagText, PIN, problemText, pull, push, rng, rows, world, type ShopOptions, type Tab, type World } from './c2-kit';

/* Attack: honest random days on one tablet through the real sync. No flag, no refusal, and both sides the same. */
const pg = sharedServer();
const pick = <T,>(r: (n: number) => number, xs: readonly T[]): T => xs[r(xs.length)]!;

async function day(w: World, seed: number, steps: number) {
  const r = rng(seed);
  const d: Tab = w.a;
  const say: string[] = [];
  const shift = await openShift(d, w.cashier, 50_000);
  const members: string[] = [];
  for (const [n, p] of [['Aisyah', '012-345 6789'], ['Raj', '013-345 6780']] as const) members.push((await quickAddMember(d, { name: n, phone: p })).member.id);
  const people = [w.cashier, w.supervisor, w.manager, w.owner];
  const isCash = async (m: string) => (await paymentKindOf(d, m)) === 'cash';

  const line = (i: number): CartLineInput => {
    const v = pick(r, ['croissant', 'muffin', 'milk', 'cake6', 'cake8', 'giftboxM', 'croissantClr', 'nuts', 'deli', 'misc', 'croissant', 'milk']);
    const base = { lineId: `l${i}`, variantId: v, qty: 1 + r(5), manualDiscount: null };
    if (v === 'nuts' || v === 'deli') return { ...base, qty: 1, weightG: 1 + r(1500) };
    if (v === 'misc') return { ...base, openPriceSen: 10 + r(3000) };
    if (v === 'croissant' && r(2)) return { ...base, addons: [{ addonId: 'ad1', name: 'Cheese', priceSen: 57 }, ...(r(2) ? [{ addonId: 'ad2', name: 'Ham', priceSen: 130 }] : [])] };
    return base;
  };
  const manual = () => (r(2) ? { kind: 'percent' as const, bp: 100 * (1 + r(40)), reason: 'ok' } : { kind: 'amount' as const, sen: 1 + r(300), reason: 'ok' });
  const vouch = () => (r(5) === 0 ? pick(r, ['RM5OFF', 'PCT7', 'FREEMUF']) : null);

  /** What the Payment screen does before it records. */
  const approve = async (staffId: string, cart: CartInput, preorder: boolean): Promise<string | undefined> => {
    const ctx = await loadPricingContext(d);
    const p = priceCart(cart, preorder ? { ...ctx, serviceCharge: undefined } : ctx);
    const c = await checkDiscount(d, staffId, discountPercent(p.manualDiscountSen, p.subtotalSen), null);
    return c.ok ? c.approvedBy : pick(r, [w.owner, w.manager]);
  };
  const tender = async (m: string) => ((await isCash(m)) ? 1_000_000 : null);
  const method = () => pick(r, ['cash', 'cash', 'card', 'duitnow', 'usd', 'bank']);

  const sell = async () => {
    const staffId = pick(r, people);
    let cart: CartInput = {
      lines: Array.from({ length: 1 + r(4) }, (_, i) => ({ ...line(i), ...(r(6) === 0 ? { manualDiscount: manual() } : {}) })),
      cartManualDiscount: r(5) === 0 ? manual() : null, voucherCode: vouch(), paymentMethod: method(), orderType: pick(r, ['takeaway', 'dine_in', 'delivery'] as const),
    };
    const ctx = await loadPricingContext(d);
    if (priceCart(cart, ctx).errors.length > 0) cart = { ...cart, voucherCode: null };
    if (r(2)) {
      const memberId = pick(r, members);
      const view = (await memberView(d, memberId))!;
      const { settings } = await loadLoyalty(d);
      const p = priceCart(cart, ctx);
      const max = maxRedeemablePoints(view.pointsAvailable, p.totalBeforeRoundingSen - p.sstSen - (p.serviceChargeSen ?? 0), settings);
      const pts = max > 0 && r(2) ? Math.max(settings.minRedeemPoints, r(max + 1)) : 0;
      cart = { ...cart, memberId, redeemPoints: pts, pointsDiscountSen: pointsValueSen(pts, settings) };
      const total = priceCart({ ...cart, paymentMethod: 'credit' }, ctx).totalSen;
      if (total > 0 && view.creditAvailableSen >= total && r(3) > 0) cart = { ...cart, paymentMethod: 'credit' };
    }
    const approvedBy = await approve(staffId, cart, false);
    await completeSale(d, { requestId: randomUUID(), staffId, cart, tenderedSen: await tender(cart.paymentMethod!), ...(approvedBy ? { approvedBy } : {}) });
  };
  const back = async () => {
    const open = (await d.db.sales.toArray()).filter((s) => s.status === 'completed' && s.source === 'counter');
    if (open.length === 0) return;
    const sale = pick(r, open);
    const lines = await d.db.saleLines.where('saleId').equals(sale.id).toArray();
    const left = remainingQty(lines, await d.db.refunds.where('saleId').equals(sale.id).toArray());
    const some = lines.filter((l) => left[l.id]! > 0);
    if (some.length === 0) return;
    if (r(6) === 0) {
      await voidSale(d, { requestId: randomUUID(), staffId: pick(r, people), ownerPin: PIN.manager, saleId: sale.id });
      return;
    }
    const chosen = some.filter(() => r(3) > 0);
    const m = pick(r, [sale.paymentMethod, 'cash', ...(sale.memberId ? ['credit'] : [])]);
    await refundSale(d, {
      requestId: randomUUID(), staffId: pick(r, people), ownerPin: pick(r, [PIN.owner, PIN.supervisor]), saleId: sale.id, reason: 'x', method: m,
      lines: (chosen.length ? chosen : some).map((l) => ({ saleLineId: l.id, qty: 1 + r(left[l.id]!), restock: r(3) > 0 })),
    });
  };
  const table = async () => {
    const orders = await d.db.openOrders.where('status').equals('open').toArray();
    const o = orders.length && r(4) ? pick(r, orders) : null;
    if (!o || r(3) === 0) {
      const cart: CartInput = { lines: Array.from({ length: 1 + r(3) }, (_, i) => line(i)), cartManualDiscount: null, voucherCode: null, paymentMethod: null };
      await addRound(d, { tableId: o?.tableId ?? pick(r, ['t1', 't2', 't3']), orderId: o?.id ?? null, cart, staffId: pick(r, people) });
      return;
    }
    let picks = allPicks(o);
    if (r(5) === 0) {
      const p = pick(r, picks);
      await voidOrderLine(d, { orderId: o.id, lineId: p.lineId, qty: 1 + r(p.qty), reason: 'wrong', staffId: w.manager });
      return;
    }
    if (r(2)) picks = [pick(r, picks)].map((p) => ({ ...p, qty: 1 + r(p.qty) }));
    const m = method();
    await completeSale(d, { requestId: randomUUID(), staffId: pick(r, people), cart: { ...orderCart(o, picks), paymentMethod: m }, tenderedSen: await tender(m), tableOrder: { id: o.id, picks } });
  };
  const order = async () => {
    const open = (await d.db.preorders.toArray()).filter((p) => p.status === 'open' || p.status === 'ready');
    if (open.length === 0 || r(3) === 0) {
      const later = r(2) === 0;
      const staffId = pick(r, people);
      const m = method();
      const cart: CartInput = {
        lines: Array.from({ length: 1 + r(3) }, (_, i) => line(i)).filter((l) => l.weightG === undefined && l.openPriceSen === undefined),
        cartManualDiscount: !later && r(3) === 0 ? manual() : null, voucherCode: null, paymentMethod: later ? null : m,
      };
      if (cart.lines.length === 0) return;
      const approvedBy = later ? undefined : await approve(staffId, cart, true);
      const q = 15 * 60_000;
      await createPreorder(d, {
        requestId: randomUUID(), staffId, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((d.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(),
        cart, payment: later ? 'later' : { tenderedSen: await tender(m) }, ...(approvedBy ? { approvedBy } : {}),
      });
      return;
    }
    const p = pick(r, open);
    if (p.saleId === null) {
      const m = method();
      const staffId = pick(r, people);
      const cart: CartInput = { ...collectCart(p), paymentMethod: m, cartManualDiscount: r(3) === 0 ? manual() : null, voucherCode: r(4) === 0 ? 'RM5OFF' : null };
      const approvedBy = await approve(staffId, cart, true);
      await collectAndPay(d, { requestId: randomUUID(), staffId, preorderId: p.id, cart, tenderedSen: await tender(m), ...(approvedBy ? { approvedBy } : {}) });
    } else if (r(4) === 0) {
      await cancelPreorder(d, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.manager, preorderId: p.id, reason: 'gone' });
    } else {
      await setPreorderStatus(d, { staffId: w.cashier, preorderId: p.id, to: p.status === 'open' && r(2) ? 'ready' : 'collected', expectedVersion: p.version });
    }
  };
  const topup = () => {
    const staffId = pick(r, people);
    return topUpCredit(d, { memberId: pick(r, members), amountSen: 1000 + r(20_000), method: pick(r, ['cash', 'card', 'duitnow']), staffId, requestId: randomUUID() });
  };
  const seen = async () => Promise.all(members.map(async (m) => { const v = (await memberView(d, m))!; return [v.member.pointsBalance === undefined ? 0 : v.pointsAvailable, v.creditAvailableSen]; }));

  const acts: Array<[string, () => Promise<unknown>]> = [
    ['sell', sell], ['sell', sell], ['sell', sell], ['back', back], ['back', back], ['table', table], ['table', table], ['order', order], ['order', order], ['topup', topup],
    ['cash', () => addCashMovement(d, w.cashier, 'cash_in', 100 + r(900), 'float', randomUUID())],
  ];
  const drift: string[] = [];
  for (let i = 0; i < steps; i++) {
    d.advance((1 + r(3)) * 60_000);
    const [name, act] = pick(r, acts);
    try {
      await act();
    } catch (e) {
      say.push(`${i} ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (r(7) === 0) {
      const before = await seen();
      const lost = r(3) === 0 ? 1 + r(2) : 0;
      await push(w, d, lost);
      const mid = await seen();
      if (JSON.stringify(mid) !== JSON.stringify(before)) drift.push(`step ${i}: push changed ${JSON.stringify(before)} to ${JSON.stringify(mid)}`);
      if (r(2) && (await d.db.outbox.count()) === 0) {
        await pull(w, d);
        const after = await seen();
        if (JSON.stringify(after) !== JSON.stringify(before)) drift.push(`step ${i}: pull changed ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
      }
    }
  }
  // Finish the tables, then close.
  for (const o of await d.db.openOrders.where('status').equals('open').toArray()) {
    const picks = allPicks(o);
    await completeSale(d, { requestId: randomUUID(), staffId: w.cashier, cart: { ...orderCart(o, picks), paymentMethod: 'card' }, tenderedSen: null, tableOrder: { id: o.id, picks } });
  }
  const want = expectedCash(50_000, await shiftCashEvents(d, shift.id));
  const closed = await closeShift(d, w.cashier, Math.max(0, want));
  const before = await seen();
  for (let i = 0; i < 6 && (await d.db.outbox.count()) > 0; i++) await push(w, d, i < 2 ? 1 : 0);
  await pull(w, d);
  if (JSON.stringify(await seen()) !== JSON.stringify(before)) drift.push(`end: ${JSON.stringify(before)} to ${JSON.stringify(await seen())}`);
  return { say, drift, closed };
}

async function compare(w: World) {
  const d = w.a;
  const bad: string[] = [];
  const local = await d.db.sales.toArray();
  const srv = new Map((await rows<Record<string, number | string>>(w, `select id, total_sen, status, points_earned, points_redeemed, credit_used_sen, service_charge_sen from sales`)).map((s) => [s.id, s]));
  for (const s of local) {
    const x = srv.get(s.id);
    const a = [s.summary.totalSen, s.status, s.pointsEarned ?? 0, s.pointsRedeemed ?? 0, s.creditUsedSen ?? 0, s.summary.serviceChargeSen ?? 0].join();
    const b = x ? [x.total_sen, x.status, x.points_earned, x.points_redeemed, x.credit_used_sen, x.service_charge_sen].join() : 'missing';
    if (a !== b) bad.push(`sale ${s.receiptNo}: tablet ${a}, server ${b}`);
    const rf = await d.db.refunds.where('saleId').equals(s.id).toArray();
    const lines = await d.db.saleLines.where('saleId').equals(s.id).toArray();
    const given = rf.reduce((n, r) => n + r.totalSen, 0);
    const all = Object.values(remainingQty(lines, rf)).every((n) => n === 0);
    if (given > s.summary.totalSen + 2 || (all && Math.abs(given - s.summary.totalSen) > 2)) bad.push(`sale ${s.receiptNo}: paid ${s.summary.totalSen}, gave back ${given}, all ${all}`);
  }
  if (srv.size !== local.length) bad.push(`sales ${local.length} / ${srv.size}`);
  const n = await d.db.refunds.count();
  const sn = (await rows<{ n: number; t: number }>(w, 'select count(*)::int n, coalesce(sum(total_sen), 0)::int t from refunds'))[0]!;
  const t = (await d.db.refunds.toArray()).reduce((x, r) => x + r.totalSen, 0);
  if (n !== sn.n || t !== sn.t) bad.push(`refunds ${n}/${t} vs ${sn.n}/${sn.t}`);
  for (const x of await rows<{ e: number; f: number }>(w, `select sh.expected_cash_sen e, (sh.opening_float_sen
      + coalesce((select sum(s.total_sen - s.deposit_sen) from sales s join payment_types t on t.shop_id = s.shop_id and t.id = s.payment_method where t.kind = 'cash' and s.shift_id = sh.id), 0)
      - coalesce((select sum(r.total_sen) from refunds r join payment_types t on t.shop_id = r.shop_id and t.id = r.method where t.kind = 'cash' and r.shift_id = sh.id), 0)
      + coalesce((select sum(case m.kind when 'cash_in' then m.sen else -m.sen end) from cash_movements m where m.shift_id = sh.id), 0))::int f from shifts sh`)) {
    if (x.e !== x.f) bad.push(`shift expected ${x.e}, from the server's records ${x.f}`);
  }
  const stock = await currentStock(d);
  for (const x of await rows<{ variant_id: string; q: number }>(w, 'select variant_id, sum(qty)::int q from stock_movements group by 1')) {
    if (stock[x.variant_id]?.onHand !== x.q) bad.push(`stock ${x.variant_id}: ${stock[x.variant_id]?.onHand} vs ${x.q}`);
  }
  return bad;
}

const shops: ShopOptions[] = [
  { sst: true, sstBp: 800, service: 1000, sstOnService: true, promos: true },
  { sst: false, promos: true },
  { sst: true, sstBp: 600, service: 725, promos: false, tiers: false },
];

describe('honest random days', () => {
  it.each(process.env.C2_SEEDS ? process.env.C2_SEEDS.split(',').map(Number) : [1, 2, 3, 4, 5, 6])('day %i: no flag, no refusal, tablet and server the same', async (seed) => {
    const w = await world(pg(), shops[seed % 3]!);
    const { say, drift } = await day(w, seed * 7919, 70);
    if (process.env.C2_STATS) appendFileSync(process.env.C2_STATS, JSON.stringify({ sales: await w.a.db.sales.count(), refunds: await w.a.db.refunds.count(), credit: await w.a.db.refunds.filter((x) => x.method === 'credit').count(), pre: await w.a.db.preorders.count(), man: await w.a.db.sales.filter((x) => x.summary.manualDiscountSen > 0).count(), promo: await w.a.db.sales.filter((x) => x.summary.promotionDiscountSen > 0).count(), pts: await w.a.db.sales.filter((x) => (x.pointsRedeemed ?? 0) > 0).count(), sc: await w.a.db.sales.filter((x) => (x.summary.serviceChargeSen ?? 0) > 0).count(), tables: await w.a.db.sales.filter((x) => !!x.openOrderId).count(), credSales: await w.a.db.sales.filter((x) => x.paymentMethod === 'credit').count(), vch: await w.a.db.sales.filter((x) => x.summary.voucherDiscountSen > 0).count(), pushed: (await rows<{ n: number }>(w, 'select count(*)::int n from sales'))[0]!.n }) + '\n');
    const out = { problems: await problemText(w.a), flags: await flagText(w), drift, bad: await compare(w), say, left: await w.a.db.outbox.count() };
    expect(out).toEqual({ problems: [], flags: [], drift: [], bad: [], say: [], left: 0 });
  }, 120_000);

  it('the books of a random day balance, and owe members exactly the credit they have', async () => {
    const w = await world(pg(), shops[0]!);
    await day(w, 4242, 70);
    await w.server.query(`insert into app.books_entitlements (shop_id) values ($1) on conflict do nothing`, [DEFAULT_SHOP]);
    const b = { db: w.server, owner: await addUser(w.server, 'owner'), t1: w.ua, t2: w.ub };
    await enable(b, 5);
    expect(await postAll(b)).toBe(0);
    expect(await unbalanced(b)).toEqual([]);
    const owed = (await rows<{ n: number }>(w, 'select coalesce(sum(credit_balance_sen), 0)::int n from members'))[0]!.n;
    expect(owed).toBeGreaterThan(0);
    expect(-(await balance(b, 'store_credit'))).toBe(owed);
    expect(await balance(b, 'suspense')).toBe(0);
  }, 120_000);
});
