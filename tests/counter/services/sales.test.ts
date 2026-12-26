import { beforeEach, describe, expect, it } from 'vitest';
import type { CartInput, CartLineInput } from '../../../src/domain';
import { seedDemo } from '../../../src/counter/db/seed';
import { listSellable, loadPricingContext } from '../../../src/counter/services/catalog';
import { NoOpenShiftError, PricingValidationError, ValidationError } from '../../../src/counter/services/errors';
import { completeSale } from '../../../src/counter/services/sales';
import { openShift } from '../../../src/counter/services/shift';
import { testDeps } from '../helpers';

type T = ReturnType<typeof testDeps>;

const line = (lineId: string, variantId: string, qty: number, over: Partial<CartLineInput> = {}): CartLineInput => ({
  lineId,
  variantId,
  qty,
  manualDiscount: null,
  ...over,
});

const cart = (lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput => ({
  lines,
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'cash',
  ...over,
});

const basket = (): CartInput => cart([line('l1', 'croissant', 2), line('l2', 'giftboxM', 1)]);

describe('completeSale', () => {
  let deps: T;
  let aina: string;

  beforeEach(async () => {
    deps = testDeps();
    const seeded = await seedDemo(deps);
    aina = seeded.staffIds[0]!;
    await openShift(deps, aina, 10000);
  });

  it('stores a trimmed payment reference, or null when blank or missing', async () => {
    const a = await completeSale(deps, { requestId: 'ref1', staffId: aina, cart: basket(), tenderedSen: 6000, paymentRef: '  AUTH 9  ' });
    expect(a.sale.paymentRef).toBe('AUTH 9');
    expect((await deps.db.sales.get(a.sale.id))!.paymentRef).toBe('AUTH 9');
    const b = await completeSale(deps, { requestId: 'ref2', staffId: aina, cart: basket(), tenderedSen: 6000, paymentRef: '   ' });
    expect(b.sale.paymentRef).toBeNull();
    const c = await completeSale(deps, { requestId: 'ref3', staffId: aina, cart: basket(), tenderedSen: 6000 });
    expect(c.sale.paymentRef).toBeNull();
    await expect(
      completeSale(deps, { requestId: 'ref4', staffId: aina, cart: basket(), tenderedSen: 6000, paymentRef: 'x'.repeat(61) }),
    ).rejects.toThrow(/at most 60/);
  });

  it('writes a cash sale with lines, sale movements and outbox rows', async () => {
    const { sale, lines } = await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: basket(),
      tenderedSen: 6000,
    });
    expect(sale.summary.totalSen).toBe(5400);
    expect(sale.tenderedSen).toBe(6000);
    expect(sale.changeSen).toBe(600);
    expect(sale.receiptNo).toBe('T1-000001');
    expect(sale.paymentMethod).toBe('cash');
    expect(sale.source).toBe('counter');
    expect(sale.status).toBe('completed');
    expect(sale.voucherProvisional).toBe(false); // no voucher: in step with voucherStatus 'none'

    expect(lines.map((l) => [l.lineIndex, l.variantId, l.itemName, l.variantName, l.qty])).toEqual([
      [0, 'croissant', 'Butter Croissant', 'Butter Croissant', 2],
      [1, 'giftboxM', 'Gift Box M', 'Gift Box M', 1],
    ]);
    expect(lines.every((l) => l.saleId === sale.id && l.manualDiscountReason === null)).toBe(true);
    expect(await deps.db.saleLines.where('saleId').equals(sale.id).count()).toBe(2);

    const moves = await deps.db.stockMovements.toArray();
    expect(moves.map((m) => [m.type, m.variantId, m.qty, m.unitCostSen, m.refId, m.staffId])).toEqual(
      expect.arrayContaining([
        ['sale', 'croissant', -2, 150, sale.id, aina],
        ['sale', 'giftboxM', -1, 2000, sale.id, aina],
      ]),
    );
    expect(moves).toHaveLength(2);

    const outbox = (await deps.db.outbox.toArray()).filter((o) => o.kind !== 'shift');
    expect(outbox.map((o) => [o.kind, o.recordId])).toEqual([['sale', sale.id]]);
    const payload = outbox[0]!.payload;
    if (payload.kind !== 'sale') throw new Error('expected a sale payload');
    expect(payload.lines).toEqual(lines);
    expect(payload.movements).toHaveLength(2);
    expect(sale.voucherStatus).toBe('none');
  });

  it('numbers the second sale T1-000002', async () => {
    await completeSale(deps, { requestId: 'r1', staffId: aina, cart: basket(), tenderedSen: 6000 });
    const { sale } = await completeSale(deps, { requestId: 'r2', staffId: aina, cart: basket(), tenderedSen: 5400 });
    expect(sale.receiptNo).toBe('T1-000002');
    expect(sale.changeSen).toBe(0);
  });

  it('is idempotent by requestId', async () => {
    const first = await completeSale(deps, { requestId: 'r1', staffId: aina, cart: basket(), tenderedSen: 6000 });
    const second = await completeSale(deps, { requestId: 'r1', staffId: aina, cart: basket(), tenderedSen: 6000 });
    expect(second.sale).toEqual(first.sale);
    expect(second.lines).toEqual(first.lines);
    expect(await deps.db.sales.count()).toBe(1);
    expect(await deps.db.saleLines.count()).toBe(2);
    expect(await deps.db.stockMovements.count()).toBe(2);
    const next = await completeSale(deps, { requestId: 'r2', staffId: aina, cart: basket(), tenderedSen: 6000 });
    expect(next.sale.receiptNo).toBe('T1-000002');
  });

  it('requires a tendered amount for cash, and enough of it', async () => {
    await expect(
      completeSale(deps, { requestId: 'r1', staffId: aina, cart: basket(), tenderedSen: null }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      completeSale(deps, { requestId: 'r2', staffId: aina, cart: basket(), tenderedSen: 5000 }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await deps.db.sales.count()).toBe(0);
    expect(await deps.db.meta.get('receiptSeq')).toBeUndefined();
  });

  it('stores null tendered and change for non-cash methods', async () => {
    const { sale } = await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: cart([line('l1', 'muffin', 1)], { paymentMethod: 'duitnow' }),
      tenderedSen: 1000,
    });
    expect(sale.paymentMethod).toBe('duitnow');
    expect(sale.tenderedSen).toBeNull();
    expect(sale.changeSen).toBeNull();
    expect(sale.summary.totalSen).toBe(550);
  });

  it('requires a payment method', async () => {
    await expect(
      completeSale(deps, {
        requestId: 'r1',
        staffId: aina,
        cart: cart([line('l1', 'muffin', 1)], { paymentMethod: null }),
        tenderedSen: null,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('rejects a manual discount without a reason', async () => {
    const bad = cart([line('l1', 'muffin', 1, { manualDiscount: { kind: 'amount', sen: 100, reason: '  ' } })]);
    const err = await completeSale(deps, { requestId: 'r1', staffId: aina, cart: bad, tenderedSen: 1000 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('MANUAL_REASON_REQUIRED');
    expect(await deps.db.sales.count()).toBe(0);
  });

  it('throws a PricingValidationError that keeps the pricing errors, including minSpendSen', async () => {
    await deps.db.vouchers.update('v-rm5off', { minSpendSen: 2000 });
    const err = await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: cart([line('l1', 'muffin', 1)], { voucherCode: 'RM5OFF' }),
      tenderedSen: 1000,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PricingValidationError);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as PricingValidationError).message).toBe('pricing: VOUCHER_MIN_SPEND');
    expect((err as PricingValidationError).errors).toEqual([{ code: 'VOUCHER_MIN_SPEND', minSpendSen: 2000 }]);
  });

  it('snapshots manual discount reasons on lines and the sale', async () => {
    const c = cart([line('l1', 'muffin', 1, { manualDiscount: { kind: 'amount', sen: 50, reason: 'Dented' } }), line('l2', 'croissant', 1)], {
      cartManualDiscount: { kind: 'percent', bp: 1000, reason: 'Regular' },
    });
    const { sale, lines } = await completeSale(deps, { requestId: 'r1', staffId: aina, cart: c, tenderedSen: 2000 });
    expect(lines.map((l) => l.manualDiscountReason)).toEqual(['Dented', null]);
    expect(sale.manualDiscountReasons).toEqual(['Dented', 'Regular']);
  });

  it('counts a provisional voucher use locally, so RM5OFF cannot be used twice', async () => {
    const withVoucher = (): CartInput => cart([line('l1', 'muffin', 2)], { voucherCode: 'rm5off' });
    const { sale } = await completeSale(deps, { requestId: 'r1', staffId: aina, cart: withVoucher(), tenderedSen: 1000 });
    expect(sale.summary.voucherCode).toBe('RM5OFF');
    expect(sale.summary.voucherDiscountSen).toBe(500);
    expect(sale.summary.totalSen).toBe(600);

    const ctx = await loadPricingContext(deps);
    expect(ctx.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(1);
    expect((await deps.db.vouchers.get('v-rm5off'))!.usedCount).toBe(0);

    const err = await completeSale(deps, { requestId: 'r2', staffId: aina, cart: withVoucher(), tenderedSen: 1100 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toContain('VOUCHER_USED_UP');
  });

  it('lets only one of two concurrent sales use single-use RM5OFF', async () => {
    const withVoucher = (): CartInput => cart([line('l1', 'muffin', 2)], { voucherCode: 'RM5OFF' });
    const results = await Promise.allSettled([
      completeSale(deps, { requestId: 'a', staffId: aina, cart: withVoucher(), tenderedSen: 1000 }),
      completeSale(deps, { requestId: 'b', staffId: aina, cart: withVoucher(), tenderedSen: 1000 }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason).toBeInstanceOf(ValidationError);
    expect((failed[0]!.reason as Error).message).toContain('VOUCHER_USED_UP');
    expect(await deps.db.sales.count()).toBe(1);
  });

  it('writes no stock movements for a pre-order sale', async () => {
    const { sale } = await completeSale(deps, {
      requestId: 'r1',
      staffId: aina,
      cart: basket(),
      tenderedSen: 6000,
      source: 'preorder',
      preorderId: 'po-1',
    });
    expect(sale.source).toBe('preorder');
    expect(sale.preorderId).toBe('po-1');
    expect(await deps.db.stockMovements.count()).toBe(0);
  });
});

describe('completeSale without a shift', () => {
  it('throws NoOpenShiftError', async () => {
    const deps = testDeps();
    const { staffIds } = await seedDemo(deps);
    await expect(
      completeSale(deps, { requestId: 'r1', staffId: staffIds[0]!, cart: basket(), tenderedSen: 6000 }),
    ).rejects.toBeInstanceOf(NoOpenShiftError);
    expect(await deps.db.sales.count()).toBe(0);
  });
});

describe('loadPricingContext', () => {
  it('loads active variants, promotions, vouchers, now and SST', async () => {
    const deps = testDeps();
    await seedDemo(deps);
    await deps.db.variants.update('muffin', { active: false });
    const ctx = await loadPricingContext(deps);
    expect(Object.keys(ctx.variants).sort()).toEqual(['cake6', 'cake8', 'croissant', 'croissantClr', 'giftboxM']);
    expect(ctx.promotions).toEqual([]);
    expect(ctx.vouchers.map((v) => v.code)).toEqual(['RM5OFF']);
    expect(ctx.now.toISOString()).toBe('2026-11-20T01:00:00.000Z');
    expect(ctx.sst).toEqual({ enabled: false, rateBp: 800 });
  });

  it('counts provisional voucher uses on completed and voided sales, not confirmed ones', async () => {
    const deps = testDeps();
    const aina = (await seedDemo(deps)).staffIds[0]!;
    await openShift(deps, aina, 10000);
    await deps.db.vouchers.update('v-rm5off', { maxUses: 10 });
    const use = (requestId: string) =>
      completeSale(deps, { requestId, staffId: aina, cart: cart([line('l1', 'muffin', 2)], { voucherCode: 'RM5OFF' }), tenderedSen: 1000 });
    const voided = await use('a');
    const confirmed = await use('b');
    await deps.db.sales.update(voided.sale.id, { status: 'voided' });
    await deps.db.sales.update(confirmed.sale.id, { voucherStatus: 'confirmed', voucherProvisional: false });
    const ctx = await loadPricingContext(deps);
    expect(ctx.vouchers.find((v) => v.code === 'RM5OFF')!.usedCount).toBe(1);
  });
});

describe('listSellable', () => {
  it('groups active variants under items and categories, sorted by sortOrder', async () => {
    const deps = testDeps();
    await seedDemo(deps);
    await deps.db.items.update('muffin', { active: false });
    await deps.db.variants.update('cake8', { active: false });
    await deps.db.variants.add({ ...(await deps.db.variants.get('croissant'))!, id: 'aCroissantMini', priceSen: 300 });
    await deps.db.stockMovements.add({
      id: 'clr-stock',
      variantId: 'croissantClr',
      type: 'markdown_in',
      qty: 3,
      unitCostSen: 150,
      createdAt: '2026-11-20T01:00:00.000Z',
      staffId: 's',
      refId: null,
      supplierName: null,
      reason: null,
    });
    const groups = await listSellable(deps);
    expect(
      groups.map((g) => [g.category.id, g.items.map((i) => [i.item.id, i.variants.map((v) => v.id)])]),
    ).toEqual([
      ['pastry', [['croissant', ['croissantClr', 'aCroissantMini', 'croissant']]]],
      ['cake', [['cake', ['cake6']]]],
      ['giftbox', [['giftboxM', ['giftboxM']]]],
    ]);
  });
});
