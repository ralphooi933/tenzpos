import { describe, it, expect } from 'vitest';
import { stockLevels, isLowStock, planMarkDown, type StockMovement } from '../../src/domain';
import { variants } from '../fixtures/catalog';

const mv = (variantId: string, type: StockMovement['type'], qty: number): StockMovement => ({
  id: `${type}-${qty}`,
  variantId,
  type,
  qty,
  unitCostSen: null,
  createdAt: '2026-11-20T00:00:00Z',
});

describe('stockLevels', () => {
  it('sums movements and subtracts reservations', () => {
    const levels = stockLevels(
      [mv('croissant', 'supplier_in', 40), mv('croissant', 'baked_in', 20), mv('croissant', 'sale', -5), mv('croissant', 'disposal', -3)],
      [{ variantId: 'croissant', qty: 4 }],
    );
    expect(levels.croissant).toEqual({ onHand: 52, reserved: 4, available: 48 });
  });

  it('allows negative on hand', () => {
    expect(stockLevels([mv('croissant', 'sale', -10)], []).croissant!.onHand).toBe(-10);
  });

  it('includes variants that only have reservations', () => {
    expect(stockLevels([], [{ variantId: 'cake6', qty: 2 }]).cake6).toEqual({ onHand: 0, reserved: 2, available: -2 });
  });

  it('rejects non-integer quantities', () => {
    expect(() => stockLevels([mv('croissant', 'sale', -1.5)], [])).toThrow(RangeError);
    expect(() => stockLevels([], [{ variantId: 'croissant', qty: 0.5 }])).toThrow(RangeError);
  });
});

describe('isLowStock', () => {
  it('treats the threshold as low', () => {
    expect(isLowStock(5, 5)).toBe(true);
    expect(isLowStock(6, 5)).toBe(false);
  });
});

describe('planMarkDown', () => {
  const base = {
    fromVariantId: 'croissant',
    toVariantId: 'croissantClr',
    onHand: 8,
    unitCostSen: variants.croissant!.costSen,
    now: '2026-11-20T10:00:00Z',
  };
  const ids = () => {
    let n = 0;
    return () => `id${++n}`;
  };

  it('creates a paired out/in carrying the original cost', () => {
    const out = planMarkDown({ ...base, qty: 5, newId: ids() });
    expect(out).toEqual([
      { id: 'id1', variantId: 'croissant', type: 'markdown_out', qty: -5, unitCostSen: 150, createdAt: base.now },
      { id: 'id2', variantId: 'croissantClr', type: 'markdown_in', qty: 5, unitCostSen: 150, createdAt: base.now },
    ]);
  });

  it('rejects qty above on hand, zero, fractions and same variant', () => {
    expect(() => planMarkDown({ ...base, qty: 9, newId: ids() })).toThrow(RangeError);
    expect(() => planMarkDown({ ...base, qty: 0, newId: ids() })).toThrow(RangeError);
    expect(() => planMarkDown({ ...base, qty: 1.5, newId: ids() })).toThrow(RangeError);
    expect(() => planMarkDown({ ...base, toVariantId: 'croissant', qty: 1, newId: ids() })).toThrow(RangeError);
  });
});
