import { describe, expect, it } from 'vitest';
import {
  consumeWithCarry, describePurchaseUnit, formatIngredientQty, parseIngredientQty, recipeUnitCostSen, 
} from '../../src/domain/recipes';

const flour = { costPerPurchaseUnitSen: 8500, purchaseUnitSize: 25000 }; // RM 85.00 for a 25 kg bag
const sugar = { costPerPurchaseUnitSen: 450, purchaseUnitSize: 1000 };

describe('recipe cost', () => {
  it('rounds once at the end, never per gram', () => {
    // 3 g of sugar costs 1.35 sen: a per-gram figure (0.45 sen) rounded to 0 would make every recipe free.
    expect(recipeUnitCostSen([{ qty: 3, ...sugar }], 1, 'unit')).toBe(1);
    expect(recipeUnitCostSen([{ qty: 300, ...sugar }], 1, 'unit')).toBe(135);
    // (400 x 8500 / 25000 + 3 x 450 / 1000) / 7 = (136 + 1.35) / 7 = 19.62
    expect(recipeUnitCostSen([{ qty: 400, ...flour }, { qty: 3, ...sugar }], 7, 'unit')).toBe(20);
    // (136 + 13.5) / 10 = 14.95
    expect(recipeUnitCostSen([{ qty: 400, ...flour }, { qty: 30, ...sugar }], 10, 'unit')).toBe(15);
  });

  it('is exact where lines alone would round the wrong way', () => {
    // Three lines of 0.4 sen each are 1.2 sen: summing rounded lines would give 0, the exact sum rounds to 1.
    const l = { qty: 4, costPerPurchaseUnitSen: 100, purchaseUnitSize: 1000 };
    expect(recipeUnitCostSen([l, l, l], 1, 'unit')).toBe(1);
  });

  it('rounds half up', () => {
    expect(recipeUnitCostSen([{ qty: 1, costPerPurchaseUnitSen: 5, purchaseUnitSize: 10 }], 1, 'unit')).toBe(1);
    expect(recipeUnitCostSen([{ qty: 1, costPerPurchaseUnitSen: 4, purchaseUnitSize: 10 }], 1, 'unit')).toBe(0);
  });

  it('a weighed variant: the yield is grams and the cost is per kg (or per 100 g)', () => {
    const lines = [{ qty: 800, costPerPurchaseUnitSen: 600, purchaseUnitSize: 1000 }, { qty: 200, ...sugar }];
    expect(recipeUnitCostSen(lines, 1000, 'kg')).toBe(570);
    expect(recipeUnitCostSen(lines, 1000, '100g')).toBe(57);
  });

  it('has no cost without lines and refuses a bad yield', () => {
    expect(recipeUnitCostSen([], 10, 'unit')).toBeNull();
    expect(() => recipeUnitCostSen([{ qty: 1, ...sugar }], 0, 'unit')).toThrow(RangeError);
  });
});

describe('consumeWithCarry', () => {
  function run(units: number[], lineQty: number, yieldQty: number): { total: number; carry: number } {
    let carry = 0;
    let total = 0;
    for (const u of units) {
      const r = consumeWithCarry(carry, u, lineQty, yieldQty);
      total += r.used;
      carry = r.carry;
    }
    return { total, carry };
  }

  it('100 sales of 1 equal 1 sale of 100', () => {
    expect(run(Array(100).fill(1), 3, 10).total).toBe(30);
    expect(run([100], 3, 10).total).toBe(30);
    expect(run(Array(100).fill(1), 408, 10).total).toBe(4080);
    expect(run(Array(37).fill(1), 41, 12).total).toBe(run([37], 41, 12).total);
  });

  it('any split ends on floor(all units x qty / yield) and never strays by a whole unit', () => {
    const splits = [[7, 13, 80], [1, 99], [50, 50], [33, 33, 34], [1, 1, 1, 97]];
    for (const s of splits) {
      let carry = 0;
      let total = 0;
      let sold = 0;
      for (const u of s) {
        const r = consumeWithCarry(carry, u, 41, 12);
        total += r.used;
        carry = r.carry;
        sold += u;
        expect(Math.abs(total - (sold * 41) / 12)).toBeLessThan(1);
      }
      expect(total).toBe(Math.floor((100 * 41) / 12));
    }
  });

  it('a void returns what the sale took, exactly, even from a fraction', () => {
    const sale = consumeWithCarry(0, 7, 3, 10); // 2.1 -> 2, carry 1
    expect(sale).toEqual({ used: 2, carry: 1 });
    const voided = consumeWithCarry(sale.carry, -7, 3, 10); // back to 0
    expect(voided).toEqual({ used: -2, carry: 0 });
  });

  it('keeps the carry below the yield and refuses fractions', () => {
    for (const u of [-5, -1, 1, 5, 17]) {
      const r = consumeWithCarry(7, u, 3, 10);
      expect(r.carry).toBeGreaterThanOrEqual(0);
      expect(r.carry).toBeLessThan(10);
    }
    expect(() => consumeWithCarry(0, 1.5, 3, 10)).toThrow(RangeError);
    expect(() => consumeWithCarry(10, 1, 3, 10)).toThrow(RangeError);
  });
});

describe('quantities', () => {
  it('formats and parses', () => {
    expect(formatIngredientQty(25000, 'g')).toBe('25,000 g');
    expect(formatIngredientQty(1, 'piece')).toBe('1 pc');
    expect(formatIngredientQty(12, 'piece')).toBe('12 pcs');
    expect(formatIngredientQty(-1500, 'ml')).toBe('-1,500 ml');
    expect(parseIngredientQty('2500', 'g')).toBe(2500);
    expect(parseIngredientQty('2.5 kg', 'g')).toBe(2500);
    expect(parseIngredientQty('1.5l', 'ml')).toBe(1500);
    expect(parseIngredientQty('12 pcs', 'piece')).toBe(12);
    expect(parseIngredientQty('1.5', 'g')).toBeNull();
    expect(parseIngredientQty('2.5kg', 'piece')).toBeNull();
    expect(parseIngredientQty('-3', 'g')).toBeNull();
    expect(parseIngredientQty('abc', 'ml')).toBeNull();
  });

  it('describes a purchase unit', () => {
    expect(describePurchaseUnit({ purchaseUnitName: '25 kg bag', purchaseUnitSize: 25000, costPerPurchaseUnitSen: 8500, baseUnit: 'g' })).toBe('RM 85.00 per 25 kg bag (25,000 g)');
    expect(describePurchaseUnit({ purchaseUnitName: '', purchaseUnitSize: 1, costPerPurchaseUnitSen: 5, baseUnit: 'piece' })).toBe('RM 0.05 per 1 pc (1 pc)');
  });
});
