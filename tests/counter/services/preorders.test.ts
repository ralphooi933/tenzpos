import { beforeEach, describe, expect, it } from 'vitest';
import type { PaymentMethod } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { PinError, ValidationError } from '../../../src/counter/services/errors';
import {
  cancelPreorder,
  createPreorder,
  openPreorders,
  setPreorderStatus,
  todaysPickups,
} from '../../../src/counter/services/preorders';
import { refundSale, voidSale } from '../../../src/counter/services/refunds';
import { getOpenShift, openShift, shiftCashEvents } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { cartOf, testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

const OWNER_PIN = '111111';
const TODAY_15 = '2026-11-20T15:00:00+08:00';
const TOMORROW_10 = '2026-11-21T10:00:00+08:00';

describe('pre-orders', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    aina = seeded.staffIds[0]!;
    await openShift(deps, aina, 10000);
  });

  const create = (
    over: {
      requestId?: string;
      customerName?: string;
      pickupAt?: string;
      qty?: number;
      paymentMethod?: PaymentMethod;
      tenderedSen?: number | null;
    } = {},
  ) =>
    createPreorder(deps, {
      requestId: over.requestId ?? 'po-1',
      staffId: aina,
      customerName: over.customerName ?? 'Siti',
      phone: '0123456789',
      pickupAt: over.pickupAt ?? TODAY_15,
      notes: 'Happy birthday',
      cart: cartOf([{ variantId: 'cake6', qty: over.qty ?? 1 }], over.paymentMethod ?? 'duitnow'),
      payment: { tenderedSen: over.tenderedSen ?? null },
    });

  const stockOf = async (variantId: string) => (await currentStock(deps))[variantId]!;

  it('creates a paid pre-order with a pre-order sale, reserving stock without moving it', async () => {
    const p = await create();
    expect(p.status).toBe('open');
    expect(p.version).toBe(1);
    expect(p.lines).toEqual([{ variantId: 'cake6', qty: 1, itemName: 'Cake', variantName: 'Cake 6"' }]);
    const sale = (await deps.db.sales.get(p.saleId!))!;
    expect(sale.source).toBe('preorder');
    expect(sale.preorderId).toBe(p.id);
    expect(sale.paymentMethod).toBe('duitnow');
    expect(sale.summary.totalSen).toBe(6800);
    expect(await stockOf('cake6')).toMatchObject({ onHand: 0, reserved: 1 });
    expect(await deps.db.stockMovements.count()).toBe(0);
    const outbox = await deps.db.outbox.toArray();
    expect(outbox.some((r) => r.kind === 'preorder' && r.recordId === p.id)).toBe(true);
  });

  it('requires a phone number, for a paid or an unpaid order', async () => {
    for (const phone of ['', '   ']) {
      for (const payment of ['now', 'later'] as const) {
        await expect(
          createPreorder(deps, {
            requestId: 'po-ph', staffId: aina, customerName: 'Siti', phone, pickupAt: TODAY_15, notes: '',
            cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'duitnow'),
            payment: payment === 'later' ? 'later' : { tenderedSen: null },
          } as never),
        ).rejects.toThrow('A phone number is required');
      }
    }
    expect(await deps.db.preorders.count()).toBe(0);
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('is idempotent by requestId', async () => {
    const a = await create();
    const b = await create();
    expect(b.id).toBe(a.id);
    expect(await deps.db.preorders.count()).toBe(1);
    expect(await deps.db.sales.count()).toBe(1);
  });

  it('requires a name, a pickup time with an offset and valid lines, and writes nothing on failure', async () => {
    await expect(create({ customerName: '  ' })).rejects.toThrow(ValidationError);
    await expect(create({ pickupAt: '' })).rejects.toThrow(ValidationError);
    await expect(create({ pickupAt: '2026-11-20T15:00:00' })).rejects.toThrow(ValidationError);
    await expect(create({ pickupAt: '2026-11-20T15:10:00+08:00' })).rejects.toThrow(/15, 30 or 45/);
    await expect(create({ pickupAt: '2026-11-20T15:59:00+08:00' })).rejects.toThrow(ValidationError);
    await expect(create({ qty: 0 })).rejects.toThrow(ValidationError);
    await expect(create({ qty: 1.5 })).rejects.toThrow(ValidationError);
    await expect(
      createPreorder(deps, {
        requestId: 'po-x',
        staffId: aina,
        customerName: 'Siti',
        phone: '',
        pickupAt: TODAY_15,
        notes: '',
        cart: cartOf([], 'card'),
        payment: { tenderedSen: null },
      }),
    ).rejects.toThrow(ValidationError);
    expect(await deps.db.preorders.count()).toBe(0);
    expect(await deps.db.sales.count()).toBe(0);
  });

  it("lists today's pickups and excludes tomorrow and cancelled ones", async () => {
    const today = await create();
    await create({ requestId: 'po-2', pickupAt: TOMORROW_10 });
    const early = await create({ requestId: 'po-3', pickupAt: '2026-11-20T11:00:00+08:00' });
    const gone = await create({ requestId: 'po-4', pickupAt: '2026-11-20T12:00:00+08:00' });
    await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: gone.id, reason: 'Customer cancelled' });
    expect((await todaysPickups(deps)).map((p) => p.id)).toEqual([early.id, today.id]);
  });

  it('marks ready then collected: reservation released, stock removed, version 3', async () => {
    const p = await create();
    const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
    expect(ready.status).toBe('ready');
    expect(ready.version).toBe(2);
    expect(await stockOf('cake6')).toMatchObject({ onHand: 0, reserved: 1 });
    deps.advance(60_000);
    const done = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 2 });
    expect(done.status).toBe('collected');
    expect(done.version).toBe(3);
    expect(done.updatedAt).toBe(deps.now().toISOString());
    expect(await stockOf('cake6')).toMatchObject({ onHand: -1, reserved: 0 });
    const moves = await deps.db.stockMovements.toArray();
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'preorder_collect', variantId: 'cake6', qty: -1, unitCostSen: 2500, staffId: aina, refId: p.id });
    const outbox = await deps.db.outbox.toArray();
    const actions = outbox.filter((r) => r.kind === 'preorder' && r.recordId === p.id);
    expect(actions).toHaveLength(3);
    const last = actions[2]!.payload;
    if (last.kind !== 'preorder') throw new Error('expected a preorder payload');
    expect(last.movements.map((m) => m.id)).toEqual([moves[0]!.id]);
  });

  it('allows paid to collected directly', async () => {
    const p = await create();
    const done = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    expect(done.version).toBe(2);
    expect(await stockOf('cake6')).toMatchObject({ onHand: -1, reserved: 0 });
  });

  it('rejects collected to ready, and a stale version', async () => {
    const p = await create();
    await expect(
      setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 5 }),
    ).rejects.toThrow(new ValidationError('stale'));
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    await expect(
      setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 2 }),
    ).rejects.toThrow(ValidationError);
    expect((await deps.db.preorders.get(p.id))!.version).toBe(2);
  });

  it('cancels with the owner PIN: full refund, no restock, reservation released', async () => {
    const p = await create();
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
    const c = await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: p.id, reason: 'Customer cancelled' });
    expect(c.status).toBe('cancelled');
    expect(c.version).toBe(3);
    expect(c).toMatchObject({ cancelReason: 'Customer cancelled', cancelledBy: aina });
    expect(c.cancelledAt).not.toBeNull();
    const refunds = await deps.db.refunds.where('saleId').equals(p.saleId!).toArray();
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({ totalSen: 6800, method: 'duitnow', reason: 'Customer cancelled', requestId: 'c-1' });
    expect(refunds[0]!.lines.every((l) => !l.restock)).toBe(true);
    expect(await stockOf('cake6')).toMatchObject({ onHand: 0, reserved: 0 });
    // Idempotent by requestId.
    const again = await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: p.id, reason: 'Customer cancelled' });
    expect(again.status).toBe('cancelled');
    expect(await deps.db.refunds.count()).toBe(1);
  });

  it('rejects a wrong PIN or a cancel after collection, writing nothing', async () => {
    const p = await create();
    await expect(
      cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: '999999', preorderId: p.id, reason: 'x' }),
    ).rejects.toThrow(PinError);
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    await expect(
      cancelPreorder(deps, { requestId: 'c-2', staffId: aina, ownerPin: OWNER_PIN, preorderId: p.id, reason: 'x' }),
    ).rejects.toThrow(ValidationError);
    expect(await deps.db.refunds.count()).toBe(0);
    expect((await deps.db.preorders.get(p.id))!.status).toBe('collected');
  });

  it('refunds a pre-order sale through refundSale only once it is collected', async () => {
    const p = await create();
    const line = (await deps.db.saleLines.where('saleId').equals(p.saleId!).first())!;
    const args = {
      requestId: 'rf-1',
      staffId: aina,
      ownerPin: OWNER_PIN,
      saleId: p.saleId!,
      reason: 'Damaged',
      lines: [{ saleLineId: line.id, qty: 1, restock: false }],
    };
    await expect(refundSale(deps, args)).rejects.toThrow(new ValidationError('use cancel for uncollected pre-orders'));
    expect(await deps.db.refunds.count()).toBe(0);
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    const r = await refundSale(deps, args);
    expect(r.totalSen).toBe(6800);
  });

  it('refuses to void a pre-order sale, collected or not', async () => {
    const p = await create();
    const voidIt = (requestId: string) =>
      voidSale(deps, { requestId, staffId: aina, ownerPin: OWNER_PIN, saleId: p.saleId! });
    await expect(voidIt('v-1')).rejects.toThrow(new ValidationError('use cancel or refund for pre-orders'));
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    await expect(voidIt('v-2')).rejects.toThrow(new ValidationError('use cancel or refund for pre-orders'));
    expect(await deps.db.refunds.count()).toBe(0);
    expect((await deps.db.sales.get(p.saleId!))!.status).toBe('completed');
  });


  it('cancelling writes no stock movement but keeps the refund, cash refund and outbox rows', async () => {
    const p = await create({ paymentMethod: 'cash', tenderedSen: 10000 });
    const before = await deps.db.outbox.count();
    deps.advance(60_000); // events at one instant order by id, which this test should not depend on
    await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: p.id, reason: 'Customer cancelled' });
    expect(await deps.db.stockMovements.count()).toBe(0);
    const refunds = await deps.db.refunds.toArray();
    expect(refunds).toHaveLength(1);
    const shift = (await getOpenShift(deps))!;
    expect(await shiftCashEvents(deps, shift.id)).toEqual([
      { kind: 'cash_preorder_payment', roundedTotalSen: 6800 },
      { kind: 'cash_refund', roundedTotalSen: 6800 },
    ]);
    const rows = (await deps.db.outbox.toArray()).slice(before);
    expect(rows.map((r) => r.kind)).toEqual(['refund', 'preorder']);
  });

  it('collection costs stock at the sale-time unit cost, not the current variant cost', async () => {
    const p = await create();
    await deps.db.variants.update('cake6', { costSen: 9999 });
    await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
    const [m] = await deps.db.stockMovements.toArray();
    expect(m).toMatchObject({ type: 'preorder_collect', unitCostSen: 2500 });
  });

  it('rejects a cancel whose requestId was used for a refund of another sale', async () => {
    const a = await create();
    await setPreorderStatus(deps, { staffId: aina, preorderId: a.id, to: 'collected', expectedVersion: 1 });
    const lines = await deps.db.saleLines.where('saleId').equals(a.saleId!).toArray();
    await refundSale(deps, {
      requestId: 'same',
      staffId: aina,
      ownerPin: OWNER_PIN,
      saleId: a.saleId!,
      reason: 'Damaged',
      lines: [{ saleLineId: lines[0]!.id, qty: 1, restock: false }],
    });
    const b = await create({ requestId: 'po-2' });
    const err = await cancelPreorder(deps, { requestId: 'same', staffId: aina, ownerPin: OWNER_PIN, preorderId: b.id, reason: 'x' }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('requestId reused');
    expect((await deps.db.preorders.get(b.id))!.status).toBe('open');
  });

  it('groups open pre-orders into today, upcoming and overdue by MYT date', async () => {
    const today = await create();
    const later = await create({ requestId: 'po-2', pickupAt: '2026-11-23T09:00:00+08:00' });
    const tomorrow = await create({ requestId: 'po-3', pickupAt: TOMORROW_10 });
    // 2026-11-20 07:00 MYT is still today; 2026-11-19 23:30 MYT is yesterday.
    const early = await create({ requestId: 'po-4', pickupAt: '2026-11-19T23:00:00Z' });
    const late = await create({ requestId: 'po-5', pickupAt: '2026-11-19T23:30:00+08:00' });
    const older = await create({ requestId: 'po-6', pickupAt: '2026-11-18T10:00:00+08:00' });
    const collectedOld = await create({ requestId: 'po-7', pickupAt: '2026-11-18T11:00:00+08:00' });
    await setPreorderStatus(deps, { staffId: aina, preorderId: collectedOld.id, to: 'collected', expectedVersion: 1 });
    const cancelledLater = await create({ requestId: 'po-8', pickupAt: TOMORROW_10 });
    await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: cancelledLater.id, reason: 'x' });
    await deps.db.preorders.update(older.id, { status: 'ready' });
    const broken = await create({ requestId: 'po-9' });
    await deps.db.preorders.update(broken.id, { pickupAt: 'not a time' });

    const groups = await openPreorders(deps);
    expect(groups.today.map((p) => p.id)).toEqual([early.id, today.id]);
    expect(groups.upcoming.map((p) => p.id)).toEqual([tomorrow.id, later.id]);
    expect(groups.overdue.map((p) => p.id)).toEqual([older.id, late.id]);
  });
  it('counts a cash pre-order as cash_preorder_payment', async () => {
    await create({ paymentMethod: 'cash', tenderedSen: 10000 });
    const shift = (await getOpenShift(deps))!;
    expect(await shiftCashEvents(deps, shift.id)).toEqual([{ kind: 'cash_preorder_payment', roundedTotalSen: 6800 }]);
  });
  describe('a pre-order entered on the back office (its sale is not in local history)', () => {
    const remote = async (lines: Array<{ variantId: string; qty: number; unitCostSen?: number }>) => {
      const p = {
        id: 'bo-1', customerName: 'Aisyah', phone: '0', pickupAt: TODAY_15, notes: '', status: 'open' as const,
        lines: lines.map((l) => ({ ...l, itemName: 'Cake', variantName: 'Cake 6"' })),
        saleId: 'remote-sale', frozenLines: null, dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null, version: 1, createdAt: TODAY_15, updatedAt: TODAY_15, staffId: 'x',
      };
      await deps.db.preorders.add(p);
      return p;
    };

    it('collects at the line unit cost when there is no local sale line', async () => {
      await remote([{ variantId: 'cake6', qty: 2, unitCostSen: 2222 }]);
      await deps.db.variants.update('cake6', { costSen: 9999 });
      const done = await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo-1', to: 'collected', expectedVersion: 1 });
      expect(done.status).toBe('collected');
      expect(await deps.db.stockMovements.toArray()).toMatchObject([
        { type: 'preorder_collect', variantId: 'cake6', qty: -2, unitCostSen: 2222, refId: 'bo-1' },
      ]);
    });

    it('falls back to the variant cost when the line carries none', async () => {
      await remote([{ variantId: 'cake6', qty: 1 }]);
      await deps.db.variants.update('cake6', { costSen: 2600 });
      await setPreorderStatus(deps, { staffId: aina, preorderId: 'bo-1', to: 'collected', expectedVersion: 1 });
      expect(await deps.db.stockMovements.toArray()).toMatchObject([{ type: 'preorder_collect', unitCostSen: 2600 }]);
    });

    it('lets the local sale line win when the sale is local', async () => {
      const p = await create();
      await deps.db.preorders.update(p.id, { lines: p.lines.map((l) => ({ ...l, unitCostSen: 1 })) });
      await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 1 });
      expect(await deps.db.stockMovements.toArray()).toMatchObject([{ unitCostSen: 2500 }]);
    });

    it('cannot be cancelled on the tablet: it says to cancel on the back office, before the PIN is checked', async () => {
      await remote([{ variantId: 'cake6', qty: 1, unitCostSen: 2500 }]);
      const err = await cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: '000000', preorderId: 'bo-1', reason: 'x' }).catch(
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as Error).message).toBe('This order was entered on the back office; cancel it there');
      expect((await deps.db.preorders.get('bo-1'))!.status).toBe('open');
    });
  });
});
