import { describe, expect, it } from 'vitest';
import {
  MAX_WEIGHT_G,
  formatRate,
  formatStockQty,
  formatWeight,
  gramsPerPriceUnit,
  isValidWeightG,
  lineStockQty,
  movementCostSen,
  parseWeightInput,
  stockLevels,
  weightAmountSen,
  type StockMovement,
} from '../../src/domain';

describe('weightAmountSen', () => {
  it('prices per kg', () => {
    expect(weightAmountSen(1200, 1000, 'kg')).toBe(1200);
    expect(weightAmountSen(1200, 350, 'kg')).toBe(420);
    expect(weightAmountSen(1200, 1, 'kg')).toBe(1); // 1.2 sen rounds to 1
  });
  it('prices per 100 g', () => {
    expect(weightAmountSen(250, 100, '100g')).toBe(250);
    expect(weightAmountSen(250, 350, '100g')).toBe(875);
    expect(weightAmountSen(250, 35, '100g')).toBe(88); // 87.5 rounds half up
  });
  it('rounds half up on every half sen', () => {
    // 1 g at 500 sen/kg = 0.5 sen
    expect(weightAmountSen(500, 1, 'kg')).toBe(1);
    expect(weightAmountSen(499, 1, 'kg')).toBe(0);
    expect(weightAmountSen(501, 1, 'kg')).toBe(1);
  });
  it('is exact in integers at the largest weight and a high price', () => {
    expect(weightAmountSen(99_999_999, MAX_WEIGHT_G, 'kg')).toBe(9_999_999_900);
  });
  it('refuses a fractional gram, zero, too heavy, a negative or fractional rate, and a unit variant', () => {
    expect(() => weightAmountSen(100, 1.5, 'kg')).toThrow(RangeError);
    expect(() => weightAmountSen(100, 0, 'kg')).toThrow(RangeError);
    expect(() => weightAmountSen(100, MAX_WEIGHT_G + 1, 'kg')).toThrow(RangeError);
    expect(() => weightAmountSen(-1, 100, 'kg')).toThrow(RangeError);
    expect(() => weightAmountSen(1.5, 100, 'kg')).toThrow(RangeError);
    expect(() => weightAmountSen(100, 100, 'unit')).toThrow(RangeError);
  });
});

describe('weight helpers', () => {
  it('knows its units and limits', () => {
    expect(gramsPerPriceUnit('kg')).toBe(1000);
    expect(gramsPerPriceUnit('100g')).toBe(100);
    expect(isValidWeightG(1)).toBe(true);
    expect(isValidWeightG(MAX_WEIGHT_G)).toBe(true);
    expect(isValidWeightG(0)).toBe(false);
    expect(isValidWeightG(2.5)).toBe(false);
    expect(isValidWeightG('5')).toBe(false);
  });
  it('formats weights and rates', () => {
    expect(formatWeight(350)).toBe('350 g');
    expect(formatWeight(1250)).toBe('1.250 kg');
    expect(formatWeight(2000)).toBe('2.000 kg');
    expect(formatRate(1200, 'kg')).toBe('RM 12.00/kg');
    expect(formatRate(250, '100g')).toBe('RM 2.50/100g');
  });
  it('formats stock: units plain, grams with a g', () => {
    expect(formatStockQty(12, undefined)).toBe('12');
    expect(formatStockQty(12, 'unit')).toBe('12');
    expect(formatStockQty(12500, 'kg')).toBe('12,500 g');
    expect(formatStockQty(-300, '100g')).toBe('-300 g');
  });
  it('parses typed stock: grams or kilos, never a fraction of a gram', () => {
    expect(parseWeightInput('2500')).toBe(2500);
    expect(parseWeightInput('2500 g')).toBe(2500);
    expect(parseWeightInput('2.5kg')).toBe(2500);
    expect(parseWeightInput('2.5 KG')).toBe(2500);
    expect(parseWeightInput('1.005kg')).toBe(1005);
    expect(parseWeightInput('1.0005kg')).toBeNull();
    expect(parseWeightInput('2.5')).toBeNull();
    expect(parseWeightInput('-3')).toBeNull();
    expect(parseWeightInput('abc')).toBeNull();
    expect(parseWeightInput('')).toBeNull();
  });
});

describe('the stock ledger in grams', () => {
  const mv = (type: StockMovement['type'], qty: number, id = `${type}-${qty}`): StockMovement => ({
    id,
    variantId: 'cheese',
    type,
    qty,
    unitCostSen: null,
    createdAt: '2026-11-20T00:00:00Z',
  });

  it('a weighed line moves its grams, a unit line its qty', () => {
    expect(lineStockQty({ qty: 1, weightG: 350 })).toBe(350);
    expect(lineStockQty({ qty: 3 })).toBe(3);
    expect(lineStockQty({ qty: 3, weightG: null })).toBe(3);
    expect(lineStockQty({ qty: 1, weightG: 350 }, 1)).toBe(350);
  });
  it('refuses a stock quantity that is not a whole number of at least 1', () => {
    expect(() => lineStockQty({ qty: 1, weightG: 0.5 })).toThrow(RangeError);
    expect(() => lineStockQty({ qty: 0 })).toThrow(RangeError);
  });
  it('sums grams exactly: in, sales, a refund return and a disposal', () => {
    const levels = stockLevels(
      [mv('supplier_in', 5000), mv('sale', -350, 'a'), mv('sale', -125, 'b'), mv('refund_return', 125, 'c'), mv('disposal', -15)],
      [],
    );
    expect(levels.cheese).toEqual({ onHand: 4635, reserved: 0, available: 4635 });
  });
  it('rejects a fractional gram in the ledger', () => {
    expect(() => stockLevels([mv('sale', -0.5)], [])).toThrow(RangeError);
  });
  it('many small weighed sales never drift', () => {
    const ms: StockMovement[] = [mv('supplier_in', 1_000_000, 'in')];
    for (let i = 0; i < 1000; i++) ms.push(mv('sale', -(i % 7) - 1, `s${i}`));
    const sold = Array.from({ length: 1000 }, (_, i) => (i % 7) + 1).reduce((a, b) => a + b, 0);
    expect(stockLevels(ms, []).cheese!.onHand).toBe(1_000_000 - sold);
  });
});

describe('movementCostSen: the whole movement is costed once', () => {
  it('RM 1.00/kg is not 0 sen per gram: 350 g costs 35 sen', () => {
    expect(movementCostSen(350, 100, 'kg')).toBe(35);
    expect(movementCostSen(-350, 100, 'kg')).toBe(-35);
  });
  it('rounds half up once, per kg and per 100 g', () => {
    expect(movementCostSen(1, 500, 'kg')).toBe(1); // 0.5 sen
    expect(movementCostSen(125, 330, '100g')).toBe(413); // 4.125 -> 4.13
    expect(movementCostSen(1000, 700, 'kg')).toBe(700);
  });
  it('is the plain product for a unit variant', () => {
    expect(movementCostSen(3, 200, 'unit')).toBe(600);
    expect(movementCostSen(-3, 200, undefined)).toBe(-600);
  });
  it('a return of the grams a sale took cancels it exactly', () => {
    for (const g of [1, 7, 349, 350, 999, 12_345]) {
      expect(movementCostSen(-g, 137, 'kg') + movementCostSen(g, 137, 'kg')).toBe(0);
    }
  });
  it('refuses a fractional quantity', () => {
    expect(() => movementCostSen(0.5, 100, 'kg')).toThrow(RangeError);
  });
});
