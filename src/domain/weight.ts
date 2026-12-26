import { assertSen, formatRM, type Sen } from './money';
import type { SoldBy } from './types';

/*
 * Selling by weight. A weighed variant's priceSen is the price of 1 kg (soldBy 'kg') or of 100 g ('100g').
 * Everything is integer: the weight is whole grams, the price is whole sen, the line is rounded half up to the sen.
 * A weighed cart line has qty 1 and unitPriceSen = the price of the whole weight, so gross = qty x unit price still
 * holds everywhere (server checks, refunds, reports). Its STOCK is in grams: the ledger's quantity is already a
 * signed integer, so a weighed variant simply counts grams instead of units.
 */

/** The heaviest single line: 100 kg. */
export const MAX_WEIGHT_G = 100_000;

/** Grams in the unit a weighed variant is priced by. */
export function gramsPerPriceUnit(soldBy: SoldBy): number {
  if (soldBy === 'kg') return 1000;
  if (soldBy === '100g') return 100;
  throw new RangeError(`Not a weighed variant: ${soldBy}`);
}

export const isWeighed = (v: { soldBy?: SoldBy } | undefined | null): boolean => (v?.soldBy ?? 'unit') !== 'unit';

/** True for a whole number of grams from 1 to MAX_WEIGHT_G. */
export function isValidWeightG(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= MAX_WEIGHT_G;
}

/** price x grams / unit, rounded half up to the sen. Also used for the cost of a weighed line. */
export function weightAmountSen(ratePerUnitSen: Sen, weightG: number, soldBy: SoldBy): Sen {
  assertSen(ratePerUnitSen);
  if (ratePerUnitSen < 0) throw new RangeError(`Rate must not be negative, got ${ratePerUnitSen}`);
  if (!isValidWeightG(weightG)) throw new RangeError(`Weight must be a whole number of grams from 1 to ${MAX_WEIGHT_G}, got ${weightG}`);
  const unit = gramsPerPriceUnit(soldBy);
  return Math.floor((ratePerUnitSen * weightG + unit / 2) / unit);
}

/**
 * The stock quantity a sold or refunded line moves, always positive: the grams for a weighed line, else its qty.
 * `qty` is the line's qty (the units being moved for a unit line).
 */
export function lineStockQty(line: { qty: number; weightG?: number | null }, qty: number = line.qty): number {
  const n = line.weightG ?? qty;
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`Stock quantity must be a whole number of at least 1, got ${n}`);
  return n;
}

/**
 * The cost in sen of a stock movement. A movement's unit cost is the variant's own cost: per unit for a unit line, and for a
 * weighed variant per kg (or per 100 g), the same figure as the variant's cost. A weighed movement is costed as the WHOLE
 * quantity, grams x cost / grams-per-unit, rounded half up once (never a per-gram figure rounded to a sen first, which turns
 * RM 1.00/kg into 0 sen per gram). Signed like the quantity: a sale (negative) costs negative, a return positive.
 */
export function movementCostSen(qty: number, unitCostSen: Sen, soldBy: SoldBy | undefined): Sen {
  if (!Number.isInteger(qty)) throw new RangeError(`Stock quantity must be an integer, got ${qty}`);
  assertSen(unitCostSen);
  if (!isWeighed({ soldBy })) return qty * unitCostSen;
  const unit = gramsPerPriceUnit(soldBy!);
  const whole = Math.floor((Math.abs(qty) * unitCostSen + unit / 2) / unit);
  return qty < 0 && whole > 0 ? -whole : whole;
}

/** "350 g" below a kilo, "1.250 kg" from a kilo up. */
export function formatWeight(weightG: number): string {
  if (!Number.isInteger(weightG)) throw new RangeError(`Weight must be whole grams, got ${weightG}`);
  const sign = weightG < 0 ? '-' : '';
  const g = Math.abs(weightG);
  if (g < 1000) return `${sign}${g} g`;
  return `${sign}${Math.floor(g / 1000)}.${String(g % 1000).padStart(3, '0')} kg`;
}

/** "RM 12.00/kg" or "RM 2.50/100g". */
export function formatRate(rateSen: Sen, soldBy: SoldBy): string {
  return `${formatRM(rateSen)}/${soldBy === 'kg' ? 'kg' : '100g'}`;
}

/** A stock quantity as the shop reads it: grams for a weighed variant ("1,250 g"), a plain number otherwise. */
export function formatStockQty(qty: number, soldBy: SoldBy | undefined): string {
  if (!Number.isInteger(qty)) throw new RangeError(`Stock quantity must be an integer, got ${qty}`);
  if ((soldBy ?? 'unit') === 'unit') return String(qty);
  return `${String(qty).replace(/\B(?=(\d{3})+(?!\d))/g, ',')} g`;
}

/**
 * Turns what a person typed for a weighed variant's stock into integer grams. "2500" and "2500g" are grams,
 * "2.5kg" and "2.5 kg" are kilos (at most 3 decimals). Null for anything else (a fraction of a gram, negative, text).
 */
export function parseWeightInput(text: string): number | null {
  const t = text.trim().toLowerCase().replace(/\s+/g, '');
  const kg = /^(\d+)(?:\.(\d{1,3}))?kg$/.exec(t);
  if (kg) {
    const g = Number(kg[1]) * 1000 + Number((kg[2] ?? '').padEnd(3, '0') || '0');
    return Number.isSafeInteger(g) ? g : null;
  }
  const g = /^(\d+)g?$/.exec(t);
  if (g) {
    const n = Number(g[1]);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
