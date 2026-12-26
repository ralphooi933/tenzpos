import { describe, expect, it } from 'vitest';
import { priceCart } from '../../src/domain/pricing';
import type {
  CartInput,
  CartLineInput,
  ManualDiscount,
  PaymentMethod,
  PricedCart,
  PricingContext,
  Promotion,
  PromotionRule,
  PromotionScope,
  Voucher,
  VoucherKind,
} from '../../src/domain/types';
import { makeCampaign, makeCondition, makeCtx } from '../fixtures/catalog';

function promo(id: string, rule: PromotionRule, scope: PromotionScope): Promotion {
  return makeCondition(id, rule, scope);
}

function voucher(code: string, kind: VoucherKind, minSpendSen = 0): Voucher {
  return { code, kind, minSpendSen, expiresAt: null, maxUses: 1, usedCount: 0, active: true };
}

const onVariant = (...variantIds: string[]): PromotionScope => ({ kind: 'items', variantIds, categoryIds: [] });
const onCategory = (...categoryIds: string[]): PromotionScope => ({ kind: 'items', variantIds: [], categoryIds });
const wholeCart: PromotionScope = { kind: 'cart' };

function line(lineId: string, variantId: string, qty = 1, manualDiscount: ManualDiscount | null = null): CartLineInput {
  return { lineId, variantId, qty, manualDiscount };
}

function cart(lines: CartLineInput[], over: Partial<CartInput> = {}): CartInput {
  return { lines, cartManualDiscount: null, voucherCode: null, paymentMethod: 'card', ...over };
}

const cartA = (over: Partial<CartInput> = {}): CartInput =>
  cart([line('L1', 'croissant', 2), line('L2', 'giftboxM', 1)], over);

const pay = (paymentMethod: PaymentMethod) => ({ paymentMethod });

/** Every worked example, by name; each test below and the invariant test run these. */
const scenarios: Record<string, () => PricedCart> = {
  A: () => priceCart(cartA(pay('cash')), makeCtx()),
  B_card: () =>
    priceCart(
      cart([line('L1', 'croissant')], pay('card')),
      makeCtx({ promotions: [promo('P15', { type: 'percent_off', bp: 1500 }, onVariant('croissant'))] }),
    ),
  B_cash: () =>
    priceCart(
      cart([line('L1', 'croissant')], pay('cash')),
      makeCtx({ promotions: [promo('P15', { type: 'percent_off', bp: 1500 }, onVariant('croissant'))] }),
    ),
  C: () =>
    priceCart(
      cart([line('L1', 'croissant', 4)]),
      makeCtx({ promotions: [promo('B2G1', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onVariant('croissant'))] }),
    ),
  D: () =>
    priceCart(
      cart([line('L1', 'croissant', 2), line('L2', 'muffin', 2)]),
      makeCtx({ promotions: [promo('ANY3', { type: 'bundle_price', qty: 3, sen: 1200 }, onCategory('pastry'))] }),
    ),
  E: () =>
    priceCart(
      cart([line('L1', 'croissant', 2)]),
      makeCtx({
        promotions: [
          promo('P1', { type: 'percent_off', bp: 1000 }, onVariant('croissant')),
          promo('P2', { type: 'fixed_price', sen: 400 }, onVariant('croissant')),
        ],
      }),
    ),
  F: () =>
    priceCart(
      cart([line('L1', 'croissant'), line('L2', 'giftboxM')], pay('card')),
      makeCtx({
        promotions: [
          promo('FIX400', { type: 'fixed_price', sen: 400 }, onVariant('croissant')),
          promo('CART5', { type: 'percent_off', bp: 500 }, wholeCart),
        ],
      }),
    ),
  G_ok: () =>
    priceCart(
      cartA({ voucherCode: 'RM5' }),
      makeCtx({ vouchers: [voucher('RM5', { type: 'amount', sen: 500 }, 3000)] }),
    ),
  G_minSpend: () =>
    priceCart(
      cartA({ voucherCode: 'RM5' }),
      makeCtx({ vouchers: [voucher('RM5', { type: 'amount', sen: 500 }, 6000)] }),
    ),
  H: () =>
    priceCart(
      cart([line('L1', 'croissantClr')], { voucherCode: 'TEN' }),
      makeCtx({
        promotions: [promo('PASTRY10', { type: 'percent_off', bp: 1000 }, onCategory('pastry'))],
        vouchers: [voucher('TEN', { type: 'percent', bp: 1000 })],
      }),
    ),
  I_staffMeal: () =>
    priceCart(cart([line('L1', 'croissant', 1, { kind: 'amount', sen: 1000, reason: 'staff meal' })]), makeCtx()),
  I_staffMealNoReason: () =>
    priceCart(cart([line('L1', 'croissant', 1, { kind: 'amount', sen: 1000, reason: '  ' })]), makeCtx()),
  I_manualBeatsPromo: () =>
    priceCart(
      cart([line('L1', 'croissant', 1, { kind: 'amount', sen: 50, reason: 'regular' })]),
      makeCtx({ promotions: [promo('P15', { type: 'percent_off', bp: 1500 }, onVariant('croissant'))] }),
    ),
  I_noReasonPromoApplies: () =>
    priceCart(
      cart([line('L1', 'croissant', 1, { kind: 'amount', sen: 50, reason: '' })]),
      makeCtx({ promotions: [promo('P15', { type: 'percent_off', bp: 1500 }, onVariant('croissant'))] }),
    ),
  M: () =>
    priceCart(
      cartA({ voucherCode: 'RM5', cartManualDiscount: { kind: 'amount', sen: 1000, reason: 'damaged box' } }),
      makeCtx({ vouchers: [voucher('RM5', { type: 'amount', sen: 500 }, 5000)] }),
    ),
  J_card: () =>
    priceCart(cart([line('L1', 'muffin')], pay('card')), makeCtx({ sst: { enabled: true, rateBp: 800 } })),
  J_cash: () =>
    priceCart(cart([line('L1', 'muffin')], pay('cash')), makeCtx({ sst: { enabled: true, rateBp: 800 } })),
  K: () =>
    priceCart(
      cart([line('L1', 'croissant')], { voucherCode: 'RM100' }),
      makeCtx({ vouchers: [voucher('RM100', { type: 'amount', sen: 10000 })] }),
    ),
  L: () => priceCart(cart([line('L1', 'croissant'), line('BAD', 'nope'), line('L3', 'muffin')]), makeCtx()),
  freeItem: () =>
    priceCart(
      cart([line('L1', 'muffin'), line('L2', 'croissant')], { voucherCode: ' freebun ' }),
      makeCtx({ vouchers: [voucher('FREEBUN', { type: 'free_item', variantId: 'croissant' })] }),
    ),
  cartManualPercent: () =>
    priceCart(cartA({ cartManualDiscount: { kind: 'percent', bp: 1000, reason: 'loyal' } }), makeCtx()),
  cartManualNoReason: () =>
    priceCart(cartA({ cartManualDiscount: { kind: 'amount', sen: 1000, reason: '' } }), makeCtx()),
};

const run = (name: string): PricedCart => (scenarios[name] as () => PricedCart)();

describe('priceCart worked examples', () => {
  it('A: 2 croissants + gift box M, cash, no promotions', () => {
    const r = run('A');
    expect(r.subtotalSen).toBe(5400);
    expect(r.totalSen).toBe(5400);
    expect(r.roundingAdjustmentSen).toBe(0);
    expect(r.errors).toEqual([]);
    expect(r.lines.map((l) => l.sstRateBp)).toEqual([0, 0]); // SST off
  });

  it('B: 15% item promotion, card', () => {
    const r = run('B_card');
    expect(r.totalSen).toBe(382);
    expect(r.promotionDiscountSen).toBe(68);
    expect(r.appliedPromotionIds).toEqual(['P15']);
  });

  it('B: 15% item promotion, cash rounds 382 to 380', () => {
    const r = run('B_cash');
    expect(r.totalBeforeRoundingSen).toBe(382);
    expect(r.roundingAdjustmentSen).toBe(-2);
    expect(r.totalSen).toBe(380);
  });

  it('C: 4 croissants, buy 2 get 1', () => {
    const r = run('C');
    expect(r.promotionDiscountSen).toBe(450);
    expect(r.totalSen).toBe(1350);
  });

  it('D: any 3 pastries for RM12', () => {
    expect(run('D').totalSen).toBe(1750);
  });

  it('E: best of 10% vs fixed price 400 picks P2', () => {
    const r = run('E');
    expect(r.appliedPromotionIds).toEqual(['P2']);
    expect(r.lines[0]?.promotionId).toBe('P2');
    expect(r.totalSen).toBe(800);
  });

  it('F: fixed price 400 on croissant, then cart 5% on what is left', () => {
    const r = run('F');
    expect(r.cartPromotionId).toBe('CART5');
    expect(r.appliedPromotionIds).toEqual(['CART5', 'FIX400']);
    expect(r.promotionDiscountSen).toBe(295); // 50 item + 5% of 4900
    expect(r.lines.map((l) => l.promotionId)).toEqual(['FIX400', null]);
    expect(r.lines.map((l) => l.promotionDiscountSen)).toEqual([50, 0]);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([20, 225]);
    expect(r.totalSen).toBe(4655);
  });

  it('G: RM5 voucher at minimum spend 3000 applies', () => {
    const r = run('G_ok');
    expect(r.voucherDiscountSen).toBe(500);
    expect(r.voucherCode).toBe('RM5');
    expect(r.totalSen).toBe(4900);
  });

  it('G: RM5 voucher at minimum spend 6000 fails', () => {
    const r = run('G_minSpend');
    expect(r.errors).toEqual([{ code: 'VOUCHER_MIN_SPEND', minSpendSen: 6000 }]);
    expect(r.voucherDiscountSen).toBe(0);
    expect(r.voucherCode).toBeNull();
    expect(r.totalSen).toBe(5400);
  });

  it('H: clearance gets no promotion but takes a 10% voucher', () => {
    const r = run('H');
    expect(r.promotionDiscountSen).toBe(0);
    expect(r.appliedPromotionIds).toEqual([]);
    expect(r.voucherDiscountSen).toBe(20);
    expect(r.totalSen).toBe(180);
  });

  it('I: manual line discount is capped at the line amount', () => {
    const r = run('I_staffMeal');
    expect(r.manualDiscountSen).toBe(450);
    expect(r.lines[0]?.manualDiscountSen).toBe(450);
    expect(r.totalSen).toBe(0);
  });

  it('I: manual line discount without a reason is ignored', () => {
    const r = run('I_staffMealNoReason');
    expect(r.errors).toEqual([{ code: 'MANUAL_REASON_REQUIRED', lineId: 'L1' }]);
    expect(r.manualDiscountSen).toBe(0);
    expect(r.totalSen).toBe(450);
  });

  it('I: a valid manual line discount replaces the promotion', () => {
    const r = run('I_manualBeatsPromo');
    expect(r.appliedPromotionIds).toEqual([]);
    expect(r.promotionDiscountSen).toBe(0);
    expect(r.manualDiscountSen).toBe(50);
    expect(r.totalSen).toBe(400);
  });

  it('I: a manual discount without a reason leaves the promotion in place', () => {
    const r = run('I_noReasonPromoApplies');
    expect(r.errors).toEqual([{ code: 'MANUAL_REASON_REQUIRED', lineId: 'L1' }]);
    expect(r.appliedPromotionIds).toEqual(['P15']);
    expect(r.totalSen).toBe(382);
  });

  it('M: voucher minimum spend is checked before the cart manual discount', () => {
    const r = run('M');
    expect(r.errors).toEqual([]);
    expect(r.voucherDiscountSen).toBe(500);
    expect(r.manualDiscountSen).toBe(1000);
    expect(r.totalSen).toBe(3900);
  });

  it('J: SST 8% on a muffin, card', () => {
    const r = run('J_card');
    expect(r.sstSen).toBe(44);
    expect(r.totalSen).toBe(594);
    expect(r.lines[0]?.sstRateBp).toBe(800);
  });

  it('J: SST 8% on a muffin, cash rounds up', () => {
    const r = run('J_cash');
    expect(r.totalSen).toBe(595);
    expect(r.roundingAdjustmentSen).toBe(1);
  });

  it('K: a voucher larger than the cart never goes negative', () => {
    const r = run('K');
    expect(r.voucherDiscountSen).toBe(450);
    expect(r.totalSen).toBe(0);
  });

  it('L: an unknown variant is excluded and the rest is priced', () => {
    const r = run('L');
    expect(r.errors).toEqual([{ code: 'UNKNOWN_VARIANT', lineId: 'BAD' }]);
    expect(r.lines.map((l) => l.lineId)).toEqual(['L1', 'L3']);
    expect(r.totalSen).toBe(1000);
  });
});

describe('priceCart other rules', () => {
  it('rejects quantities that are not integers >= 1', () => {
    const r = priceCart(
      cart([line('Z', 'croissant', 0), line('H', 'croissant', 1.5), line('N', 'croissant', -1), line('OK', 'muffin')]),
      makeCtx(),
    );
    expect(r.errors).toEqual([
      { code: 'BAD_QTY', lineId: 'Z' },
      { code: 'BAD_QTY', lineId: 'H' },
      { code: 'BAD_QTY', lineId: 'N' },
    ]);
    expect(r.lines.map((l) => l.lineId)).toEqual(['OK']);
    expect(r.totalSen).toBe(550);
  });

  it('credits a free-item voucher to the first matching line', () => {
    const r = run('freeItem');
    expect(r.voucherCode).toBe('FREEBUN');
    expect(r.voucherDiscountSen).toBe(450);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([0, 450]);
    expect(r.totalSen).toBe(550);
  });

  it('splits a cart manual percent discount across lines', () => {
    const r = run('cartManualPercent');
    expect(r.manualDiscountSen).toBe(540);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([90, 450]);
    expect(r.totalSen).toBe(4860);
  });

  it('ignores a cart manual discount without a reason', () => {
    const r = run('cartManualNoReason');
    expect(r.errors).toEqual([{ code: 'MANUAL_REASON_REQUIRED' }]);
    expect(r.manualDiscountSen).toBe(0);
    expect(r.totalSen).toBe(5400);
  });

  it('does not mutate its inputs', () => {
    const input = cartA({ voucherCode: 'RM5', cartManualDiscount: { kind: 'amount', sen: 100, reason: 'x' } });
    const ctx: PricingContext = makeCtx({
      promotions: [promo('CART5', { type: 'percent_off', bp: 500 }, wholeCart)],
      vouchers: [voucher('RM5', { type: 'amount', sen: 500 })],
    });
    const inputCopy = structuredClone(input);
    const ctxCopy = structuredClone(ctx);
    priceCart(input, ctx);
    expect(input).toEqual(inputCopy);
    expect(ctx).toEqual(ctxCopy);
  });
});

describe('priceCart invariants', () => {
  it.each(Object.keys(scenarios))('%s: lines sum to totalBeforeRounding and no line is negative', (name) => {
    const r = run(name);
    const sum = r.lines.reduce((s, l) => s + l.netSen + l.sstSen, 0);
    expect(sum).toBe(r.totalBeforeRoundingSen);
    for (const l of r.lines) expect(l.netSen).toBeGreaterThanOrEqual(0);
  });
});

describe('priceCart config validation', () => {
  const ok = cart([line('L1', 'croissant')]);

  it('throws RangeError when sst.rateBp is not an integer 0..10000, even with SST off', () => {
    for (const rateBp of [-1, 10001, 600.5, NaN]) {
      expect(() => priceCart(ok, makeCtx({ sst: { enabled: false, rateBp } }))).toThrow(RangeError);
      expect(() => priceCart(ok, makeCtx({ sst: { enabled: true, rateBp } }))).toThrow(RangeError);
    }
    expect(() => priceCart(ok, makeCtx({ sst: { enabled: true, rateBp: 0 } }))).not.toThrow();
    expect(() => priceCart(ok, makeCtx({ sst: { enabled: true, rateBp: 10000 } }))).not.toThrow();
  });

  it('throws RangeError when ctx.now is an Invalid Date', () => {
    expect(() => priceCart(ok, makeCtx({ now: new Date('not a date') }))).toThrow(RangeError);
  });

  it('throws RangeError when a used variant has a bad priceSen or costSen', () => {
    const bad = (field: 'priceSen' | 'costSen', value: number): PricingContext => {
      const ctx = makeCtx();
      (ctx.variants.croissant as { priceSen: number; costSen: number })[field] = value;
      return ctx;
    };
    for (const value of [-1, 1.5, NaN]) {
      expect(() => priceCart(ok, bad('priceSen', value))).toThrow(RangeError);
      expect(() => priceCart(ok, bad('costSen', value))).toThrow(RangeError);
    }
    // A bad variant that no line uses is not checked.
    expect(() => priceCart(cart([line('L1', 'muffin')]), bad('priceSen', -1))).not.toThrow();
  });
});

describe('priceCart line checks', () => {
  it('BAD_QTY above 999', () => {
    const r = priceCart(cart([line('BIG', 'croissant', 1000), line('MAX', 'croissant', 999)]), makeCtx());
    expect(r.errors).toEqual([{ code: 'BAD_QTY', lineId: 'BIG' }]);
    expect(r.lines.map((l) => l.lineId)).toEqual(['MAX']);
    expect(r.totalSen).toBe(999 * 450);
  });

  it('excludes a second line that reuses a lineId with DUPLICATE_LINE', () => {
    const r = priceCart(cart([line('L1', 'croissant'), line('L2', 'muffin'), line('L1', 'giftboxM')]), makeCtx());
    expect(r.errors).toEqual([{ code: 'DUPLICATE_LINE', lineId: 'L1' }]);
    expect(r.lines.map((l) => [l.lineId, l.variantId])).toEqual([
      ['L1', 'croissant'],
      ['L2', 'muffin'],
    ]);
    expect(r.totalSen).toBe(1000);
  });
});

describe('priceCart promotion ids and free-item target', () => {
  const b2g1 = promo('B2G1', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onVariant('croissant'));

  it('a line keeps the promotion id only if it has a unit in a complete group', () => {
    // L1 croissant x3 + L2 croissant x1, buy 2 get 1. One group of 3 units.
    // Stable cheapest-first (all 450): L1, L1, L1, L2. The group is L1's 3 units; the first L1 unit is free.
    // L1: promotion 450, id B2G1. L2 contributes no unit to the group: id null, discount 0.
    const r = priceCart(cart([line('L1', 'croissant', 3), line('L2', 'croissant', 1)]), makeCtx({ promotions: [b2g1] }));
    expect(r.lines.map((l) => [l.promotionId, l.promotionDiscountSen])).toEqual([
      ['B2G1', 450],
      [null, 0],
    ]);
    expect(r.appliedPromotionIds).toEqual(['B2G1']);
    expect(r.totalSen).toBe(1350);
  });

  it('copies the id to a group member whose share is 0', () => {
    // L1 croissant x2 + L2 muffin x1, buy 2 get 1 on pastry. Cheapest-first: L1, L1, L2 -> one group of all 3.
    // The free unit is L1's (450). L2 is in the group with a 0 share and keeps the id.
    const r = priceCart(
      cart([line('L1', 'croissant', 2), line('L2', 'muffin', 1)]),
      makeCtx({ promotions: [promo('P', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onCategory('pastry'))] }),
    );
    expect(r.lines.map((l) => [l.promotionId, l.promotionDiscountSen])).toEqual([
      ['P', 450],
      ['P', 0],
    ]);
  });

  it('credits a free-item voucher to the matching line with the largest remaining amount', () => {
    // L1 croissant x1 (450) + L2 croissant x2 (900), buy 2 get 1 on croissant, free-croissant voucher.
    // Promotions: only both lines together make a group (3 units). Cheapest-first (stable): L1, L2, L2.
    //   All 3 units form the group and L1's unit is free -> L1 promo 450, L2 promo 0; both keep id B2G1.
    // Remaining after promotions: L1 0, L2 900. Voucher base = 900; discount = min(450, 900) = 450.
    // Target = croissant line with the largest remaining: L2 (900 > 0). L2 voucher share 450.
    // Net: L1 0, L2 450. Total 450.
    const r = priceCart(
      cart([line('L1', 'croissant', 1), line('L2', 'croissant', 2)], { voucherCode: 'FREEBUN' }),
      makeCtx({ promotions: [b2g1], vouchers: [voucher('FREEBUN', { type: 'free_item', variantId: 'croissant' })] }),
    );
    expect(r.errors).toEqual([]);
    expect(r.lines.map((l) => l.promotionId)).toEqual(['B2G1', 'B2G1']);
    expect(r.lines.map((l) => l.promotionDiscountSen)).toEqual([450, 0]);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([0, 450]);
    expect(r.voucherDiscountSen).toBe(450);
    expect(r.voucherCode).toBe('FREEBUN');
    expect(r.lines.map((l) => l.netSen)).toEqual([0, 450]);
    expect(r.totalSen).toBe(450);
  });

  it('breaks a free-item tie in favour of the lower index', () => {
    // Two croissant lines with 450 remaining each: L1 gets the voucher.
    const r = priceCart(
      cart([line('L1', 'croissant'), line('L2', 'croissant')], { voucherCode: 'FREEBUN' }),
      makeCtx({ vouchers: [voucher('FREEBUN', { type: 'free_item', variantId: 'croissant' })] }),
    );
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([450, 0]);
  });

  it('does not apply a free-item voucher when every matching line has 0 remaining', () => {
    // Croissant 100% off by promotion -> 0 remaining. Base = muffin 550, so the voucher passes its checks,
    // but no croissant line has anything left: discount 0, voucher not applied, no error.
    const r = priceCart(
      cart([line('L1', 'croissant'), line('L2', 'muffin')], { voucherCode: 'FREEBUN' }),
      makeCtx({
        promotions: [promo('FREE', { type: 'percent_off', bp: 10000 }, onVariant('croissant'))],
        vouchers: [voucher('FREEBUN', { type: 'free_item', variantId: 'croissant' })],
      }),
    );
    expect(r.errors).toEqual([]);
    expect(r.voucherCode).toBeNull();
    expect(r.voucherDiscountSen).toBe(0);
    expect(r.totalSen).toBe(550);
  });
});

describe('priceCart ordering', () => {
  it('(a) voucher min spend is checked before a line manual discount', () => {
    // L1 croissant x2 = 900 with a line manual RM5 off; L2 gift box 4500. Gross 5400.
    // Voucher RM5, min spend 5400. Base = 5400 (manual not yet applied) -> valid.
    // Voucher split by remaining 900 : 4500 -> floor(500*900/5400) = 83, floor(500*4500/5400) = 416,
    //   leftover 1 to the larger weight (L2) -> 83, 417.
    // L1 manual: remaining 900 - 83 = 817, RM5 -> 500. Net L1 317, L2 4083. Total 4400.
    const r = priceCart(
      cart([line('L1', 'croissant', 2, { kind: 'amount', sen: 500, reason: 'bruised' }), line('L2', 'giftboxM')], {
        voucherCode: 'RM5',
      }),
      makeCtx({ vouchers: [voucher('RM5', { type: 'amount', sen: 500 }, 5400)] }),
    );
    expect(r.errors).toEqual([]);
    expect(r.voucherDiscountSen).toBe(500);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([83, 417]);
    expect(r.lines.map((l) => l.manualDiscountSen)).toEqual([500, 0]);
    expect(r.lines.map((l) => l.netSen)).toEqual([317, 4083]);
    expect(r.totalSen).toBe(4400);
  });

  it('(b) a cart promotion is split only across eligible lines (not clearance)', () => {
    // Croissant 450, clearance croissant 200, muffin 550. CART10 = 10% of eligible gross 1000 = 100.
    // Split over eligible 450 : 550 -> 45, 55. Clearance gets 0. Net 405, 200, 495. Total 1100.
    const r = priceCart(
      cart([line('L1', 'croissant'), line('L2', 'croissantClr'), line('L3', 'muffin')]),
      makeCtx({ promotions: [promo('CART10', { type: 'percent_off', bp: 1000 }, wholeCart)] }),
    );
    expect(r.cartPromotionId).toBe('CART10');
    expect(r.promotionDiscountSen).toBe(100);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([45, 0, 55]);
    expect(r.lines.map((l) => l.netSen)).toEqual([405, 200, 495]);
    expect(r.totalSen).toBe(1100);
  });

  it('(c) the voucher base excludes the cart-promotion share', () => {
    // Cart A: croissant x2 900 + gift box 4500 = 5400. CART5 = 5% of 5400 = 270, split 900:4500 -> 45, 225.
    // Remaining 855 + 4275 = 5130 = voucher base.
    // TEN (10%, min spend 5130): percentOf(5130, 1000) = floor((5130000 + 5000) / 10000) = 513.
    //   Split 855:4275 -> floor(85.5) = 85, floor(427.5) = 427, leftover 1 to L2 -> 85, 428.
    // Net 855 - 85 = 770, 4275 - 428 = 3847. Total 4617 = 5400 - 270 - 513.
    const ctx = (minSpend: number): PricingContext =>
      makeCtx({
        promotions: [promo('CART5', { type: 'percent_off', bp: 500 }, wholeCart)],
        vouchers: [voucher('TEN', { type: 'percent', bp: 1000 }, minSpend)],
      });
    const r = priceCart(cartA({ voucherCode: 'TEN' }), ctx(5130));
    expect(r.errors).toEqual([]);
    expect(r.promotionDiscountSen).toBe(270);
    expect(r.voucherDiscountSen).toBe(513);
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([45 + 85, 225 + 428]);
    expect(r.lines.map((l) => l.netSen)).toEqual([770, 3847]);
    expect(r.totalSen).toBe(4617);
    // Min spend 5131 is above the base of 5130, so it fails even though gross is 5400.
    const fail = priceCart(cartA({ voucherCode: 'TEN' }), ctx(5131));
    expect(fail.errors).toEqual([{ code: 'VOUCHER_MIN_SPEND', minSpendSen: 5131 }]);
    expect(fail.totalSen).toBe(5130);
  });

  it('(d) a split gives 0 to a line that already has 0 remaining', () => {
    // Croissant 100% off by promotion -> remaining 0. Muffin 550.
    // RM1 voucher: base 550, split 0 : 550 -> 0, 100. Cart manual RM2 on 450: split 0 : 450 -> 0, 200.
    // cartDiscountSen = voucher + cart manual = 0, 300. Net 0, 250. Total 250.
    const r = priceCart(
      cart([line('L1', 'croissant'), line('L2', 'muffin')], {
        voucherCode: 'RM1',
        cartManualDiscount: { kind: 'amount', sen: 200, reason: 'regular' },
      }),
      makeCtx({
        promotions: [promo('FREE', { type: 'percent_off', bp: 10000 }, onVariant('croissant'))],
        vouchers: [voucher('RM1', { type: 'amount', sen: 100 })],
      }),
    );
    expect(r.lines.map((l) => l.cartDiscountSen)).toEqual([0, 300]);
    expect(r.lines.map((l) => l.netSen)).toEqual([0, 250]);
    expect(r.totalSen).toBe(250);
  });
});

describe('priceCart with campaigns', () => {
  const campaign = makeCampaign;
  const inCampaign = promo('P15', { type: 'percent_off', bp: 1500 }, onVariant('croissant'));
  const price = (campaigns: ReturnType<typeof campaign>[]) =>
    priceCart(cart([line('L1', 'croissant')], pay('card')), makeCtx({ promotions: [inCampaign], campaigns }));

  it('applies a condition while its campaign is on', () => {
    expect(price([campaign()]).promotionDiscountSen).toBeGreaterThan(0);
  });
  it('gives no discount when the campaign is off, a draft, expired, not started or missing', () => {
    expect(price([campaign({ active: false })]).promotionDiscountSen).toBe(0);
    expect(price([campaign({ isDraft: true })]).promotionDiscountSen).toBe(0);
    expect(price([campaign({ endsAt: '2026-11-20T12:00:00+08:00' })]).promotionDiscountSen).toBe(0);
    expect(price([campaign({ startsAt: '2026-11-21T00:00:00+08:00' })]).promotionDiscountSen).toBe(0);
    expect(price([]).promotionDiscountSen).toBe(0);
  });
  it('a campaign that never ends keeps applying', () => {
    expect(price([campaign({ endsAt: null })]).promotionDiscountSen).toBeGreaterThan(0);
  });
  it('applies only for an all-customers audience', () => {
    expect(price([campaign({ targetAudienceType: 'member_segment' })]).promotionDiscountSen).toBe(0);
  });
});

describe('priceCart: campaign conditions end to end', () => {
  it('stacks bxgy_same, then a bill discount on what is left, and the money adds up', () => {
    const r = priceCart(
      cart([line('L1', 'croissant', 3), line('L2', 'muffin', 1)]),
      makeCtx({
        promotions: [
          makeCondition('B2G1', { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: { type: 'free' } }, onVariant('croissant')),
          makeCondition('BILL', { type: 'percent_off', bp: 1000 }, wholeCart),
        ],
      }),
    );
    // gross 1350 + 550 = 1900; croissant free 450 -> 1450 left; 10% = 145
    expect(r.lines.map((l) => l.promotionDiscountSen)).toEqual([450, 0]);
    expect(r.cartPromotionId).toBe('BILL');
    expect(r.promotionDiscountSen).toBe(595);
    expect(r.lines.reduce((s, l) => s + l.cartDiscountSen, 0)).toBe(145);
    expect(r.totalSen).toBe(1900 - 595);
  });

  it('minimum spend counts the whole bill, including a clearance line, before discounts', () => {
    const rules = [
      makeCondition('MIN', { type: 'percent_off', bp: 1000 }, onVariant('croissant'), { optionalSettings: { minSpendSen: 650 } }),
    ];
    const without = priceCart(cart([line('L1', 'croissant', 1)]), makeCtx({ promotions: rules }));
    expect(without.promotionDiscountSen).toBe(0); // 450 < 650
    const withClearance = priceCart(cart([line('L1', 'croissant', 1), line('L2', 'croissantClr', 1)]), makeCtx({ promotions: rules }));
    expect(withClearance.promotionDiscountSen).toBe(45); // 450 + 200 = 650 reaches it
  });

  it('a capped condition never takes more than its cap and the lines still add up', () => {
    const r = priceCart(
      cart([line('L1', 'croissant', 2), line('L2', 'muffin', 2)]),
      makeCtx({ promotions: [makeCondition('CAP', { type: 'percent_off', bp: 5000 }, onCategory('pastry'), { optionalSettings: { capSen: 333 } })] }),
    );
    expect(r.promotionDiscountSen).toBe(333);
    expect(r.lines.reduce((s, l) => s + l.promotionDiscountSen, 0)).toBe(333);
    expect(r.totalSen).toBe(450 * 2 + 550 * 2 - 333);
  });

  it('a campaign that never ends keeps pricing far in the future; an ended one stops', () => {
    const rules = [makeCondition('P', { type: 'percent_off', bp: 1000 }, onVariant('croissant'))];
    const never = makeCtx({ promotions: rules, campaigns: [makeCampaign({ endsAt: null })], now: new Date('2035-01-01T04:00:00Z') });
    expect(priceCart(cart([line('L1', 'croissant')]), never).promotionDiscountSen).toBe(45);
    const ended = makeCtx({ promotions: rules, now: new Date('2035-01-01T04:00:00Z') });
    expect(priceCart(cart([line('L1', 'croissant')]), ended).promotionDiscountSen).toBe(0);
  });

  it('a fixed combo discounts one bun and one coffee together', () => {
    const combo = makeCondition(
      'COMBO',
      { type: 'combo_fixed', sen: 800, slots: [{ variantIds: ['croissant'], categoryIds: [] }, { variantIds: ['muffin'], categoryIds: [] }] },
      onVariant(),
    );
    const r = priceCart(cart([line('L1', 'croissant'), line('L2', 'muffin')]), makeCtx({ promotions: [combo] }));
    expect(r.promotionDiscountSen).toBe(200); // 450 + 550 - 800
    expect(r.totalSen).toBe(800);
  });
});
