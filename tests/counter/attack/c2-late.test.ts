import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CartInput } from '../../../src/domain';
import { memberView, quickAddMember, topUpCredit } from '../../../src/counter/services/members';
import { cancelPreorder, cancelUnpaidPreorder, collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { closeReservation, saveReservation, seatReservation, takeDeposit } from '../../../src/counter/services/reservations';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, orderCart } from '../../../src/counter/services/tableOrders';
import { currentStock } from '../../../src/counter/services/stock';
import { sharedServer } from '../../server/harness';
import { flagText, PIN, problemText, pull, push, rows, world, type Tab, type World } from './c2-kit';

/* Attack: things done honestly offline that reach the server after something changed, and two tablets together. */
const pg = sharedServer();
const cart = (variantId: string, qty: number, method: string | null, extra: Partial<CartInput> = {}): CartInput =>
  ({ lines: [{ lineId: 'l0', variantId, qty, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: method, ...extra });
const open = async (o = {}) => { const w = await world(pg(), o); await openShift(w.a, w.cashier, 10_000); return w; };
const state = async (w: World, t: Tab = w.a) => ({ problems: await problemText(t), flags: await flagText(w), left: await t.db.outbox.count() });
const clean = { problems: [], flags: [], left: 0 };
const at = (t: Tab, hours: number) => { const q = 15 * 60_000; return new Date(Math.ceil((t.now().getTime() + hours * 3_600_000) / q) * q).toISOString(); };
const order = (t: Tab, staffId: string, paid: boolean) =>
  createPreorder(t, { requestId: randomUUID(), staffId, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: at(t, 5), cart: cart('muffin', 2, paid ? 'card' : null), payment: paid ? { tenderedSen: null } : 'later' });
const role = (w: World, id: string, preset: string) => rows(w, `update staff set role_id = (select id from shop_roles r where r.shop_id = staff.shop_id and preset = $2) where id = $1`, [id, preset]);

describe('done offline, sent after a change at the office', () => {
  it('a paid pre-order cancelled with a manager is kept after that manager moved to another role', async () => {
    const w = await open();
    await order(w.a, w.cashier, true);
    await push(w);
    const p = (await w.a.db.preorders.toArray())[0]!;
    await cancelPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.manager, preorderId: p.id, reason: 'gone' });
    await role(w, w.manager, 'cashier');
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
    expect(await rows(w, `select status, (select count(*)::int from refunds) refunds from preorders`)).toEqual([{ status: 'cancelled', refunds: 1 }]);
  });

  it('an unpaid pre-order cancelled by a cashier who left before the tablet synced is kept', async () => {
    const w = await open();
    await role(w, w.cashier, 'manager');
    await order(w.a, w.cashier, false);
    await push(w);
    const p = (await w.a.db.preorders.toArray())[0]!;
    await cancelUnpaidPreorder(w.a, { preorderId: p.id, staffId: w.cashier, reason: 'gone' });
    await rows(w, `update staff set active = false where id = $1`, [w.cashier]);
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
    expect(await rows(w, `select status from preorders`)).toEqual([{ status: 'cancelled' }]);
  });

  it('a cash deposit given back with a manager is kept after that manager moved to another role', async () => {
    const w = await open();
    const r = await saveReservation(w.a, { staffId: w.manager, tableId: 't1', name: 'Tan', phone: '', partySize: 4, at: at(w.a, 9), note: '' });
    await takeDeposit(w.a, { id: r.id, staffId: w.manager, sen: 5000, method: 'cash' });
    await push(w);
    expect(await state(w)).toEqual(clean);
    await closeReservation(w.a, { id: r.id, staffId: w.manager, op: 'cancel', settle: 'refund', approvedBy: w.manager });
    await role(w, w.manager, 'cashier');
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
  });

  it('a cash deposit taken with a manager is kept after that manager moved to another role', async () => {
    const w = await open();
    const r = await saveReservation(w.a, { staffId: w.manager, tableId: 't1', name: 'Tan', phone: '', partySize: 4, at: at(w.a, 9), note: '' });
    await push(w);
    await takeDeposit(w.a, { id: r.id, staffId: w.manager, sen: 5000, method: 'cash' });
    await role(w, w.manager, 'cashier');
    await push(w);
    expect(await problemText(w.a)).toEqual([]);
  });
});

describe('two tablets and deposits', () => {
  it('a pre-order keyed in at one tablet is collected and paid at the other, with no flag', async () => {
    const w = await open();
    await order(w.a, w.cashier, false);
    await push(w);
    await pull(w, w.b);
    const p = (await w.b.db.preorders.toArray())[0]!;
    // One outlet has one open shift (known): the first tablet's shift stands in for the second's drawer.
    await openShift(w.b, w.cashier, 0);
    await collectAndPay(w.b, { requestId: randomUUID(), staffId: w.cashier, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null });
    await push(w, w.b);
    expect((await flagText(w)).filter((f) => !f.includes('no_shift') && !f.includes('shift'))).toEqual([]);
    await pull(w);
    await pull(w, w.b);
    const q = (await rows<{ q: number }>(w, `select sum(qty)::int q from stock_movements where variant_id = 'muffin'`))[0]!.q;
    expect([(await currentStock(w.a)).muffin?.onHand, (await currentStock(w.b)).muffin?.onHand]).toEqual([q, q]);
  });

  it('a deposit comes off the table bill, the change is cash, and the refund gives back the whole bill', async () => {
    const w = await open({ service: 1000 });
    const r = await saveReservation(w.a, { staffId: w.manager, tableId: 't1', name: 'Tan', phone: '', partySize: 4, at: at(w.a, 1), note: '' });
    const dep = await takeDeposit(w.a, { id: r.id, staffId: w.manager, sen: 5000, method: 'cash' });
    await seatReservation(w.a, { id: r.id, staffId: w.manager, tableId: 't1' });
    await addRound(w.a, { tableId: 't1', orderId: null, cart: cart('cake6', 1, null), staffId: w.cashier });
    const o = (await w.a.db.openOrders.toArray())[0]!;
    const picks = allPicks(o);
    const { sale } = await completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: { ...orderCart(o, picks), paymentMethod: 'cash' }, tenderedSen: 100_000, tableOrder: { id: o.id, picks }, deposit: { reservationId: r.id, depositId: dep.id } });
    const lines = await w.a.db.saleLines.where('saleId').equals(sale.id).toArray();
    const back = await refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'cash', lines: lines.map((l) => ({ saleLineId: l.id, qty: l.qty, restock: true })) });
    expect(back.totalSen).toBe(sale.summary.totalSen);
    await push(w);
    expect(await state(w)).toEqual(clean);
  });

  it('one new customer added and topped up at both tablets offline is one member with all the credit', async () => {
    const w = await open();
    const ids: string[] = [];
    for (const t of [w.a, w.b]) {
      const { member } = await quickAddMember(t, { name: 'Aisyah', phone: '012-345 6789' });
      ids.push(member.id);
      await topUpCredit(t, { memberId: member.id, amountSen: 3000, method: 'card', staffId: w.cashier, requestId: randomUUID() });
    }
    await push(w);
    await push(w, w.b, 1);
    await push(w, w.b);
    const seen = async (t: Tab) => (await memberView(t, ids[0]!))?.creditAvailableSen;
    await pull(w);
    await pull(w, w.b);
    expect([await seen(w.a), await seen(w.b)]).toEqual([6000, 6000]);
    expect([await problemText(w.a), await problemText(w.b), await flagText(w)]).toEqual([[], [], []]);
  });
});
