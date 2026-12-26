import { describe, expect, it } from 'vitest';
import { priceCart, type CartInput, type CartLineInput, type PricingContext, type Variant } from '../../src/domain';
import { makeCondition, makeCtx, variants } from '../fixtures/catalog';

const base = (id: string, name: string, price: number, cost: number, itemId: string, extra: Partial<Variant> = {}): Variant => ({
  id, sku: id.toUpperCase(), itemId, categoryId: 'deli', name, priceSen: price, costSen: cost, lowStockThreshold: 0,
  isClearance: false, clearanceOfVariantId: null, active: true, ...extra,
});

function ctxWith(extra: Partial<PricingContext> = {}): PricingContext {
  const c = makeCtx(extra);
  c.variants.cheese = base('cheese', 'Cheese', 1200, 800, 'cheese', { soldBy: 'kg' });
  c.variants.nuts = base('nuts', 'Nuts', 250, 120, 'nuts', { soldBy: '100g' });
  c.variants.special = base('special', 'Cake of the day', 0, 0, 'special', { openPrice: true, openPriceMinSen: 500, openPriceMaxSen: 20000 });
  c.variants.anyprice = base('anyprice', 'Any price', 0, 0, 'anyprice', { openPrice: true });
  return c;
}
const cart = (lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput => ({
  lines, cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', ...over,
});
const line = (lineId: string, variantId: string, over: Partial<CartLineInput> = {}): CartLineInput => ({
  lineId, variantId, qty: 1, manualDiscount: null, ...over,
});

describe('sold by weight', () => {
  it('prices weight x rate with qty 1, and keeps weight, rate and cost on the line', () => {
    const r = priceCart(cart([line('L1', 'cheese', { weightG: 350 })]), ctxWith());
    expect(r.errors).toEqual([]);
    const l = r.lines[0]!;
    expect(l.qty).toBe(1);
    expect(l.weightG).toBe(350);
    expect(l.soldBy).toBe('kg');
    expect(l.rateSen).toBe(1200);
    expect(l.unitPriceSen).toBe(420);
    expect(l.grossSen).toBe(420);
    expect(l.unitCostSen).toBe(280); // 800/kg x 0.35 kg
    expect(r.totalSen).toBe(420);
  });
  it('per 100 g', () => {
    const r = priceCart(cart([line('L1', 'nuts', { weightG: 250 })]), ctxWith());
    expect(r.lines[0]!.grossSen).toBe(625);
  });
  it('requires a weight, whole grams, within the maximum, and qty 1', () => {
    const c = ctxWith();
    expect(priceCart(cart([line('L1', 'cheese')]), c).errors).toEqual([{ code: 'WEIGHT_REQUIRED', lineId: 'L1' }]);
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 0 })]), c).errors[0]!.code).toBe('BAD_WEIGHT');
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 12.5 })]), c).errors[0]!.code).toBe('BAD_WEIGHT');
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 100_001 })]), c).errors[0]!.code).toBe('BAD_WEIGHT');
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 100, qty: 2 })]), c).errors[0]!.code).toBe('BAD_WEIGHT');
  });
  it('a unit variant takes no weight', () => {
    expect(priceCart(cart([line('L1', 'croissant', { weightG: 100 })]), ctxWith()).errors[0]!.code).toBe('BAD_WEIGHT');
  });
  it('SST and the add-ons apply to the weighed price', () => {
    const c = ctxWith({ sst: { enabled: true, rateBp: 600 } });
    const r = priceCart(
      cart([line('L1', 'cheese', { weightG: 500, addons: [{ addonId: 'a', name: 'Slice', priceSen: 50 }] })]),
      c,
    );
    expect(r.lines[0]!.unitPriceSen).toBe(650); // 600 + 50
    expect(r.lines[0]!.sstSen).toBe(39);
    expect(r.totalSen).toBe(689);
  });
  it('is left out of promotions but counts toward the bill', () => {
    const c = ctxWith({
      promotions: [makeCondition('P', { type: 'percent_off', bp: 5000 }, { kind: 'items', variantIds: ['cheese'], categoryIds: [] })],
    });
    const r = priceCart(cart([line('L1', 'cheese', { weightG: 500 })]), c);
    expect(r.lines[0]!.promotionDiscountSen).toBe(0);
    expect(r.totalSen).toBe(600);
  });
  it('a manual discount works on the weighed line', () => {
    const r = priceCart(cart([line('L1', 'cheese', { weightG: 500, manualDiscount: { kind: 'amount', sen: 100, reason: 'ends' } })]), ctxWith());
    expect(r.lines[0]!.netSen).toBe(500);
  });
});

describe('open price', () => {
  it('uses the typed price', () => {
    const r = priceCart(cart([line('L1', 'special', { openPriceSen: 4500 })]), ctxWith());
    expect(r.errors).toEqual([]);
    expect(r.lines[0]!.unitPriceSen).toBe(4500);
    expect(r.lines[0]!.openPrice).toBe(true);
    expect(r.totalSen).toBe(4500);
  });
  it('quantity multiplies the typed price', () => {
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 1000, qty: 3 })]), ctxWith()).totalSen).toBe(3000);
  });
  it('enforces min and max, inclusive', () => {
    const c = ctxWith();
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 499 })]), c).errors).toEqual([{ code: 'PRICE_BELOW_MIN', lineId: 'L1', limit: 500 }]);
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 500 })]), c).errors).toEqual([]);
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 20000 })]), c).errors).toEqual([]);
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 20001 })]), c).errors).toEqual([{ code: 'PRICE_ABOVE_MAX', lineId: 'L1', limit: 20000 }]);
  });
  it('without limits any price is accepted, including 0', () => {
    expect(priceCart(cart([line('L1', 'anyprice', { openPriceSen: 0 })]), ctxWith()).errors).toEqual([]);
    expect(priceCart(cart([line('L1', 'anyprice', { openPriceSen: 99_999 })]), ctxWith()).errors).toEqual([]);
  });
  it('needs a price, a whole number of sen, and is refused on a fixed-price variant', () => {
    const c = ctxWith();
    expect(priceCart(cart([line('L1', 'special')]), c).errors[0]!.code).toBe('PRICE_REQUIRED');
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 10.5 })]), c).errors[0]!.code).toBe('BAD_PRICE');
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: -1 })]), c).errors[0]!.code).toBe('BAD_PRICE');
    expect(priceCart(cart([line('L1', 'croissant', { openPriceSen: 100 })]), c).errors[0]!.code).toBe('BAD_PRICE');
  });
  it('takes part in promotions like any priced line', () => {
    const c = ctxWith({
      promotions: [makeCondition('P', { type: 'percent_off', bp: 1000 }, { kind: 'items', variantIds: ['special'], categoryIds: [] })],
    });
    expect(priceCart(cart([line('L1', 'special', { openPriceSen: 1000 })]), c).lines[0]!.promotionDiscountSen).toBe(100);
  });
});

describe('min and max quantity per bill', () => {
  const limits = { croissant: { minQty: 2, maxQty: 6 }, cheese: { minQty: 200, maxQty: 2000 } };
  it('is not checked when there are no limits', () => {
    expect(priceCart(cart([line('L1', 'croissant')]), ctxWith()).errors).toEqual([]);
  });
  it('flags a bill below the minimum and above the maximum, with the limit', () => {
    const c = ctxWith({ itemLimits: limits });
    expect(priceCart(cart([line('L1', 'croissant')]), c).errors).toEqual([{ code: 'QTY_BELOW_MIN', lineId: 'L1', itemId: 'croissant', limit: 2 }]);
    expect(priceCart(cart([line('L1', 'croissant', { qty: 7 })]), c).errors).toEqual([{ code: 'QTY_ABOVE_MAX', lineId: 'L1', itemId: 'croissant', limit: 6 }]);
    expect(priceCart(cart([line('L1', 'croissant', { qty: 2 })]), c).errors).toEqual([]);
    expect(priceCart(cart([line('L1', 'croissant', { qty: 6 })]), c).errors).toEqual([]);
  });
  it('counts every line of the item together', () => {
    const c = ctxWith({ itemLimits: { croissant: { minQty: null, maxQty: 4 } } });
    const r = priceCart(cart([line('L1', 'croissant', { qty: 3 }), line('L2', 'croissant', { qty: 2, manualDiscount: { kind: 'amount', sen: 10, reason: 'x' } })]), c);
    expect(r.errors).toEqual([{ code: 'QTY_ABOVE_MAX', lineId: 'L1', itemId: 'croissant', limit: 4 }]);
  });
  it('a weighed item is limited in grams', () => {
    const c = ctxWith({ itemLimits: limits });
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 100 })]), c).errors[0]).toMatchObject({ code: 'QTY_BELOW_MIN', limit: 200 });
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 250 })]), c).errors).toEqual([]);
    expect(priceCart(cart([line('L1', 'cheese', { weightG: 2500 })]), c).errors[0]).toMatchObject({ code: 'QTY_ABOVE_MAX', limit: 2000 });
  });
  it('an item that is not in the bill is not checked', () => {
    expect(priceCart(cart([line('L1', 'muffin')]), ctxWith({ itemLimits: limits })).errors).toEqual([]);
  });
});

it('the fixture variants stay unit-priced', () => {
  expect(variants.croissant!.soldBy).toBeUndefined();
});
