import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cancelPreorder, createPreorder } from '../../../src/counter/services/preorders';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { bindDevice } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { sharedServer } from '../../server/harness';
import { pgliteTransport } from '../sync/pgliteTransport';
import { PIN, problemText, push, rows, world, type World } from './c2-kit';

/* Attack: a tablet that has sales is signed in to another tablet login of the same shop (T1's tablet becomes T2). */
const pg = sharedServer();
const one = (method: string) => ({ lines: [{ lineId: 'l', variantId: 'muffin', qty: 2, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: method });
const sell = (w: World) => completeSale(w.a, { requestId: randomUUID(), staffId: w.cashier, cart: one('cash'), tenderedSen: 10_000 });
const move = async (w: World) => {
  const client = { auth: { signInWithPassword: vi.fn(async () => ({ data: {}, error: null })), signOut: vi.fn(async () => ({ error: null })) } } as unknown as SupabaseClient;
  await bindDevice(w.a, client, { url: 'https://x.supabase.co', anonKey: 'anon', email: 't2@shop.test', password: 'pw' }, pgliteTransport(w.server, w.ub));
  expect((await w.a.db.settings.get('settings'))!.deviceId).toBe('T2');
};
const send = (w: World) => pushOutbox(w.a, pgliteTransport(w.server, w.ub), 'T2');

describe('a tablet moved to another login', () => {
  // The server takes a refund only from the login that made the sale, so the tablet now says so
  // before any cash is handed back, instead of sending a refund that can only be refused.
  it('a refund of a sale made under the old login is refused before any cash is handed back', async () => {
    const w = await world(pg());
    const s = await openShift(w.a, w.cashier, 10_000);
    const { sale, lines } = await sell(w);
    await closeShift(w.a, w.cashier, 10_000 + sale.summary.totalSen);
    expect(s.id).toBeTruthy();
    await push(w);
    await move(w);
    await openShift(w.a, w.cashier, 10_000);
    await expect(refundSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id, reason: 'x', method: 'cash', lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: false }] })).rejects.toThrow(/made on tablet login T1/);
    await expect(voidSale(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, saleId: sale.id })).rejects.toThrow(/tablet login T1/);
    expect(await w.a.db.refunds.count()).toBe(0);
    await send(w);
    expect(await problemText(w.a)).toEqual([]);
  });

  // The move itself is refused while a shift is open.
  it('does not move while a shift is open, and moves once it is closed', async () => {
    const w = await world(pg());
    await openShift(w.a, w.cashier, 10_000);
    const { sale } = await sell(w);
    await push(w);
    await expect(move(w)).rejects.toThrow(/Close the shift first/);
    expect((await w.a.db.settings.get('settings'))!.deviceId).toBe('T1');
    await closeShift(w.a, w.cashier, 10_000 + sale.summary.totalSen);
    await push(w);
    await move(w);
    expect(await problemText(w.a)).toEqual([]);
    expect(await rows(w, `select count(*)::int n from shifts where closed_at is not null`)).toEqual([{ n: 1 }]);
  });

  // Refused on the tablet, with the way that does work (the back office).
  it('a pre-order taken before the move is not cancelled or paid back here', async () => {
    const w = await world(pg());
    const s = await openShift(w.a, w.cashier, 10_000);
    const q = 15 * 60_000;
    await createPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, customerName: 'Siti', phone: '0123456789', notes: '', pickupAt: new Date(Math.ceil((w.a.now().getTime() + 5 * 3_600_000) / q) * q).toISOString(), cart: one('cash'), payment: { tenderedSen: 10_000 } });
    await push(w);
    const paid = (await w.a.db.sales.toArray())[0]!.summary.totalSen;
    await closeShift(w.a, w.cashier, 10_000 + paid);
    expect(s.id).toBeTruthy();
    await push(w);
    await move(w);
    await openShift(w.a, w.cashier, 10_000);
    const preorderId = (await w.a.db.preorders.toArray())[0]!.id;
    await expect(cancelPreorder(w.a, { requestId: randomUUID(), staffId: w.cashier, ownerPin: PIN.owner, preorderId, reason: 'x' })).rejects.toThrow(/back office/);
    expect(await w.a.db.refunds.count()).toBe(0);
    await send(w);
    expect(await problemText(w.a)).toEqual([]);
  });
});
