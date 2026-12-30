import { ValidationError } from '../../counter/services/errors';
import { toCamel } from '../../counter/sync/mapping';
import { GatewayError, selectAll, type Row } from '../data/gateway';
import type { BoDeps } from '../deps';
import { alreadySaved } from './saved';

export interface StockRow {
  variantId: string;
  /** The item's name; `name` is the variant's. */
  itemName: string;
  name: string;
  sku: string;
  active: boolean;
  onHand: number;
  reserved: number;
  available: number;
  threshold: number;
  low: boolean;
  negative: boolean;
  /** Made to order (its recipe uses ingredients when it is sold): no finished-goods stock to count, so never low or negative. */
  madeToOrder?: boolean;
  /** Set on a row of one outlet's stock (loadStockByOutlet). */
  outletId?: string;
  outletName?: string;
}

export interface MovementRow {
  id: string;
  type: string;
  qty: number;
  createdAt: string;
  deviceId: string;
  staffId: string;
  reason: string | null;
  supplierName: string | null;
  unitCostSen: number | null;
  outletId?: string;
}

/** How a variant is shown on screen: "Item — Variant". */
export const stockLabel = (r: { itemName: string; name: string }): string => `${r.itemName} — ${r.name}`;

export const STOCK_CHANGED = 'Stock changed since you counted; reload';
/** The server refuses |qty| above this (bo_adjust_stock). */
export const MAX_ADJUSTMENT = 100000;

const REASONS: Record<string, string> = {
  'unknown variant': 'Unknown variant',
  'approver not owner': 'That staff member is not an active owner',
  'reason required': 'Enter a reason',
  'bad quantity': `Quantity must be a whole number, not zero, up to ${MAX_ADJUSTMENT}`,
  'stock changed': STOCK_CHANGED,
  'outlet required': 'Choose the outlet this adjustment is for',
  'unknown outlet': 'Unknown outlet',
  'outlet is switched off': 'That outlet is switched off',
};

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const nullableText = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function stockRow(r: Row): StockRow {
  const c = toCamel(r);
  const onHand = Number(c.onHand);
  return {
    variantId: text(c.variantId),
    itemName: text(c.itemName),
    name: text(c.name),
    sku: text(c.sku),
    active: c.active === true,
    onHand,
    reserved: Number(c.reserved),
    available: Number(c.available),
    threshold: Number(c.lowStockThreshold),
    low: c.low === true,
    negative: onHand < 0,
    ...(typeof c.outletId === 'string' ? { outletId: c.outletId, outletName: text(c.outletName) } : {}),
  };
}

/**
 * Variants whose recipe uses ingredients when they are sold carry no finished-goods stock to watch: the sale still writes a
 * movement (so the count can go below zero), but the lists must not call that low or negative. The server leaves them out of the
 * daily report in the same way.
 */
async function withoutMadeToOrderAlerts(deps: BoDeps, rows: StockRow[]): Promise<StockRow[]> {
  const made = new Set((await selectAll(deps.gw, 'variants', { filters: [{ col: 'made_to_order', op: 'eq', value: true }], order: [{ col: 'id' }] })).map((v) => text(v.id)));
  if (made.size === 0) return rows;
  return rows.map((r) => (made.has(r.variantId) ? { ...r, low: false, negative: false, madeToOrder: true } : r));
}

/** Every variant's stock at each outlet (or at one outlet): negative first, then low, then by item, variant and outlet. */
export async function loadStockByOutlet(deps: BoDeps, outletId?: string | null): Promise<StockRow[]> {
  const rows = await withoutMadeToOrderAlerts(deps, (
    await selectAll(deps.gw, 'stock_levels_by_outlet', {
      ...(outletId ? { filters: [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] } : {}),
      order: [{ col: 'item_name' }, { col: 'name' }, { col: 'variant_id' }, { col: 'outlet_name' }],
    })
  ).map(stockRow));
  const rank = (r: StockRow): number => (r.negative ? 0 : r.low ? 1 : 2);
  return rows.sort(
    (a, b) =>
      rank(a) - rank(b) || a.itemName.localeCompare(b.itemName) || a.name.localeCompare(b.name) || a.variantId.localeCompare(b.variantId) ||
      (a.outletName ?? '').localeCompare(b.outletName ?? ''),
  );
}

/** Every variant's stock: negative first, then low, then by item and variant. */
export async function loadStock(deps: BoDeps): Promise<StockRow[]> {
  const rows = await withoutMadeToOrderAlerts(deps, (await selectAll(deps.gw, 'stock_levels', { order: [{ col: 'item_name' }, { col: 'name' }, { col: 'variant_id' }] })).map(stockRow));
  const rank = (r: StockRow): number => (r.negative ? 0 : r.low ? 1 : 2);
  return rows.sort(
    (a, b) => rank(a) - rank(b) || a.itemName.localeCompare(b.itemName) || a.name.localeCompare(b.name) || a.variantId.localeCompare(b.variantId),
  );
}

/**
 * Adds an owner adjustment (signed, not zero). `expectedOnHand`, when given, is what the owner
 * counted against: the server refuses if the on-hand has moved since, so a sale made during the
 * count is not overwritten. `formId` is the open form's (ui/useFormId): sent again after a lost answer,
 * the server does it once and this says it was already saved.
 */
export async function adjustStock(
  deps: BoDeps,
  a: { variantId: string; deltaQty: number; reason: string; staffId: string; expectedOnHand?: number; outletId?: string; formId?: string },
): Promise<{ onHand: number }> {
  if (!Number.isInteger(a.deltaQty) || a.deltaQty === 0 || Math.abs(a.deltaQty) > MAX_ADJUSTMENT) {
    throw new ValidationError(REASONS['bad quantity']!);
  }
  const reason = a.reason.trim();
  if (reason === '') throw new ValidationError(REASONS['reason required']!);
  const payload: Record<string, unknown> = {
    id: deps.newId(),
    request_id: a.formId ?? deps.newId(),
    variant_id: a.variantId,
    qty: a.deltaQty,
    reason,
    staff_id: a.staffId,
  };
  if (a.expectedOnHand !== undefined) payload.expected_on_hand = a.expectedOnHand;
  // A shop with more than one outlet must say which one the adjustment is for (the server refuses without it).
  if (a.outletId) payload.outlet_id = a.outletId;
  let res: { status: string; onHand?: number; qty?: number; at?: string };
  try {
    res = await deps.gw.rpc<typeof res>('bo_adjust_stock', { p: payload });
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
  if (res.status === 'duplicate') {
    throw alreadySaved(res.at, res.qty === undefined ? 'This' : `A change of ${res.qty > 0 ? '+' : ''}${res.qty}`);
  }
  return { onHand: res.onHand ?? 0 };
}

/** The low-stock level a variant warns at (whole number, 0 or more). Reaches the tablet by sync. */
export async function setThreshold(deps: BoDeps, variantId: string, threshold: number): Promise<void> {
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new ValidationError('The low-stock level must be a whole number, 0 or more');
  }
  const updated = await deps.gw.update(
    'variants',
    { low_stock_threshold: threshold, updated_at: deps.now().toISOString() },
    [{ col: 'id', op: 'eq', value: variantId }],
  );
  if (updated.length === 0) throw new ValidationError(REASONS['unknown variant']!);
}

/** Who an adjustment can be recorded under (row security hides the staff list from a "stock" manager). */
export async function stockOwners(deps: BoDeps): Promise<Array<{ id: string; name: string }>> {
  return deps.gw.rpc<Array<{ id: string; name: string }>>('bo_stock_owners');
}

/** A variant's latest stock movements, newest first. */
export async function loadMovements(deps: BoDeps, variantId: string, limit = 50, outletId?: string | null): Promise<MovementRow[]> {
  const rows = await deps.gw.select('stock_movements', {
    filters: [{ col: 'variant_id', op: 'eq', value: variantId }, ...(outletId ? [{ col: 'outlet_id', op: 'eq' as const, value: outletId }] : [])],
    order: [{ col: 'created_at', desc: true }, { col: 'id', desc: true }],
    limit,
  });
  return rows.map((r) => {
    const c = toCamel(r);
    return {
      id: text(c.id),
      type: text(c.type),
      qty: Number(c.qty),
      createdAt: text(c.createdAt),
      deviceId: text(c.deviceId),
      staffId: text(c.staffId),
      reason: nullableText(c.reason),
      supplierName: nullableText(c.supplierName),
      unitCostSen: typeof c.unitCostSen === 'number' ? c.unitCostSen : null,
      ...(typeof c.outletId === 'string' ? { outletId: c.outletId } : {}),
    };
  });
}
