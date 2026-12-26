import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';
import { openLines } from '../../../src/domain';
import { PosDb } from '../../../src/counter/db/schema';
import { seedDemo } from '../../../src/counter/db/seed';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { verifyApproverPin } from '../../../src/counter/services/pin';
import { completeSale } from '../../../src/counter/services/sales';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { addRound, allPicks, assertPayable, moveTable, orderCart, refreshFloor, voidOrderLine } from '../../../src/counter/services/tableOrders';
import { billInput } from '../../../src/counter/services/receipt';
import { formatBillRows } from '../../../src/domain/orderSlip';
import { fullResync } from '../../../src/counter/sync/pull';
import { pushOutbox } from '../../../src/counter/sync/push';
import { addUser, sharedServer } from '../../server/harness';
import { cartOf, testDeps } from '../helpers';

const OWNER_PIN = '111111';
import { pgliteTransport, seedServerFromDexie } from '../sync/pgliteTransport';

/* Stage 5b end to end: a tablet's table order through the outbox to the server and back. */
type T = ReturnType<typeof testDeps>;
let deps: T;
let server: PGlite;
let device: string;
let aina: string;
let table: string;
let table2: string;
const sharedPg = sharedServer();

beforeEach(async () => {
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  await server.exec(`update settings set order_types = '{takeaway,dine_in}', service_charge_bp = 1000`);
  const outlet = (await server.query<{ id: string }>('select id from outlets limit 1')).rows[0]!.id;
  await server.query(`insert into floor_areas (shop_id, id, outlet_id, name) select shop_id, 'a', id, 'Inside' from outlets where id = $1`, [outlet]);
  for (const [id, name] of [['t1', '1'], ['t2', '2']]) {
    await server.query(`insert into dining_tables (shop_id, id, outlet_id, area_id, name) select shop_id, $2, id, 'a', $3 from outlets where id = $1`, [outlet, id, name]);
  }
  [table, table2] = ['t1', 't2'];
  await fullResync(deps, pgliteTransport(server, device));
  await openShift(deps, aina, 10000);
});

const push = async () => {
  const r = await pushOutbox(deps, pgliteTransport(server, device), 'T1');
  expect(r.problems).toBe(0);
  expect(r.stoppedBy).toBe('done');
};
const order = async (id: string) => (await deps.db.openOrders.get(id))!;
const count = async (sql: string) => (await server.query<{ n: number }>(`select count(*)::int as n from (${sql}) q`)).rows[0]!.n;

describe('table orders on the tablet', () => {
  it('sends the whole round after the tablet restarts with it still queued', async () => {
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 3 }], null) });
    const queued = (await deps.db.outbox.toArray()).map((r) => r.payload);
    const name = deps.db.name;
    deps.db.close();
    deps.db = new PosDb(name, { indexedDB, IDBKeyRange });
    await deps.db.open();
    expect((await deps.db.outbox.toArray()).map((r) => r.payload)).toEqual(queued);
    await push();
    expect(await count(`select 1 from open_order_lines where order_id = '${o.id}' and qty = 3`)).toBe(1);
  });

  it('works offline, keeps prices fixed, pays in parts and agrees with the server', async () => {
    const transport = pgliteTransport(server, device);
    expect(await refreshFloor(deps, transport)).toBe(true);
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 3 }], null) });
    await deps.db.variants.update('croissant', { priceSen: 999 });
    await addRound(deps, { tableId: table, orderId: o.id, staffId: aina, cart: cartOf([{ variantId: 'muffin', qty: 1 }], null) });
    const first = (await order(o.id)).lines[0]!;
    expect(first.unitPriceSen).toBe(450);
    await voidOrderLine(deps, { orderId: o.id, lineId: first.id, qty: 1, reason: 'dropped', staffId: aina });
    const bill = formatBillRows(await billInput(deps, await order(o.id), '1'), 32).map((r) => r.text).join('\n');
    expect(bill).toContain('BILL - NOT A RECEIPT');
    expect(bill).toContain('Service charge');

    // Offline, the opening tablet may still take part of the bill.
    await assertPayable(deps, null, await order(o.id));
    const picks = [{ lineId: first.id, qty: 1 }];
    const part = await completeSale(deps, {
      requestId: 'p1', staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks },
      cart: { ...orderCart(await order(o.id), picks), paymentMethod: 'card' },
    });
    expect(part.sale.summary.subtotalSen).toBe(450);
    expect(part.sale.orderType).toBe('dine_in');
    await expect(completeSale(deps, {
      requestId: 'p2', staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks: [{ lineId: first.id, qty: 2 }] },
      cart: { ...orderCart(await order(o.id), [{ lineId: first.id, qty: 2 }]), paymentMethod: 'card' },
    })).rejects.toThrow(/Only 1 left/);

    await push();
    expect(await refreshFloor(deps, transport)).toBe(true);
    expect(openLines(await order(o.id)).map((l) => l.qty)).toEqual([1, 1]);

    await moveTable(deps, transport, await order(o.id), table2, aina);
    expect((await order(o.id)).tableId).toBe(table2);

    const rest = allPicks(await order(o.id));
    await completeSale(deps, {
      requestId: 'p3', staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks: rest },
      cart: { ...orderCart(await order(o.id), rest), paymentMethod: 'card' },
    });
    await push();
    expect(await count(`select 1 from open_orders where status = 'closed'`)).toBe(1);
    expect(await count(`select 1 from sales where cardinality(review_flags) > 0 and 'paid_twice' = any(review_flags)`)).toBe(0);
    await refreshFloor(deps, transport);
    expect(await deps.db.openOrders.where('status').equals('open').count()).toBe(0);
  });

  it('does not close a shift over unpaid tables without a manager, on the tablet and the server', async () => {
    await refreshFloor(deps, pgliteTransport(server, device));
    await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], null) });
    await expect(closeShift(deps, aina, 10000)).rejects.toThrow(/unpaid table orders/);
    const manager = await verifyApproverPin(deps, OWNER_PIN, 'refund');
    await closeShift(deps, aina, 10000, undefined, manager.id);
    await push();
    expect(await count(`select 1 from shifts where closed_at is not null`)).toBe(1);
    // The manager's PIN signs the override, so the owner is not flagged.
    expect(await count(`select 1 from owner_flags where kind = 'shift_open_orders'`)).toBe(0);
  });

  it('prices a table order without promotions, on the bill and at payment', async () => {
    await deps.db.campaigns.put(makeCampaign({ id: 'c1', name: 'Promo', startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-01T00:00:00+08:00' }));
    await deps.db.promotions.put(
      makeCondition('p15', { type: 'percent_off', bp: 1500 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] }, { name: '15% croissant' }),
    );
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 2 }], null) });
    const bill = await billInput(deps, await order(o.id), '1');
    expect(bill.discountSen).toBe(0);
    const picks = allPicks(await order(o.id));
    const paid = await completeSale(deps, {
      requestId: 'promo', staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks },
      cart: { ...orderCart(await order(o.id), picks), paymentMethod: 'card' },
    });
    expect(paid.sale.summary.promotionDiscountSen).toBe(0);
    expect(paid.sale.summary.totalSen).toBe(bill.totalSen);
    // A counter sale still gets it.
    const counter = await completeSale(deps, { requestId: 'c', staffId: aina, tenderedSen: null, cart: cartOf([{ variantId: 'croissant', qty: 2 }]) });
    expect(counter.sale.summary.promotionDiscountSen).toBeGreaterThan(0);
  });

  it('reopens the table order when the sale that paid a part is voided, on the tablet and the server', async () => {
    const transport = pgliteTransport(server, device);
    await refreshFloor(deps, transport);
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 3 }], null) });
    const line = o.lines[0]!.id;
    const pay = async (requestId: string, qty: number) => {
      const picks = [{ lineId: line, qty }];
      return completeSale(deps, {
        requestId, staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks },
        cart: { ...orderCart(await order(o.id), picks), paymentMethod: 'card' },
      });
    };
    const first = await pay('p1', 1);
    const second = await pay('p2', 2);
    await push();
    await refreshFloor(deps, transport);

    // Offline: the tablet's own order follows at once, and a later refresh does not undo it.
    await voidSale(deps, { requestId: 'v1', staffId: aina, ownerPin: OWNER_PIN, saleId: first.sale.id });
    expect((await order(o.id)).status).toBe('open');
    expect(openLines(await order(o.id)).map((l) => l.qty)).toEqual([1]);
    await refreshFloor(deps, transport);
    expect(openLines(await order(o.id)).map((l) => l.qty)).toEqual([1]);
    await push();
    expect(await count(`select 1 from open_orders where status = 'open'`)).toBe(1);
    expect(await count(`select 1 from kitchen_tickets where kind = 'void'`)).toBe(0);
    await refreshFloor(deps, transport);
    expect(openLines(await order(o.id)).map((l) => l.qty)).toEqual([1]);

    await voidSale(deps, { requestId: 'v2', staffId: aina, ownerPin: OWNER_PIN, saleId: second.sale.id });
    expect(openLines(await order(o.id)).map((l) => l.qty)).toEqual([3]);
    await push();
    await pay('p3', 3);
    await push();
    expect(await count(`select 1 from open_orders where status = 'closed'`)).toBe(1);
    expect(await count(`select 1 from sales where 'paid_twice' = any(review_flags)`)).toBe(0);
  });

  it('leaves the order closed after a refund that is not a void', async () => {
    const transport = pgliteTransport(server, device);
    await refreshFloor(deps, transport);
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], null) });
    const picks = allPicks(o);
    const { sale, lines } = await completeSale(deps, {
      requestId: 'p1', staffId: aina, tenderedSen: null, tableOrder: { id: o.id, picks },
      cart: { ...orderCart(o, picks), paymentMethod: 'card' },
    });
    await push();
    await refundSale(deps, {
      requestId: 'r1', staffId: aina, ownerPin: OWNER_PIN, saleId: sale.id, reason: 'cold',
      lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: false }],
    });
    await push();
    expect(await count(`select 1 from open_orders where status = 'closed'`)).toBe(1);
    await refreshFloor(deps, transport);
    expect(await deps.db.openOrders.where('status').equals('open').count()).toBe(0);
  });

  it('refuses to take payment for another tablet order without a connection', async () => {
    const o = await addRound(deps, { tableId: table, orderId: null, staffId: aina, cart: cartOf([{ variantId: 'croissant', qty: 1 }], null) });
    await deps.db.openOrders.update(o.id, { deviceId: 'T2' });
    await expect(assertPayable(deps, null, await order(o.id))).rejects.toThrow(/No connection/);
  });
});
