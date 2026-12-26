import { describe, expect, it } from 'vitest';
import { choosePromotions, type OptimizerLine } from '../../../src/domain/promotions/optimizer';
import type { Promotion, PromotionRule, PromotionScope } from '../../../src/domain/types';
import { makeCampaign, makeCondition, makeCtx, variants } from '../../fixtures/catalog';

const now = makeCtx().now;
const campaigns = [makeCampaign()];

function promo(id: string, rule: PromotionRule, scope: PromotionScope, extra: Partial<Promotion> = {}): Promotion {
  return makeCondition(id, rule, scope, extra);
}

const onVariant = (...variantIds: string[]): PromotionScope => ({ kind: 'items', variantIds, categoryIds: [] });
const onCategory = (...categoryIds: string[]): PromotionScope => ({ kind: 'items', variantIds: [], categoryIds });
const cart: PromotionScope = { kind: 'cart' };

function line(lineId: string, variantKey: keyof typeof variants, qty: number, eligible = true): OptimizerLine {
  const v = variants[variantKey]!;
  return { lineId, variantId: v.id, categoryId: v.categoryId, unitPriceSen: v.priceSen, qty, eligible };
}

describe('choosePromotions', () => {
  it('picks the item promotion with the larger discount (fixed price beats 10%)', () => {
    const lines = [line('L1', 'croissant', 2)];
    const p1 = promo('P1', { type: 'percent_off', bp: 1000 }, onVariant('croissant'));
    const p2 = promo('P2', { type: 'fixed_price', sen: 400 }, onVariant('croissant'));
    const r = choosePromotions(lines, [p1, p2], now, campaigns);
    expect(r.perLine).toEqual({ L1: { promotionId: 'P2', discountSen: 100 } });
    expect(r.cartPromotionId).toBeNull();
    expect(r.cartDiscountSen).toBe(0);
  });

  it('picks 25% (225 off) over fixed price 400 (100 off)', () => {
    const lines = [line('L1', 'croissant', 2)];
    const p1 = promo('P1', { type: 'percent_off', bp: 2500 }, onVariant('croissant'));
    const p2 = promo('P2', { type: 'fixed_price', sen: 400 }, onVariant('croissant'));
    expect(choosePromotions(lines, [p1, p2], now, campaigns).perLine).toEqual({ L1: { promotionId: 'P1', discountSen: 225 } });
  });

  it('breaks an equal-discount tie by the smaller promotion id, regardless of input order', () => {
    const lines = [line('L1', 'croissant', 2)];
    const p1 = promo('P1', { type: 'amount_off', sen: 50 }, onVariant('croissant'));
    const p2 = promo('P2', { type: 'fixed_price', sen: 400 }, onVariant('croissant'));
    const expected = { L1: { promotionId: 'P1', discountSen: 100 } };
    expect(choosePromotions(lines, [p1, p2], now, campaigns).perLine).toEqual(expected);
    expect(choosePromotions(lines, [p2, p1], now, campaigns).perLine).toEqual(expected);
  });

  it('prefers fewer distinct promotions when totals tie', () => {
    // A (10% pastry) on both lines = 45 + 55 = 100; B (amount 45 on croissant) + A on muffin = 45 + 55 = 100.
    const lines = [line('L1', 'croissant', 1), line('L2', 'muffin', 1)];
    const a = promo('Z', { type: 'percent_off', bp: 1000 }, onCategory('pastry'));
    const b = promo('A', { type: 'amount_off', sen: 45 }, onVariant('croissant'));
    expect(choosePromotions(lines, [b, a], now, campaigns).perLine).toEqual({
      L1: { promotionId: 'Z', discountSen: 45 },
      L2: { promotionId: 'Z', discountSen: 55 },
    });
  });

  it('stacks a bill discount on top of the item discount, computed after it', () => {
    const lines = [line('L1', 'croissant', 1), line('L2', 'giftboxM', 1)];
    const item = promo('P1', { type: 'fixed_price', sen: 400 }, onVariant('croissant'));
    const c = promo('C1', { type: 'percent_off', bp: 500 }, cart);
    const r = choosePromotions(lines, [item, c], now, campaigns);
    expect(r.cartPromotionId).toBe('C1');
    expect(r.cartDiscountSen).toBe(245); // 5% of 4950 - 50 (the item discount comes first)
    expect(r.perLine).toEqual({
      L1: { promotionId: 'P1', discountSen: 50 },
      L2: { promotionId: null, discountSen: 0 },
    });
  });

  it('applies an amount-off bill discount after the item discount too', () => {
    const lines = [line('L1', 'croissant', 2)];
    const item = promo('P1', { type: 'fixed_price', sen: 400 }, onVariant('croissant'));
    const c = promo('C1', { type: 'amount_off', sen: 100 }, cart);
    const r = choosePromotions(lines, [item, c], now, campaigns);
    expect(r.cartPromotionId).toBe('C1');
    expect(r.cartDiscountSen).toBe(100);
    expect(r.perLine).toEqual({ L1: { promotionId: 'P1', discountSen: 100 } });
  });

  it('caps a cart amount_off at eligible gross and ties cart promotions by smaller id', () => {
    const lines = [line('L1', 'croissant', 1), line('L2', 'muffin', 1, false)];
    const c2 = promo('C2', { type: 'amount_off', sen: 9999 }, cart);
    const c1 = promo('C1', { type: 'percent_off', bp: 10000 }, cart);
    const r = choosePromotions(lines, [c2, c1], now, campaigns);
    expect(r.cartPromotionId).toBe('C1');
    expect(r.cartDiscountSen).toBe(450);
  });

  it('gives no cart promotion when eligible gross is 0', () => {
    const lines = [line('L1', 'croissantClr', 1, false)];
    const c = promo('C1', { type: 'amount_off', sen: 100 }, cart);
    const r = choosePromotions(lines, [c], now, campaigns);
    expect(r.cartPromotionId).toBeNull();
    expect(r.cartDiscountSen).toBe(0);
    expect(r.perLine).toEqual({ L1: { promotionId: null, discountSen: 0 } });
  });

  it('never applies a promotion to an ineligible (clearance) line', () => {
    const lines = [line('L1', 'croissantClr', 1, false), line('L2', 'croissant', 1)];
    const p = promo('P1', { type: 'percent_off', bp: 1000 }, onCategory('pastry'));
    expect(choosePromotions(lines, [p], now, campaigns).perLine).toEqual({
      L1: { promotionId: null, discountSen: 0 },
      L2: { promotionId: 'P1', discountSen: 45 },
    });
  });

  it('ignores an inactive (expired) promotion', () => {
    const lines = [line('L1', 'croissant', 1)];
    const expired = promo('P1', { type: 'percent_off', bp: 5000 }, onVariant('croissant'));
    const ended = [makeCampaign({ endsAt: '2026-11-01T00:00:00+08:00' })];
    expect(choosePromotions(lines, [expired], now, ended).perLine).toEqual({ L1: { promotionId: null, discountSen: 0 } });
  });

  it('ignores an invalid promotion', () => {
    const lines = [line('L1', 'croissant', 1)];
    const bad = promo('P1', { type: 'percent_off', bp: 20000 }, onVariant('croissant'));
    expect(choosePromotions(lines, [bad], now, campaigns).perLine).toEqual({ L1: { promotionId: null, discountSen: 0 } });
  });

  it('reports a promotion that yields 0 discount as unassigned', () => {
    const lines = [line('L1', 'croissant', 1)];
    const p = promo('P1', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onVariant('croissant'));
    expect(choosePromotions(lines, [p], now, campaigns).perLine).toEqual({ L1: { promotionId: null, discountSen: 0 } });
  });

  it('evaluates lines sharing a promotion together (buy 2 get 1 across lines)', () => {
    const lines = [line('L1', 'croissant', 2), line('L2', 'muffin', 1)];
    const p = promo('P1', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onCategory('pastry'));
    expect(choosePromotions(lines, [p], now, campaigns).perLine).toEqual({
      L1: { promotionId: 'P1', discountSen: 450 },
      L2: { promotionId: 'P1', discountSen: 0 },
    });
  });

  it('gives the id only to lines with a unit in a complete group (4 croissants as 3 + 1, buy 2 get 1)', () => {
    // One group of 3. Stable cheapest-first (all 450): L1, L1, L1, L2, so L1's units form the group
    // and the first L1 unit is free. L2 contributes nothing, so it gets no id.
    const lines = [line('L1', 'croissant', 3), line('L2', 'croissant', 1)];
    const p = promo('B2G1', { type: 'buy_x_get_y', buyQty: 2, getQty: 1 }, onVariant('croissant'));
    expect(choosePromotions(lines, [p], now, campaigns).perLine).toEqual({
      L1: { promotionId: 'B2G1', discountSen: 450 },
      L2: { promotionId: null, discountSen: 0 },
    });
  });

  it('falls back to greedy for more than 4096 assignments', () => {
    // 7 croissants (PA only) + 6 muffins (PA or PB): 2^7 * 3^6 = 93312 assignments.
    // Greedy: PA over all 13 = 2600 beats PB over muffins = 1980, so PA takes every line.
    // Exhaustive would give PA on croissants (1400) + PB on muffins (1980) = 3380.
    const lines = Array.from({ length: 13 }, (_, i) => line(`L${i}`, i % 2 === 0 ? 'croissant' : 'muffin', 1));
    const pa = promo('PA', { type: 'amount_off', sen: 200 }, onCategory('pastry'));
    const pb = promo('PB', { type: 'percent_off', bp: 6000 }, onVariant('muffin'));
    const r = choosePromotions(lines, [pb, pa], now, campaigns);
    expect(Object.keys(r.perLine)).toHaveLength(13);
    for (const l of lines) expect(r.perLine[l.lineId]).toEqual({ promotionId: 'PA', discountSen: 200 });
    expect(r.cartPromotionId).toBeNull();
  });

  describe('assignment-count boundary (strategies disagree on the pastry lines)', () => {
    // PX = buy 1 get 1 on pastry. All of M1, M2, C1 -> 1 group, croissant free (450).
    // Exhaustive drops C1 -> M1 + M2, a muffin free (550). Cake lines each have only PC.
    const px = promo('PX', { type: 'buy_x_get_y', buyQty: 1, getQty: 1 }, onCategory('pastry'));
    const pc = promo('PC', { type: 'percent_off', bp: 1000 }, onVariant('cake6'));
    const build = (cakes: number): OptimizerLine[] => [
      line('M1', 'muffin', 1),
      line('M2', 'muffin', 1),
      line('C1', 'croissant', 1),
      ...Array.from({ length: cakes }, (_, i) => line(`K${i}`, 'cake6', 1)),
    ];

    it('stays exhaustive at exactly 4096 assignments (12 lines x 1 promotion)', () => {
      const r = choosePromotions(build(9), [px, pc], now, campaigns);
      expect(r.perLine.M1).toEqual({ promotionId: 'PX', discountSen: 550 });
      expect(r.perLine.M2).toEqual({ promotionId: 'PX', discountSen: 0 });
      expect(r.perLine.C1).toEqual({ promotionId: null, discountSen: 0 });
      expect(r.perLine.K0).toEqual({ promotionId: 'PC', discountSen: 680 });
    });

    it('goes greedy at 8192 assignments (13 lines x 1 promotion)', () => {
      const r = choosePromotions(build(10), [px, pc], now, campaigns);
      // Greedy gives PX all three pastry lines. Stable cheapest-first: C1 (450), M1, M2 (550).
      // One group of 2 = C1 + M1; C1 is free. M2's unit is outside every group, so M2 gets no id.
      expect(r.perLine.M1).toEqual({ promotionId: 'PX', discountSen: 0 });
      expect(r.perLine.M2).toEqual({ promotionId: null, discountSen: 0 });
      expect(r.perLine.C1).toEqual({ promotionId: 'PX', discountSen: 450 });
      expect(r.perLine.K9).toEqual({ promotionId: 'PC', discountSen: 680 });
    });
  });
});
