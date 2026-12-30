import { normalizeVoucherCode, type ItemAddon, type PricingContext, type Variant } from '../../domain';
import type { Category, Item } from '../db/schema';
import type { Deps } from './deps';
import { currentStock } from './stock';

/**
 * Everything priceCart needs. Voucher usedCount is the server-confirmed count plus local
 * completed or voided sales whose voucher use is still provisional (voucherStatus 'provisional';
 * the sync worker moves it to 'confirmed' or 'conflict').
 * A voided sale keeps its voucher used.
 * Reads several tables; call it inside the sale transaction (it must see the same sales it writes).
 */
export async function loadPricingContext(deps: Deps): Promise<PricingContext> {
  const { db } = deps;
  const [variants, items, promotions, campaigns, vouchers, settings] = await Promise.all([
    db.variants.toArray(),
    db.items.toArray(),
    db.promotions.toArray(),
    db.campaigns.toArray(),
    db.vouchers.toArray(),
    db.settings.get('settings'),
  ]);
  if (!settings) throw new Error('Settings are missing');

  // Only sales whose voucher use the server has not yet confirmed, through the voucherStatus index.
  const provisional = await db.sales.where('voucherStatus').equals('provisional').toArray();
  const localUses = new Map<string, number>();
  for (const s of provisional) {
    const code = s.summary.voucherCode;
    if (code === null || (s.status !== 'completed' && s.status !== 'voided')) continue;
    localUses.set(code, (localUses.get(code) ?? 0) + 1);
  }

  const active: Record<string, Variant> = {};
  for (const v of variants) if (v.active) active[v.id] = v;

  return {
    variants: active,
    allVariants: Object.fromEntries(variants.map((v) => [v.id, v])),
    promotions,
    campaigns,
    vouchers: vouchers.map((v) => ({
      ...v,
      usedCount: v.usedCount + (localUses.get(normalizeVoucherCode(v.code)) ?? 0),
    })),
    now: deps.now(),
    sst: { enabled: settings.sst.enabled, rateBp: settings.sst.rateBp },
    nonSstItemIds: items.filter((i) => i.sstApplicable === false).map((i) => i.id),
    ...(settings.orderTypes ? { orderTypes: settings.orderTypes } : {}),
    ...((settings.serviceChargeBp ?? 0) > 0
      ? {
          serviceCharge: {
            rateBp: settings.serviceChargeBp!,
            orderTypes: settings.serviceChargeOrderTypes ?? [],
            sstOnCharge: settings.sstOnServiceCharge ?? false,
          },
        }
      : {}),
    itemLimits: Object.fromEntries(
      items
        .filter((i) => (i.minQty ?? null) !== null || (i.maxQty ?? null) !== null)
        .map((i) => [i.id, { minQty: i.minQty ?? null, maxQty: i.maxQty ?? null }]),
    ),
  };
}

export interface SellableGroup {
  category: Category;
  items: Array<{ item: Item; variants: Variant[]; addons: ItemAddon[] }>;
}

const bySortOrder = (a: { sortOrder: number }, b: { sortOrder: number }): number => a.sortOrder - b.sortOrder;

/**
 * Active categories and items (sorted by sortOrder) with their active variants (sorted by priceSen, then id).
 * A clearance variant is listed only while its available stock is above 0; regular variants are always listed.
 */
export async function listSellable(deps: Deps): Promise<SellableGroup[]> {
  const { db } = deps;
  const [categories, items, variants, allAddons] = await Promise.all([
    db.categories.toArray(),
    db.items.toArray(),
    db.variants.toArray(),
    db.itemAddons.toArray(),
  ]);
  // Only clearance variants are hidden when sold out, so only their movements are read.
  const clearance = variants.filter((v) => v.active && v.isClearance).map((v) => v.id);
  const stock = clearance.length > 0 ? await currentStock(deps, clearance) : {};
  const addonsByItem = new Map<string, ItemAddon[]>();
  for (const a of allAddons) {
    if (!a.active) continue;
    const list = addonsByItem.get(a.itemId) ?? [];
    list.push(a);
    addonsByItem.set(a.itemId, list);
  }
  for (const list of addonsByItem.values()) {
    list.sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const variantsByItem = new Map<string, Variant[]>();
  for (const v of variants) {
    if (!v.active) continue;
    if (v.isClearance && (stock[v.id]?.available ?? 0) <= 0) continue;
    const list = variantsByItem.get(v.itemId) ?? [];
    list.push(v);
    variantsByItem.set(v.itemId, list);
  }
  for (const list of variantsByItem.values()) {
    list.sort((a, b) => a.priceSen - b.priceSen || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const activeItems = items.filter((i) => i.active).sort(bySortOrder);
  return categories
    .filter((c) => c.active)
    .sort(bySortOrder)
    .map((category) => ({
      category,
      items: activeItems
        .filter((item) => item.categoryId === category.id)
        .map((item) => ({ item, variants: variantsByItem.get(item.id) ?? [], addons: addonsByItem.get(item.id) ?? [] }))
        .filter((g) => g.variants.length > 0),
    }))
    .filter((g) => g.items.length > 0);
}

/**
 * The menu search: every item in `groups` (any category) whose name, second-language name, internal name, one of its variant names or
 * one of its SKUs contains `query`, case-insensitive. Plain substring, so Chinese works as typed.
 * A blank query matches nothing here (the caller shows the normal categories instead).
 */
export function searchSellable(groups: SellableGroup[], query: string): SellableGroup['items'] {
  const q = query.trim().toLowerCase();
  if (q === '') return [];
  const has = (text: string): boolean => text.toLowerCase().includes(q);
  return groups.flatMap((g) =>
    g.items.flatMap((entry) => {
      // The item's own name matches: all its variants. Otherwise only the variants that matched.
      if (has(entry.item.name) || has(entry.item.nameAlt ?? '') || has(entry.item.internalName ?? '')) return [entry];
      const hit = entry.variants.filter((v) => has(v.name) || has(v.sku));
      return hit.length > 0 ? [{ ...entry, variants: hit }] : [];
    }),
  );
}
