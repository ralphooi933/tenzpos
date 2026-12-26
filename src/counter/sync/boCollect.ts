import type { PosDb, Preorder, StockMovementRecord } from '../db/schema';

/** The reserved device id of rows the back office wrote (see supabase 20261125000700). */
export const BO_DEVICE = 'BO';

/**
 * A pre-order that the back office collected has its stock movements on the server only: the
 * change log carries no collect movements, and a tablet's on-hand is the sum of its own. So when
 * the tablet takes on a collected row it writes the movements itself, one per line, with ids
 * derived from the pre-order so that doing it again changes nothing. Whoever created the order
 * (a tablet or the back office) does not matter: a tablet that already has a preorder_collect
 * movement for it (it collected the order itself) gets no second one. Call inside a
 * transaction that includes stockMovements.
 */
export async function ensureBoCollectMovements(db: PosDb, p: Preorder): Promise<void> {
  if (p.status !== 'collected') return;
  const variantIds = [...new Set(p.lines.map((l) => l.variantId))];
  if (variantIds.length === 0) return;
  const have = await db.stockMovements
    .where('variantId')
    .anyOf(variantIds)
    .filter((m) => m.type === 'preorder_collect' && m.refId === p.id)
    .count();
  if (have > 0) return;
  for (const [i, l] of p.lines.entries()) {
    const movement: StockMovementRecord = {
      id: `bo-collect:${p.id}:${i}`,
      variantId: l.variantId,
      type: 'preorder_collect',
      qty: -l.qty,
      unitCostSen: l.unitCostSen ?? null,
      createdAt: p.updatedAt,
      staffId: p.staffId,
      refId: p.id,
      supplierName: null,
      reason: null,
    };
    await db.stockMovements.put(movement);
  }
}
