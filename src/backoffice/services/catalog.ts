import type { ItemAddon, SoldBy, Variant } from '../../domain/types';
import type { Sen } from '../../domain/money';
import type { Category, Item } from '../../counter/db/schema';
import { toCamel, toSnake } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { ValidationError } from '../../counter/services/errors';
import { assertUnchanged, CHANGED_SINCE_LOAD, snapshot } from './unchanged';

export interface CatalogData {
  categories: Category[];
  items: Item[];
  variants: Variant[];
  addons: ItemAddon[];
}

export interface VariantInput {
  id?: string;
  itemId: string;
  name: string;
  sku?: string;
  priceSen: Sen;
  costSen: Sen;
  lowStockThreshold: number;
  active: boolean;
}

const asCategory = (r: Row): Category => {
  const c = toCamel(r);
  return { id: c.id as string, name: c.name as string, sortOrder: c.sortOrder as number, active: c.active as boolean };
};

const asItem = (r: Row): Item => {
  const c = toCamel(r);
  return {
    id: c.id as string,
    name: c.name as string,
    categoryId: c.categoryId as string,
    photoUrl: (c.photoUrl as string | null) ?? null,
    sortOrder: c.sortOrder as number,
    active: c.active as boolean,
    ingredients: (c.ingredients as string | null) ?? null,
    sstApplicable: (c.sstApplicable as boolean | undefined) ?? true,
    description: (c.description as string | null | undefined) ?? null,
    internalName: (c.internalName as string | null | undefined) ?? null,
    nameAlt: (c.nameAlt as string | null | undefined) ?? null,
    minQty: (c.minQty as number | null | undefined) ?? null,
    maxQty: (c.maxQty as number | null | undefined) ?? null,
  };
};

const asAddon = (r: Row): ItemAddon => {
  const c = toCamel(r);
  return {
    id: c.id as string,
    itemId: c.itemId as string,
    name: c.name as string,
    priceSen: c.priceSen as number,
    sortOrder: c.sortOrder as number,
    active: c.active as boolean,
  };
};

const asVariant = (r: Row): Variant => {
  const c = toCamel(r);
  return {
    id: c.id as string,
    sku: c.sku as string,
    itemId: c.itemId as string,
    categoryId: c.categoryId as string,
    name: c.name as string,
    priceSen: c.priceSen as number,
    costSen: c.costSen as number,
    lowStockThreshold: c.lowStockThreshold as number,
    isClearance: c.isClearance as boolean,
    clearanceOfVariantId: (c.clearanceOfVariantId as string | null) ?? null,
    active: c.active as boolean,
    soldBy: ((c.soldBy as SoldBy | undefined) ?? 'unit') as SoldBy,
    openPrice: c.openPrice === true,
    openPriceMinSen: (c.openPriceMinSen as number | null | undefined) ?? null,
    openPriceMaxSen: (c.openPriceMaxSen as number | null | undefined) ?? null,
  };
};

export const DESCRIPTION_MAX = 1000;
export const NAME_EXTRA_MAX = 80;
export const INGREDIENTS_MAX = 500;
export const ADDON_NAME_MAX = 40;

const isWholeNonNegative = (n: number): boolean => Number.isInteger(n) && n >= 0;

function requireName(raw: string): string {
  const name = raw.trim();
  if (name === '') throw new Error('Name is required');
  return name;
}

function requireSortOrder(n: number): void {
  if (!Number.isInteger(n)) throw new Error('Sort order must be a whole number');
}

const stamp = (deps: BoDeps): string => deps.now().toISOString();

export async function loadCatalog(deps: BoDeps): Promise<CatalogData> {
  const [categories, items, variants, addons] = await Promise.all([
    selectAll(deps.gw, 'categories', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] }),
    selectAll(deps.gw, 'items', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] }),
    selectAll(deps.gw, 'variants', { order: [{ col: 'name' }, { col: 'id' }] }),
    selectAll(deps.gw, 'item_addons', { order: [{ col: 'sort_order' }, { col: 'name' }, { col: 'id' }] }),
  ]);
  return {
    categories: categories.map(asCategory),
    items: items.map(asItem),
    variants: variants.map(asVariant),
    addons: addons.map(asAddon),
  };
}

/** One item with its variants and add-ons, as text: what the item panel saves over. */
export function itemSnapshot(data: CatalogData, itemId: string): string {
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
  return snapshot({
    item: data.items.find((i) => i.id === itemId),
    variants: data.variants.filter((v) => v.itemId === itemId).sort(byId),
    addons: data.addons.filter((a) => a.itemId === itemId).sort(byId),
  });
}

export async function saveCategory(
  deps: BoDeps,
  c: { id?: string; name: string; sortOrder: number; active: boolean; was?: { name: string; active: boolean } },
): Promise<Category> {
  const name = requireName(c.name);
  requireSortOrder(c.sortOrder);
  const id = c.id ?? deps.newId();
  if (c.id && c.was) {
    const [now] = await deps.gw.select('categories', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
    assertUnchanged(snapshot({ name: c.was.name, active: c.was.active }), now && { name: now.name, active: now.active }, { name, active: c.active });
  }
  if (!c.active && c.id) {
    const live = await deps.gw.select('items', {
      filters: [
        { col: 'category_id', op: 'eq', value: id },
        { col: 'active', op: 'eq', value: true },
      ],
      limit: 1,
    });
    if (live.length > 0) throw new Error('Archive or move its items first');
  }
  const [row] = await deps.gw.upsert(
    'categories',
    [{ id, name, sort_order: c.sortOrder, active: c.active, updated_at: stamp(deps) }],
    'id',
  );
  return asCategory(row!);
}

export async function saveItem(
  deps: BoDeps,
  i: {
    id?: string;
    name: string;
    categoryId: string;
    sortOrder: number;
    active: boolean;
    /** Left out = unchanged. Blank = none. */
    ingredients?: string | null;
    sstApplicable?: boolean;
    photoUrl?: string | null;
    /** The item as the screen showed it. */
    was?: Item;
  },
): Promise<Item> {
  const name = requireName(i.name);
  requireSortOrder(i.sortOrder);
  const id = i.id ?? deps.newId();
  if (i.id && i.was) {
    const [now] = await deps.gw.select('items', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
    const saving: Item = {
      ...i.was, name, categoryId: i.categoryId, sortOrder: i.sortOrder, active: i.active,
      ...(i.ingredients === undefined ? {} : { ingredients: (i.ingredients ?? '').trim() || null }),
      ...(i.sstApplicable === undefined ? {} : { sstApplicable: i.sstApplicable }),
      ...(i.photoUrl === undefined ? {} : { photoUrl: i.photoUrl }),
    };
    assertUnchanged(snapshot(i.was), now && asItem(now), saving);
  }
  const fields: Row = { id, name, category_id: i.categoryId, sort_order: i.sortOrder, active: i.active, updated_at: stamp(deps) };
  if (i.ingredients !== undefined) {
    const ing = (i.ingredients ?? '').trim();
    if (ing.length > INGREDIENTS_MAX) throw new Error(`Ingredients: ${INGREDIENTS_MAX} characters at most`);
    fields.ingredients = ing === '' ? null : ing;
  }
  if (i.sstApplicable !== undefined) fields.sst_applicable = i.sstApplicable;
  if (i.photoUrl !== undefined) fields.photo_url = i.photoUrl;
  // Hiding an item only switches the item off; its variants keep their data (and stay priceable for
  // carts and pre-orders already holding them). Unhiding repairs items an older version archived the
  // variants of: with no live base variant left, every variant comes back, clearance versions included.
  if (i.active && i.id) {
    const [prev] = await deps.gw.select('items', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
    if (prev && prev.active === false) {
      const vs = await deps.gw.select('variants', { filters: [{ col: 'item_id', op: 'eq', value: id }] });
      if (vs.length > 0 && !vs.some((v) => v.active === true && v.is_clearance !== true)) {
        await deps.gw.update('variants', { active: true, updated_at: stamp(deps) }, [
          { col: 'item_id', op: 'eq', value: id },
          { col: 'active', op: 'eq', value: false },
        ]);
      }
    }
  }
  const [row] = await deps.gw.upsert('items', [fields], 'id');
  return asItem(row!);
}

/** An upper-case SKU from the item and variant names, with `-2`, `-3`... until it is not in `taken`. */
export function suggestSku(item: string, variant: string, taken: Set<string>): string {
  const slug = (t: string) => t.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const itemPart = slug(item);
  const variantPart = slug(variant);
  // A variant named like its item (or unnamed) adds nothing, so only the item part is used.
  const base = (variantPart === '' || variantPart === itemPart ? itemPart : `${itemPart}-${variantPart}`).replace(/^-+/, '') || 'SKU';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const DUPLICATE_SKU = 'SKU already used';

/** Turns the server's unique-SKU violation into the message the owner sees. */
function mapSkuError(e: unknown): never {
  if (e instanceof GatewayError && e.kind === 'constraint' && /sku/i.test(e.reason)) throw new Error(DUPLICATE_SKU);
  throw e;
}

async function takenSkus(deps: BoDeps, exceptId?: string): Promise<Set<string>> {
  const rows = await selectAll(deps.gw, 'variants', { order: [{ col: 'id' }] });
  return new Set(rows.filter((r) => r.id !== exceptId).map((r) => String(r.sku).toUpperCase()));
}

async function findVariant(deps: BoDeps, id: string): Promise<Variant | null> {
  const [row] = await deps.gw.select('variants', { filters: [{ col: 'id', op: 'eq', value: id }], limit: 1 });
  return row ? asVariant(row) : null;
}

async function clearanceOf(deps: BoDeps, baseId: string): Promise<Variant | null> {
  const [row] = await deps.gw.select('variants', {
    filters: [{ col: 'clearance_of_variant_id', op: 'eq', value: baseId }],
    limit: 1,
  });
  return row ? asVariant(row) : null;
}

const CLEARANCE_TOO_DEAR = 'Clearance price cannot exceed the base price';

export async function saveVariant(deps: BoDeps, v: VariantInput): Promise<Variant> {
  const name = requireName(v.name);
  if (!isWholeNonNegative(v.priceSen)) throw new Error('Price must be a whole number of sen, 0 or more');
  if (!isWholeNonNegative(v.costSen)) throw new Error('Cost must be a whole number of sen, 0 or more');
  if (!isWholeNonNegative(v.lowStockThreshold)) throw new Error('Low-stock threshold must be a whole number, 0 or more');

  const existing = v.id ? await findVariant(deps, v.id) : null;
  if (existing?.isClearance) throw new Error('Clearance versions are managed from their base variant');
  const clearance = existing ? await clearanceOf(deps, existing.id) : null;
  if (clearance) {
    if (existing!.itemId !== v.itemId) throw new Error('Remove the clearance version before moving this variant');
    if (clearance.priceSen > v.priceSen) throw new Error(CLEARANCE_TOO_DEAR);
  }

  const [item] = await deps.gw.select('items', { filters: [{ col: 'id', op: 'eq', value: v.itemId }], limit: 1 });
  if (!item) throw new Error('Item not found');

  let sku = (v.sku ?? '').trim();
  const taken = await takenSkus(deps, existing?.id);
  if (sku === '') sku = suggestSku(String(item.name), name, taken);
  else if (taken.has(sku.toUpperCase())) throw new Error(DUPLICATE_SKU);

  const id = existing?.id ?? v.id ?? deps.newId();
  // category_id is NOT NULL; the server trigger sets it to the item's category whatever is sent.
  const row = toSnake({
    id,
    sku,
    itemId: v.itemId,
    categoryId: item.category_id,
    name,
    priceSen: v.priceSen,
    costSen: v.costSen,
    lowStockThreshold: v.lowStockThreshold,
    isClearance: false,
    clearanceOfVariantId: null,
    active: v.active,
    updatedAt: stamp(deps),
  });
  let saved: Row | undefined;
  try {
    [saved] = await deps.gw.upsert('variants', [row], 'id');
  } catch (e) {
    return mapSkuError(e);
  }

  if (clearance) {
    // The clearance follows its base: name, SKU, cost, and archiving.
    const patch: Row = {
      name: `${name} (Clearance)`,
      sku: `${sku}-CL`,
      cost_sen: v.costSen,
      updated_at: stamp(deps),
    };
    if (!v.active) patch.active = false;
    try {
      await deps.gw.update('variants', patch, [{ col: 'id', op: 'eq', value: clearance.id }]);
    } catch (e) {
      mapSkuError(e);
    }
  }
  return asVariant(saved!);
}

export async function setClearance(
  deps: BoDeps,
  baseVariantId: string,
  clearance: { priceSen: Sen } | null,
): Promise<Variant | null> {
  if (clearance !== null && !isWholeNonNegative(clearance.priceSen)) {
    throw new Error('Price must be a whole number of sen, 0 or more');
  }
  const base = await findVariant(deps, baseVariantId);
  if (clearance === null) {
    if (base) {
      await deps.gw.update('variants', { active: false, updated_at: stamp(deps) }, [
        { col: 'clearance_of_variant_id', op: 'eq', value: base.id },
        { col: 'active', op: 'eq', value: true },
      ]);
    }
    return null;
  }
  if (!base) throw new Error('Variant not found');
  if (base.isClearance) throw new Error('A clearance version cannot have its own clearance');
  if (!base.active) throw new Error('Base variant is archived');
  if (clearance.priceSen > base.priceSen) throw new Error(CLEARANCE_TOO_DEAR);

  const fields = {
    sku: `${base.sku}-CL`,
    name: `${base.name} (Clearance)`,
    price_sen: clearance.priceSen,
    cost_sen: base.costSen,
    active: true,
    updated_at: stamp(deps),
  };
  const current = await clearanceOf(deps, base.id);
  try {
    if (current) {
      const [row] = await deps.gw.update('variants', fields, [{ col: 'id', op: 'eq', value: current.id }]);
      return asVariant(row!);
    }
    const [row] = await deps.gw.insert('variants', [
      {
        id: deps.newId(),
        item_id: base.itemId,
        category_id: base.categoryId,
        low_stock_threshold: 0,
        is_clearance: true,
        clearance_of_variant_id: base.id,
        ...fields,
      },
    ]);
    return asVariant(row!);
  } catch (e) {
    return mapSkuError(e);
  }
}

export interface ItemVariantInput {
  /** The id to give a new row (kept while the form is open). */
  newId?: string;
  id?: string;
  name: string;
  sku?: string;
  priceSen: Sen;
  costSen: Sen;
  lowStockThreshold: number;
  /** A clearance price for this variant, or null for none. */
  clearancePriceSen: Sen | null;
  /** 'unit' (default), or 'kg' / '100g': priceSen is then the price of that weight. */
  soldBy?: SoldBy;
  /** The cashier types the price at the till. Not with a weight. */
  openPrice?: boolean;
  openPriceMinSen?: Sen | null;
  openPriceMaxSen?: Sen | null;
}

export interface ItemAddonInput {
  /** The id to give a new row (kept while the form is open). */
  newId?: string;
  id?: string;
  name: string;
  priceSen: Sen;
}

export interface ItemFormInput {
  id?: string;
  name: string;
  categoryId: string;
  /** Left out for a new item = last in its category; for an edit = unchanged. */
  sortOrder?: number;
  ingredients: string;
  sstApplicable: boolean;
  photoUrl: string | null;
  description?: string;
  /** Staff-only name (never on the receipt or the tile). */
  internalName?: string;
  /** A second-language name shown under the name on the tile and the receipt. */
  nameAlt?: string;
  minQty?: number | null;
  maxQty?: number | null;
  variants: ItemVariantInput[];
  /** Variants of this item the form dropped: they are archived, never deleted. */
  removedVariantIds: string[];
  addons: ItemAddonInput[];
  /** `itemSnapshot` of the item as the form loaded it. */
  was?: string;
  /** The open form's id (ui/useFormId): a new item sent again after a lost answer is the same item. */
  formId?: string;
}

/** Throws the first thing wrong with the form, in words for the owner. */
function checkItemForm(f: ItemFormInput): void {
  requireName(f.name);
  if (!f.categoryId) throw new Error('Category is required');
  if (f.variants.length === 0) throw new Error('Add a price');
  const names = new Set<string>();
  for (const v of f.variants) {
    const n = requireName(v.name).toLowerCase();
    if (names.has(n)) throw new Error('Two variants share a name');
    names.add(n);
    if (!isWholeNonNegative(v.priceSen)) throw new Error('Price must be a whole number of sen, 0 or more');
    const sold = v.soldBy ?? 'unit';
    if (sold !== 'unit' && sold !== 'kg' && sold !== '100g') throw new Error('Sold by must be unit, kg or 100 g');
    if (v.openPrice && sold !== 'unit') throw new Error('A variant is either open price or sold by weight, not both');
    if ((v.openPrice || sold !== 'unit') && v.clearancePriceSen !== null) throw new Error('Open-price and weighed variants have no clearance price');
    for (const lim of [v.openPriceMinSen, v.openPriceMaxSen]) {
      if (lim !== null && lim !== undefined && !isWholeNonNegative(lim)) throw new Error('Price limits must be whole numbers of sen, 0 or more');
    }
    if (v.openPriceMinSen != null && v.openPriceMaxSen != null && v.openPriceMinSen > v.openPriceMaxSen) {
      throw new Error('Minimum price cannot exceed the maximum');
    }
  }
  if ((f.description ?? '').trim().length > DESCRIPTION_MAX) throw new Error(`Description: ${DESCRIPTION_MAX} characters at most`);
  if ((f.internalName ?? '').trim().length > NAME_EXTRA_MAX) throw new Error(`Internal name: ${NAME_EXTRA_MAX} characters at most`);
  if ((f.nameAlt ?? '').trim().length > NAME_EXTRA_MAX) throw new Error(`Second-language name: ${NAME_EXTRA_MAX} characters at most`);
  for (const q of [f.minQty, f.maxQty]) {
    if (q !== null && q !== undefined && (!Number.isInteger(q) || q < 1)) throw new Error('Minimum and maximum quantity must be whole numbers of at least 1');
  }
  if (f.minQty != null && f.maxQty != null && f.minQty > f.maxQty) throw new Error('Minimum quantity cannot exceed the maximum');
  for (const a of f.addons) {
    const n = requireName(a.name);
    if (n.length > ADDON_NAME_MAX) throw new Error(`Add-on names: ${ADDON_NAME_MAX} characters at most`);
    if (!isWholeNonNegative(a.priceSen)) throw new Error('Add-on price must be 0 or more');
  }
}

/** The form as bo_save_item takes it, with ids for everything new. */
function itemFormPayload(deps: BoDeps, f: ItemFormInput) {
  const id = f.id ?? f.formId ?? deps.newId();
  // New rows keep their ids too, so sending the same form again writes the same rows.
  const rowId = (given: string | undefined, kind: string, i: number): string => given ?? (f.formId ? `${f.formId}-${kind}${i}` : deps.newId());
  return {
    id,
    name: f.name,
    category_id: f.categoryId,
    sort_order: f.sortOrder ?? null,
    ingredients: f.ingredients,
    sst_applicable: f.sstApplicable,
    photo_url: f.photoUrl,
    description: f.description ?? '',
    internal_name: f.internalName ?? '',
    name_alt: f.nameAlt ?? '',
    min_qty: f.minQty ?? null,
    max_qty: f.maxQty ?? null,
    variants: f.variants.map((v, i) => ({
      id: rowId(v.id ?? v.newId, 'v', i),
      name: v.name,
      sku: v.sku ?? '',
      price_sen: v.priceSen,
      cost_sen: v.costSen,
      low_stock_threshold: v.lowStockThreshold,
      clearance_price_sen: v.clearancePriceSen,
      sold_by: v.soldBy ?? 'unit',
      open_price: v.openPrice === true,
      open_price_min_sen: v.openPrice ? (v.openPriceMinSen ?? null) : null,
      open_price_max_sen: v.openPrice ? (v.openPriceMaxSen ?? null) : null,
    })),
    removed_variant_ids: f.removedVariantIds,
    addons: f.addons.map((a, i) => ({ id: rowId(a.id ?? a.newId, 'a', i), name: a.name, price_sen: a.priceSen })),
  };
}

/** Whether what is stored is what this payload would write. */
function storedAs(data: CatalogData, p: ReturnType<typeof itemFormPayload>): boolean {
  const item = data.items.find((i) => i.id === p.id);
  if (!item) return false;
  const text = (s: string | null | undefined) => (s ?? '').trim();
  const live = data.variants.filter((v) => v.itemId === p.id && v.active);
  const bases = live.filter((v) => !v.isClearance);
  const addons = data.addons.filter((a) => a.itemId === p.id && a.active !== false);
  return (
    item.name === p.name.trim() && item.categoryId === p.category_id && text(item.ingredients) === text(p.ingredients) &&
    item.sstApplicable === p.sst_applicable && (item.photoUrl ?? null) === (p.photo_url || null) &&
    text(item.description) === text(p.description) && text(item.internalName) === text(p.internal_name) &&
    text(item.nameAlt) === text(p.name_alt) && (item.minQty ?? null) === p.min_qty && (item.maxQty ?? null) === p.max_qty &&
    bases.length === p.variants.length &&
    p.variants.every((want) => {
      const v = bases.find((x) => x.id === want.id);
      const clearance = live.find((x) => x.isClearance && x.clearanceOfVariantId === want.id);
      return (
        !!v && v.name === want.name.trim() && (want.sku.trim() === '' || v.sku === want.sku.trim()) && v.priceSen === want.price_sen &&
        v.costSen === want.cost_sen && v.lowStockThreshold === want.low_stock_threshold && v.soldBy === want.sold_by &&
        v.openPrice === want.open_price && (v.openPriceMinSen ?? null) === want.open_price_min_sen &&
        (v.openPriceMaxSen ?? null) === want.open_price_max_sen && (clearance?.priceSen ?? null) === want.clearance_price_sen
      );
    }) &&
    addons.length === p.addons.length &&
    p.addons.every((want) => addons.some((a) => a.id === want.id && a.name === want.name.trim() && a.priceSen === want.price_sen))
  );
}

/**
 * Saves a whole item the way the slide-over panel edits it: the item, its variants (with their
 * clearance prices), and its add-ons (replaced by the list given). Validated here first, then saved by
 * one server call (bo_save_item) so a failure leaves nothing half-saved.
 */
export async function saveItemForm(deps: BoDeps, f: ItemFormInput): Promise<Item> {
  checkItemForm(f);
  const payload = itemFormPayload(deps, f);
  if (f.id && f.was !== undefined) {
    const now = await loadCatalog(deps);
    if (itemSnapshot(now, f.id) !== f.was) {
      // Already stored as the form says: the person's own save whose answer was lost.
      const stored = now.items.find((i) => i.id === f.id);
      if (stored && storedAs(now, payload)) return stored;
      throw new ValidationError(CHANGED_SINCE_LOAD);
    }
  }
  try {
    const saved = await deps.gw.rpc<{ item: Row }>('bo_save_item', { p_item: payload });
    return asItem(saved.item);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new Error(e.reason);
    return mapSkuError(e);
  }
}

export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
export const PHOTO_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

/** The error text for a file that cannot be a product photo, or null when it can. */
export function photoProblem(file: { type: string; size: number }): string | null {
  if (!PHOTO_TYPES.includes(file.type)) return 'Use a PNG, JPG or WEBP image';
  if (file.size > PHOTO_MAX_BYTES) return 'Image must be 2 MB or smaller';
  return null;
}

const PHOTO_BUCKET = 'product-photos';

/** Where a new photo goes in the bucket: under the shop's own folder (the storage policy checks the first folder). */
export function photoUploadPath(shopId: string, id: string, ext: string): string {
  return `${shopId}/${id}.${ext}`;
}

/** The object path inside the product-photos bucket for a public URL of it, or null for any other URL (a data: URL, another host or bucket). */
export function photoObjectPath(url: string | null | undefined): string | null {
  if (!url) return null;
  const marker = `/storage/v1/object/public/${PHOTO_BUCKET}/`;
  const at = url.indexOf(marker);
  if (at < 0) return null;
  const path = decodeURIComponent(url.slice(at + marker.length).split(/[?#]/)[0]!);
  return path === '' || path.includes('..') ? null : path;
}

/** Deletes a stored photo, ignoring any failure (an orphaned file costs a little space, never a save). */
export async function discardPhoto(deps: BoDeps, url: string | null | undefined): Promise<void> {
  if (!url || !deps.deletePhoto) return;
  try {
    await deps.deletePhoto(url);
  } catch {
    /* best effort */
  }
}
