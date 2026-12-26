import { describe, expect, it } from 'vitest';
import { ruleDiscounts, ruleOutcome } from '../../../src/domain/promotions/calculators';

const c = (id: string, p: number, q: number) => ({ lineId: id, variantId: id, categoryId: 'cat', unitPriceSen: p, qty: q });

describe('ruleDiscounts', () => {
  it('percent_off rounds half up per line', () => {
    expect(ruleDiscounts({ type: 'percent_off', bp: 1500 }, [c('a', 450, 1)])).toEqual({ a: 68 });
  });
  it('amount_off is per unit, capped at unit price', () => {
    expect(ruleDiscounts({ type: 'amount_off', sen: 100 }, [c('a', 450, 2)])).toEqual({ a: 200 });
    expect(ruleDiscounts({ type: 'amount_off', sen: 999 }, [c('a', 450, 1)])).toEqual({ a: 450 });
  });
  it('fixed_price discounts down to the price, never negative', () => {
    expect(ruleDiscounts({ type: 'fixed_price', sen: 400 }, [c('a', 450, 2)])).toEqual({ a: 100 });
    expect(ruleDiscounts({ type: 'fixed_price', sen: 500 }, [c('a', 450, 1)])).toEqual({ a: 0 });
  });
  it('buy_x_get_y frees the cheapest units', () => {
    const r = { type: 'buy_x_get_y', buyQty: 2, getQty: 1 } as const;
    expect(ruleDiscounts(r, [c('a', 450, 4)])).toEqual({ a: 450 });
    expect(ruleDiscounts(r, [c('m', 550, 2), c('a', 450, 1)])).toEqual({ m: 0, a: 450 });
    expect(ruleDiscounts(r, [c('a', 450, 2)])).toEqual({ a: 0 });
  });
  it('buy_x_get_y breaks price ties in favour of the earlier line', () => {
    const r = { type: 'buy_x_get_y', buyQty: 1, getQty: 1 } as const;
    expect(ruleDiscounts(r, [c('x', 500, 1), c('y', 500, 1)])).toEqual({ x: 500, y: 0 });
  });
  it('bundle_price discounts cheapest N units down to the bundle price', () => {
    const r = { type: 'bundle_price', qty: 3, sen: 1200 } as const;
    const b = ruleDiscounts(r, [c('a', 450, 2), c('m', 550, 2)]);
    expect(b.a! + b.m!).toBe(250);
    expect(b).toEqual({ a: 156, m: 94 });
    expect(ruleDiscounts(r, [c('a', 450, 2)])).toEqual({ a: 0 });
  });
  it('bundle_price never goes negative when bundle price exceeds the units', () => {
    expect(ruleDiscounts({ type: 'bundle_price', qty: 2, sen: 5000 }, [c('a', 450, 2)])).toEqual({ a: 0 });
  });
  it('returns an entry for every line and {} for no lines', () => {
    expect(ruleDiscounts({ type: 'percent_off', bp: 1000 }, [])).toEqual({});
    expect(ruleDiscounts({ type: 'bundle_price', qty: 3, sen: 100 }, [c('a', 450, 1), c('b', 300, 1)])).toEqual({ a: 0, b: 0 });
  });
});

describe('ruleOutcome members (lines that get the promotion id)', () => {
  it('per-unit rules: only lines with a discount > 0', () => {
    expect(ruleOutcome({ type: 'fixed_price', sen: 500 }, [c('a', 450, 1), c('m', 550, 1)])).toEqual({
      discounts: { a: 0, m: 50 },
      members: ['m'],
    });
    expect(ruleOutcome({ type: 'percent_off', bp: 1000 }, [c('a', 450, 1)]).members).toEqual(['a']);
  });
  it('buy_x_get_y: lines with a unit in a complete group, even with a 0 share', () => {
    // 4 croissants as a x3 + b x1, buy 2 get 1: 1 group of 3 units.
    // Stable cheapest-first (all 450): a, a, a, b. The group is a, a, a; the free unit is the first a.
    // b's unit is outside the group, so b is not a member.
    const r = { type: 'buy_x_get_y', buyQty: 2, getQty: 1 } as const;
    expect(ruleOutcome(r, [c('a', 450, 3), c('b', 450, 1)])).toEqual({ discounts: { a: 450, b: 0 }, members: ['a'] });
    // m x2 + a x1: cheapest-first a, m, m form the group; a is free, both lines are members.
    expect(ruleOutcome(r, [c('m', 550, 2), c('a', 450, 1)])).toEqual({ discounts: { m: 0, a: 450 }, members: ['m', 'a'] });
    // No complete group: nobody.
    expect(ruleOutcome(r, [c('a', 450, 2)]).members).toEqual([]);
  });
  it('bundle_price: lines with a unit in a bundle, only when the bundle discounts', () => {
    const r = { type: 'bundle_price', qty: 3, sen: 1200 } as const;
    // cheapest-first a, a, m, m -> bundle a, a, m; the second m is left over but m still has a unit in.
    expect(ruleOutcome(r, [c('a', 450, 2), c('m', 550, 2)]).members).toEqual(['a', 'm']);
    // bundle of 2 at 5000 is worth more than the units: no discount, no members.
    expect(ruleOutcome({ type: 'bundle_price', qty: 2, sen: 5000 }, [c('a', 450, 2)]).members).toEqual([]);
    // a x2 + g x1 (4500), any 2 for 800: bundle is a, a (900 -> 800, 100 off); g is outside.
    expect(ruleOutcome({ type: 'bundle_price', qty: 2, sen: 800 }, [c('g', 4500, 1), c('a', 450, 2)])).toEqual({
      discounts: { g: 0, a: 100 },
      members: ['a'],
    });
  });
});
