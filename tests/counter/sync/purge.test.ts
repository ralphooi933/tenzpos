import { createHmac, randomUUID } from 'node:crypto';
import { deriveProofKey } from '../../../src/shared/pinHash';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { seedDemo } from '../../../src/counter/db/seed';
import { createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, getOpenShift, openShift } from '../../../src/counter/services/shift';
import { currentStock, stockIn } from '../../../src/counter/services/stock';
import { pullChanges } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { applyHistoryPurge } from '../../../src/counter/sync/purge';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, as, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

/*
 * Tablet side: after the owner's purge on the server, the tablet applies the same
 * rules and ends with the same sales, the same on-hand stock and an intact open shift and open
 * pre-order. The cutoff is 2026-11-20 00:00 MYT.
 */

const OWNER_PIN = '111111';
const BEFORE = '2026-11-20';
const DAY = 86_400_000;
type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let owner: string;
let aina: string;
let ownerStaff: string;
let ids: { s0: string; s1: string; s2: string; s3: string; preOpenSale: string; preCollSale: string };

const transport = () => pgliteTransport(server, device);
const pull = () => pullChanges(deps, transport());
const push = () => pushOutbox(deps, transport(), 'T1');

const sharedPg = sharedServer();
beforeEach(async () => {
  deps = { ...testDeps('2026-11-17T01:00:00Z'), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  owner = await addUser(server, 'owner');
  await seedServerFromDexie(server, deps.db);
  ownerStaff = (await deps.db.staff.toArray()).find((s) => s.role === 'owner')!.id;
  await pull();
  ids = await tabletHistory();
});

const sell = async (requestId: string, variantId: string, qty: number) =>
  (await completeSale(deps, {
    requestId, staffId: aina,
    cart: { lines: [{ lineId: 'l1', variantId, qty, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'card' },
    tenderedSen: null,
  }));

/** Three trading days on the tablet, then everything pushed. Returns the sale ids. */
async function tabletHistory() {
  // Day 0 (17 Nov): a shift of its own, entirely before the cutoff.
  await openShift(deps, aina, 10_000);
  await stockIn(deps, { requestId: 'in-1', staffId: aina, variantId: 'croissant', qty: 40, source: 'baked' });
  await stockIn(deps, { requestId: 'in-2', staffId: aina, variantId: 'muffin', qty: 20, source: 'baked' });
  await stockIn(deps, { requestId: 'in-3', staffId: aina, variantId: 'cake6', qty: 6, source: 'baked' });
  await stockIn(deps, { requestId: 'in-4', staffId: aina, variantId: 'giftboxM', qty: 6, source: 'baked' });
  const s0 = await sell('sale-0', 'muffin', 2);
  await addCashMovement(deps, aina, 'cash_out', 500, 'ice', 'cash-0');
  await closeShift(deps, aina, 9_500);
  // Day 1 (18 Nov): a sale refunded now (before the cutoff), one refunded later, two pre-orders.
  deps.advance(DAY);
  await openShift(deps, aina, 10_000);
  const s1 = await sell('sale-1', 'croissant', 2);
  const s2 = await sell('sale-2', 'muffin', 1);
  await refundSale(deps, {
    requestId: 'refund-2', staffId: aina, ownerPin: OWNER_PIN, saleId: s2.sale.id, reason: 'changed mind',
    lines: [{ saleLineId: s2.lines[0]!.id, qty: 1, restock: true }],
  });
  const pickupAt = new Date(deps.now().getTime() + 6 * 3_600_000).toISOString();
  const preOpen = await createPreorder(deps, {
    requestId: 'po-open', staffId: aina, customerName: 'Mei', phone: '0123', pickupAt, notes: '',
    cart: poCart([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
  });
  const preColl = await createPreorder(deps, {
    requestId: 'po-coll', staffId: aina, customerName: 'Raj', phone: '0198', pickupAt, notes: '',
    cart: poCart([{ variantId: 'giftboxM', qty: 1 }], 'card'), payment: { tenderedSen: null },
  });
  const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: preColl.id, to: 'ready', expectedVersion: 1 });
  await setPreorderStatus(deps, { staffId: aina, preorderId: preColl.id, to: 'collected', expectedVersion: ready.version });
  await closeShift(deps, aina, 10_000);
  // Day 4 (21 Nov): the open shift, a new sale, and a refund of day 1's sale 1.
  deps.advance(3 * DAY);
  await openShift(deps, aina, 10_000);
  const s3 = await sell('sale-3', 'croissant', 1);
  await refundSale(deps, {
    requestId: 'refund-1', staffId: aina, ownerPin: OWNER_PIN, saleId: s1.sale.id, reason: 'late complaint',
    lines: [{ saleLineId: s1.lines[0]!.id, qty: 1, restock: true }],
  });
  expect((await push()).problems).toBe(0);
  await pull();
  return { s0: s0.sale.id, s1: s1.sale.id, s2: s2.sale.id, s3: s3.sale.id, preOpenSale: preOpen.saleId!, preCollSale: preColl.saleId! };
}

const report = (pending: number, problems: number) =>
  transport().rpc('sync_report', { p: { pending, problems } });
const serverPurge = async (): Promise<unknown> => {
  // The owner's PIN proof, as the History screen makes it.
  const key = (await deriveProofKey(OWNER_PIN, (await deps.db.staff.get(ownerStaff))!.pin))!;
  await server.query(
    `insert into staff_approval_keys (shop_id, staff_id, key) select shop_id, id, decode($2, 'hex') from staff where id = $1
     on conflict (shop_id, staff_id) do update set key = excluded.key`, [ownerStaff, Buffer.from(key).toString('hex')]);
  const proof = createHmac('sha256', key).update(`tzpurge|purge-1|${BEFORE}|${ownerStaff}`).digest('hex');
  return as(server, owner, async (tx) =>
    (await tx.query<{ r: unknown }>(`select bo_delete_history($1::jsonb) as r`, [
      JSON.stringify({ request_id: 'purge-1', before_date: BEFORE, confirm: `DELETE HISTORY BEFORE ${BEFORE}`, staff_id: ownerStaff, proof }),
    ])).rows[0]!.r,
  );
};
const sorted = (a: string[]) => [...a].sort();
const serverIds = async (table: string) => sorted((await server.query<{ id: string }>(`select id from ${table}`)).rows.map((r) => r.id));
const serverOnHand = async (): Promise<Record<string, number>> =>
  Object.fromEntries(
    (await server.query<{ variant_id: string; on_hand: number }>(`select variant_id, on_hand from stock_levels`)).rows.map((r) => [r.variant_id, r.on_hand]),
  );
const tabletOnHand = async (): Promise<Record<string, number>> =>
  Object.fromEntries(Object.entries(await currentStock(deps)).map(([k, v]) => [k, v.onHand]));

describe('applying a history purge on the tablet', () => {
  it('leaves the tablet with the server\'s sales, shifts, cash and stock, and keeps what must stay', async () => {
    const stockBefore = await tabletOnHand();
    expect(await serverOnHand()).toMatchObject(stockBefore);
    await report(0, 0);
    await serverPurge();
    await pull();

    expect(sorted((await deps.db.sales.toArray()).map((s) => s.id))).toEqual(await serverIds('sales'));
    // Kept: the sale refunded after the cutoff, the new sale and the open pre-order's payment.
    expect(sorted((await deps.db.sales.toArray()).map((s) => s.id))).toEqual(sorted([ids.s1, ids.s3, ids.preOpenSale]));
    expect(await deps.db.saleLines.where('saleId').anyOf([ids.s0, ids.s2, ids.preCollSale]).count()).toBe(0);
    expect(await deps.db.saleLines.count()).toBe((await server.query(`select 1 from sale_lines`)).rows.length);
    expect(sorted((await deps.db.refunds.toArray()).map((r) => r.id))).toEqual(await serverIds('refunds'));
    expect(sorted((await deps.db.shifts.toArray()).map((s) => s.id))).toEqual(await serverIds('shifts'));
    expect(sorted((await deps.db.cashMovements.toArray()).map((c) => c.id))).toEqual(await serverIds('cash_movements'));
    expect(await getOpenShift(deps)).not.toBeNull();
    // Pre-orders: the finished one is gone (its tombstone came by pull), the open one stays.
    expect((await deps.db.preorders.toArray()).map((p) => p.status)).toEqual(['open']);
    // Stock on hand is exactly what it was, and agrees with the server.
    expect(await tabletOnHand()).toEqual(stockBefore);
    expect(await tabletOnHand()).toMatchObject(await serverOnHand());
    expect(await deps.db.stockMovements.filter((m) => m.createdAt < '2026-11-19T16:00:00.000Z').count()).toBe(0);
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBeUndefined();
  });

  it('is deferred while the outbox has a row, deletes nothing, and applies after the outbox empties', async () => {
    await report(0, 0);
    await serverPurge();
    await sell('sale-4', 'croissant', 1); // queued, not yet pushed
    const salesBefore = (await deps.db.sales.toArray()).length;
    const stockBefore = await tabletOnHand();
    await pull();
    // The carry-forward rows wait with the purge, so the old movements are not counted twice.
    expect(await tabletOnHand()).toEqual(stockBefore);
    expect((await deps.db.sales.toArray()).length).toBe(salesBefore);
    expect(await deps.db.saleLines.where('saleId').equals(ids.s0).count()).toBeGreaterThan(0);
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBe(BEFORE);

    expect((await push()).problems).toBe(0);
    await pull();
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBeUndefined();
    expect(sorted((await deps.db.sales.toArray()).map((s) => s.id))).toEqual(await serverIds('sales'));
    expect(await deps.db.saleLines.where('saleId').equals(ids.s0).count()).toBe(0);
    expect(await getOpenShift(deps)).not.toBeNull();
    expect(await tabletOnHand()).toMatchObject(await serverOnHand());
    expect(await tabletOnHand()).toEqual(stockBefore);
  });

  it('an owner adjustment from before the cutoff is deleted by the server, yet on-hand stays exact while the purge is deferred', async () => {
    await server.query(
      `insert into stock_movements (id, device_id, variant_id, type, qty, created_at, request_id, staff_id, reason)
       values ('adj-old', 'BO', 'croissant', 'adjustment', 5, '2026-11-18T01:00:00Z', 'adj-req', $1, 'count')`,
      [ownerStaff],
    );
    await pull();
    expect(await deps.db.stockMovements.get('adj-old')).toBeDefined();
    await report(0, 0);
    await serverPurge();
    await sell('sale-4', 'croissant', 1); // queued: the purge must wait
    const stockBefore = await tabletOnHand();
    await pull();
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBe(BEFORE);
    expect(await tabletOnHand()).toEqual(stockBefore);
    // Pulling again while it is still deferred changes nothing either.
    await deps.db.meta.put({ key: 'pullCursor', value: 0 });
    await pull();
    expect(await tabletOnHand()).toEqual(stockBefore);

    expect((await push()).problems).toBe(0);
    await pull();
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBeUndefined();
    expect(await tabletOnHand()).toEqual(stockBefore);
    expect(await tabletOnHand()).toMatchObject(await serverOnHand());
  });

  it('applyHistoryPurge answers applied or deferred, and keeps the latest date when deferred twice', async () => {
    await deps.db.outbox.add({ actionId: 'a1', kind: 'shift', recordId: 'x', payload: { kind: 'shift' }, createdAt: deps.now().toISOString() } as never);
    expect(await applyHistoryPurge(deps, '2026-11-19')).toBe('deferred');
    expect(await applyHistoryPurge(deps, '2026-11-20')).toBe('deferred');
    expect(await applyHistoryPurge(deps, '2026-11-18')).toBe('deferred');
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBe('2026-11-20');
    await deps.db.outbox.clear();
    expect(await applyHistoryPurge(deps, '2026-11-18')).toBe('applied');
    // The stored later date is applied too, and cleared.
    expect((await deps.db.meta.get('pendingPurge'))?.value).toBeUndefined();
    expect(await deps.db.saleLines.where('saleId').equals(ids.s0).count()).toBe(0);
  });

  it('ignores a delete of a history_purges row', async () => {
    const t: SyncTransport = {
      rpc: async () => ({ changes: [{ seq: 99999, table: 'history_purges', id: 'gone', op: 'delete', row: null }], cursor: 99999, hasMore: false }),
    };
    const before = await deps.db.sales.count();
    await pullChanges(deps, t);
    expect(await deps.db.sales.count()).toBe(before);
  });
});
