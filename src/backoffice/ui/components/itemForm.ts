import { parseRM, type Sen } from '../../../domain/money';
import type { SoldBy, Variant } from '../../../domain/types';
import { ADDON_NAME_MAX } from '../../services/catalog';

let keySeed = 0;
export const nextKey = (): string => `k${++keySeed}`;

export interface VariantRow {
  key: string;
  id?: string;
  name: string;
  sku: string;
  price: Sen | null;
  cost: Sen | null;
  threshold: string;
  clearance: string;
  soldBy: SoldBy;
  openPrice: boolean;
  openMin: string;
  openMax: string;
}

export interface AddonRow {
  key: string;
  id?: string;
  name: string;
  price: Sen | null;
}

export const blankRow = (): VariantRow => ({ key: nextKey(), name: '', sku: '', price: null, cost: 0, threshold: '0', clearance: '', soldBy: 'unit', openPrice: false, openMin: '', openMax: '' });

export function rowFromVariant(v: Variant, clearance: Variant | undefined): VariantRow {
  return {
    key: nextKey(),
    id: v.id,
    name: v.name,
    sku: v.sku,
    price: v.priceSen,
    cost: v.costSen,
    threshold: String(v.lowStockThreshold),
    clearance: clearance?.active ? (clearance.priceSen / 100).toFixed(2) : '',
    soldBy: v.soldBy ?? 'unit',
    openPrice: v.openPrice === true,
    openMin: v.openPriceMinSen != null ? (v.openPriceMinSen / 100).toFixed(2) : '',
    openMax: v.openPriceMaxSen != null ? (v.openPriceMaxSen / 100).toFixed(2) : '',
  };
}

/** What is wrong with the form, field by field, and whether anything is. */
export function validateItem({ name, categoryId, single, rows, addons, minQty, maxQty }: {
  name: string;
  categoryId: string;
  /** The one variant of an item sold in one kind. */
  single: VariantRow;
  /** The named variants; empty for an item sold in one kind. */
  rows: VariantRow[];
  addons: AddonRow[];
  minQty: string;
  maxQty: string;
}) {
  const variantMode = rows.length > 0;
  const listed: VariantRow[] = variantMode ? rows : [single];
  const errors = {
    name: name.trim() === '' ? 'Name is required' : null,
    category: categoryId === '' ? 'Category is required' : null,
    price: !variantMode && single.price === null ? 'Selling price is required' : null,
    variantNames: variantMode
      ? rows.map((r, i) =>
          r.name.trim() === ''
            ? 'Name is required'
            : rows.findIndex((o) => o.name.trim().toLowerCase() === r.name.trim().toLowerCase()) !== i
              ? 'Variant names must differ'
              : null,
        )
      : [],
    variantPrices: variantMode ? rows.map((r) => (r.price === null ? 'Price is required' : null)) : [],
    limits: (() => {
      const bad = (t: string) => t.trim() !== '' && !/^[1-9]\d*$/.test(t.trim());
      if (bad(minQty) || bad(maxQty)) return 'Use whole numbers of 1 or more';
      if (minQty.trim() !== '' && maxQty.trim() !== '' && Number(minQty) > Number(maxQty)) return 'Minimum cannot exceed the maximum';
      return null;
    })(),
    openLimits: listed.map((r) => {
      if (!r.openPrice) return null;
      const lo = r.openMin.trim() === '' ? null : parseRM(r.openMin);
      const hi = r.openMax.trim() === '' ? null : parseRM(r.openMax);
      if ((r.openMin.trim() !== '' && lo === null) || (r.openMax.trim() !== '' && hi === null)) return 'Enter amounts like 5.00';
      if (lo !== null && hi !== null && lo > hi) return 'Lowest price cannot exceed the highest';
      return null;
    }),
    clearance: listed.map((r) => (r.clearance.trim() !== '' && parseRM(r.clearance) === null ? 'Enter an amount like 3.00' : null)),
    stock: listed.map((r) => (r.cost === null || !/^\d+$/.test(r.threshold.trim()) ? 'Enter a valid cost and low-stock threshold' : null)),
    addonNames: addons.map((a) =>
      a.name.trim() === '' ? 'Name is required' : a.name.trim().length > ADDON_NAME_MAX ? `At most ${ADDON_NAME_MAX} characters` : null,
    ),
    addonPrices: addons.map((a) => (a.price === null ? 'Price is required' : null)),
  };
  const hasErrors =
    !!errors.name ||
    !!errors.category ||
    !!errors.price ||
    !!errors.limits ||
    [...errors.openLimits, ...errors.variantNames, ...errors.variantPrices, ...errors.clearance, ...errors.stock, ...errors.addonNames, ...errors.addonPrices].some(
      Boolean,
    );
  return { errors, hasErrors };
}

export type ItemErrors = ReturnType<typeof validateItem>['errors'];

export const toVariantInput = (r: VariantRow, variantName: string) => ({
  id: r.id,
  name: variantName,
  sku: r.sku,
  priceSen: r.price!,
  costSen: r.cost!,
  lowStockThreshold: Number(r.threshold),
  clearancePriceSen: r.clearance.trim() === '' ? null : parseRM(r.clearance),
  soldBy: r.soldBy,
  openPrice: r.openPrice,
  openPriceMinSen: r.openPrice && r.openMin.trim() !== '' ? parseRM(r.openMin) : null,
  openPriceMaxSen: r.openPrice && r.openMax.trim() !== '' ? parseRM(r.openMax) : null,
});
