import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CartInput, CartLineInput } from '../../../src/domain';
import { quickAddMember } from '../../../src/counter/services/members';
import { collectAndPay, collectCart, createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { saveReservation, takeDeposit } from '../../../src/counter/services/reservations';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, editShiftCash, openShift } from '../../../src/counter/services/shift';
import { DEFAULT_SHOP, sharedServer } from '../../server/harness';
import { flagText, PIN, problemText, pull, push, rows, world, type World } from '../attack/c2-kit';

/* Honest days through the real tablet services and the real server functions: the owner is told nothing. */
const pg = sharedServer();
const cart = (lines: Array<Partial<CartLineInput> & { variantId: string }>, method: string | null = 'cash'): CartInput => ({
  lines: lines.map((l, i) => ({ lineId: `l${i}`, qty: 1, manualDiscount: null, ...l })), cartManualDiscount: null, voucherCode: null, paymentMethod: method,
});
const open = async (o = {}) => {
  const w = await world(pg(), o);
  await openShift(w.a, w.cashier, 10_000);
  return w;
};
const sell = (w: World, c: CartInput) =>
  completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: c, tenderedSen: c.paymentMethod === 'cash' ? 1_000_000 : null });
const pickup = (w: World) => {
  const q = 15 * 60_000;
  return new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString();
};
const order = (w: World, lines: Parameters<typeof cart>[0], paid: boolean) =>
  createPreorder(w.a, {
    requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: pickup(w),
    cart: cart(lines, paid ? 'cash' : null), payment: paid ? { tenderedSen: 1_000_000 } : 'later',
  });
const clean = async (w: World) => {
  await push(w);
  expect({ problems: await problemText(w.a), flags: await flagText(w), left: await w.a.db.outbox.count() })
    .toEqual({ problems: [], flags: [], left: 0 });
};
/** Every promotion kind of the test shop, on one bill and on its own. */
const promoBills: Array<Parameters<typeof cart>[0]> = [
  [{ variantId: 'giftboxM', qty: 3 }],
  [{ variantId: 'muffin', qty: 7 }],
  [{ variantId: 'cake6', qty: 2 }, { variantId: 'milk', qty: 3 }],
  [{ variantId: 'croissant', qty: 5 }, { variantId: 'muffin', qty: 3 }],
  [{ variantId: 'croissant', qty: 4 }, { variantId: 'milk', qty: 5 }],
  [{ variantId: 'cake8', qty: 2 }],
  [{ variantId: 'cake8' }, { variantId: 'giftboxM' }, { variantId: 'muffin', qty: 9 }, { variantId: 'cake6', qty: 3 }, { variantId: 'milk', qty: 4 }, { variantId: 'croissant', qty: 6 }],
];

describe('an honest day raises no alert', () => {
  it('a shift with cash of every kind, closed offline, sent late, then corrected by the owner', async () => {
    const w = await open({ sst: true });
    const { sale } = await sell(w, cart([{ variantId: 'muffin', qty: 3 }]));
    await sell(w, cart([{ variantId: 'muffin' }], 'card'));
    await addCashMovement(w.a, w.cashier, 'cash_in', 2000, 'change', randomUUID());
    await addCashMovement(w.a, w.cashier, 'cash_out', 500, 'ice', randomUUID());
    const booking = await saveReservation(w.a, { staffId: w.manager, tableId: 't1', name: 'Tan', phone: '', partySize: 4, at: pickup(w), note: '' });
    await takeDeposit(w.a, { id: booking.id, staffId: w.manager, sen: 5000, method: 'cash' });
    const line = (await w.a.db.saleLines.where('saleId').equals(sale.id).toArray())[0]!;
    await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'cash', lines: [{ saleLineId: line.id, qty: 1, restock: true }] });
    w.a.advance(7 * 3_600_000);
    const closed = await closeShift(w.a, w.cashier, 20_000);
    await clean(w);
    w.a.advance(60_000);
    await editShiftCash(w.a, PIN.owner, closed.id, { openingFloatSen: 11_000 });
    await clean(w);
  });

  it('sales with every kind of promotion, sent after the owner changed them and switched the campaign off', async () => {
    const w = await open({ promos: true });
    for (const bill of promoBills) await sell(w, cart(bill, 'card'));
    expect((await w.a.db.sales.toArray()).filter((s) => s.summary.promotionDiscountSen > 0).length).toBeGreaterThan(4);
    await rows(w, `update promotions set rule = rule || '{"bp": 1, "sen": 99999999}', optional_settings = '{"maxSets": 1, "capSen": 1}', updated_at = now()`);
    await rows(w, `update campaigns set active = false, updated_at = now()`);
    await clean(w);
  });

  it('pre-orders with promotions: keyed in, paid later, paid at once, handed over', async () => {
    const w = await open({ promos: true });
    for (const bill of promoBills) await order(w, bill, false);
    await clean(w);
    await pull(w);
    for (const p of await w.a.db.preorders.toArray()) {
      w.a.advance(1000);
      await collectAndPay(w.a, { requestId: randomUUID(), staffId: w.cashier, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'cash' }, tenderedSen: 1_000_000 });
    }
    await clean(w);
    await order(w, [{ variantId: 'muffin', qty: 3 }, { variantId: 'cake8' }], true);
    await clean(w);
    const paid = (await w.a.db.preorders.toArray()).find((p) => p.status !== 'collected')!;
    await setPreorderStatus(w.a, { staffId: w.cashier, preorderId: paid.id, to: 'collected', expectedVersion: paid.version });
    await clean(w);
  });
});

describe("a member's points", () => {
  it('the answer to a sale says what the server counted, and expired points are not taken again by part refunds', async () => {
    const w = await open();
    const { member } = await quickAddMember(w.a, { name: 'Aisyah', phone: '012-345 6789' });
    const { sale } = await sell(w, { ...cart([{ variantId: 'misc', openPriceSen: 5_000, qty: 2 }], 'card'), memberId: member.id });
    await clean(w);
    const [first] = await rows<{ result: Record<string, unknown> }>(w, `select result from sync_actions where kind = 'sale'`);
    expect(first!.result.loyalty).toEqual({ points_earned: 700, points_redeemed: 0, credit_used_sen: 0 });
    // 700 earned, 200 spent, the other 500 expire.
    await w.server.exec(`insert into points_ledger (id, shop_id, member_id, request_id, kind, points, note)
      select 'spent', shop_id, id, 'spent', 'adjust', -200, 'x' from members`);
    await w.server.exec(`set session_replication_role = replica; update points_ledger set created_at = now() - interval '40 days', expires_at = case when expires_at is null then null else now() - interval '1 day' end; set session_replication_role = origin`);
    await rows(w, `select app.expire_points_members($1::uuid, null)`, [DEFAULT_SHOP]);
    const balance = async () => (await rows<{ p: number }>(w, 'select points_balance p from members'))[0]!.p;
    expect(await balance()).toBe(0);
    const line = (await w.a.db.saleLines.where('saleId').equals(sale.id).toArray())[0]!;
    for (let i = 0; i < 2; i++) {
      w.a.advance(1000);
      await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'card', lines: [{ saleLineId: line.id, qty: 1, restock: true }] });
      await push(w);
    }
    // Only the 200 the member had spent are owed.
    expect(await balance()).toBe(-200);
  });
});
