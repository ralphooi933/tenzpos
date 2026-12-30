import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { priceCart, type CartInput } from '../../../src/domain';
import { loadPricingContext } from '../../../src/counter/services/catalog';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Attack: ONE honest tablet, a member, and a bad connection. Each test asserts the CORRECT behaviour. */
const sharedPg = sharedServer();
let server: PGlite;
let a: ReturnType<typeof testDeps>;
let user: string;
let staff: string;
let m: string;
const OWNER_PIN = '111111';

const cart = (over: Partial<CartInput> = {}): CartInput => ({
  lines: [{ lineId: 'l1', variantId: 'cake6', qty: 1, manualDiscount: null }],
  cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', memberId: m, ...over,
});
const sell = (requestId: string, over: Partial<CartInput> = {}) => completeSale(a, { requestId, staffId: staff, cart: cart(over), tenderedSen: null });
const push = () => pushOutbox(a, pgliteTransport(server, user), 'T1');
const pull = () => pullChanges(a, pgliteTransport(server, user));
const serverSales = async () => (await server.query<{ n: number }>(`select count(*)::int n from sales`)).rows[0]!.n;

beforeEach(async () => {
  server = sharedPg();
  a = { ...testDeps(), newId: () => randomUUID() } as typeof a;
  staff = (await seedDemo(a)).staffIds[0]!;
  user = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, a.db);
  // 10 points per RM1, 100 points = RM1.
  await server.exec(`insert into loyalty_settings (id, enabled, earn_points_per_rm, redeem_points_per_rm, min_redeem_points) values ('loyalty', true, 10, 100, 100)`);
  await pull();
  await openShift(a, staff, 10000);
  m = (await quickAddMember(a, { name: 'Aisyah', phone: '012-345 6789' })).member.id;
  await push();
  await pull();
});

describe('points and credit the tablet shows are ones the server will honour', () => {
  it('offline: points of a refunded sale are not spendable, so the next sale is not refused', async () => {
    const s1 = await sell('s1');
    const earned = s1.sale.pointsEarned!;
    expect(earned).toBeGreaterThanOrEqual(100);
    await refundSale(a, {
      requestId: 'r1', staffId: staff, ownerPin: OWNER_PIN, saleId: s1.sale.id, reason: 'wrong cake',
      lines: s1.lines.map((l) => ({ saleLineId: l.id, qty: l.qty, restock: true })),
    });
    const shown = (await memberView(a, m))!.pointsAvailable;
    if (shown >= 100) await sell('s2', { redeemPoints: 100, pointsDiscountSen: 100 });
    const r = await push();
    expect({ shown, problems: r.problems }).toEqual({ shown: 0, problems: 0 });
  });
  it('offline: a voided sale gives back the points it spent', async () => {
    await server.exec(`insert into points_ledger (id, member_id, request_id, kind, points) values ('g', '${m}', 'g', 'adjust', 100)`);
    await pull();
    const s1 = await sell('s1', { redeemPoints: 100, pointsDiscountSen: 100 });
    await voidSale(a, { requestId: 'v1', staffId: staff, ownerPin: OWNER_PIN, saleId: s1.sale.id });
    expect((await memberView(a, m))!.pointsAvailable).toBe(100);
  });
  it('store credit spent, sent, and the connection drops before the pull: it cannot be spent again', async () => {
    const ctx = await loadPricingContext(a);
    const total = priceCart(cart(), ctx).totalSen;
    await topUpCredit(a, { memberId: m, amountSen: total, method: 'card', staffId: staff, requestId: 't1' });
    await push();
    await pull();
    await sell('c1', { paymentMethod: 'credit' });
    expect((await push()).problems).toBe(0); // the server has it; the pull that would lower the balance never comes
    const again = await sell('c2', { paymentMethod: 'credit' }).then(() => 'sold', () => 'refused');
    const r = await push();
    expect({ again, problems: r.problems, sales: await serverSales() }).toEqual({ again: 'refused', problems: 0, sales: 1 });
  });
});

describe('a cash top-up is one thing', () => {
  it('if the tablet stops half way, the drawer is not told of cash for credit nobody got', async () => {
    const add = a.db.memberTopups.add.bind(a.db.memberTopups);
    (a.db.memberTopups as unknown as { add: unknown }).add = () => { throw new Error('tablet died'); };
    await topUpCredit(a, { memberId: m, amountSen: 5000, method: 'cash', staffId: staff, requestId: 't1' }).catch(() => undefined);
    (a.db.memberTopups as unknown as { add: unknown }).add = add;
    expect(await a.db.memberTopups.count()).toBe(0);
    expect(await a.db.cashMovements.count()).toBe(0);
  });
  it('by a cashier whose role has no cash in/out, it is refused on the tablet or both halves reach the server', async () => {
    const role = { id: 'r-sell', name: 'Seller', permissions: ['sell'], maxDiscountPct: 0, preset: null };
    await server.exec(`insert into shop_roles (id, name, permissions) values ('r-sell', 'Seller', '{sell}'); update staff set role_id = 'r-sell' where id = '${staff}'`);
    await a.db.roles.put(role as never);
    await a.db.staff.update(staff, { roleId: 'r-sell' });
    await topUpCredit(a, { memberId: m, amountSen: 5000, method: 'cash', staffId: staff, requestId: 't1' }).catch(() => undefined);
    await push();
    const n = async (t: string) => (await server.query<{ n: number }>(`select count(*)::int n from ${t}`)).rows[0]!.n;
    expect(await n('credit_ledger')).toBe(await n('cash_movements'));
  });
});

describe('tablet and server agree', () => {
  it('earn and redeem figures match over many amounts and tiers', async () => {
    await server.exec(`insert into member_tiers (id, name, min_spend_sen, multiplier_bp) values ('s', 'Silver', 0, 13750)`);
    await pull();
    for (let i = 0; i < 6; i++) {
      const avail = (await memberView(a, m))!.pointsAvailable;
      const pts = avail >= 137 ? 137 : 0;
      const { sale } = await sell(`q${i}`, pts ? { redeemPoints: pts, pointsDiscountSen: 137 } : {});
      expect((await push()).problems).toBe(0);
      await pull();
      const row = (await server.query<{ e: number }>(`select points_earned e from sales where id = $1`, [sale.id])).rows[0]!;
      expect(row.e).toBe(sale.pointsEarned);
      expect((await memberView(a, m))!.pointsAvailable).toBe(sale.loyaltyReceipt!.pointsBalance);
    }
  });
});
