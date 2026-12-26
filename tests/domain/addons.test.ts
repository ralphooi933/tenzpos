import { describe, expect, it } from 'vitest';
import { priceCart } from '../../src/domain/pricing';
import type { CartAddon, CartInput, CartLineInput, Promotion } from '../../src/domain/types';
import { makeCondition, makeCtx } from '../fixtures/catalog';

const MILK: CartAddon = { addonId: 'milk', name: 'Milk', priceSen: 100 };
const SHOT: CartAddon = { addonId: 'shot', name: 'Extra shot', priceSen: 250 };

const line = (lineId: string, variantId: string, qty = 1, addons?: CartAddon[]): CartLineInput => ({
  lineId,
  variantId,
  qty,
  manualDiscount: null,
  ...(addons ? { addons } : {}),
});
const cart = (lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput => ({
  lines,
  cartManualDiscount: null,
  voucherCode: null,
  paymentMethod: 'card',
  ...over,
});
const promo = (id: string, rule: Promotion['rule'], scope: Promotion['scope']): Promotion => makeCondition(id, rule, scope);

describe('add-ons in pricing', () => {
  it('unit price is the variant price plus the add-ons, per unit', () => {
    const r = priceCart(cart([line('L1', 'croissant', 2, [MILK, SHOT])]), makeCtx());
    expect(r.errors).toEqual([]);
    const l = r.lines[0]!;
    expect(l.unitPriceSen).toBe(450 + 100 + 250);
    expect(l.grossSen).toBe(2 * 800);
    expect(l.addons).toEqual([MILK, SHOT]);
    expect(r.totalSen).toBe(1600);
  });

  it('a line without add-ons has none and the plain price', () => {
    const r = priceCart(cart([line('L1', 'croissant')]), makeCtx());
    expect(r.lines[0]!.unitPriceSen).toBe(450);
    expect(r.lines[0]!.addons).toEqual([]);
  });

  it('a promotion discounts the full unit price including add-ons', () => {
    const ctx = makeCtx({ promotions: [promo('P10', { type: 'percent_off', bp: 1000 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] })] });
    const r = priceCart(cart([line('L1', 'croissant', 1, [MILK])]), ctx);
    expect(r.lines[0]!.promotionDiscountSen).toBe(55); // 10% of 550
    expect(r.lines[0]!.netSen).toBe(495);
  });

  it('fixed_price and amount_off work on the unit price with add-ons', () => {
    const fixed = makeCtx({ promotions: [promo('F', { type: 'fixed_price', sen: 400 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] })] });
    const r1 = priceCart(cart([line('L1', 'croissant', 2, [MILK])]), fixed);
    expect(r1.lines[0]!.netSen).toBe(800); // 2 x 400
    const amt = makeCtx({ promotions: [promo('A', { type: 'amount_off', sen: 50 }, { kind: 'items', variantIds: ['croissant'], categoryIds: [] })] });
    const r2 = priceCart(cart([line('L1', 'croissant', 2, [MILK])]), amt);
    expect(r2.lines[0]!.netSen).toBe(2 * 550 - 100);
  });

  it('a manual percent discount and a cart discount apply to the add-on price too', () => {
    const r = priceCart(
      cart([{ ...line('L1', 'croissant', 1, [MILK]), manualDiscount: { kind: 'percent', bp: 5000, reason: 'staff' } }]),
      makeCtx(),
    );
    expect(r.lines[0]!.manualDiscountSen).toBe(275);
    expect(r.lines[0]!.netSen).toBe(275);
    const r2 = priceCart(cart([line('L1', 'croissant', 1, [MILK])], { cartManualDiscount: { kind: 'amount', sen: 100, reason: 'x' } }), makeCtx());
    expect(r2.lines[0]!.netSen).toBe(450);
  });

  it('rejects a bad add-on price', () => {
    for (const bad of [-1, 1.5, Number.NaN]) {
      const r = priceCart(cart([line('L1', 'croissant', 1, [{ ...MILK, priceSen: bad }])]), makeCtx());
      expect(r.errors).toEqual([{ code: 'BAD_ADDON', lineId: 'L1' }]);
      expect(r.lines).toHaveLength(0);
    }
  });

  it('same variant with different add-ons are separate lines that both price', () => {
    const r = priceCart(cart([line('L1', 'croissant', 1), line('L2', 'croissant', 1, [MILK])]), makeCtx());
    expect(r.lines.map((l) => l.unitPriceSen)).toEqual([450, 550]);
    expect(r.subtotalSen).toBe(1000);
  });
});

describe('per-item SST', () => {
  const sstOn = { enabled: true, rateBp: 600 };

  it('an exempt item gets rate 0 and no SST while others pay', () => {
    const ctx = makeCtx({ sst: sstOn, nonSstItemIds: ['giftboxM'] });
    const r = priceCart(cart([line('L1', 'croissant', 1), line('L2', 'giftboxM', 1)]), ctx);
    const [a, b] = r.lines as [(typeof r.lines)[0], (typeof r.lines)[0]];
    expect(a.sstRateBp).toBe(600);
    expect(a.sstSen).toBe(27);
    expect(b.sstRateBp).toBe(0);
    expect(b.sstSen).toBe(0);
    expect(r.sstSen).toBe(27);
    expect(r.totalSen).toBe(450 + 4500 + 27);
  });

  it('missing or empty nonSstItemIds means every item follows the shop', () => {
    for (const ctx of [makeCtx({ sst: sstOn }), makeCtx({ sst: sstOn, nonSstItemIds: [] })]) {
      const r = priceCart(cart([line('L1', 'giftboxM')]), ctx);
      expect(r.lines[0]!.sstRateBp).toBe(600);
      expect(r.sstSen).toBe(270);
    }
  });

  it('SST off in the shop stays off', () => {
    const r = priceCart(cart([line('L1', 'croissant')]), makeCtx({ nonSstItemIds: [] }));
    expect(r.sstSen).toBe(0);
  });

  it('a variant of an exempt item (clearance shares the item) is exempt too', () => {
    const ctx = makeCtx({ sst: sstOn, nonSstItemIds: ['croissant'] });
    const r = priceCart(cart([line('L1', 'croissantClr')]), ctx);
    expect(r.lines[0]!.sstRateBp).toBe(0);
  });

  it('mixed cart with add-ons, a cart discount and cash rounding sums correctly', () => {
    const ctx = makeCtx({ sst: sstOn, nonSstItemIds: ['muffin'] });
    const input = cart(
      [line('L1', 'croissant', 3, [MILK]), line('L2', 'muffin', 2, [SHOT]), line('L3', 'cake6', 1)],
      { paymentMethod: 'cash', cartManualDiscount: { kind: 'percent', bp: 1234, reason: 'regular' } },
    );
    const r = priceCart(input, ctx);
    expect(r.errors).toEqual([]);
    const net = r.lines.reduce((s, l) => s + l.netSen, 0);
    const gross = r.lines.reduce((s, l) => s + l.grossSen, 0);
    expect(gross).toBe(3 * 550 + 2 * 800 + 6800);
    expect(r.subtotalSen).toBe(gross);
    expect(gross - net).toBe(r.manualDiscountSen); // the allocation sums to the discount exactly
    for (const l of r.lines) {
      expect(l.sstSen).toBe(l.sstRateBp === 0 ? 0 : Math.floor((l.netSen * 600 + 5000) / 10000));
    }
    expect(r.lines.find((l) => l.lineId === 'L2')!.sstSen).toBe(0);
    expect(r.sstSen).toBe(r.lines.reduce((s, l) => s + l.sstSen, 0));
    expect(r.totalBeforeRoundingSen).toBe(net + r.sstSen);
    expect(r.totalSen).toBe(r.totalBeforeRoundingSen + r.roundingAdjustmentSen);
    expect(r.totalSen % 5).toBe(0);
  });
});
