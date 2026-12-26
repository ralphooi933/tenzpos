import { isLowStock, parseInstant, planMarkDown, stockLevels, toMyt, type Reservation, type Sen, type Variant } from '../../domain';
import type { PosDb, StockMovementRecord } from '../db/schema';
import type { Deps } from './deps';
import { NoOpenShiftError, REQUEST_REUSED, ValidationError } from './errors';
import { actionTables } from '../sync/actions';
import { queueOutbox } from './outbox';
import { getOpenShift } from './shift';

export interface StockInfo {
  onHand: number;
  reserved: number;
  available: number;
  low: boolean;
  /** Made to order (no finished-goods stock to count): the stock list shows no Low or Negative flag. */
  madeToOrder?: boolean;
}

/** Tables the stock services touch. A caller's own transaction must include all of them. */
function stockTables(db: PosDb) {
  return [...actionTables(db), db.variants];
}

/**
 * Stock for every variant (0/0/0 when it has no movements). Reservations are the lines of open or
 * ready pre-orders. A paid one reserves until it is collected or cancelled; an unpaid one only
 * while its MYT pickup date is today or later (a no-show must not hold stock forever, though it
 * stays listed for follow-up). Call inside a transaction for a consistent read.
 * `only`: read the movements of these variants alone; the figures for other variants then mean nothing.
 */
export async function currentStock(deps: Deps, only?: string[]): Promise<Record<string, StockInfo>> {
  const { db } = deps;
  const [variants, movements, preorders] = await Promise.all([
    db.variants.toArray(),
    only ? db.stockMovements.where('variantId').anyOf(only).toArray() : db.stockMovements.toArray(),
    db.preorders.where('status').anyOf(['open', 'ready']).toArray(),
  ]);
  const today = toMyt(deps.now()).dateISO;
  const reservations: Reservation[] = preorders
    .filter((p) => {
      if (p.saleId !== null) return true;
      const at = parseInstant(p.pickupAt);
      return !Number.isNaN(at) && toMyt(new Date(at)).dateISO >= today;
    })
    .flatMap((p) => p.lines.map((l) => ({ variantId: l.variantId, qty: l.qty })));
  const levels = stockLevels(movements, reservations);
  const result: Record<string, StockInfo> = {};
  for (const v of variants) {
    const level = levels[v.id] ?? { onHand: 0, reserved: 0, available: 0 };
    result[v.id] = { ...level, low: v.madeToOrder !== true && isLowStock(level.available, v.lowStockThreshold), ...(v.madeToOrder === true ? { madeToOrder: true } : {}) };
  }
  return result;
}

function checkQty(qty: number): void {
  if (!Number.isInteger(qty) || qty < 1) throw new ValidationError('Quantity must be a whole number of at least 1');
}

async function requireShift(deps: Deps): Promise<void> {
  if (!(await getOpenShift(deps))) throw new NoOpenShiftError('No shift is open');
}

/**
 * The movement already written for this requestId, if any. It must be the same kind of action on
 * the same variant, otherwise the requestId was reused for something else.
 */
async function priorMovement(
  deps: Deps,
  requestId: string,
  variantId: string,
  types: StockMovementRecord['type'][],
): Promise<StockMovementRecord | undefined> {
  const prior = await deps.db.stockMovements.where('requestId').equals(requestId).first();
  if (prior && (prior.variantId !== variantId || !types.includes(prior.type))) throw new ValidationError(REQUEST_REUSED);
  return prior;
}

async function requireVariant(deps: Deps, variantId: string): Promise<Variant> {
  const variant = await deps.db.variants.get(variantId);
  if (!variant) throw new ValidationError(`Variant ${variantId} not found`);
  return variant;
}

export interface StockInArgs {
  /** Idempotency key: a repeat returns the movement already written. One per dialog open. */
  requestId: string;
  staffId: string;
  variantId: string;
  qty: number;
  source: 'supplier' | 'baked';
  supplierName?: string;
  unitCostSen?: Sen;
  /** Optional note stored on the movement, e.g. "Opening stock". */
  reason?: string;
  /** The manager (staff id) whose permission allowed it when the staff member's own role did not. */
  approvedBy?: string;
}

export async function stockIn(deps: Deps, args: StockInArgs): Promise<StockMovementRecord> {
  checkQty(args.qty);
  const supplierName = (args.supplierName ?? '').trim();
  if (args.source === 'supplier') {
    if (supplierName === '') throw new ValidationError('A supplier name is required');
    if (args.unitCostSen === undefined || !Number.isSafeInteger(args.unitCostSen) || args.unitCostSen < 0) {
      throw new ValidationError('Unit cost must be a non-negative whole number of sen');
    }
  }
  const { db } = deps;
  return db.transaction('rw', stockTables(db), async () => {
    const prior = await priorMovement(deps, args.requestId, args.variantId, ['supplier_in', 'baked_in']);
    if (prior) return prior;
    await requireShift(deps);
    const variant = await requireVariant(deps, args.variantId);
    const supplier = args.source === 'supplier';
    const movement: StockMovementRecord = {
      id: deps.newId(),
      requestId: args.requestId,
      variantId: variant.id,
      type: supplier ? 'supplier_in' : 'baked_in',
      qty: args.qty,
      unitCostSen: supplier ? args.unitCostSen! : variant.costSen,
      createdAt: deps.now().toISOString(),
      staffId: args.staffId,
      refId: null,
      supplierName: supplier ? supplierName : null,
      reason: args.reason?.trim() || null,
    };
    await db.stockMovements.add(movement);
    // Latest cost. It reaches the server inside the stock action (the supplier_in movement's cost).
    if (supplier) await db.variants.put({ ...variant, costSen: args.unitCostSen! });
    await queueOutbox(deps, 'stock', movement.id, args.approvedBy ? { approvedBy: args.approvedBy } : undefined);
    return movement;
  });
}

export async function dispose(
  deps: Deps,
  args: { requestId: string; staffId: string; variantId: string; qty: number; reason?: string; approvedBy?: string },
): Promise<StockMovementRecord> {
  checkQty(args.qty);
  const reason = (args.reason ?? '').trim();
  if (reason === '') throw new ValidationError('A reason is required');
  const { db } = deps;
  return db.transaction('rw', stockTables(db), async () => {
    const prior = await priorMovement(deps, args.requestId, args.variantId, ['disposal']);
    if (prior) return prior;
    await requireShift(deps);
    const variant = await requireVariant(deps, args.variantId);
    const movement: StockMovementRecord = {
      id: deps.newId(),
      requestId: args.requestId,
      variantId: variant.id,
      type: 'disposal',
      qty: -args.qty,
      unitCostSen: variant.costSen,
      createdAt: deps.now().toISOString(),
      staffId: args.staffId,
      refId: null,
      supplierName: null,
      reason,
    };
    await db.stockMovements.add(movement);
    await queueOutbox(deps, 'stock', movement.id, args.approvedBy ? { approvedBy: args.approvedBy } : undefined);
    return movement;
  });
}

/**
 * Moves units into the clearance variant. The markdown_out row carries the requestId and the
 * markdown_in row `<requestId>:in`; a repeat returns both without re-checking on hand.
 */
export async function markDown(
  deps: Deps,
  args: { requestId: string; staffId: string; variantId: string; qty: number; approvedBy?: string },
): Promise<StockMovementRecord[]> {
  const { db } = deps;
  return db.transaction('rw', stockTables(db), async () => {
    const prior = await priorMovement(deps, args.requestId, args.variantId, ['markdown_out']);
    if (prior) {
      const pair = await db.stockMovements.where('requestId').equals(`${args.requestId}:in`).first();
      return pair ? [prior, pair] : [prior];
    }
    await requireShift(deps);
    const variant = await requireVariant(deps, args.variantId);
    const clearance = (await db.variants.toArray()).find((v) => v.clearanceOfVariantId === variant.id);
    if (!clearance) throw new ValidationError('no clearance variant');
    if (!clearance.active) throw new ValidationError('That clearance version is archived');
    const stock = await currentStock(deps);
    let planned;
    try {
      planned = planMarkDown({
        fromVariantId: variant.id,
        toVariantId: clearance.id,
        qty: args.qty,
        onHand: stock[variant.id]!.onHand,
        unitCostSen: variant.costSen,
        now: deps.now().toISOString(),
        newId: deps.newId,
      });
    } catch (e) {
      if (e instanceof RangeError) throw new ValidationError(e.message);
      throw e;
    }
    const movements: StockMovementRecord[] = planned.map((m) => ({
      ...m,
      requestId: m.type === 'markdown_out' ? args.requestId : `${args.requestId}:in`,
      staffId: args.staffId,
      refId: null,
      supplierName: null,
      reason: null,
    }));
    for (const m of movements) await db.stockMovements.add(m);
    // One action, rooted at the markdown_out row; its markdown_in row travels with it.
    await queueOutbox(deps, 'stock', movements.find((m) => m.type === 'markdown_out')!.id, args.approvedBy ? { approvedBy: args.approvedBy } : undefined);
    return movements;
  });
}
