import { beforeEach, describe, expect, it } from 'vitest';
import { seedDemo } from '../../../src/counter/db/seed';
import { listSellable } from '../../../src/counter/services/catalog';
import { NoOpenShiftError, ValidationError } from '../../../src/counter/services/errors';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { currentStock, dispose, markDown, stockIn } from '../../../src/counter/services/stock';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

let reqSeq = 0;
const rid = () => `req-${++reqSeq}`;

const sellCroissants = (deps: T, staffId: string, qty: number, requestId = 'r1') =>
  completeSale(deps, {
    requestId,
    staffId,
    cart: {
      lines: [{ lineId: 'l1', variantId: 'croissant', qty, manualDiscount: null }],
      cartManualDiscount: null,
      voucherCode: null,
      paymentMethod: 'cash',
    },
    tenderedSen: 100000,
  });

describe('stock services', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    aina = seeded.staffIds[0]!;
    await openShift(deps, aina, 10000);
  });

  it('tracks baked stock-in, sales and disposal', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 40, source: 'baked' });
    await sellCroissants(deps, aina, 5);
    const d = await dispose(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 3, reason: 'burnt' });
    expect(d).toMatchObject({ type: 'disposal', qty: -3, reason: 'burnt', staffId: aina, supplierName: null });
    const stock = await currentStock(deps);
    expect(stock.croissant).toEqual({ onHand: 32, reserved: 0, available: 32, low: false });
  });

  it('returns an entry for every variant, including those without movements', async () => {
    const stock = await currentStock(deps);
    expect(Object.keys(stock).sort()).toEqual((await deps.db.variants.toArray()).map((v) => v.id).sort());
    expect(stock.muffin).toEqual({ onHand: 0, reserved: 0, available: 0, low: true });
  });

  it('a made-to-order variant never shows as low or negative (the server flag, no ingredient data)', async () => {
    await deps.db.variants.update('muffin', { madeToOrder: true });
    await completeSale(deps, {
      requestId: 'mto', staffId: aina,
      cart: { lines: [{ lineId: 'l1', variantId: 'muffin', qty: 3, manualDiscount: null }], cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash' },
      tenderedSen: 100000,
    });
    const stock = await currentStock(deps);
    expect(stock.muffin).toMatchObject({ onHand: -3, available: -3, low: false, madeToOrder: true });
    expect(stock.croissant!.madeToOrder).toBeUndefined();
  });

  it('reserves stock for paid and ready pre-orders only', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    const base = {
      customerName: 'A',
      phone: '1',
      pickupAt: '2026-11-21T10:00:00+08:00',
      notes: '',
      saleId: 's',
      frozenLines: null,
      dueSen: null,
      cancelReason: '',
      cancelledBy: null,
      cancelledAt: null,
      version: 1,
      createdAt: '2026-11-20T01:00:00.000Z',
      updatedAt: '2026-11-20T01:00:00.000Z',
      staffId: aina,
      lines: [{ variantId: 'croissant', qty: 4, itemName: 'Butter Croissant', variantName: 'Butter Croissant' }],
    };
    await deps.db.preorders.bulkAdd([
      { ...base, id: 'p1', status: 'open' },
      { ...base, id: 'p2', status: 'ready' },
      { ...base, id: 'p3', status: 'collected' },
      { ...base, id: 'p4', status: 'cancelled' },
    ]);
    const stock = await currentStock(deps);
    expect(stock.croissant).toEqual({ onHand: 10, reserved: 8, available: 2, low: true });
  });

  it('supplier stock-in updates the variant cost and queues outbox rows', async () => {
    const before = await deps.db.outbox.count();
    const m = await stockIn(deps, {
      requestId: rid(),
      staffId: aina,
      variantId: 'muffin',
      qty: 10,
      source: 'supplier',
      supplierName: 'Sweet Co',
      unitCostSen: 180,
    });
    expect(m).toMatchObject({ type: 'supplier_in', qty: 10, unitCostSen: 180, supplierName: 'Sweet Co', reason: null, refId: null });
    expect((await deps.db.variants.get('muffin'))!.costSen).toBe(180);
    const rows = (await deps.db.outbox.toArray()).slice(before);
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([['stock', m.id]]);
    expect(rows[0]!.payload).toEqual({ kind: 'stock', movements: [m] });
  });

  it('baked stock-in uses the variant cost', async () => {
    const m = await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 2, source: 'baked' });
    expect(m).toMatchObject({ type: 'baked_in', qty: 2, unitCostSen: 150, supplierName: null });
  });

  it('validates stock-in and disposal input', async () => {
    const bad = [
      { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 0, source: 'baked' as const },
      { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 1.5, source: 'baked' as const },
      { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 1, source: 'supplier' as const, unitCostSen: 100 },
      { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 1, source: 'supplier' as const, supplierName: 'X' },
      { requestId: rid(), staffId: aina, variantId: 'nope', qty: 1, source: 'baked' as const },
    ];
    for (const args of bad) await expect(stockIn(deps, args)).rejects.toBeInstanceOf(ValidationError);
    await expect(dispose(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 0, reason: 'expired' })).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.stockMovements.count()).toBe(0);
  });

  it('rejects a stock-out with no reason', async () => {
    for (const reason of [undefined, '', '   ']) {
      await expect(
        dispose(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 1, ...(reason === undefined ? {} : { reason }) }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect(await deps.db.stockMovements.count()).toBe(0);
  });

  it('needs an open shift', async () => {
    const other = testDeps();
    await seedDemo(other);
    await expect(
      stockIn(other, { requestId: rid(), staffId: 'x', variantId: 'croissant', qty: 1, source: 'baked' }),
    ).rejects.toBeInstanceOf(NoOpenShiftError);
    await expect(dispose(other, { requestId: rid(), staffId: 'x', variantId: 'croissant', qty: 1, reason: 'expired' })).rejects.toBeInstanceOf(NoOpenShiftError);
    await expect(markDown(other, { requestId: rid(), staffId: 'x', variantId: 'croissant', qty: 1 })).rejects.toBeInstanceOf(NoOpenShiftError);
  });

  it('marks down into the clearance variant at the source cost', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 40, source: 'baked' });
    await sellCroissants(deps, aina, 5);
    await dispose(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 3, reason: 'expired' });
    const moves = await markDown(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 5 });
    expect(moves.map((m) => [m.variantId, m.type, m.qty, m.unitCostSen, m.staffId])).toEqual([
      ['croissant', 'markdown_out', -5, 150, aina],
      ['croissantClr', 'markdown_in', 5, 150, aina],
    ]);
    const stock = await currentStock(deps);
    expect(stock.croissant!.onHand).toBe(27);
    expect(stock.croissantClr!.onHand).toBe(5);
    expect(moves.every((m) => m.refId === null && m.supplierName === null && m.reason === null)).toBe(true);
  });

  it('rejects mark-down above on hand', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 40, source: 'baked' });
    await expect(markDown(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 50 })).rejects.toBeInstanceOf(ValidationError);
    expect(await deps.db.stockMovements.count()).toBe(1);
  });

  it('rejects mark-down when on hand is negative', async () => {
    await sellCroissants(deps, aina, 2);
    expect((await currentStock(deps)).croissant!.onHand).toBe(-2);
    await expect(markDown(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 1 })).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects mark-down into an archived clearance variant and writes nothing', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    await deps.db.variants.update('croissantClr', { active: false });
    await expect(markDown(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 2 })).rejects.toThrow(
      'That clearance version is archived',
    );
    expect(await deps.db.stockMovements.count()).toBe(1);
  });

  it('rejects mark-down of a variant with no clearance variant', async () => {
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'muffin', qty: 5, source: 'baked' });
    await expect(markDown(deps, { requestId: rid(), staffId: aina, variantId: 'muffin', qty: 1 })).rejects.toThrow('no clearance variant');
  });


  it('stock-in, dispose and mark-down are idempotent by requestId', async () => {
    const a = await stockIn(deps, { requestId: 'in-1', staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    const a2 = await stockIn(deps, { requestId: 'in-1', staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    expect(a2).toEqual(a);
    expect(a.requestId).toBe('in-1');
    const d = await dispose(deps, { requestId: 'd-1', staffId: aina, variantId: 'croissant', qty: 2, reason: 'expired' });
    const d2 = await dispose(deps, { requestId: 'd-1', staffId: aina, variantId: 'croissant', qty: 2, reason: 'expired' });
    expect(d2).toEqual(d);
    const m = await markDown(deps, { requestId: 'm-1', staffId: aina, variantId: 'croissant', qty: 8 });
    // A repeat must not re-check on hand (now 0) or write again.
    const m2 = await markDown(deps, { requestId: 'm-1', staffId: aina, variantId: 'croissant', qty: 8 });
    expect(m2).toEqual(m);
    expect(await deps.db.stockMovements.count()).toBe(4);
    // stock-in, disposal and the mark-down pair: one action each.
    expect((await deps.db.outbox.toArray()).filter((r) => r.kind === 'stock')).toHaveLength(3);
    const stock = await currentStock(deps);
    expect([stock.croissant!.onHand, stock.croissantClr!.onHand]).toEqual([0, 8]);
  });

  it('rejects a stock requestId reused for a different action', async () => {
    await stockIn(deps, { requestId: 'same', staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    await expect(dispose(deps, { requestId: 'same', staffId: aina, variantId: 'croissant', qty: 1, reason: 'expired' })).rejects.toThrow(
      new ValidationError('requestId reused'),
    );
    await expect(markDown(deps, { requestId: 'same', staffId: aina, variantId: 'croissant', qty: 1 })).rejects.toThrow(
      new ValidationError('requestId reused'),
    );
    expect(await deps.db.stockMovements.count()).toBe(1);
  });

  it('the database rejects two stock movements with the same requestId', async () => {
    const row = { variantId: 'croissant', type: 'baked_in' as const, qty: 1, unitCostSen: 150, createdAt: '2026-11-20T01:00:00Z', staffId: aina, refId: null, supplierName: null, reason: null };
    await deps.db.stockMovements.add({ ...row, id: 'a', requestId: 'r' });
    await expect(deps.db.stockMovements.add({ ...row, id: 'b', requestId: 'r' })).rejects.toMatchObject({ name: 'ConstraintError' });
    // Rows written without a requestId (sales, refunds, legacy rows) do not collide.
    await deps.db.stockMovements.add({ ...row, id: 'c' });
    await deps.db.stockMovements.add({ ...row, id: 'd' });
  });
  it('listSellable shows the clearance variant only when it has available stock', async () => {
    const ids = async () =>
      (await listSellable(deps)).flatMap((g) => g.items.flatMap((i) => i.variants.map((v) => v.id)));
    expect(await ids()).not.toContain('croissantClr');
    await stockIn(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 10, source: 'baked' });
    await markDown(deps, { requestId: rid(), staffId: aina, variantId: 'croissant', qty: 4 });
    const after = await ids();
    expect(after).toContain('croissantClr');
    expect(after).toContain('muffin'); // regular variants are always listed, even at 0 stock
  });
});
