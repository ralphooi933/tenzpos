import type { Sen, Variant } from '../../domain';
import type { Item } from '../db/schema';
import { actionTables } from '../sync/actions';
import type { Deps } from './deps';
import { ValidationError } from './errors';
import { queueOutbox } from './outbox';
import { stockIn } from './stock';

export const ITEM_NAME_MAX = 60;

export interface AddItemArgs {
  /** One per dialog open: a repeat of the same call returns the item already created. */
  itemId: string;
  variantId: string;
  /** Idempotency key of the opening-stock movement. */
  requestId: string;
  staffId: string;
  /** The owner who approved the new item (typed the PIN, or is signed in). The server checks it. */
  approvedBy: string;
  name: string;
  categoryId: string;
  priceSen: Sen;
  /** Whole units already on the shelf; 0 or left out writes no movement. */
  openingStock?: number;
}

/** An upper-case SKU from the name, with -2, -3 ... until it is not in `taken` (same rule as the back office). */
function suggestSku(name: string, taken: Set<string>): string {
  const base =
    name
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'SKU';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Owner-added item from the counter: one item, one default variant, an optional opening stock-in,
 * all in one transaction, and an outbox action that creates the catalog rows on the server.
 * The catalog action is queued before the stock action so the variant exists when its movement lands.
 * The caller has already checked the owner PIN and passes the owner's staff id as approvedBy.
 */
export async function addItem(deps: Deps, args: AddItemArgs): Promise<{ item: Item; variant: Variant }> {
  const name = args.name.trim();
  if (name === '') throw new ValidationError('A name is required');
  if (name.length > ITEM_NAME_MAX) throw new ValidationError(`Name can be at most ${ITEM_NAME_MAX} characters`);
  if (!Number.isSafeInteger(args.priceSen) || args.priceSen < 1) throw new ValidationError('Price must be more than RM 0.00');
  const qty = args.openingStock ?? 0;
  if (!Number.isSafeInteger(qty) || qty < 0) throw new ValidationError('Opening stock must be a whole number, 0 or more');

  const { db } = deps;
  return db.transaction('rw', [...actionTables(db), db.categories], async () => {
    const prior = await db.items.get(args.itemId);
    if (prior) {
      const v = await db.variants.filter((x) => x.itemId === prior.id).first();
      if (v) return { item: prior, variant: v };
    }
    const category = await db.categories.get(args.categoryId);
    if (!category || !category.active) throw new ValidationError('Pick a category');

    const siblings = await db.items.filter((i) => i.categoryId === category.id).toArray();
    const sortOrder = siblings.length === 0 ? 0 : Math.max(...siblings.map((i) => i.sortOrder)) + 1;
    const taken = new Set((await db.variants.toArray()).map((v) => v.sku.toUpperCase()));

    const item: Item = { id: args.itemId, name, categoryId: category.id, photoUrl: null, sortOrder, active: true, ingredients: null, sstApplicable: true };
    // Same shape the back office makes for a single-variant item; the variant is named after the item.
    const variant: Variant = {
      id: args.variantId,
      sku: suggestSku(name, taken),
      itemId: item.id,
      categoryId: category.id,
      name,
      priceSen: args.priceSen,
      costSen: 0,
      lowStockThreshold: 0,
      isClearance: false,
      clearanceOfVariantId: null,
      active: true,
    };
    await db.items.add(item);
    await db.variants.add(variant);
    await queueOutbox(deps, 'catalog_item', item.id, { approvedBy: args.approvedBy });
    if (qty > 0) {
      await stockIn(deps, {
        requestId: args.requestId,
        staffId: args.staffId,
        variantId: variant.id,
        qty,
        source: 'baked',
        reason: 'Opening stock',
      });
    }
    return { item, variant };
  });
}
