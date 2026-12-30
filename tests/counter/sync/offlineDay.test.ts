import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { PaymentMethod } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import type { Sale, SaleLine } from '../../../src/counter/db/schema';
import { cancelPreorder, createPreorder, setPreorderStatus } from '../../../src/counter/services/preorders';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { completeSale } from '../../../src/counter/services/sales';
import { addCashMovement, closeShift, openShift } from '../../../src/counter/services/shift';
import { currentStock, dispose, markDown, stockIn } from '../../../src/counter/services/stock';
import { fullResync } from '../../../src/counter/sync/pull';
import { SyncScheduler } from '../../../src/counter/sync/scheduler';
import type { SyncTransport } from '../../../src/counter/sync/transport';
import { addUser, sharedServer } from '../../server/harness';
import { testDeps, cartOf as poCart } from '../helpers';
import { FakeTimers } from './fakeTimers';
import { pgliteTransport, seedServerFromDexie } from './pgliteTransport';

/*
 * The tablet is offline for a whole trading day, driving the same services the
 * counter screens call, while the scheduler keeps trying. Then the network comes back with three
 * responses lost after commit, and everything must arrive exactly once and agree with the tablet.
 */

const OWNER_PIN = '111111';
type T = ReturnType<typeof testDeps>;

let deps: T;
let server: PGlite;
let device: string;
let aina: string;
let scheduler: SyncScheduler;
let timers: FakeTimers;

const sharedPg = sharedServer();

beforeEach(async () => {
  // The server's idempotency keys are uuids.
  deps = { ...testDeps(), newId: () => randomUUID() } as T;
  aina = (await seedDemo(deps)).staffIds[0]!;
  // Two multi-use vouchers, so a day's redemptions are all genuine (no conflicts expected).
  await deps.db.vouchers.update('v-rm5off', { maxUses: 50 });
  await deps.db.vouchers.add({
    id: 'v-ten', code: 'TENOFF', kind: { type: 'percent', bp: 1000 }, minSpendSen: 0,
    expiresAt: null, maxUses: 50, usedCount: 0, active: true,
  });
  server = sharedPg();
  device = await addUser(server, 'device', 'T1');
  await seedServerFromDexie(server, deps.db);
  // The catalog the tablet sells from is the one pulled from the server.
  await fullResync(deps, pgliteTransport(server, device));
});

afterEach(() => {
  scheduler?.stop();
});

async function rows<R>(sql: string, params: unknown[] = []): Promise<R[]> {
  return (await server.query<R>(sql, params)).rows;
}

async function one<R>(sql: string, params: unknown[] = []): Promise<R> {
  return (await rows<R>(sql, params))[0]!;
}

const VARIANTS = ['croissant', 'muffin', 'cake6', 'giftboxM'] as const;
const METHODS: PaymentMethod[] = ['cash', 'duitnow', 'card', 'cash', 'duitnow'];

describe('a whole day offline, then reconnecting', () => {
  it('arrives exactly once and both sides agree', async () => {
    // The transport the scheduler holds; `inner` is swapped when the network comes back.
    let inner = pgliteTransport(server, device, { mode: 'fail-before' });
    const offlineInner = inner;
    const transport: SyncTransport = { rpc: (name, args) => inner.rpc(name, args) };
    timers = new FakeTimers(() => scheduler.settled());
    scheduler = new SyncScheduler(deps, transport, { timers });
    scheduler.start();

    /** One counter action, then what the app does after it: kick the scheduler; time passes. */
    const act = async <R>(fn: () => Promise<R>): Promise<R> => {
      const r = await fn();
      scheduler.kick();
      deps.advance(4 * 60_000);
      await timers.advance(4 * 60_000);
      return r;
    };

    const sales: Array<{ sale: Sale; lines: SaleLine[] }> = [];
    const sell = (i: number) =>
      act(() => {
        const method = METHODS[i % METHODS.length]!;
        const voucherCode = i % 4 === 3 ? (i % 8 === 3 ? 'RM5OFF' : 'TENOFF') : null;
        const lines = [{ lineId: 'l1', variantId: VARIANTS[i % 4]!, qty: 1 + (i % 3), manualDiscount: null }];
        if (i % 2 === 0) lines.push({ lineId: 'l2', variantId: 'croissant', qty: 1, manualDiscount: null });
        return completeSale(deps, {
          requestId: `sale-${i}`,
          staffId: aina,
          cart: { lines, cartManualDiscount: null, voucherCode, paymentMethod: method },
          tenderedSen: method === 'cash' ? 100_000 : null,
        });
      }).then((r) => {
        sales.push(r);
        return r;
      });
    const refund = (i: number, restock: boolean) =>
      act(() => {
        const { sale, lines } = sales[i]!;
        return refundSale(deps, {
          requestId: `refund-${i}`,
          staffId: aina,
          ownerPin: OWNER_PIN,
          saleId: sale.id,
          reason: 'customer changed mind',
          lines: [{ saleLineId: lines[0]!.id, qty: 1, restock }],
        });
      });

    // --- The day, all offline ---
    await act(() => openShift(deps, aina, 20_000));
    await act(() => stockIn(deps, { requestId: 'in-1', staffId: aina, variantId: 'croissant', qty: 40, source: 'baked' }));
    await act(() =>
      stockIn(deps, {
        requestId: 'in-2', staffId: aina, variantId: 'muffin', qty: 20, source: 'supplier',
        supplierName: 'Kedai Roti', unitCostSen: 220,
      }),
    );
    for (let i = 0; i < 20; i++) await sell(i);
    await refund(1, true); // duitnow
    await refund(2, true); // card
    await refund(3, true); // cash, a voucher sale
    await act(() => addCashMovement(deps, aina, 'cash_in', 5_000, 'change from bank', 'cash-1'));
    await act(() => stockIn(deps, { requestId: 'in-3', staffId: aina, variantId: 'cake6', qty: 6, source: 'baked' }));
    // About six hours on, rounded up to a valid quarter-hour pickup time.
    const QUARTER = 15 * 60_000;
    const pickupAt = new Date(Math.ceil((deps.now().getTime() + 6 * 3_600_000) / QUARTER) * QUARTER).toISOString();
    const po1 = await act(() =>
      createPreorder(deps, {
        requestId: 'po-1', staffId: aina, customerName: 'Mei Ling', phone: '0123456789', pickupAt,
        notes: 'Happy birthday', cart: poCart([{ variantId: 'cake8', qty: 1 }, { variantId: 'croissant', qty: 4 }], 'cash'), payment: { tenderedSen: 20_000 },
      }),
    );
    const po2 = await act(() =>
      createPreorder(deps, {
        requestId: 'po-2', staffId: aina, customerName: 'Raj', phone: '0198765432', pickupAt,
        notes: '', cart: poCart([{ variantId: 'giftboxM', qty: 2 }], 'cash'), payment: { tenderedSen: 10_000 },
      }),
    );
    for (let i = 20; i < 40; i++) {
      await sell(i);
      if (i === 25) await refund(5, true); // cash
      if (i === 30) await refund(6, false); // duitnow, not restocked
      if (i === 32) await act(() => voidSale(deps, { requestId: 'void-20', staffId: aina, ownerPin: OWNER_PIN, saleId: sales[20]!.sale.id }));
      if (i === 36) await act(() => voidSale(deps, { requestId: 'void-24', staffId: aina, ownerPin: OWNER_PIN, saleId: sales[24]!.sale.id }));
      // Sale 27 used RM5OFF. The rule is that "a voucher used on a refunded sale
      // is not made usable again"; and it applies to voids too. So the void below
      // must leave the voucher used, locally and on the server.
      if (i === 38) await act(() => voidSale(deps, { requestId: 'void-27', staffId: aina, ownerPin: OWNER_PIN, saleId: sales[27]!.sale.id }));
    }
    // A third pre-order is left paid, so its units stay reserved at the end of the day.
    const po3 = await act(() =>
      createPreorder(deps, {
        requestId: 'po-3', staffId: aina, customerName: 'Aisyah', phone: '0171234567', pickupAt,
        notes: '', cart: poCart([{ variantId: 'cake6', qty: 2 }], 'card'), payment: { tenderedSen: null },
      }),
    );
    await act(() => dispose(deps, { requestId: 'disp-1', staffId: aina, variantId: 'muffin', qty: 2, reason: 'stale' }));
    await act(() => dispose(deps, { requestId: 'disp-2', staffId: aina, variantId: 'cake6', qty: 1, reason: 'dropped' }));
    await act(() => markDown(deps, { requestId: 'md-1', staffId: aina, variantId: 'croissant', qty: 3 }));
    await act(() => addCashMovement(deps, aina, 'cash_out', 3_000, 'bought ice', 'cash-2'));
    const ready = await act(() => setPreorderStatus(deps, { staffId: aina, preorderId: po1.id, to: 'ready', expectedVersion: 1 }));
    await act(() => setPreorderStatus(deps, { staffId: aina, preorderId: po1.id, to: 'collected', expectedVersion: ready.version }));
    await act(() =>
      cancelPreorder(deps, { requestId: 'po-2-cancel', staffId: aina, ownerPin: OWNER_PIN, preorderId: po2.id, reason: 'customer cancelled' }),
    );
    const closed = await act(() => closeShift(deps, aina, 123_450));

    expect(sales).toHaveLength(40);
    expect(offlineInner.calls).toBe(0); // the scheduler never reached the server
    expect(scheduler.status.state).not.toBe('idle');
    const queued = await deps.db.outbox.count();
    // 1 shift open, 3 stock-ins, 40 sales, 5 refunds, 3 voids, 1 cash-in, 3 pre-orders (sale and
    // pre-order rows each), 2 disposals, 1 mark-down, 1 cash-out, ready + collect, 1 cancel
    // (refund and pre-order rows), 1 shift close.
    expect(queued).toBe(1 + 3 + 40 + 5 + 3 + 1 + 3 * 2 + 2 + 1 + 1 + 2 + 2 + 1);

    // --- The network comes back; three responses are lost after the server commits ---
    inner = pgliteTransport(server, device, { mode: 'drop-after', failTimes: 3 });
    for (let i = 0; i < 20 && (await deps.db.outbox.count()) > 0; i++) {
      scheduler.kick();
      await timers.advance(300_000); // past any backoff
    }
    await scheduler.settled();
    expect(inner.calls).toBeGreaterThanOrEqual(queued + 3); // three pushes were sent again
    expect(await deps.db.outbox.count()).toBe(0);
    expect(await deps.db.syncProblems.toArray()).toEqual([]);
    expect(scheduler.status).toMatchObject({ state: 'idle', pending: 0, problems: 0 });

    // --- Both sides agree ---
    const localSales = await deps.db.sales.toArray();
    const serverSales = await one<{ n: number; total: number }>(
      'select count(*)::int as n, coalesce(sum(total_sen), 0)::int as total from sales',
    );
    expect(serverSales).toEqual({ n: localSales.length, total: localSales.reduce((a, s) => a + s.summary.totalSen, 0) });
    expect(localSales).toHaveLength(43); // 40 counter sales and 3 pre-order payments
    const serverStatus = await rows<{ id: string; status: string }>('select id, status from sales order by id');
    expect(serverStatus).toEqual(localSales.map((s) => ({ id: s.id, status: s.status })).sort((a, b) => (a.id < b.id ? -1 : 1)));

    const localRefunds = await deps.db.refunds.toArray();
    expect(localRefunds).toHaveLength(9); // 5 refunds, 3 voids, 1 pre-order cancel
    const serverRefunds = await one<{ n: number; total: number; cash: number }>(
      `select count(*)::int as n, coalesce(sum(total_sen), 0)::int as total,
              coalesce(sum(total_sen) filter (where method = 'cash'), 0)::int as cash from refunds`,
    );
    const sum = (rs: typeof localRefunds) => rs.reduce((a, r) => a + r.totalSen, 0);
    expect(serverRefunds).toEqual({
      n: localRefunds.length,
      total: sum(localRefunds),
      cash: sum(localRefunds.filter((r) => r.method === 'cash')),
    });
    expect(serverRefunds.cash).toBeGreaterThan(0);

    const stock = await currentStock(deps);
    const serverOnHand = new Map(
      (await rows<{ variant_id: string; on_hand: number }>(
        'select variant_id, sum(qty)::int as on_hand from stock_movements group by variant_id',
      )).map((r) => [r.variant_id, r.on_hand]),
    );
    const variantIds = (await deps.db.variants.toArray()).map((v) => v.id);
    expect(variantIds).toHaveLength(6);
    for (const id of variantIds) expect({ id, onHand: serverOnHand.get(id) ?? 0 }).toEqual({ id, onHand: stock[id]!.onHand });
    expect(await one('select count(*)::int as n from stock_movements')).toEqual({ n: await deps.db.stockMovements.count() });

    const localCash = (await deps.db.cashMovements.toArray())
      .map((m) => ({ id: m.id, kind: m.kind, sen: m.sen }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(await rows('select id, kind, sen from cash_movements order by id')).toEqual(localCash);
    expect(localCash).toHaveLength(2);

    expect(await rows('select id, closed_at is not null as closed, counted_cash_sen, expected_cash_sen from shifts')).toEqual([
      { id: closed.id, closed: true, counted_cash_sen: 123_450, expected_cash_sen: closed.expectedCashSen },
    ]);

    // An honest day raises no alert.
    expect(await rows('select kind, detail from owner_flags')).toEqual([]);

    const voucherSales = localSales.filter((s) => s.summary.voucherCode !== null);
    expect(voucherSales).toHaveLength(10);
    // The voided voucher sale still counts as a use.
    const voided = voucherSales.find((s) => s.id === sales[27]!.sale.id)!;
    expect(voided).toMatchObject({ status: 'voided', summary: { voucherCode: 'RM5OFF' } });
    expect(voucherSales.every((s) => s.voucherStatus === 'confirmed' && !s.voucherProvisional)).toBe(true);
    for (const [id, code] of [['v-rm5off', 'RM5OFF'], ['v-ten', 'TENOFF']] as const) {
      const used = voucherSales.filter((s) => s.summary.voucherCode === code && s.voucherStatus !== 'conflict').length;
      expect(used).toBe(5); // the voided sale included
      expect(await one('select used_count from vouchers where id = $1', [id])).toEqual({ used_count: used });
      expect((await deps.db.vouchers.get(id))!.usedCount).toBe(used);
    }

    const localReserved = Object.fromEntries(variantIds.map((id) => [id, stock[id]!.reserved]));
    const serverReserved = new Map(
      (await rows<{ variant_id: string; reserved: number }>(
        `select l->>'variant_id' as variant_id, sum((l->>'qty')::int)::int as reserved
           from preorders, jsonb_array_elements(lines) l
          where status in ('open', 'ready') group by 1`,
      )).map((r) => [r.variant_id, r.reserved]),
    );
    expect(Object.fromEntries(variantIds.map((id) => [id, serverReserved.get(id) ?? 0]))).toEqual(localReserved);
    // Only the third pre-order is still open.
    expect(localReserved).toEqual({ croissant: 0, muffin: 0, cake6: 2, cake8: 0, giftboxM: 0, croissantClr: 0 });
    expect(await rows('select id, status, version from preorders order by id')).toEqual(
      (await deps.db.preorders.toArray())
        .map((p) => ({ id: p.id, status: p.status, version: p.version }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect((await deps.db.preorders.get(po1.id))!.status).toBe('collected');
    expect((await deps.db.preorders.get(po2.id))!.status).toBe('cancelled');
    expect((await deps.db.preorders.get(po3.id))!.status).toBe('open');

    expect(await one('select count(*)::int as n from sale_lines')).toEqual({ n: await deps.db.saleLines.count() });
    expect(await one('select count(*)::int as n from refund_lines')).toEqual({
      n: localRefunds.reduce((a, r) => a + r.lines.length, 0),
    });
    // The supplier cost reached the server, so the pull after the push kept it on the tablet.
    expect(await one(`select cost_sen from variants where id = 'muffin'`)).toEqual({ cost_sen: 220 });
    expect((await deps.db.variants.get('muffin'))!.costSen).toBe(220);
    expect(await one('select max_seq from device_receipt_seq')).toEqual({ max_seq: (await deps.db.meta.get('receiptSeq'))!.value });

    expect(await one('select count(*)::int as n from sync_actions')).toEqual({ n: queued });
    expect(await deps.db.syncConflicts.count()).toBe(0);
  });
});
