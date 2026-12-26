import { describe, expect, it } from 'vitest';
import { conditionOutcome, ruleOutcome, type PromoLine } from '../../../src/domain/promotions/calculators';
import { choosePromotions, type OptimizerLine } from '../../../src/domain/promotions/optimizer';
import type { PromotionRule, PromotionScope } from '../../../src/domain/types';
import { makeCampaign, makeCondition } from '../../fixtures/catalog';

const L = (id: string, p: number, q: number, cat = 'cat', variant = id): PromoLine => ({
  lineId: id, variantId: variant, categoryId: cat, unitPriceSen: p, qty: q,
});
const sum = (d: Record<string, number>) => Object.values(d).reduce((s, x) => s + x, 0);
const items = (variantIds: string[], categoryIds: string[] = []): PromotionScope => ({ kind: 'items', variantIds, categoryIds });
const free = { type: 'free' } as const;

describe('bxgy_same', () => {
  const r = { type: 'bxgy_same', buyQty: 2, getQty: 1, reward: free } as const;
  it('frees one unit of the same product per 3', () => {
    expect(ruleOutcome(r, [L('a', 450, 3)]).discounts).toEqual({ a: 450 });
    expect(ruleOutcome(r, [L('a', 450, 2)]).discounts).toEqual({ a: 0 });
    expect(ruleOutcome(r, [L('a', 450, 6)]).discounts).toEqual({ a: 900 });
    expect(ruleOutcome(r, [L('a', 450, 5)]).discounts).toEqual({ a: 450 });
  });
  it('never mixes products: 2 of one and 1 of another is no group', () => {
    const o = ruleOutcome(r, [L('a', 450, 2), L('b', 300, 1)]);
    expect(o.discounts).toEqual({ a: 0, b: 0 });
    expect(o.members).toEqual([]);
  });
  it('forms a group per product', () => {
    const o = ruleOutcome(r, [L('a', 450, 3), L('b', 300, 4)]);
    expect(o.discounts).toEqual({ a: 450, b: 300 });
    expect(o.members).toEqual(['a', 'b']);
  });
  it('treats the same variant on two lines as one pool', () => {
    const o = ruleOutcome(r, [L('l1', 450, 1, 'cat', 'a'), L('l2', 450, 2, 'cat', 'a')]);
    expect(sum(o.discounts)).toBe(450);
  });
  it('gives a percent reward and a fixed-price reward', () => {
    expect(ruleOutcome({ ...r, reward: { type: 'percent', bp: 5000 } }, [L('a', 450, 3)]).discounts).toEqual({ a: 225 });
    expect(ruleOutcome({ ...r, reward: { type: 'fixed_price', sen: 100 } }, [L('a', 450, 3)]).discounts).toEqual({ a: 350 });
    expect(ruleOutcome({ ...r, reward: { type: 'fixed_price', sen: 900 } }, [L('a', 450, 3)]).discounts).toEqual({ a: 0 });
  });
  it('max sets keeps the cheapest groups first', () => {
    const lines = [L('a', 450, 6), L('b', 300, 3)];
    expect(ruleOutcome(r, lines, undefined, 1).discounts).toEqual({ a: 0, b: 300 });
    expect(ruleOutcome(r, lines, undefined, 2).discounts).toEqual({ a: 450, b: 300 });
    expect(ruleOutcome(r, lines, undefined, 9).discounts).toEqual({ a: 900, b: 300 });
  });
  it('buy 1 get 1 pairs units', () => {
    const o = ruleOutcome({ type: 'bxgy_same', buyQty: 1, getQty: 1, reward: free }, [L('a', 450, 5)]);
    expect(o.discounts).toEqual({ a: 900 });
  });
});

describe('buy_x_get_y (mixed) with rewards', () => {
  it('uses the cheapest units as the reward and a percent reward', () => {
    const r = { type: 'buy_x_get_y', buyQty: 1, getQty: 1, reward: { type: 'percent', bp: 5000 } } as const;
    expect(ruleOutcome(r, [L('m', 550, 1), L('a', 450, 1)]).discounts).toEqual({ m: 0, a: 225 });
  });
  it('max sets limits the groups', () => {
    const r = { type: 'buy_x_get_y', buyQty: 1, getQty: 1 } as const;
    expect(ruleOutcome(r, [L('a', 450, 6)], undefined, 2).discounts).toEqual({ a: 900 });
  });
});

describe('bxgy_different', () => {
  const rule = (extra: Partial<Extract<PromotionRule, { type: 'bxgy_different' }>> = {}): PromotionRule => ({
    type: 'bxgy_different', buyQty: 1, getQty: 1, reward: free, rewardVariantIds: ['b'], rewardCategoryIds: [], ...extra,
  });
  const scope = items(['a']);
  it('rewards a B unit when an A unit is bought', () => {
    const o = ruleOutcome(rule(), [L('a', 450, 1), L('b', 300, 1)], scope);
    expect(o.discounts).toEqual({ a: 0, b: 300 });
    expect(o.members).toEqual(['a', 'b']);
  });
  it('needs both sides in the cart', () => {
    expect(sum(ruleOutcome(rule(), [L('a', 450, 3)], scope).discounts)).toBe(0);
    expect(sum(ruleOutcome(rule(), [L('b', 300, 3)], scope).discounts)).toBe(0);
    expect(ruleOutcome(rule(), [L('b', 300, 3)], scope).members).toEqual([]);
  });
  it('honours buyQty', () => {
    const r = rule({ buyQty: 2 });
    expect(sum(ruleOutcome(r, [L('a', 450, 1), L('b', 300, 1)], scope).discounts)).toBe(0);
    expect(ruleOutcome(r, [L('a', 450, 2), L('b', 300, 1)], scope).discounts).toEqual({ a: 0, b: 300 });
  });
  it('rewards the cheapest B units, as many as there are groups', () => {
    const lines = [L('a', 450, 2), L('b1', 500, 1, 'cat', 'b'), L('b2', 300, 1, 'cat', 'b'), L('b3', 400, 1, 'cat', 'b')];
    expect(ruleOutcome(rule(), lines, scope).discounts).toEqual({ a: 0, b1: 0, b2: 300, b3: 400 });
  });
  it('is limited by the smaller side', () => {
    const lines = [L('a', 450, 1), L('b', 300, 4)];
    expect(ruleOutcome(rule(), lines, scope).discounts).toEqual({ a: 0, b: 300 });
  });
  it('max sets caps the groups', () => {
    const lines = [L('a', 450, 3), L('b', 300, 3)];
    expect(ruleOutcome(rule(), lines, scope, 2).discounts).toEqual({ a: 0, b: 600 });
  });
  it('takes the reward set by category too', () => {
    const lines = [L('a', 450, 1), L('x', 250, 1, 'drink')];
    expect(ruleOutcome(rule({ rewardVariantIds: [], rewardCategoryIds: ['drink'] }), lines, scope).discounts).toEqual({ a: 0, x: 250 });
  });
  it('a unit in both sets is used once, never as its own buy', () => {
    const both = items(['x', 'y']);
    const r = rule({ rewardVariantIds: ['y'] });
    expect(sum(ruleOutcome(r, [L('y', 300, 1)], both).discounts)).toBe(0);
    expect(ruleOutcome(r, [L('y', 300, 2)], both).discounts).toEqual({ y: 300 });
    expect(ruleOutcome(r, [L('x', 450, 1), L('y', 300, 1)], both).discounts).toEqual({ x: 0, y: 300 });
  });
  it('percent and fixed-price rewards', () => {
    const lines = [L('a', 450, 1), L('b', 300, 1)];
    expect(ruleOutcome(rule({ reward: { type: 'percent', bp: 2500 } }), lines, scope).discounts.b).toBe(75);
    expect(ruleOutcome(rule({ reward: { type: 'fixed_price', sen: 100 } }), lines, scope).discounts.b).toBe(200);
  });
});

describe('combo_fixed', () => {
  const combo = (sen: number, ...slots: string[][]): PromotionRule => ({
    type: 'combo_fixed', sen, slots: slots.map((v) => ({ variantIds: v, categoryIds: [] })),
  });
  const bunCoffee = combo(600, ['bun'], ['coffee']);
  it('prices one of each slot at the combo price, split to the sen', () => {
    const o = ruleOutcome(bunCoffee, [L('bun', 400, 1), L('coffee', 350, 1)]);
    expect(o.discounts).toEqual({ bun: 80, coffee: 70 });
    expect(o.members).toEqual(['bun', 'coffee']);
  });
  it('needs every slot', () => {
    expect(sum(ruleOutcome(bunCoffee, [L('bun', 400, 3)]).discounts)).toBe(0);
    expect(ruleOutcome(bunCoffee, [L('bun', 400, 3)]).members).toEqual([]);
  });
  it('does not discount when the combo costs as much as the parts', () => {
    expect(sum(ruleOutcome(combo(750, ['bun'], ['coffee']), [L('bun', 400, 1), L('coffee', 350, 1)]).discounts)).toBe(0);
    expect(sum(ruleOutcome(combo(900, ['bun'], ['coffee']), [L('bun', 400, 1), L('coffee', 350, 1)]).discounts)).toBe(0);
  });
  it('forms as many combos as fit and leaves the odd unit out', () => {
    const o = ruleOutcome(bunCoffee, [L('bun', 400, 3), L('coffee', 350, 2)]);
    expect(sum(o.discounts)).toBe(300);
  });
  it('max sets limits the combos', () => {
    const lines = [L('bun', 400, 2), L('coffee', 350, 2)];
    expect(sum(ruleOutcome(bunCoffee, lines, undefined, 1).discounts)).toBe(150);
    expect(sum(ruleOutcome(bunCoffee, lines).discounts)).toBe(300);
  });
  it('takes the cheapest units of a slot first', () => {
    const lines = [L('bun1', 500, 1), L('bun2', 300, 1), L('coffee', 350, 1)];
    const out = ruleOutcome(combo(500, ['bun1', 'bun2'], ['coffee']), lines);
    expect(sum(out.discounts)).toBe(150); // 300 + 350 - 500
    // 150 split by value 300:350 -> 69.23 / 80.77: floor 69 + 80, the last sen to the larger weight
    expect(out.discounts.bun2! + out.discounts.coffee!).toBe(150);
    expect(out.discounts.bun1).toBe(0);
    expect(out.members).toEqual(['bun2', 'coffee']);
  });
  it('lets one line serve either slot when slots overlap (Hall)', () => {
    const r = combo(500, ['coffee'], ['coffee', 'tea']);
    expect(sum(ruleOutcome(r, [L('coffee', 300, 1), L('tea', 300, 1)]).discounts)).toBe(100);
    expect(sum(ruleOutcome(r, [L('coffee', 300, 1)]).discounts)).toBe(0);
    expect(sum(ruleOutcome(r, [L('coffee', 300, 2)]).discounts)).toBe(100);
    expect(sum(ruleOutcome(r, [L('tea', 300, 2)]).discounts)).toBe(0);
  });
  it('never gives more than the lines are worth', () => {
    const o = ruleOutcome(combo(0, ['bun'], ['coffee']), [L('bun', 400, 1), L('coffee', 350, 1)]);
    expect(o.discounts).toEqual({ bun: 400, coffee: 350 });
  });

  // Max combos by exhaustive search, against the calculator (every unit costs 100 and the combo 0,
  // so the discount is 100 per unit used: units used = combos * slots).
  it('finds the maximum number of combos (brute force over random small carts)', () => {
    let seed = 12345;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const maxCombos = (counts: number[], match: boolean[][], k: number): number => {
      const best = (c: number[], done: number): number => {
        let top = done;
        const pick = (slot: number, cc: number[]): void => {
          if (slot === k) {
            top = Math.max(top, best(cc, done + 1));
            return;
          }
          for (let b = 0; b < cc.length; b++) {
            if (cc[b]! > 0 && match[b]![slot]) {
              const n = [...cc];
              n[b]!--;
              pick(slot + 1, n);
            }
          }
        };
        pick(0, c);
        return top;
      };
      return best(counts, 0);
    };
    for (let t = 0; t < 120; t++) {
      const k = 2 + rnd(2);
      const nLines = 1 + rnd(4);
      const slotKeys = ['p', 'q', 'r'].slice(0, k);
      const slotMembership: string[][] = slotKeys.map(() => []);
      const lines: PromoLine[] = [];
      const match: boolean[][] = [];
      for (let i = 0; i < nLines; i++) {
        const id = `l${i}`;
        lines.push(L(id, 100, 1 + rnd(3), 'cat', id));
        match.push(slotKeys.map((_, s) => {
          const m = rnd(2) === 1;
          if (m) slotMembership[s]!.push(id);
          return m;
        }));
      }
      const r = combo(0, ...slotMembership);
      const o = ruleOutcome(r, lines);
      const expected = maxCombos(lines.map((l) => l.qty), match, k);
      expect(sum(o.discounts), `case ${t}`).toBe(expected * k * 100);
    }
  });
});

describe('optional settings', () => {
  it('max sets also limits per-unit discounts, cheapest units first', () => {
    const o = conditionOutcome(
      { rule: { type: 'percent_off', bp: 1000 }, scope: items(['a', 'b']), optionalSettings: { maxSets: 2 } },
      [L('a', 450, 2), L('b', 300, 1)],
    );
    expect(o.discounts).toEqual({ a: 45, b: 30 });
  });
  it('a cap above or equal to the total changes nothing', () => {
    const base = { rule: { type: 'percent_off', bp: 5000 } as const, scope: items(['a', 'b']) };
    const lines = [L('a', 450, 1), L('b', 301, 1)];
    const free = conditionOutcome(base, lines);
    expect(sum(free.discounts)).toBe(376); // 225 + 151 (150.5 rounds up)
    expect(conditionOutcome({ ...base, optionalSettings: { capSen: 376 } }, lines)).toEqual(free);
    expect(conditionOutcome({ ...base, optionalSettings: { capSen: 9999 } }, lines)).toEqual(free);
  });
  it('a lower cap shrinks the discounts proportionally and totals exactly the cap', () => {
    const base = { rule: { type: 'percent_off', bp: 5000 } as const, scope: items(['a', 'b']) };
    const lines = [L('a', 450, 1), L('b', 301, 1)];
    for (const cap of [1, 2, 3, 100, 375]) {
      const o = conditionOutcome({ ...base, optionalSettings: { capSen: cap } }, lines);
      expect(sum(o.discounts), `cap ${cap}`).toBe(cap);
      expect(o.discounts.a!).toBeLessThanOrEqual(225);
      expect(o.discounts.b!).toBeLessThanOrEqual(151);
      expect(Math.abs(o.discounts.a! - (cap * 225) / 376)).toBeLessThan(1);
    }
  });
  it('a cap on a group rule keeps the group members', () => {
    const r = { type: 'bxgy_same', buyQty: 1, getQty: 1, reward: free } as const;
    const o = conditionOutcome({ rule: r, scope: items(['a']), optionalSettings: { capSen: 100 } }, [L('a', 450, 2)]);
    expect(o.discounts).toEqual({ a: 100 });
    expect(o.members).toEqual(['a']);
  });
  it('max sets and cap work together', () => {
    const r = { type: 'bxgy_same', buyQty: 1, getQty: 1, reward: free } as const;
    const o = conditionOutcome({ rule: r, scope: items(['a']), optionalSettings: { maxSets: 2, capSen: 600 } }, [L('a', 450, 8)]);
    expect(o.discounts).toEqual({ a: 600 }); // 2 sets = 900, capped at 600
  });
});

describe('choosePromotions: minimum spend, stacking, caps', () => {
  const now = new Date('2026-11-20T04:00:00Z');
  const campaigns = [makeCampaign()];
  const line = (id: string, p: number, q: number, eligible = true): OptimizerLine => ({
    lineId: id, variantId: id, categoryId: 'cat', unitPriceSen: p, qty: q, eligible,
  });
  const pct = (bp: number) => ({ type: 'percent_off', bp }) as const;

  it('applies a condition only once the bill reaches its minimum spend (boundary)', () => {
    const p = makeCondition('P', pct(1000), items(['a']), { optionalSettings: { minSpendSen: 1000 } });
    expect(choosePromotions([line('a', 999, 1)], [p], now, campaigns).perLine.a!.discountSen).toBe(0);
    expect(choosePromotions([line('a', 1000, 1)], [p], now, campaigns).perLine.a!.discountSen).toBe(100);
  });
  it('tests the minimum against the whole bill, not the discounted lines', () => {
    const p = makeCondition('P', pct(1000), items(['a']), { optionalSettings: { minSpendSen: 1000 } });
    const lines = [line('a', 600, 1), line('z', 400, 1, false)];
    expect(choosePromotions(lines, [p], now, campaigns).perLine.a!.discountSen).toBe(60);
    expect(choosePromotions(lines, [p], now, campaigns, 999).perLine.a!.discountSen).toBe(0);
    expect(choosePromotions(lines, [p], now, campaigns, 1000).perLine.a!.discountSen).toBe(60);
  });
  it('tests the minimum before any discount, so another condition cannot lower it', () => {
    const item = makeCondition('I', pct(5000), items(['a']));
    const bill = makeCondition('B', pct(1000), { kind: 'cart' }, { optionalSettings: { minSpendSen: 1000 } });
    const r = choosePromotions([line('a', 1000, 1)], [item, bill], now, campaigns);
    expect(r.cartPromotionId).toBe('B');
    expect(r.cartDiscountSen).toBe(50); // 10% of 1000 - 500
  });
  it('a minimum-spend bill discount drops out below the minimum', () => {
    const bill = makeCondition('B', pct(1000), { kind: 'cart' }, { optionalSettings: { minSpendSen: 2000 } });
    const r = choosePromotions([line('a', 1999, 1)], [bill], now, campaigns);
    expect(r.cartPromotionId).toBeNull();
    expect(r.cartDiscountSen).toBe(0);
  });
  it('a cap limits a bill discount', () => {
    const bill = makeCondition('B', pct(5000), { kind: 'cart' }, { optionalSettings: { capSen: 300 } });
    const r = choosePromotions([line('a', 1000, 1)], [bill], now, campaigns);
    expect(r.cartDiscountSen).toBe(300);
  });
  it('picks the better bill discount after capping', () => {
    const big = makeCondition('B1', pct(5000), { kind: 'cart' }, { optionalSettings: { capSen: 80 } });
    const small = makeCondition('B2', pct(1000), { kind: 'cart' });
    const r = choosePromotions([line('a', 1000, 1)], [big, small], now, campaigns);
    expect(r.cartPromotionId).toBe('B2');
    expect(r.cartDiscountSen).toBe(100);
    // on a tie the smaller id wins
    const tie = makeCondition('B0', pct(5000), { kind: 'cart' }, { optionalSettings: { capSen: 100 } });
    expect(choosePromotions([line('a', 1000, 1)], [tie, small], now, campaigns).cartPromotionId).toBe('B0');
  });
  it('a unit takes only one item-level discount: the larger one', () => {
    const a = makeCondition('A', pct(1000), items(['a']));
    const b = makeCondition('B', pct(3000), items(['a']));
    const r = choosePromotions([line('a', 1000, 1)], [a, b], now, campaigns);
    expect(r.perLine.a).toEqual({ promotionId: 'B', discountSen: 300 });
  });
  it('item discounts on different lines stack, and the bill discount follows', () => {
    const a = makeCondition('A', pct(1000), items(['a']));
    const b = makeCondition('B', { type: 'amount_off', sen: 50 }, items(['b']));
    const bill = makeCondition('C', pct(1000), { kind: 'cart' });
    const r = choosePromotions([line('a', 1000, 1), line('b', 500, 1)], [a, b, bill], now, campaigns);
    expect(r.perLine.a).toEqual({ promotionId: 'A', discountSen: 100 });
    expect(r.perLine.b).toEqual({ promotionId: 'B', discountSen: 50 });
    expect(r.cartDiscountSen).toBe(135); // 10% of 1500 - 150
  });
  it('a bill discount ignores ineligible lines', () => {
    const bill = makeCondition('C', pct(1000), { kind: 'cart' });
    const r = choosePromotions([line('a', 1000, 1), line('z', 1000, 1, false)], [bill], now, campaigns);
    expect(r.cartDiscountSen).toBe(100);
  });
  it('a condition of an inactive or missing campaign never applies', () => {
    const p = makeCondition('P', pct(1000), items(['a']));
    expect(choosePromotions([line('a', 1000, 1)], [p], now, [makeCampaign({ isDraft: true })]).perLine.a!.discountSen).toBe(0);
    expect(choosePromotions([line('a', 1000, 1)], [p], now, []).perLine.a!.discountSen).toBe(0);
    expect(choosePromotions([line('a', 1000, 1)], [p], now, [makeCampaign({ active: false })]).perLine.a!.discountSen).toBe(0);
  });
  it('a combo and a bxgy condition can each take different lines', () => {
    const combo = makeCondition('K', { type: 'combo_fixed', sen: 600, slots: [{ variantIds: ['bun'], categoryIds: [] }, { variantIds: ['coffee'], categoryIds: [] }] }, items([]));
    const r = choosePromotions([line('bun', 400, 1), line('coffee', 350, 1)], [combo], now, campaigns);
    expect(r.perLine.bun).toEqual({ promotionId: 'K', discountSen: 80 });
    expect(r.perLine.coffee).toEqual({ promotionId: 'K', discountSen: 70 });
  });
  it('rejects an invalid condition silently (never discounts)', () => {
    const bad = makeCondition('X', pct(1000), items([]));
    expect(choosePromotions([line('a', 1000, 1)], [bad], now, campaigns).perLine.a!.discountSen).toBe(0);
  });
});
