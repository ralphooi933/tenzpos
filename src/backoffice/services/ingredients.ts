import { formatDateDMY } from '../../domain';
import {
  MOVEMENT_LABELS, MAX_INGREDIENT_QTY, MAX_RECIPE_QTY, recipeUnitCostSen, formatIngredientQty,
  type IngredientMovementType, type IngredientUnit, type UseMode,
} from '../../domain/recipes';
import type { SoldBy } from '../../domain/types';
import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { selectAll, type Filter, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { loadExcelJs, neutraliseFormula, safeCell } from './exportData';

/*
 * Ingredients, their stock, recipes and the usage report. Reads are plain selects (row-level security and a permission decide what
 * comes back); every write goes through an RPC, which checks the rules again on the server. Which permission:
 *   catalog  - ingredient definitions, recipes, "set the item's cost from the recipe"
 *   stock    - stock-in, disposal and adjustment of ingredient stock
 *   reports  - the usage report
 */

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => Number(v ?? 0);

// ---------------------------------------------------------------- ingredients

export interface Ingredient {
  id: string;
  name: string;
  code: string;
  baseUnit: IngredientUnit;
  lowStockThreshold: number;
  purchaseUnitName: string;
  purchaseUnitSize: number;
  costPerPurchaseUnitSen: number;
  active: boolean;
}

export interface IngredientInput {
  id?: string;
  name: string;
  code?: string;
  baseUnit: IngredientUnit;
  lowStockThreshold?: number;
  purchaseUnitName?: string;
  purchaseUnitSize?: number;
  costPerPurchaseUnitSen?: number;
  active?: boolean;
}

const asIngredient = (r: Row): Ingredient => {
  const c = toCamel(r);
  return {
    id: text(c.id), name: text(c.name), code: text(c.code), baseUnit: (text(c.baseUnit) || 'g') as IngredientUnit,
    lowStockThreshold: num(c.lowStockThreshold), purchaseUnitName: text(c.purchaseUnitName), purchaseUnitSize: num(c.purchaseUnitSize) || 1,
    costPerPurchaseUnitSen: num(c.costPerPurchaseUnitSen), active: c.active !== false,
  };
};

export async function listIngredients(deps: BoDeps): Promise<Ingredient[]> {
  const rows = await selectAll(deps.gw, 'ingredients', { order: [{ col: 'name' }, { col: 'id' }] });
  return rows.map(asIngredient);
}

const isWhole = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

/** Adds or changes an ingredient; returns its id. The unit cannot change once the ingredient is used (the server refuses). */
export async function saveIngredient(deps: BoDeps, i: IngredientInput): Promise<string> {
  const name = i.name.trim();
  if (name === '') throw new ValidationError('Enter the ingredient name');
  if (name.length > 120) throw new ValidationError('The name is too long');
  if (!isWhole(i.lowStockThreshold ?? 0, 0, 1_000_000_000)) throw new ValidationError('The low-stock level must be a whole number, 0 or more');
  if (!isWhole(i.purchaseUnitSize ?? 1, 1, 100_000_000)) throw new ValidationError('How many it holds must be a whole number of at least 1');
  if (!isWhole(i.costPerPurchaseUnitSen ?? 0, 0, 100_000_000)) throw new ValidationError('The cost must be an amount in RM');
  const r = await deps.gw.rpc<{ id: string }>('bo_ingredient_save', {
    p: {
      ...(i.id ? { id: i.id } : {}), name, code: (i.code ?? '').trim(), base_unit: i.baseUnit, low_stock_threshold: i.lowStockThreshold ?? 0,
      purchase_unit_name: (i.purchaseUnitName ?? '').trim(), purchase_unit_size: i.purchaseUnitSize ?? 1,
      cost_per_purchase_unit_sen: i.costPerPurchaseUnitSen ?? 0, ...(i.active === undefined ? {} : { active: i.active }),
    },
  });
  return r.id;
}

// ---------------------------------------------------------------- stock

export interface IngredientLevel {
  ingredientId: string;
  name: string;
  code: string;
  baseUnit: IngredientUnit;
  active: boolean;
  outletId: string;
  outletName: string;
  onHand: number;
  threshold: number;
  low: boolean;
  negative: boolean;
}

const asLevel = (r: Row): IngredientLevel => {
  const c = toCamel(r);
  const onHand = num(c.onHand);
  return {
    ingredientId: text(c.ingredientId), name: text(c.name), code: text(c.code), baseUnit: (text(c.baseUnit) || 'g') as IngredientUnit,
    active: c.active !== false, outletId: text(c.outletId), outletName: text(c.outletName), onHand, threshold: num(c.lowStockThreshold),
    low: c.low === true, negative: onHand < 0,
  };
};

/** Every ingredient's stock at each outlet (or at one outlet), negative first, then low, then by name. */
export async function loadIngredientLevels(deps: BoDeps, outletId?: string | null): Promise<IngredientLevel[]> {
  const rows = await selectAll(deps.gw, 'ingredient_levels_by_outlet', {
    ...(outletId ? { filters: [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] } : {}),
    order: [{ col: 'name' }, { col: 'ingredient_id' }, { col: 'outlet_name' }],
  });
  const rank = (l: IngredientLevel): number => (l.negative ? 0 : l.low ? 1 : 2);
  return rows.map(asLevel).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.outletName.localeCompare(b.outletName));
}

export interface IngredientTotal {
  ingredientId: string;
  onHand: number;
  low: boolean;
  negative: boolean;
}

/** The shop total of each ingredient from its per-outlet levels (the low flag is judged on the total, as for a shop with one outlet). */
export function totalLevels(levels: readonly IngredientLevel[]): Map<string, IngredientTotal> {
  const out = new Map<string, IngredientTotal>();
  for (const l of levels) {
    const t = out.get(l.ingredientId) ?? { ingredientId: l.ingredientId, onHand: 0, low: false, negative: false };
    t.onHand += l.onHand;
    t.low = t.onHand <= l.threshold;
    t.negative = t.onHand < 0;
    out.set(l.ingredientId, t);
  }
  return out;
}

export type StockEntryKind = 'stock_in' | 'disposal' | 'adjustment';

export interface StockEntry {
  ingredientId: string;
  /** Required for a shop with more than one outlet (the server refuses without it). */
  outletId?: string;
  kind: StockEntryKind;
  /** Base units: positive for stock-in and disposal, signed and not zero for an adjustment. */
  qty?: number;
  /** Stock-in only: whole purchase units (times the ingredient's purchase unit size). */
  purchaseQty?: number;
  /** Stock-in only: the cost of one purchase unit; the ingredient's own cost when left out. */
  unitCostSen?: number;
  supplierName?: string;
  reason?: string;
  /** What was counted against: the server refuses if the stock has moved since. */
  expectedOnHand?: number;
  /** Send the same one again to retry safely. */
  requestId?: string;
}

/** Adds one stock entry (stock-in, disposal or adjustment) to an outlet's ingredient stock; returns the new on-hand. */
export async function moveIngredient(deps: BoDeps, e: StockEntry): Promise<{ onHand: number; duplicate: boolean }> {
  if (e.kind === 'stock_in' && e.purchaseQty === undefined && e.qty === undefined) throw new ValidationError('Enter how much arrived');
  if (e.qty !== undefined && (!Number.isInteger(e.qty) || e.qty === 0 || Math.abs(e.qty) > MAX_INGREDIENT_QTY)) {
    throw new ValidationError('The quantity must be a whole number, not zero');
  }
  if (e.kind !== 'adjustment' && e.qty !== undefined && e.qty < 0) throw new ValidationError('Enter the quantity without a minus sign');
  if (e.kind !== 'stock_in' && (e.reason ?? '').trim() === '') throw new ValidationError('Enter a reason');
  const r = await deps.gw.rpc<{ status: string; onHand: number }>('bo_ingredient_move', {
    p: {
      request_id: e.requestId ?? deps.newId(), ingredient_id: e.ingredientId, ...(e.outletId ? { outlet_id: e.outletId } : {}), kind: e.kind,
      ...(e.purchaseQty !== undefined ? { purchase_qty: e.purchaseQty } : { qty: e.qty }),
      ...(e.unitCostSen !== undefined ? { unit_cost_sen: e.unitCostSen } : {}), supplier_name: (e.supplierName ?? '').trim(),
      reason: (e.reason ?? '').trim(), ...(e.expectedOnHand !== undefined ? { expected_on_hand: e.expectedOnHand } : {}),
    },
  });
  return { onHand: num(r.onHand), duplicate: r.status === 'duplicate' };
}

export interface IngredientMovementRow {
  id: string;
  type: IngredientMovementType;
  qty: number;
  createdAt: string;
  outletId: string;
  reason: string;
  supplierName: string | null;
  byLabel: string;
  variantId: string | null;
}

/** An ingredient's latest ledger rows, newest first. */
export async function loadIngredientMovements(deps: BoDeps, ingredientId: string, limit = 50, outletId?: string | null): Promise<IngredientMovementRow[]> {
  const filters: Filter[] = [{ col: 'ingredient_id', op: 'eq', value: ingredientId }, ...(outletId ? [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] : [])];
  const rows = await deps.gw.select('ingredient_movements', { filters, order: [{ col: 'created_at', desc: true }, { col: 'id', desc: true }], limit });
  return rows.map((r) => {
    const c = toCamel(r);
    return {
      id: text(c.id), type: text(c.type) as IngredientMovementType, qty: num(c.qty), createdAt: text(c.createdAt), outletId: text(c.outletId),
      reason: text(c.reason), supplierName: typeof c.supplierName === 'string' ? c.supplierName : null, byLabel: text(c.createdByLabel),
      variantId: typeof c.variantId === 'string' ? c.variantId : null,
    };
  });
}

// ---------------------------------------------------------------- recipes

export interface RecipeLine {
  ingredientId: string;
  qty: number;
}

export interface Recipe {
  id: string;
  variantId: string;
  yieldQty: number;
  useMode: UseMode;
  note: string;
  version: number;
  lines: RecipeLine[];
}

export async function listRecipes(deps: BoDeps): Promise<Recipe[]> {
  const [recipes, lines] = await Promise.all([
    selectAll(deps.gw, 'recipes', { order: [{ col: 'variant_id' }] }),
    selectAll(deps.gw, 'recipe_lines', { order: [{ col: 'recipe_id' }, { col: 'id' }] }),
  ]);
  return recipes.map((r) => {
    const c = toCamel(r);
    return {
      id: text(c.id), variantId: text(c.variantId), yieldQty: num(c.yieldQty), useMode: text(c.useMode) as UseMode, note: text(c.note),
      version: num(c.version),
      lines: lines.filter((l) => l.recipe_id === r.id).map((l) => ({ ingredientId: text(l.ingredient_id), qty: num(l.qty) })),
    };
  });
}

export interface RecipeInput {
  variantId: string;
  yieldQty: number;
  useMode: UseMode;
  note?: string;
  baseVersion?: number;
  lines: RecipeLine[];
}

/** Creates the variant's recipe or replaces it whole. Audited by the server. */
export async function saveRecipe(deps: BoDeps, r: RecipeInput): Promise<{ id: string; version: number; unchanged: boolean }> {
  if (!isWhole(r.yieldQty, 1, MAX_RECIPE_QTY)) throw new ValidationError('How many it makes must be a whole number of at least 1');
  if (r.lines.length === 0) throw new ValidationError('Add at least one ingredient');
  if (r.lines.some((l) => !isWhole(l.qty, 1, MAX_RECIPE_QTY))) throw new ValidationError('Each ingredient needs a whole quantity of at least 1');
  if (new Set(r.lines.map((l) => l.ingredientId)).size !== r.lines.length) throw new ValidationError('An ingredient is in the recipe twice');
  return deps.gw.rpc('bo_recipe_save', {
    p: {
      variant_id: r.variantId, yield_qty: r.yieldQty, use_mode: r.useMode, note: (r.note ?? '').trim(), base_version: r.baseVersion ?? null,
      lines: r.lines.map((l) => ({ ingredient_id: l.ingredientId, qty: l.qty })),
    },
  });
}

export async function deleteRecipe(deps: BoDeps, variantId: string): Promise<void> {
  await deps.gw.rpc('bo_recipe_delete', { p_variant: variantId });
}

/** Sets the item's cost from its recipe (the server works it out; profit reports keep reading the item's cost). */
export async function applyRecipeCost(deps: BoDeps, variantId: string): Promise<{ costSen: number; previousCostSen: number }> {
  return deps.gw.rpc('bo_recipe_apply_cost', { p_variant: variantId });
}

/** The cost of one piece (or one kg / 100 g) from a recipe, in sen, or null when an ingredient is unknown. The server computes the same. */
export function recipeCostSen(recipe: Pick<Recipe, 'lines' | 'yieldQty'>, ingredients: ReadonlyMap<string, Ingredient>, soldBy: SoldBy | undefined): number | null {
  const lines = [];
  for (const l of recipe.lines) {
    const i = ingredients.get(l.ingredientId);
    if (!i) return null;
    lines.push({ qty: l.qty, costPerPurchaseUnitSen: i.costPerPurchaseUnitSen, purchaseUnitSize: i.purchaseUnitSize });
  }
  return recipeUnitCostSen(lines, recipe.yieldQty, soldBy);
}

export interface RecipeItem {
  variantId: string;
  label: string;
  sku: string;
  soldBy: SoldBy;
  costSen: number;
  madeToOrder: boolean;
  active: boolean;
}

/** Every variant as "Item - Variant", with its weighing, its cost and whether it is made to order. */
export async function loadRecipeItems(deps: BoDeps): Promise<RecipeItem[]> {
  const [variants, items] = await Promise.all([
    selectAll(deps.gw, 'variants', { order: [{ col: 'sku' }, { col: 'id' }] }),
    selectAll(deps.gw, 'items', { order: [{ col: 'name' }, { col: 'id' }] }),
  ]);
  const itemName = new Map(items.map((i) => [text(i.id), text(i.name)]));
  return variants
    .map((v) => ({
      variantId: text(v.id), label: `${itemName.get(text(v.item_id)) ?? ''} - ${text(v.name)}`, sku: text(v.sku),
      soldBy: (text(v.sold_by) || 'unit') as SoldBy, costSen: num(v.cost_sen), madeToOrder: v.made_to_order === true, active: v.active !== false,
    }))
    .sort((a, b) => a.label.localeCompare(b.label) || a.variantId.localeCompare(b.variantId));
}

// ---------------------------------------------------------------- usage report

export interface UsageRow {
  ingredientId: string;
  name: string;
  code: string;
  unit: IngredientUnit;
  active: boolean;
  used: number;
  returned: number;
  netUsed: number;
  received: number;
  disposed: number;
  adjusted: number;
  costSen: number;
}

export interface UsageReport {
  from: string;
  to: string;
  rows: UsageRow[];
  totalCostSen: number;
}

/** What each ingredient did between two Malaysia calendar days (at most a year), at one outlet or all of them. */
export async function loadUsageReport(deps: BoDeps, from: string, to: string, outletId?: string | null): Promise<UsageReport> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new ValidationError('Choose both dates');
  if (to < from) throw new ValidationError('The end date is before the start date');
  const r = await deps.gw.rpc<{ rows: Row[]; totalCostSen: number }>('bo_ingredient_usage', { p_from: from, p_to: to, p_outlet: outletId ?? null });
  return {
    from, to, totalCostSen: num(r.totalCostSen),
    rows: (r.rows ?? []).map((x) => ({
      ingredientId: text(x.ingredient_id), name: text(x.name), code: text(x.code), unit: (text(x.unit) || 'g') as IngredientUnit, active: x.active !== false,
      used: num(x.used), returned: num(x.returned), netUsed: num(x.net_used), received: num(x.received), disposed: num(x.disposed),
      adjusted: num(x.adjusted), costSen: num(x.cost_sen),
    })),
  };
}

export function usageFileName(from: string, to: string): string {
  return `ingredient-usage_${from}_${to}.xlsx`;
}

/** A workbook of the usage report. Every text cell goes through the formula-safe helpers. */
export async function buildUsageWorkbook(report: UsageReport, outletLabel: string): Promise<Uint8Array> {
  const ExcelJS = await loadExcelJs();
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(0);
  const ws = wb.addWorksheet('Ingredient usage');
  const cols: Array<{ key: string; header: string; money?: boolean }> = [
    { key: 'name', header: 'Ingredient' }, { key: 'code', header: 'Code' }, { key: 'unit', header: 'Unit' }, { key: 'used', header: 'Used' },
    { key: 'returned', header: 'Returned by voids' }, { key: 'net', header: 'Net used' }, { key: 'received', header: 'Received' },
    { key: 'disposed', header: 'Disposed' }, { key: 'adjusted', header: 'Adjusted' }, { key: 'cost', header: 'Cost of net use (RM)', money: true },
  ];
  ws.columns = cols.map((c) => ({ header: neutraliseFormula(c.header), key: c.key, width: Math.max(12, c.header.length + 2), style: c.money ? { numFmt: '0.00' } : {} }));
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of report.rows) {
    ws.addRow(Object.fromEntries(Object.entries({
      name: r.name, code: r.code, unit: r.unit, used: r.used, returned: r.returned, net: r.netUsed, received: r.received,
      disposed: r.disposed, adjusted: r.adjusted, cost: r.costSen / 100,
    }).map(([k, v]) => [k, safeCell(v)])));
  }
  ws.addRow({});
  ws.addRow({ name: safeCell('Total cost of net use (RM)'), cost: report.totalCostSen / 100 });
  const info = wb.addWorksheet('About');
  info.addRows([
    ['Period', safeCell(`${formatDateDMY(report.from)} to ${formatDateDMY(report.to)}`)],
    ['Outlet', safeCell(outletLabel)],
    ['Cost', safeCell('Net use x the ingredient cost per purchase unit today / size of a purchase unit, rounded once per ingredient')],
  ]);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf as ArrayBuffer);
}

/** "-30 g" / "+1,000 g" for the movement list. */
export const signedQty = (qty: number, unit: IngredientUnit): string => `${qty > 0 ? '+' : ''}${formatIngredientQty(qty, unit)}`;
export const movementLabel = (t: IngredientMovementType): string => MOVEMENT_LABELS[t] ?? t;

// ---------------------------------------------------------------- reordering

export interface IngredientReorder {
  ingredient: Ingredient;
  onHand: number;
  suggestedPurchaseQty: number;
}

/** Ingredients at or below their low-stock level (an outlet's own, or the shop total), with how many purchase units to order. */
export async function loadIngredientReorderSuggestions(deps: BoDeps, outletId?: string | null): Promise<IngredientReorder[]> {
  const [ingredients, levels] = await Promise.all([listIngredients(deps), loadIngredientLevels(deps, outletId ?? null)]);
  const totals = totalLevels(levels);
  const byId = new Map(ingredients.map((i) => [i.id, i]));
  const out: IngredientReorder[] = [];
  for (const t of totals.values()) {
    const i = byId.get(t.ingredientId);
    if (!i || !i.active || !t.low) continue;
    const missing = Math.max(i.lowStockThreshold * 2 - t.onHand, 1);
    out.push({ ingredient: i, onHand: t.onHand, suggestedPurchaseQty: Math.max(Math.ceil(missing / i.purchaseUnitSize), 1) });
  }
  return out.sort((a, b) => a.ingredient.name.localeCompare(b.ingredient.name));
}
