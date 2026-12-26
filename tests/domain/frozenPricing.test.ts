import { describe, expect, it } from 'vitest';
import { freezeLines, priceCart } from '../../src/domain/pricing';
import type { CartInput, CartLineInput, Promotion, Voucher } from '../../src/domain/types';
import { makeCondition, makeCtx } from '../fixtures/catalog';

const promo = (id: string, rule: Promotion['rule'], scope: Promotion['scope']): Promotion => makeCondition(id, rule, scope);

const pct20 = promo('P20', { type: 'percent_off', bp: 2000 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] });

const cart = (lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput => ({
  lines,
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
  ...over,
});

const ctxAt5 = (over = {}) => {
  const ctx = makeCtx(over);
  ctx.variants.croissant = { ...ctx.variants.croissant!, priceSen: 500 };
  return ctx;
};

describe('frozen line pricing', () => {
  it('frozen line ignores catalog price and promotions', () => {
    const ctx = ctxAt5({ promotions: [pct20] });
    const live = priceCart(cart([{ lineId: 'L1', variantId: 'croissant', qty: 3, manualDiscount: null }]), ctx);
    expect(live.lines[0]!.promotionDiscountSen).toBeGreaterThan(0);
    const out = priceCart(
      cart([
        {
          lineId: 'L1',
          variantId: 'croissant',
          qty: 3,
          manualDiscount: null,
          frozen: { unitPriceSen: 400, promotionId: null, promotionDiscountSen: 0 },
        },
      ]),
      ctx,
    );
    const l = out.lines[0]!;
    expect(l.grossSen).toBe(1200);
    expect(l.promotionDiscountSen).toBe(0);
    expect(l.netSen).toBe(1200);
    expect(l.promotionId).toBeNull();
    expect(out.appliedPromotionIds).toEqual([]);
  });

  it('frozen line still takes voucher and manual discount', () => {
    const v: Voucher = {
      code: 'RM1',
      kind: { type: 'amount', sen: 100 },
      minSpendSen: 0,
      expiresAt: null,
      maxUses: 1,
      usedCount: 0,
      active: true,
    };
    const frozen = { unitPriceSen: 1000, promotionId: null, promotionDiscountSen: 0 };
    const ctx = makeCtx({ vouchers: [v] });
    const withVoucher = priceCart(
      cart([{ lineId: 'L1', variantId: 'croissant', qty: 1, manualDiscount: null, frozen }], { voucherCode: 'RM1' }),
      ctx,
    );
    expect(withVoucher.totalSen).toBe(900);
    expect(withVoucher.errors).toEqual([]);
    const withManual = priceCart(
      cart([
        {
          lineId: 'L1',
          variantId: 'croissant',
          qty: 1,
          manualDiscount: { kind: 'amount', sen: 100, reason: 'regular' },
          frozen,
        },
      ]),
      ctx,
    );
    expect(withManual.totalSen).toBe(900);
  });

  it('freezeLines round-trips', () => {
    const cp = promo('CP', { type: 'percent_off', bp: 1000 }, { kind: 'cart' });
    const lines: CartLineInput[] = [
      { lineId: 'L1', variantId: 'croissant', qty: 3, manualDiscount: null },
      { lineId: 'L2', variantId: 'giftboxM', qty: 1, manualDiscount: null },
    ];
    for (const promotions of [[pct20], [cp], [pct20, cp]]) {
      const ctx = ctxAt5({ promotions });
      const priced = priceCart(cart(lines), ctx);
      const frozen = freezeLines(priced);
      expect(frozen).toHaveLength(priced.lines.length);
      const again = priceCart(
        cart(lines.map((l, i) => ({ ...l, frozen: frozen[i]! }))),
        ctxAt5({ promotions: [] }),
      );
      expect(again.totalSen).toBe(priced.totalSen);
      again.lines.forEach((l, i) => {
        expect(l.promotionDiscountSen).toBe(priced.lines[i]!.promotionDiscountSen + priced.lines[i]!.cartDiscountSen);
      });
    }
    // The line promotion alone round-trips line by line.
    const priced = priceCart(cart(lines), ctxAt5({ promotions: [pct20] }));
    const again = priceCart(cart(lines.map((l, i) => ({ ...l, frozen: freezeLines(priced)[i]! }))), ctxAt5());
    expect(again.lines.map((l) => l.promotionDiscountSen)).toEqual(priced.lines.map((l) => l.promotionDiscountSen));
    expect(again.lines.map((l) => l.netSen)).toEqual(priced.lines.map((l) => l.netSen));
  });

  it('SST and cash rounding are computed over frozen amounts', () => {
    const lines: CartLineInput[] = [{ lineId: 'L1', variantId: 'croissant', qty: 3, manualDiscount: null }];
    const keyIn = ctxAt5({ promotions: [pct20], sst: { enabled: true, rateBp: 600 } });
    const live = priceCart(cart(lines, { paymentMethod: 'cash' }), keyIn);
    const frozen = freezeLines(priceCart(cart(lines, { paymentMethod: 'card' }), keyIn));
    const later = ctxAt5({ promotions: [], sst: { enabled: true, rateBp: 600 } });
    later.variants.croissant = { ...later.variants.croissant!, priceSen: 900 };
    const out = priceCart(
      cart(lines.map((l, i) => ({ ...l, frozen: frozen[i]! })), { paymentMethod: 'cash' }),
      later,
    );
    expect(out.totalSen).toBe(live.totalSen);
    expect(out.sstSen).toBe(live.sstSen);
    expect(out.roundingAdjustmentSen).toBe(live.roundingAdjustmentSen);
  });
});
