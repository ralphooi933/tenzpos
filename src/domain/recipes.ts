import { formatRM, type Sen } from './money';
import type { SoldBy } from './types';
import { gramsPerPriceUnit, isWeighed } from './weight';

/*
 * Ingredients and recipes, as the back office shows them. The server works every figure out again (supabase migration
 * 20261210400100 and 20261210400200); these helpers give the same numbers for a preview while someone types, and the same rounding
 * rules in one readable place.
 *
 * Quantities are whole base units (g, ml or piece). An ingredient's cost is the cost of one PURCHASE UNIT (a "25 kg bag" is 25000 g
 * at RM 85.00): the cost of any quantity is qty x cost / unit size, and it is rounded to the sen ONCE, at the end, never per gram.
 */

export const INGREDIENT_UNITS = ['g', 'ml', 'piece'] as const;
export type IngredientUnit = (typeof INGREDIENT_UNITS)[number];

export const UNIT_LABELS: Record<IngredientUnit, string> = { g: 'grams (g)', ml: 'millilitres (ml)', piece: 'pieces' };

export type UseMode = 'when_baked' | 'when_sold';
export const USE_MODES: UseMode[] = ['when_baked', 'when_sold'];
export const USE_MODE_LABELS: Record<UseMode, string> = {
  when_baked: 'When baked (taken when finished goods are stocked in)',
  when_sold: 'When sold (made to order, taken when the sale syncs)',
};
export const USE_MODE_SHORT: Record<UseMode, string> = { when_baked: 'When baked', when_sold: 'When sold' };

export type IngredientMovementType = 'supplier_in' | 'sale_use' | 'bake_use' | 'void_return' | 'disposal' | 'adjustment';
export const MOVEMENT_LABELS: Record<IngredientMovementType, string> = {
  supplier_in: 'Stock in',
  sale_use: 'Used by a sale',
  bake_use: 'Used when baked',
  void_return: 'Returned by a void',
  disposal: 'Disposal',
  adjustment: 'Adjustment',
};

/** The most one entry may move, and the biggest recipe quantity (the server checks the same limits). */
export const MAX_INGREDIENT_QTY = 1_000_000_000;
export const MAX_RECIPE_QTY = 100_000_000;
/** Half up for a non-negative rational n / d (bigint), as the server's numeric round() does. */
function roundHalfUp(n: bigint, d: bigint): bigint {
  return (2n * n + d) / (2n * d);
}

export interface CostLine {
  /** Base units of the ingredient in one batch. */
  qty: number;
  /** The cost of one purchase unit, in sen. */
  costPerPurchaseUnitSen: Sen;
  /** Base units in one purchase unit. */
  purchaseUnitSize: number;
}

/**
 * The cost of ONE piece from a recipe (or of one kg / 100 g of a weighed variant), in sen: the exact sum of the lines' costs divided
 * by the yield, rounded half up ONCE at the end (no line, gram or batch is rounded before that). The yield is pieces, or grams for
 * a weighed variant. Null for a recipe with no lines.
 */
export function recipeUnitCostSen(lines: readonly CostLine[], yieldQty: number, soldBy: SoldBy | undefined): Sen | null {
  if (lines.length === 0) return null;
  if (!Number.isInteger(yieldQty) || yieldQty < 1) throw new RangeError(`Yield must be a whole number of at least 1, got ${yieldQty}`);
  // The sum of qty x cost / size is kept as one fraction over the product of the sizes: exact for any mix of pack sizes.
  let num = 0n;
  let den = 1n;
  for (const l of lines) {
    const n = BigInt(l.qty) * BigInt(l.costPerPurchaseUnitSen);
    const d = BigInt(l.purchaseUnitSize);
    num = num * d + n * den;
    den *= d;
  }
  const perUnit = isWeighed({ soldBy }) ? BigInt(gramsPerPriceUnit(soldBy!)) : 1n;
  return Number(roundHalfUp(num * perUnit, den * BigInt(yieldQty)));
}

/**
 * How much of an ingredient a sale takes, without drift. `carry` is what earlier sales left over, in units of 1/yield of a base
 * unit (0 to yield - 1); `units` is the finished units sold (negative for a void). The deduction is floor((carry + units x
 * lineQty) / yield) base units, and the new carry is the rest, so the total after any sequence of sales is
 * floor(all units x lineQty / yield): 100 sales of 1 equal 1 sale of 100, and no moment is more than one base unit from exact.
 * `used` is positive when ingredients leave stock, negative when a void returns them.
 */
export function consumeWithCarry(carry: number, units: number, lineQty: number, yieldQty: number): { used: number; carry: number } {
  if (![carry, units, lineQty, yieldQty].every(Number.isInteger) || yieldQty < 1 || carry < 0 || carry >= yieldQty) {
    throw new RangeError('consumeWithCarry needs whole numbers, a yield of at least 1 and a carry below the yield');
  }
  const total = BigInt(carry) + BigInt(units) * BigInt(lineQty);
  const y = BigInt(yieldQty);
  let used = total / y;
  if (total % y < 0n) used -= 1n; // floor, also for a negative total
  return { used: Number(used), carry: Number(total - used * y) };
}

/** "1,250 g", "2,000 ml", "12 pcs". */
export function formatIngredientQty(qty: number, unit: IngredientUnit): string {
  if (!Number.isInteger(qty)) throw new RangeError(`Quantity must be an integer, got ${qty}`);
  const n = String(qty).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return unit === 'piece' ? `${n} ${Math.abs(qty) === 1 ? 'pc' : 'pcs'}` : `${n} ${unit}`;
}

/** What to type for a quantity: pieces are whole, grams or millilitres accept "2.5kg" / "1.5l" as well as "2500". */
export function qtyPlaceholder(unit: IngredientUnit): string {
  return unit === 'g' ? 'grams, or kg like 2.5kg' : unit === 'ml' ? 'millilitres, or litres like 1.5l' : 'pieces';
}

/** A typed quantity as whole base units; null when it is not a whole number of them (a fraction of a gram, negative, text). */
export function parseIngredientQty(text: string, unit: IngredientUnit): number | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, '');
  const big = unit === 'g' ? 'kg' : unit === 'ml' ? 'l' : null;
  if (big) {
    const m = new RegExp(`^(\\d+)(?:\\.(\\d{1,3}))?${big}$`).exec(t);
    if (m) {
      const n = Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0') || '0');
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  const m = new RegExp(`^(\\d+)(?:${unit === 'piece' ? 'pcs?|pieces?' : unit})?$`).exec(t);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}

/** "RM 85.00 per 25 kg bag (25,000 g)". */
export function describePurchaseUnit(u: { purchaseUnitName: string; purchaseUnitSize: number; costPerPurchaseUnitSen: Sen; baseUnit: IngredientUnit }): string {
  const name = u.purchaseUnitName.trim() === '' ? formatIngredientQty(u.purchaseUnitSize, u.baseUnit) : u.purchaseUnitName.trim();
  return `${formatRM(u.costPerPurchaseUnitSen)} per ${name} (${formatIngredientQty(u.purchaseUnitSize, u.baseUnit)})`;
}
