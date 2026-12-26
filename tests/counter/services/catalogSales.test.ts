import { beforeEach, describe, expect, it } from 'vitest';
import type { CartInput, CartLineInput } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { loadPricingContext, searchSellable, listSellable } from '../../../src/counter/services/catalog';
import { PricingValidationError, ValidationError } from '../../../src/counter/services/errors';
import { completeSale } from '../../../src/counter/services/sales';
import { writeRefund } from '../../../src/counter/services/refunds';
import { currentStock } from '../../../src/counter/services/stock';
import { openShift, shiftCashEvents } from '../../../src/counter/services/shift';
import { createPreorder } from '../../../src/counter/services/preorders';
import { movementCostSen } from '../../../src/domain/weight';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

const line = (lineId: string, variantId: string, qty: number, over: Partial<CartLineInput> = {}): CartLineInput => ({
  lineId, variantId, qty, manualDiscount: null, ...over,
});
const cart = (lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput => ({
  lines, cartManualDiscount: null, voucherCode: null, paymentMethod: 'cash', ...over,
});

describe('catalog fields, open price, weight and payment types at the till', () => {
  let deps: T;
  let staff: string;

  beforeEach(async () => {
    deps = testDeps();
    staff = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, staff, 10000);
    // A weighed variant (RM 12.00 per kg, cost RM 7.00 per kg, 5 kg in stock) and an open-price one.
    await deps.db.variants.put({
      id: 'cheese', sku: 'CHEESE', itemId: 'croissant', categoryId: 'pastry', name: 'Cheese', priceSen: 1200, costSen: 700,
      lowStockThreshold: 0, isClearance: false, clearanceOfVariantId: null, active: true, soldBy: 'kg',
    });
    await deps.db.variants.put({
      id: 'cakeOpen', sku: 'CAKEOPEN', itemId: 'croissant', categoryId: 'pastry', name: 'Custom cake', priceSen: 0, costSen: 0,
      lowStockThreshold: 0, isClearance: false, clearanceOfVariantId: null, active: true, openPrice: true,
      openPriceMinSen: 1000, openPriceMaxSen: 50000,
    });
    await deps.db.stockMovements.add({
      id: 'cheese-in', variantId: 'cheese', type: 'supplier_in', qty: 5000, unitCostSen: 1, createdAt: '2026-11-01T00:00:00.000Z',
      staffId: staff, refId: null, supplierName: 'S', reason: null,
    });
  });

  it('sells a weighed line: price is rate times weight, stock leaves in grams, the line keeps the weight', async () => {
    const r = await completeSale(deps, { requestId: 'w1', staffId: staff, cart: cart([line('a', 'cheese', 1, { weightG: 350 })]), tenderedSen: 500 });
    expect(r.lines[0]).toMatchObject({ weightG: 350, soldBy: 'kg', rateSen: 1200, grossSen: 420, qty: 1 });
    expect(r.sale.summary.totalSen).toBe(420);
    const stock = await currentStock(deps);
    expect(stock.cheese!.onHand).toBe(4650);
    const mv = (await deps.db.stockMovements.toArray()).find((m) => m.refId === r.sale.id && m.variantId === 'cheese');
    // A weighed movement carries the cost per kg (the variant's own cost), never a per-gram figure rounded to a sen.
    expect(mv).toMatchObject({ qty: -350, unitCostSen: 700 });
    expect(movementCostSen(mv!.qty, mv!.unitCostSen!, 'kg')).toBe(-245); // 350 g x RM 7.00/kg = RM 2.45
  });

  it('costs a weighed sale as a whole line: RM 1.00/kg x 350 g is 35 sen in the line, the stock movement and a refund', async () => {
    // The reported bug: cost was rounded to whole sen per gram, so RM 1.00/kg became 0 sen per gram.
    await deps.db.variants.update('cheese', { costSen: 100 });
    const r = await completeSale(deps, { requestId: 'wc1', staffId: staff, cart: cart([line('a', 'cheese', 1, { weightG: 350 })]), tenderedSen: 500 });
    expect(r.lines[0]!.unitCostSen).toBe(35);
    const sold = (await deps.db.stockMovements.toArray()).find((m) => m.refId === r.sale.id)!;
    expect(movementCostSen(sold.qty, sold.unitCostSen!, 'kg')).toBe(-35);
    const rf = await writeRefund(deps, {
      requestId: 'wcr1', saleId: r.sale.id, staffId: staff, approvedBy: staff, reason: 'wrong',
      lines: [{ saleLineId: r.lines[0]!.id, qty: 1, restock: true }],
    });
    const back = (await deps.db.stockMovements.toArray()).find((m) => m.refId === rf.id && m.type === 'refund_return')!;
    expect(movementCostSen(back.qty, back.unitCostSen!, 'kg')).toBe(35);
    expect(back.unitCostSen).toBe(sold.unitCostSen);
    expect(rf.lines[0]!.costSen).toBe(35);
  });

  it('refunds a weighed line whole and puts its grams back', async () => {
    const r = await completeSale(deps, { requestId: 'w2', staffId: staff, cart: cart([line('a', 'cheese', 1, { weightG: 350 })]), tenderedSen: 500 });
    const rf = await writeRefund(deps, {
      requestId: 'rf1', saleId: r.sale.id, staffId: staff, approvedBy: staff, reason: 'wrong',
      lines: [{ saleLineId: r.lines[0]!.id, qty: 1, restock: true }],
    });
    expect(rf.totalSen).toBe(420);
    expect((await currentStock(deps)).cheese!.onHand).toBe(5000);
  });

  it('refuses a weighed line with no weight or a bad weight', async () => {
    await expect(completeSale(deps, { requestId: 'w3', staffId: staff, cart: cart([line('a', 'cheese', 1)]), tenderedSen: 500 })).rejects.toThrow(PricingValidationError);
    await expect(completeSale(deps, { requestId: 'w4', staffId: staff, cart: cart([line('a', 'cheese', 1, { weightG: 0 })]), tenderedSen: 500 })).rejects.toThrow(PricingValidationError);
  });

  it('sells an open-price line at the typed price and enforces the limits', async () => {
    const ok = await completeSale(deps, { requestId: 'o1', staffId: staff, cart: cart([line('a', 'cakeOpen', 1, { openPriceSen: 25000 })]), tenderedSen: 25000 });
    expect(ok.lines[0]).toMatchObject({ unitPriceSen: 25000, openPrice: true });
    await expect(completeSale(deps, { requestId: 'o2', staffId: staff, cart: cart([line('a', 'cakeOpen', 1, { openPriceSen: 500 })]), tenderedSen: 500 })).rejects.toThrow(PricingValidationError);
    await expect(completeSale(deps, { requestId: 'o3', staffId: staff, cart: cart([line('a', 'cakeOpen', 1, { openPriceSen: 60000 })]), tenderedSen: 60000 })).rejects.toThrow(PricingValidationError);
    await expect(completeSale(deps, { requestId: 'o4', staffId: staff, cart: cart([line('a', 'cakeOpen', 1)]), tenderedSen: 500 })).rejects.toThrow(PricingValidationError);
  });

  it('enforces the item minimum and maximum per bill', async () => {
    await deps.db.items.update('croissant', { minQty: 2, maxQty: 4 });
    const ctx = await loadPricingContext(deps);
    expect(ctx.itemLimits!.croissant).toEqual({ minQty: 2, maxQty: 4 });
    await expect(completeSale(deps, { requestId: 'q1', staffId: staff, cart: cart([line('a', 'croissant', 1)]), tenderedSen: 5000 })).rejects.toThrow(PricingValidationError);
    await expect(completeSale(deps, { requestId: 'q2', staffId: staff, cart: cart([line('a', 'croissant', 5)]), tenderedSen: 9000 })).rejects.toThrow(PricingValidationError);
    expect((await completeSale(deps, { requestId: 'q3', staffId: staff, cart: cart([line('a', 'croissant', 3)]), tenderedSen: 9000 })).sale.id).toBeTruthy();
  });

  it('does not take a weighed or open-price line as a pre-order', async () => {
    await expect(
      createPreorder(deps, {
        requestId: 'p1', staffId: staff, pickupAt: '2026-12-20T03:00:00.000Z', customerName: 'A', phone: '012', notes: '',
        cart: cart([line('a', 'cheese', 1, { weightG: 200 })]), payment: 'later',
      } as never),
    ).rejects.toThrow(ValidationError);
  });

  it('keeps the second-language and internal names, and finds an item by them', async () => {
    await deps.db.items.update('croissant', { nameAlt: '牛角包', internalName: 'BK-17' });
    const groups = await listSellable(deps);
    expect(searchSellable(groups, '牛角').length).toBeGreaterThan(0);
    expect(searchSellable(groups, 'bk-17').length).toBeGreaterThan(0);
    const r = await completeSale(deps, { requestId: 'n1', staffId: staff, cart: cart([line('a', 'croissant', 3)]), tenderedSen: 9000 });
    expect(r.lines[0]!.itemNameAlt).toBe('牛角包');
  });

  describe('payment types', () => {
    beforeEach(async () => {
      await deps.db.paymentTypes.bulkPut([
        { id: 'cash', name: 'Cash', kind: 'cash', opensDrawer: true, needsReference: false, active: true, sortOrder: 1 },
        { id: 'cash2', name: 'Cash USD', kind: 'cash', opensDrawer: true, needsReference: false, active: true, sortOrder: 2 },
        { id: 'bank', name: 'Bank transfer', kind: 'bank_transfer', opensDrawer: false, needsReference: true, active: true, sortOrder: 3 },
        { id: 'old', name: 'Old', kind: 'other', opensDrawer: false, needsReference: false, active: false, sortOrder: 4 },
      ]);
    });

    it('rounds a custom cash type to 5 sen and counts it in the drawer; a bank type is exact', async () => {
      const odd = (id: string, method: string, ref?: string) =>
        completeSale(deps, { requestId: id, staffId: staff, cart: cart([line('a', 'croissant', 1)], { paymentMethod: method }), tenderedSen: method.startsWith('cash') ? 1000 : null, paymentRef: ref });
      await deps.db.variants.update('croissant', { priceSen: 453 });
      const c = await odd('c1', 'cash2');
      expect(c.sale.summary.totalSen % 5).toBe(0);
      const b = await odd('c2', 'bank', 'TRX-1');
      expect(b.sale.summary.totalSen).toBe(453);
      expect(b.sale.summary.roundingAdjustmentSen).toBe(0);
      const events = await shiftCashEvents(deps, (await deps.db.shifts.toArray())[0]!.id);
      expect(events.filter((e) => e.kind === 'cash_sale')).toHaveLength(1);
    });

    it('needs a reference when the type asks, and refuses a switched-off or unknown type', async () => {
      const sell = (id: string, method: string, ref?: string) =>
        completeSale(deps, { requestId: id, staffId: staff, cart: cart([line('a', 'croissant', 1)], { paymentMethod: method }), tenderedSen: null, paymentRef: ref });
      await expect(sell('r1', 'bank')).rejects.toThrow(/needs a reference/);
      await expect(sell('r2', 'old')).rejects.toThrow(/switched off/);
      await expect(sell('r3', 'bitcoin')).rejects.toThrow(/not available/);
      expect((await sell('r4', 'bank', 'X')).sale.paymentMethod).toBe('bank');
    });
  });
});
