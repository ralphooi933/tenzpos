import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { cancelUnpaidPreorder, collectAndPay, collectCart, createPreorder } from '../../../src/counter/services/preorders';
import { openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { fromServerRow, toServer } from '../../../src/counter/sync/mapping';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let aina: string;

const rows = async <R>(sql: string, params: unknown[] = []): Promise<R[]> => (await server.query<R>(sql, params)).rows;
const count = async (sql: string): Promise<number> => (await rows<{ n: number }>(`select count(*)::int as n from (${sql}) q`))[0]!.n;

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T; // the server's idempotency keys are uuids
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await openShift(deps, aina, 10000);
  expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, stoppedBy: 'done' });
});

const unpaidOrder = (requestId = 'po-1') =>
  createPreorder(deps, {
    requestId, staffId: aina, customerName: 'Siti', phone: '0123456789', pickupAt: '2026-11-21T02:00:00.000Z', notes: '',
    cart: cartOf([{ variantId: 'cake6', qty: 2 }, { variantId: 'croissant', qty: 1 }], null), payment: 'later',
  });

describe('unpaid pre-orders over the wire', () => {
  it('maps frozen lines to snake_case and back', async () => {
    const p = await unpaidOrder();
    const { payload } = toServer({ kind: 'preorder', preorder: p, movements: [] }, 'T1');
    const wire = payload.preorder as Record<string, unknown>;
    expect(wire.sale_id).toBeNull();
    expect(wire.due_sen).toBe(14050);
    expect(wire.frozen_lines).toEqual([
      { line_id: 'L1', variant_id: 'cake6', qty: 2, unit_price_sen: 6800, promotion_id: null, promotion_discount_sen: 0 },
      { line_id: 'L2', variant_id: 'croissant', qty: 1, unit_price_sen: 450, promotion_id: null, promotion_discount_sen: 0 },
    ]);
    const back = fromServerRow('preorders', { ...wire, updated_at: p.updatedAt, created_at: p.createdAt, cancelled_at: null });
    expect(back).toEqual({ ...p });
  });

  it('pushes the order, and a pull brings back exactly the same row', async () => {
    const p = await unpaidOrder();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, problems: 0 });
    expect((await rows('select status, sale_id, due_sen from preorders'))[0]).toEqual({ status: 'open', sale_id: null, due_sen: 14050 });
    await pullChanges(deps, pgliteTransport(server, device));
    expect(await deps.db.preorders.get(p.id)).toEqual(p);
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });

  it('Collect & pay: a response lost after commit, then retried, makes one sale and one set of movements', async () => {
    const p = await unpaidOrder();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1 });
    await deps.db.variants.update('cake6', { priceSen: 9900 }); // the catalog moved on
    const r = await collectAndPay(deps, {
      requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'duitnow' }, tenderedSen: null,
    });
    expect(r.sale.summary.totalSen).toBe(14050);

    // The first push commits but the answer is lost; the retry gets 'duplicate'.
    const flaky = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 1 });
    expect(await pushOutbox(deps, flaky, 'T1')).toMatchObject({ pushed: 0, stoppedBy: 'transient' });
    expect(await deps.db.outbox.count()).toBe(1);
    expect(await pushOutbox(deps, flaky, 'T1')).toMatchObject({ pushed: 1, problems: 0, stoppedBy: 'done' });
    expect(await deps.db.outbox.count()).toBe(0);

    expect(await count(`select 1 from sales where source = 'preorder'`)).toBe(1);
    expect(await count(`select 1 from stock_movements where type = 'preorder_collect'`)).toBe(2);
    expect(
      (await rows('select status, sale_id, frozen_lines, due_sen, version from preorders'))[0],
    ).toEqual({ status: 'collected', sale_id: r.sale.id, frozen_lines: null, due_sen: null, version: 2 });
    expect(await count('select 1 from owner_flags')).toBe(0);
    expect(await count('select 1 from sales')).toBe(1);

    // Server and tablet agree after a pull, and the order is still collected.
    await pullChanges(deps, pgliteTransport(server, device));
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: 'collected', saleId: r.sale.id, version: 2 });
    expect(await deps.db.syncConflicts.count()).toBe(0);
    expect((await currentStock(deps)).cake6).toMatchObject({ onHand: -2, reserved: 0 });
  });

  it('a pull that arrives while the Collect & pay sale is still queued does not undo it', async () => {
    const p = await unpaidOrder();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1 });
    await collectAndPay(deps, {
      requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null,
    });
    await pullChanges(deps, pgliteTransport(server, device)); // the server still has the open order
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: 'collected', version: 2 });
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });

  it('cancelling an unpaid order reaches the server with who and why, and raises the owner flag', async () => {
    const p = await unpaidOrder();
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1 });
    await cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: 'customer cancelled' });
    expect(await pushOutbox(deps, pgliteTransport(server, device), 'T1')).toMatchObject({ pushed: 1, problems: 0 });
    expect((await rows('select status, cancel_reason, cancelled_by, due_sen from preorders'))[0]).toEqual({
      status: 'cancelled', cancel_reason: 'customer cancelled', cancelled_by: aina, due_sen: 14050,
    });
    expect(await rows(`select kind from owner_flags`)).toEqual([{ kind: 'unpaid_order_cancelled' }]);
    await pullChanges(deps, pgliteTransport(server, device));
    expect(await deps.db.preorders.get(p.id)).toMatchObject({ status: 'cancelled', cancelledBy: aina, cancelReason: 'customer cancelled' });
  });
});
