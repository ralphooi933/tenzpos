import { assertSen, type Sen } from './money';

export type MovementType =
  | 'supplier_in'
  | 'baked_in'
  | 'sale'
  | 'refund_return'
  | 'disposal'
  | 'markdown_out'
  | 'markdown_in'
  | 'preorder_collect'
  | 'adjustment'
  | 'transfer_out'
  | 'transfer_in'
  | 'transfer_return'
  | 'transfer_loss';

export interface StockMovement {
  id: string;
  variantId: string;
  type: MovementType;
  /** Signed integer. */
  qty: number;
  unitCostSen: Sen | null;
  createdAt: string;
}

/** Open pre-order line held for a customer. Not a ledger movement. */
export interface Reservation {
  variantId: string;
  qty: number;
}

export interface StockLevel {
  onHand: number;
  reserved: number;
  available: number;
}

function assertInt(n: number, what: string): number {
  if (!Number.isInteger(n)) throw new RangeError(`${what} must be an integer, got ${n}`);
  return n;
}

export function stockLevels(
  movements: StockMovement[],
  reservations: Reservation[],
): Record<string, StockLevel> {
  const levels: Record<string, StockLevel> = {};
  const entry = (id: string): StockLevel => (levels[id] ??= { onHand: 0, reserved: 0, available: 0 });
  for (const m of movements) entry(m.variantId).onHand += assertInt(m.qty, 'Movement qty');
  for (const r of reservations) entry(r.variantId).reserved += assertInt(r.qty, 'Reservation qty');
  for (const l of Object.values(levels)) l.available = l.onHand - l.reserved;
  return levels;
}

export function isLowStock(available: number, threshold: number): boolean {
  return available <= threshold;
}

export function planMarkDown(args: {
  fromVariantId: string;
  toVariantId: string;
  qty: number;
  onHand: number;
  unitCostSen: Sen;
  now: string;
  newId: () => string;
}): StockMovement[] {
  const { fromVariantId, toVariantId, qty, onHand, unitCostSen, now, newId } = args;
  if (fromVariantId === toVariantId) throw new RangeError('Mark-down must move to a different variant');
  if (!Number.isInteger(qty) || qty < 1) throw new RangeError(`Mark-down qty must be an integer >= 1, got ${qty}`);
  if (qty > onHand) throw new RangeError(`Mark-down qty ${qty} exceeds on hand ${onHand}`);
  assertSen(unitCostSen);
  const outId = newId();
  const inId = newId();
  return [
    { id: outId, variantId: fromVariantId, type: 'markdown_out', qty: -qty, unitCostSen, createdAt: now },
    { id: inId, variantId: toVariantId, type: 'markdown_in', qty, unitCostSen, createdAt: now },
  ];
}
