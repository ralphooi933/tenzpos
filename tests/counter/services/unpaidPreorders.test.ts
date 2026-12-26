import { beforeEach, describe, expect, it } from 'vitest';
import Dexie from 'dexie';
import { indexedDB, IDBKeyRange } from 'fake-indexeddb';
import { seedDemo } from '../../../src/counter/db/seed';
import { PosDb, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, type Preorder } from '../../../src/counter/db/schema';
import { NoOpenShiftError, PricingValidationError, ValidationError } from '../../../src/counter/services/errors';
import {
  cancelPreorder,
  cancelUnpaidPreorder,
  collectAndPay,
  collectCart,
  createPreorder,
  openPreorders,
  setPreorderStatus,
} from '../../../src/counter/services/preorders';
import { closeShift, openShift } from '../../../src/counter/services/shift';
import { currentStock } from '../../../src/counter/services/stock';
import { cartOf, testDeps } from '../helpers';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

type T = ReturnType<typeof testDeps>;

const TODAY_15 = '2026-11-20T15:00:00+08:00';
const TOMORROW_10 = '2026-11-21T10:00:00+08:00';
const OWNER_PIN = '111111';

describe('unpaid pre-orders (pay at collection)', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    aina = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, aina, 10000);
    await deps.db.outbox.clear(); // the shift's own action is not what these tests are about
  });

  const later = (over: Partial<Parameters<typeof createPreorder>[1]> = {}) =>
    createPreorder(deps, {
      requestId: 'po-1',
      staffId: aina,
      customerName: 'Siti',
      phone: '0123456789',
      pickupAt: TOMORROW_10,
      notes: '',
      cart: cartOf([{ variantId: 'cake6', qty: 1 }], null),
      payment: 'later',
      ...over,
    });
  const stockOf = async (variantId: string) => (await currentStock(deps))[variantId]!;

  it('pay later writes no sale, no movement, reserves stock, dueSen = frozen total', async () => {
    const p = await later({ cart: cartOf([{ variantId: 'cake6', qty: 2 }, { variantId: 'croissant', qty: 3 }], null) });
    expect(p.status).toBe('open');
    expect(p.saleId).toBeNull();
    expect(p.version).toBe(1);
    expect(p.dueSen).toBe(2 * 6800 + 3 * 450);
    expect(p.cancelReason).toBe('');
    expect(p.cancelledBy).toBeNull();
    expect(p.cancelledAt).toBeNull();
    expect(p.frozenLines).toEqual([
      { lineId: 'L1', variantId: 'cake6', qty: 2, unitPriceSen: 6800, promotionId: null, promotionDiscountSen: 0 },
      { lineId: 'L2', variantId: 'croissant', qty: 3, unitPriceSen: 450, promotionId: null, promotionDiscountSen: 0 },
    ]);
    expect(p.lines).toEqual([
      { variantId: 'cake6', qty: 2, itemName: 'Cake', variantName: 'Cake 6"' },
      { variantId: 'croissant', qty: 3, itemName: 'Butter Croissant', variantName: 'Butter Croissant' },
    ]);
    expect(await deps.db.sales.count()).toBe(0);
    expect(await deps.db.stockMovements.count()).toBe(0);
    expect(await stockOf('cake6')).toMatchObject({ onHand: 0, reserved: 2 });
    const outbox = await deps.db.outbox.toArray();
    expect(outbox.map((r) => [r.kind, r.recordId])).toEqual([['preorder', p.id]]);
  });

  it('pay later needs no open shift (no money is taken)', async () => {
    await closeShift(deps, aina, 10000);
    const p = await later();
    expect(p.saleId).toBeNull();
  });

  it('pay later is idempotent by requestId (a double tap makes one order)', async () => {
    const a = await later();
    const b = await later();
    expect(b.id).toBe(a.id);
    expect(await deps.db.preorders.count()).toBe(1);
    expect(await deps.db.outbox.count()).toBe(1);
  });

  it('pay later rejects a voucher and manual discounts, writing nothing', async () => {
    const msg = 'Discounts and vouchers are added when the customer pays';
    await expect(later({ cart: cartOf([{ variantId: 'cake6', qty: 1 }], null, { voucherCode: 'RM5OFF' }) })).rejects.toThrow(msg);
    await expect(
      later({
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], null, {
          cartManualDiscount: { kind: 'amount', sen: 100, reason: 'x' },
        }),
      }),
    ).rejects.toThrow(msg);
    const withLineDiscount = cartOf([{ variantId: 'cake6', qty: 1 }], null);
    withLineDiscount.lines[0]!.manualDiscount = { kind: 'percent', bp: 1000, reason: 'x' };
    await expect(later({ cart: withLineDiscount })).rejects.toThrow(msg);
    expect(await deps.db.preorders.count()).toBe(0);
    expect(await deps.db.outbox.count()).toBe(0);
  });

  it('pay later validates the cart like any pre-order', async () => {
    await expect(later({ customerName: ' ' })).rejects.toThrow(ValidationError);
    await expect(later({ pickupAt: '2026-11-21T10:00:00' })).rejects.toThrow(ValidationError);
    await expect(later({ cart: cartOf([], null) })).rejects.toThrow(ValidationError);
    await expect(later({ cart: cartOf([{ variantId: 'cake6', qty: 0 }], null) })).rejects.toThrow(ValidationError);
    await expect(later({ cart: cartOf([{ variantId: 'nope', qty: 1 }], null) })).rejects.toBeInstanceOf(PricingValidationError);
    expect(await deps.db.preorders.count()).toBe(0);
  });

  it('pay later freezes the promotion price and ignores a later catalog change', async () => {
    await deps.db.campaigns.add(makeCampaign({ id: 'c1', name: 'Cake 20%', startsAt: '2026-11-01T00:00:00+08:00', endsAt: '2026-12-31T00:00:00+08:00' }));
    await deps.db.promotions.add(
      makeCondition('P20', { type: 'percent_off', bp: 2000 }, { kind: 'items', variantIds: ['cake6'], categoryIds: [] }, { name: 'Cake 20%' }),
    );
    const p = await later();
    expect(p.dueSen).toBe(5440);
    expect(p.frozenLines![0]).toMatchObject({ unitPriceSen: 6800, promotionId: 'P20', promotionDiscountSen: 1360 });
    await deps.db.campaigns.update('c1', { active: false });
    await deps.db.variants.update('cake6', { priceSen: 9900 });
    const r = await collectAndPay(deps, {
      requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null,
    });
    expect(r.sale.summary.totalSen).toBe(5440);
    expect(r.lines[0]).toMatchObject({ unitPriceSen: 6800, promotionId: 'P20', promotionDiscountSen: 1360, netSen: 5440 });
  });

  describe('collect & pay', () => {
    it('charges the frozen total after a price change and writes movements once on a double call', async () => {
      const p = await later({ cart: cartOf([{ variantId: 'cake6', qty: 2 }], null) });
      await deps.db.variants.update('cake6', { priceSen: 9000 });
      deps.advance(60_000);
      const args = {
        requestId: 'pay-1', staffId: aina, preorderId: p.id,
        cart: { ...collectCart(p), paymentMethod: 'duitnow' as const }, tenderedSen: null,
      };
      const first = await collectAndPay(deps, args);
      const second = await collectAndPay(deps, args);
      expect(second.sale.id).toBe(first.sale.id);
      expect(first.sale.summary.totalSen).toBe(13600);
      expect(first.sale).toMatchObject({ source: 'preorder', preorderId: p.id, paymentMethod: 'duitnow' });
      expect(await deps.db.sales.count()).toBe(1);

      const after = (await deps.db.preorders.get(p.id))!;
      expect(after).toMatchObject({
        status: 'collected', saleId: first.sale.id, frozenLines: null, dueSen: null, version: 2,
        updatedAt: first.sale.createdAt,
      });
      const moves = await deps.db.stockMovements.toArray();
      expect(moves).toHaveLength(1);
      expect(moves[0]).toMatchObject({ type: 'preorder_collect', variantId: 'cake6', qty: -2, unitCostSen: 2500, refId: p.id, staffId: aina });
      expect(await stockOf('cake6')).toMatchObject({ onHand: -2, reserved: 0 });

      // One sale action carries the collect movements; no separate pre-order action is queued.
      const outbox = await deps.db.outbox.toArray();
      expect(outbox.map((r) => r.kind)).toEqual(['preorder', 'sale']);
      const payload = outbox[1]!.payload;
      if (payload.kind !== 'sale') throw new Error('expected a sale payload');
      expect(payload.movements.map((m) => [m.type, m.refId, m.qty])).toEqual([['preorder_collect', p.id, -2]]);
    });

    it('with a voucher at collection reduces the total', async () => {
      const p = await later();
      const r = await collectAndPay(deps, {
        requestId: 'pay-1', staffId: aina, preorderId: p.id,
        cart: { ...collectCart(p), voucherCode: 'RM5OFF', paymentMethod: 'card' }, tenderedSen: null,
      });
      expect(r.sale.summary.totalSen).toBe(6300);
      expect(r.sale.summary.voucherCode).toBe('RM5OFF');
      expect(r.sale.voucherStatus).toBe('provisional');
    });

    it('takes a manual discount per line or for the cart, and cash rounding at payment', async () => {
      const p = await later({ cart: cartOf([{ variantId: 'croissant', qty: 1 }], null) });
      const cart = { ...collectCart(p), paymentMethod: 'cash' as const };
      cart.lines[0]!.manualDiscount = { kind: 'amount', sen: 11, reason: 'loyal' };
      const r = await collectAndPay(deps, { requestId: 'pay-1', staffId: aina, preorderId: p.id, cart, tenderedSen: 500 });
      expect(r.sale.summary.totalBeforeRoundingSen).toBe(439);
      expect(r.sale.summary.totalSen).toBe(440); // cash rounds to 5 sen
      expect(r.sale.manualDiscountReasons).toEqual(['loyal']);
      expect(r.sale.changeSen).toBe(60);
    });

    it('charges the order frozen amounts even when the cart handed in says otherwise', async () => {
      const p = await later();
      const cheat = { ...collectCart(p), paymentMethod: 'card' as const };
      cheat.lines[0] = { ...cheat.lines[0]!, frozen: { unitPriceSen: 1, promotionId: null, promotionDiscountSen: 0 }, qty: 1 };
      const r = await collectAndPay(deps, { requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: cheat, tenderedSen: null });
      expect(r.sale.summary.totalSen).toBe(6800);
    });

    it('rejects an order that is already paid or closed, writing nothing', async () => {
      const msg = 'This order is already paid or closed';
      const paid = await createPreorder(deps, {
        requestId: 'po-paid', staffId: aina, customerName: 'Mei', phone: '1', pickupAt: TOMORROW_10, notes: '',
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      const cancelled = await later({ requestId: 'po-c' });
      await cancelUnpaidPreorder(deps, { preorderId: cancelled.id, staffId: aina, reason: '' });
      const sales = await deps.db.sales.count();
      const moves = await deps.db.stockMovements.count();
      for (const [i, id] of [paid.id, cancelled.id, 'missing'].entries()) {
        await expect(
          collectAndPay(deps, {
            requestId: `pay-${i}`, staffId: aina, preorderId: id,
            cart: { ...cartOf([{ variantId: 'cake6', qty: 1 }], 'card') }, tenderedSen: null,
          }),
        ).rejects.toThrow(i === 2 ? /not found/ : msg);
      }
      expect(await deps.db.sales.count()).toBe(sales);
      expect(await deps.db.stockMovements.count()).toBe(moves);
    });

    it('a second request id on an order already collected is rejected (no double charge)', async () => {
      const p = await later();
      const cart = { ...collectCart(p), paymentMethod: 'card' as const };
      await collectAndPay(deps, { requestId: 'pay-1', staffId: aina, preorderId: p.id, cart, tenderedSen: null });
      await expect(
        collectAndPay(deps, { requestId: 'pay-2', staffId: aina, preorderId: p.id, cart, tenderedSen: null }),
      ).rejects.toThrow('This order is already paid or closed');
      expect(await deps.db.sales.count()).toBe(1);
      expect(await deps.db.stockMovements.count()).toBe(1);
    });

    it('needs an open shift and leaves the order untouched without one', async () => {
      const p = await later();
      await closeShift(deps, aina, 10000);
      await expect(
        collectAndPay(deps, {
          requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(p), paymentMethod: 'card' }, tenderedSen: null,
        }),
      ).rejects.toBeInstanceOf(NoOpenShiftError);
      expect(await deps.db.preorders.get(p.id)).toEqual(p);
      expect(await deps.db.stockMovements.count()).toBe(0);
    });

    it('a request id used by another sale is refused', async () => {
      const p = await later();
      const other = await later({ requestId: 'po-2' });
      const cart = { ...collectCart(p), paymentMethod: 'card' as const };
      await collectAndPay(deps, { requestId: 'pay-1', staffId: aina, preorderId: p.id, cart, tenderedSen: null });
      await expect(
        collectAndPay(deps, { requestId: 'pay-1', staffId: aina, preorderId: other.id, cart: { ...collectCart(other), paymentMethod: 'card' }, tenderedSen: null }),
      ).rejects.toThrow(ValidationError);
    });

    it('works on a ready order and at any later date, at the frozen price', async () => {
      const p = await later();
      const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
      deps.advance(10 * 24 * 3600_000);
      const r = await collectAndPay(deps, {
        requestId: 'pay-1', staffId: aina, preorderId: p.id, cart: { ...collectCart(ready), paymentMethod: 'card' }, tenderedSen: null,
      });
      expect(r.sale.summary.totalSen).toBe(6800);
      expect((await deps.db.preorders.get(p.id))!.version).toBe(3);
    });
  });

  describe('cancelUnpaidPreorder', () => {
    it('records who and why and releases the reservation', async () => {
      const p = await later();
      expect(await stockOf('cake6')).toMatchObject({ reserved: 1 });
      deps.advance(60_000);
      const c = await cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: '  Customer cancelled ' });
      expect(c).toMatchObject({
        status: 'cancelled', cancelReason: 'Customer cancelled', cancelledBy: aina,
        cancelledAt: deps.now().toISOString(), version: 2, updatedAt: deps.now().toISOString(), saleId: null,
      });
      expect(await stockOf('cake6')).toMatchObject({ reserved: 0 });
      const outbox = await deps.db.outbox.toArray();
      expect(outbox.map((r) => [r.kind, r.recordId])).toEqual([['preorder', p.id], ['preorder', p.id]]);
      expect(await deps.db.sales.count()).toBe(0);
      expect(await deps.db.refunds.count()).toBe(0);
    });

    it('a second cancel is refused and queues no second action', async () => {
      const p = await later();
      await cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: '' });
      const queued = await deps.db.outbox.count();
      await expect(cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: '' })).rejects.toThrow(
        'This order is already cancelled',
      );
      expect(await deps.db.outbox.count()).toBe(queued);
      expect((await deps.db.preorders.get(p.id))?.version).toBe(2);
    });

    it('the reason is optional', async () => {
      const p = await later();
      expect((await cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: '' })).cancelReason).toBe('');
    });

    it('refuses a paid order, a closed order and an unknown one', async () => {
      const paid = await createPreorder(deps, {
        requestId: 'po-paid', staffId: aina, customerName: 'Mei', phone: '1', pickupAt: TOMORROW_10, notes: '',
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      await expect(cancelUnpaidPreorder(deps, { preorderId: paid.id, staffId: aina, reason: '' })).rejects.toThrow(ValidationError);
      const u = await later();
      await cancelUnpaidPreorder(deps, { preorderId: u.id, staffId: aina, reason: '' });
      await expect(cancelUnpaidPreorder(deps, { preorderId: u.id, staffId: aina, reason: '' })).rejects.toThrow(ValidationError);
      await expect(cancelUnpaidPreorder(deps, { preorderId: 'nope', staffId: aina, reason: '' })).rejects.toThrow(ValidationError);
    });

    it('cancelPreorder (the paid path) refuses an unpaid order', async () => {
      const u = await later();
      await expect(
        cancelPreorder(deps, { requestId: 'c-1', staffId: aina, ownerPin: OWNER_PIN, preorderId: u.id, reason: 'x' }),
      ).rejects.toThrow(ValidationError);
    });
  });

  describe('status changes', () => {
    it('an unpaid order can be marked ready but only Collect & pay collects it', async () => {
      const p = await later();
      const ready = await setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'ready', expectedVersion: 1 });
      expect(ready).toMatchObject({ status: 'ready', saleId: null, dueSen: 6800 });
      await expect(
        setPreorderStatus(deps, { staffId: aina, preorderId: p.id, to: 'collected', expectedVersion: 2 }),
      ).rejects.toThrow(/Collect & pay/);
      expect(await deps.db.stockMovements.count()).toBe(0);
    });
  });

  describe('overdue and reservations', () => {
    it('an unpaid order past its day stops reserving but stays in overdue', async () => {
      const p = await later({ pickupAt: '2026-11-21T10:00:00+08:00' });
      expect(await stockOf('cake6')).toMatchObject({ reserved: 1 });
      deps.advance(24 * 3600_000); // 21 Nov 09:00: pickup day, still reserved
      expect(await stockOf('cake6')).toMatchObject({ reserved: 1 });
      deps.advance(24 * 3600_000); // 22 Nov
      expect(await stockOf('cake6')).toMatchObject({ reserved: 0, onHand: 0, available: 0 });
      const open = await openPreorders(deps);
      expect(open.overdue.map((x) => x.id)).toEqual([p.id]);
    });

    it('a paid overdue order keeps reserving', async () => {
      const p = await createPreorder(deps, {
        requestId: 'po-paid', staffId: aina, customerName: 'Mei', phone: '1', pickupAt: TOMORROW_10, notes: '',
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'card'), payment: { tenderedSen: null },
      });
      deps.advance(3 * 24 * 3600_000);
      expect(await stockOf('cake6')).toMatchObject({ reserved: 1 });
      expect((await openPreorders(deps)).overdue.map((x) => x.id)).toEqual([p.id]);
    });

    it('a cancelled overdue unpaid order leaves the list', async () => {
      const p = await later({ pickupAt: '2026-11-19T10:00:00+08:00' });
      expect((await openPreorders(deps)).overdue).toHaveLength(1);
      await cancelUnpaidPreorder(deps, { preorderId: p.id, staffId: aina, reason: 'gone' });
      expect((await openPreorders(deps)).overdue).toHaveLength(0);
    });
  });

  describe('pay now through the full cart', () => {
    it('pay now with a voucher from the cart works', async () => {
      const p = await createPreorder(deps, {
        requestId: 'po-v', staffId: aina, customerName: 'Mei', phone: '1', pickupAt: TOMORROW_10, notes: '',
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'card', { voucherCode: 'RM5OFF' }), payment: { tenderedSen: null },
      });
      const sale = (await deps.db.sales.get(p.saleId!))!;
      expect(sale.summary.totalSen).toBe(6300);
      expect(sale.summary.voucherCode).toBe('RM5OFF');
      expect(p).toMatchObject({ status: 'open', frozenLines: null, dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null });
    });

    it('pay now with cash takes the tendered amount', async () => {
      const p = await createPreorder(deps, {
        requestId: 'po-c', staffId: aina, customerName: 'Mei', phone: '1', pickupAt: TODAY_15, notes: '',
        cart: cartOf([{ variantId: 'cake6', qty: 1 }], 'cash'), payment: { tenderedSen: 10000 },
      });
      const sale = (await deps.db.sales.get(p.saleId!))!;
      expect(sale).toMatchObject({ tenderedSen: 10000, changeSen: 3200 });
    });
  });
});

describe('Dexie version 4 upgrade', () => {
  it('maps status paid to open, gives old rows the new fields, and fixes queued payloads', async () => {
    const name = `v3-${Math.random().toString(36).slice(2)}`;
    const old = new Dexie(name, { indexedDB, IDBKeyRange });
    old.version(1).stores(SCHEMA_V1);
    old.version(2).stores(SCHEMA_V2);
    old.version(3).stores(SCHEMA_V3);
    const row = (id: string, status: string) => ({
      id, customerName: 'A', phone: '1', pickupAt: '2026-11-21T10:00:00+08:00', notes: '', status,
      lines: [{ variantId: 'cake6', qty: 1, itemName: 'Cake', variantName: 'Cake 6"' }],
      saleId: `s-${id}`, version: 1, createdAt: '2026-11-20T01:00:00Z', updatedAt: '2026-11-20T01:00:00Z', staffId: 'u1',
    });
    await old.table('preorders').bulkAdd([row('P1', 'paid'), row('P2', 'ready'), row('P3', 'collected'), row('P4', 'cancelled')]);
    await old.table('settings').add({ id: 'settings', deviceId: 'T1' });
    await old.table('outbox').add({
      actionId: 'a1', kind: 'preorder', recordId: 'P1', createdAt: '2026-11-20T01:00:00Z',
      payload: { kind: 'preorder', preorder: row('P1', 'paid'), movements: [] },
    });
    old.close();

    const db = new PosDb(name, { indexedDB, IDBKeyRange });
    await db.open();
    expect(db.verno).toBe(14);
    const rows = await db.preorders.orderBy('id').toArray();
    expect(rows.map((r) => r.status)).toEqual(['open', 'ready', 'collected', 'cancelled']);
    for (const r of rows) {
      expect(r).toMatchObject({ frozenLines: null, dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null });
      expect(r.saleId).toBe(`s-${r.id}`);
    }
    const queued = (await db.outbox.get(1))!.payload;
    if (queued.kind !== 'preorder') throw new Error('expected a preorder payload');
    expect(queued.preorder.status).toBe('open');
    expect(queued.preorder).toMatchObject({ frozenLines: null, dueSen: null, cancelReason: '' });
    expect(await db.settings.get('settings')).toMatchObject({ closedWeekdays: [], holidays: [] });
    db.close();
  });
});

describe('a Preorder row type', () => {
  it('has the unpaid fields (compile-time check)', () => {
    const p: Preorder = {
      id: 'x', customerName: '', phone: '', pickupAt: '', notes: '', status: 'open', lines: [], saleId: null,
      frozenLines: null, dueSen: null, cancelReason: '', cancelledBy: null, cancelledAt: null,
      version: 1, createdAt: '', updatedAt: '', staffId: '',
    };
    expect(p.saleId).toBeNull();
  });
});
