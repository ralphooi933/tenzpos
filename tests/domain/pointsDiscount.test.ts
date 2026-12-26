import { describe, expect, it } from 'vitest';
import { priceCart } from '../../src/domain/pricing';
import { totalDiscountSen } from '../../src/domain/discounts';
import type { CartInput } from '../../src/domain/types';
import { makeCondition, makeCtx } from '../fixtures/catalog';

const cart = (over: Partial<CartInput> = {}): CartInput => ({
  lines: [{ lineId: 'L1', variantId: 'croissant', qty: 2, manualDiscount: null }, { lineId: 'L2', variantId: 'giftboxM', qty: 1, manualDiscount: null }],
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
  ...over,
});

describe('points redemption in the pricing optimizer', () => {
  it('is a bill-level discount that changes nothing without points', () => {
    const a = priceCart(cart(), makeCtx());
    const b = priceCart(cart({ pointsDiscountSen: 0 }), makeCtx());
    expect(b).toEqual(a);
    expect(a.pointsDiscountSen).toBe(0);
  });

  it('comes off the bill and is spread over the lines by what is left of each', () => {
    const base = priceCart(cart(), makeCtx());
    const r = priceCart(cart({ pointsDiscountSen: 500 }), makeCtx());
    expect(r.pointsDiscountSen).toBe(500);
    expect(r.totalSen).toBe(base.totalSen - 500);
    expect(r.lines.reduce((s, l) => s + l.cartDiscountSen, 0)).toBe(500);
    expect(r.lines.reduce((s, l) => s + l.netSen, 0)).toBe(base.lines.reduce((s, l) => s + l.netSen, 0) - 500);
    expect(totalDiscountSen(r)).toBe(500);
    // each line keeps gross - discounts = net
    for (const l of r.lines) expect(l.netSen).toBe(l.grossSen - l.promotionDiscountSen - l.manualDiscountSen - l.cartDiscountSen);
  });

  it('is applied after promotions: the promotion is chosen as if there were no points', () => {
    const promo = makeCondition('P10', { type: 'percent_off', bp: 1000 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] });
    const ctx = makeCtx({ promotions: [promo] });
    const without = priceCart(cart(), ctx);
    const withPoints = priceCart(cart({ pointsDiscountSen: 300 }), ctx);
    expect(withPoints.promotionDiscountSen).toBe(without.promotionDiscountSen);
    expect(withPoints.appliedPromotionIds).toEqual(without.appliedPromotionIds);
    expect(withPoints.totalSen).toBe(without.totalSen - 300);
  });

  it('is applied after the voucher and the manual discount, on what is left', () => {
    const ctx = makeCtx({
      vouchers: [{ code: 'TEN', kind: { type: 'amount', sen: 1000 }, minSpendSen: 0, expiresAt: null, maxUses: 5, usedCount: 0, active: true }],
    });
    const base = priceCart(cart({ voucherCode: 'TEN', cartManualDiscount: { kind: 'amount', sen: 200, reason: 'x' } }), ctx);
    const r = priceCart(cart({ voucherCode: 'TEN', cartManualDiscount: { kind: 'amount', sen: 200, reason: 'x' }, pointsDiscountSen: 400 }), ctx);
    expect(r.voucherDiscountSen).toBe(base.voucherDiscountSen);
    expect(r.manualDiscountSen).toBe(base.manualDiscountSen);
    expect(r.totalSen).toBe(base.totalSen - 400);
  });

  it('never takes more than is left of the bill', () => {
    const r = priceCart(cart({ pointsDiscountSen: 999_999 }), makeCtx());
    expect(r.totalSen).toBe(0);
    expect(r.pointsDiscountSen).toBe(r.subtotalSen);
  });

  it('lowers SST with the lines it is spread over', () => {
    const ctx = makeCtx({ sst: { enabled: true, rateBp: 600 } });
    const base = priceCart(cart(), ctx);
    const r = priceCart(cart({ pointsDiscountSen: 1000 }), ctx);
    expect(r.sstSen).toBeLessThan(base.sstSen);
    expect(r.totalBeforeRoundingSen).toBe(r.lines.reduce((s, l) => s + l.netSen + l.sstSen, 0));
  });

  it('rejects a negative or fractional amount as a setup error', () => {
    expect(() => priceCart(cart({ pointsDiscountSen: -1 }), makeCtx())).toThrow(RangeError);
    expect(() => priceCart(cart({ pointsDiscountSen: 1.5 }), makeCtx())).toThrow(RangeError);
  });
});
