import { closingCashRefund, lineStockQty, refundLineAmount, refundServiceCharge, refundTotal, type PaymentMethod, unpayLines } from '../../domain';
import { paymentKindOf } from './paymentTypes';
import type { PosDb, Refund, RefundLine, Sale, SaleLine, StockMovementRecord, LocalOrder } from '../db/schema';
import type { Deps } from './deps';
import { NoOpenShiftError, REQUEST_REUSED, ValidationError } from './errors';
import { actionTables } from '../sync/actions';
import { queueOutbox } from './outbox';
import { verifyApproverPin } from './pin';
import { getOpenShift } from './shift';

export interface RefundSaleArgs {
  requestId: string;
  staffId: string;
  ownerPin: string;
  saleId: string;
  reason: string;
  method?: PaymentMethod;
  lines: Array<{ saleLineId: string; qty: number; restock: boolean }>;
}

export interface VoidSaleArgs {
  requestId: string;
  staffId: string;
  ownerPin: string;
  saleId: string;
}

/** A refund whose owner approval the caller has already verified (outside any transaction). */
export interface WriteRefundArgs extends Omit<RefundSaleArgs, 'ownerPin'> {
  approvedBy: string;
  /** Write no stock movements at all (a pre-order cancel: its stock never left). */
  skipStock?: boolean;
}

/** The earlier refund for this requestId, if any. It must be for the same sale. */
export async function priorRefund(db: PosDb, requestId: string, saleId: string): Promise<Refund | undefined> {
  const prior = await db.refunds.where('requestId').equals(requestId).first();
  if (prior && prior.saleId !== saleId) throw new ValidationError(REQUEST_REUSED);
  return prior;
}

/** Tables writeRefund touches. A caller's own transaction must include all of them. */
export function refundTables(db: PosDb) {
  return [...actionTables(db), db.openOrders];
}

type Request =
  | { kind: 'refund'; args: RefundSaleArgs }
  | { kind: 'void'; args: VoidSaleArgs };

type Approved =
  | { kind: 'refund'; args: WriteRefundArgs }
  | { kind: 'void'; args: Omit<VoidSaleArgs, 'ownerPin'> & { approvedBy: string } };

/** The per-kg cost the sale's stock movement carried for a weighed line (else the variant's own cost now). */
async function weighedMovementCost(db: PosDb, saleId: string, sl: SaleLine): Promise<number> {
  const sold = await db.stockMovements
    .where('variantId')
    .equals(sl.variantId)
    .filter((m) => m.refId === saleId && m.type === 'sale')
    .first();
  if (sold && typeof sold.unitCostSen === 'number') return sold.unitCostSen;
  return (await db.variants.get(sl.variantId))?.costSen ?? 0;
}

async function write(deps: Deps, req: Approved): Promise<Refund> {
  const { db } = deps;
  const { args } = req;
  const shift = await getOpenShift(deps);
  if (!shift) throw new NoOpenShiftError('No shift is open');
  const again = await priorRefund(db, args.requestId, args.saleId);
  if (again) return again;

  const reason = req.kind === 'void' ? 'void' : req.args.reason.trim();
  if (reason === '') throw new ValidationError('A refund reason is required');
  const sale = (await db.sales.get(args.saleId)) as Sale | undefined;
  if (!sale) throw new ValidationError(`Sale ${args.saleId} not found`);
  if (sale.status !== 'completed') throw new ValidationError('Only a completed sale can be refunded');
  if (req.kind === 'void' && sale.shiftId !== shift.id) {
    throw new ValidationError('A sale can only be voided during the shift it was made in');
  }

  const saleLines = await db.saleLines.where('saleId').equals(sale.id).toArray();
  saleLines.sort((a, b) => a.lineIndex - b.lineIndex);
  const byId = new Map<string, SaleLine>(saleLines.map((l) => [l.id, l]));
  const refunded = new Map<string, number>();
  const priorRefunds = await db.refunds.where('saleId').equals(sale.id).toArray();
  for (const r of priorRefunds) {
    for (const l of r.lines) refunded.set(l.saleLineId, (refunded.get(l.saleLineId) ?? 0) + l.qty);
  }

  const wanted =
    req.kind === 'void'
      ? saleLines
          .map((l) => ({ saleLineId: l.id, qty: l.qty - (refunded.get(l.id) ?? 0), restock: true }))
          .filter((l) => l.qty > 0)
      : req.args.lines;
  if (wanted.length === 0) throw new ValidationError('Nothing left to refund on this sale');

  const lines: RefundLine[] = [];
  const movements: StockMovementRecord[] = [];
  const refundId = deps.newId();
  const createdAt = deps.now().toISOString();
  const seen = new Set<string>();
  for (const w of wanted) {
    if (!Number.isInteger(w.qty) || w.qty < 1) {
      throw new ValidationError('Refund quantity must be a whole number of at least 1');
    }
    const sl = byId.get(w.saleLineId);
    if (!sl) throw new ValidationError(`Line ${w.saleLineId} does not belong to this sale`);
    if (seen.has(sl.id)) throw new ValidationError(`Line ${sl.id} is listed twice`);
    seen.add(sl.id);
    const already = refunded.get(sl.id) ?? 0;
    if (already + w.qty > sl.qty) throw new ValidationError('exceeds remaining');
    const amount = refundLineAmount(sl, already, w.qty);
    lines.push({ saleLineId: sl.id, qty: w.qty, ...amount, restock: w.restock });
    if (req.kind === 'refund' && req.args.skipStock) continue;
    movements.push({
      id: deps.newId(),
      variantId: sl.variantId,
      type: w.restock ? 'refund_return' : 'disposal',
      // A weighed line is refunded whole: its stock comes back in grams, at the same per-kg cost the sale took it out at.
      qty: w.restock ? (sl.weightG !== undefined ? lineStockQty(sl, w.qty) : w.qty) : 0,
      unitCostSen: sl.weightG !== undefined ? await weighedMovementCost(db, sale.id, sl) : sl.unitCostSen,
      createdAt,
      staffId: args.staffId,
      refId: refundId,
      supplierName: null,
      reason: w.restock ? null : 'refund not restocked',
    });
  }

  const method = req.kind === 'void' ? sale.paymentMethod : (req.args.method ?? sale.paymentMethod);
  if (method === 'credit' && !sale.memberId) throw new ValidationError('Store credit needs a member on the sale');
  const thisQty = new Map(lines.map((l) => [l.saleLineId, l.qty]));
  const emptiesSale = saleLines.every((l) => (refunded.get(l.id) ?? 0) + (thisQty.get(l.id) ?? 0) === l.qty);
  const charge = refundChargeFor(sale, saleLines, priorRefunds, lines);
  const parts = [...lines, { netSen: charge.chargeSen, sstSen: charge.sstSen }];
  const totals = refundTotalsFor(sale, priorRefunds, parts, method, emptiesSale, {
    method: (await paymentKindOf(deps, method)) === 'cash',
    sale: (await paymentKindOf(deps, sale.paymentMethod)) === 'cash',
  });
  const refund: Refund = {
    id: refundId,
    requestId: args.requestId,
    saleId: sale.id,
    shiftId: shift.id,
    staffId: args.staffId,
    approvedBy: args.approvedBy,
    reason,
    method,
    isVoid: req.kind === 'void',
    lines,
    ...(charge.chargeSen > 0 || charge.sstSen > 0 ? { serviceChargeSen: charge.chargeSen, serviceChargeSstSen: charge.sstSen } : {}),
    ...totals,
    createdAt,
  };
  await db.refunds.add(refund);
  for (const m of movements) await db.stockMovements.add(m);
  // A void's sale status travels in the refund action (isVoid), not as a sale action.
  if (req.kind === 'void') await db.sales.update(sale.id, { status: 'voided' });
  // Voiding the sale that paid a table puts those units back on the bill; the server does the same when it arrives.
  const openOrderId = req.kind === 'void' ? sale.openOrderId : undefined;
  if (openOrderId) {
    const o = await db.openOrders.get(openOrderId);
    if (o) await db.openOrders.put(unpayLines(o, (sale.openOrderItems ?? []).map((i) => ({ lineId: i.line_id, qty: i.qty }))) as LocalOrder);
  }
  await queueOutbox(deps, 'refund', refund.id, openOrderId ? { openOrderId } : undefined);
  return refund;
}

/**
 * Writes one refund. Opens no transaction: call it inside one that includes refundTables(db),
 * after verifying the owner PIN outside it. Idempotent by requestId. It does not apply the
 * "collected pre-orders only" rule; refundSale does, and cancelPreorder relies on that.
 */
export function writeRefund(deps: Deps, args: WriteRefundArgs): Promise<Refund> {
  return write(deps, { kind: 'refund', args });
}

async function process(deps: Deps, req: Request): Promise<Refund> {
  const { db } = deps;
  const { args } = req;

  // 1. Idempotency, bound to the same sale.
  const prior = await priorRefund(db, args.requestId, args.saleId);
  if (prior) return prior;

  // 2. Argument validation (reads only).
  const reason = req.kind === 'void' ? 'void' : req.args.reason.trim();
  if (reason === '') throw new ValidationError('A refund reason is required');
  const sale0 = await db.sales.get(args.saleId);
  if (!sale0) throw new ValidationError(`Sale ${args.saleId} not found`);
  // A pre-order is cancelled while uncollected and refunded once collected; never voided.
  // `source` never changes after the sale is written, so this check needs no transaction.
  if (req.kind === 'void' && sale0.source === 'preorder') {
    throw new ValidationError('use cancel or refund for pre-orders');
  }
  if (req.kind === 'refund') {
    if (req.args.lines.length === 0) throw new ValidationError('Choose at least one line to refund');
    const saleLineIds = new Set((await db.saleLines.where('saleId').equals(sale0.id).toArray()).map((l) => l.id));
    const seen = new Set<string>();
    for (const l of req.args.lines) {
      if (!Number.isInteger(l.qty) || l.qty < 1) throw new ValidationError('Refund quantity must be a whole number of at least 1');
      if (!saleLineIds.has(l.saleLineId)) throw new ValidationError(`Line ${l.saleLineId} does not belong to this sale`);
      if (seen.has(l.saleLineId)) throw new ValidationError(`Line ${l.saleLineId} is listed twice`);
      seen.add(l.saleLineId);
    }
  }

  // 3. Approver PIN: anyone whose role has the refund permission (an owner always does). WebCrypto is async, so this stays
  // outside the Dexie transaction.
  const owner = await verifyApproverPin(deps, args.ownerPin, 'refund');

  // 4. Everything that must be atomic.
  return db.transaction('rw', refundTables(db), async () => {
    if (req.kind === 'void') return write(deps, { kind: 'void', args: { ...req.args, approvedBy: owner.id } });
    const again = await priorRefund(db, args.requestId, args.saleId);
    if (again) return again;
    const sale = await db.sales.get(args.saleId);
    if (sale?.source === 'preorder') {
      const preorder = sale.preorderId ? await db.preorders.get(sale.preorderId) : undefined;
      if (preorder?.status !== 'collected') throw new ValidationError('use cancel for uncollected pre-orders');
    }
    return write(deps, { kind: 'refund', args: { ...req.args, approvedBy: owner.id } });
  });
}

/** Owner-approved refund of whole units, priced from the stored sale lines. Idempotent by requestId. */
export function refundSale(deps: Deps, args: RefundSaleArgs): Promise<Refund> {
  return process(deps, { kind: 'refund', args });
}

/** Refunds every remaining unit (restocked) and marks the sale voided. Only during the sale's own shift. */
export function voidSale(deps: Deps, args: VoidSaleArgs): Promise<Refund> {
  return process(deps, { kind: 'void', args });
}

/** The sale's service charge that goes back with a refund of `now` (see refundServiceCharge). */
export function refundChargeFor(
  sale: Pick<Sale, 'summary'>,
  saleLines: ReadonlyArray<Pick<SaleLine, 'id' | 'qty' | 'netSen' | 'lineIndex'>>,
  priorRefunds: ReadonlyArray<Pick<Refund, 'lines'>>,
  now: ReadonlyArray<{ saleLineId: string; qty: number }>,
): { chargeSen: number; sstSen: number } {
  const before: Record<string, number> = {};
  for (const r of priorRefunds) for (const l of r.lines) before[l.saleLineId] = (before[l.saleLineId] ?? 0) + l.qty;
  return refundServiceCharge(
    [...saleLines].sort((a, b) => a.lineIndex - b.lineIndex),
    sale.summary.serviceChargeSen ?? 0,
    sale.summary.serviceChargeSstSen ?? 0,
    before,
    now.map((l) => ({ id: l.saleLineId, qty: l.qty })),
  );
}

/**
 * Totals for a refund of `parts` from `sale`. Normally refundTotal; but the refund that empties a
 * cash sale, paid in cash, pays exactly what is left of the cash taken (closingCashRefund), so
 * separately rounded refunds never drift from the sale total. Shared by the service and the dialog.
 */
export function refundTotalsFor(
  sale: Pick<Sale, 'paymentMethod' | 'summary'>,
  priorRefunds: Array<Pick<Refund, 'totalSen'>>,
  parts: Array<{ netSen: number; sstSen: number }>,
  method: PaymentMethod,
  emptiesSale: boolean,
  /** Whether the refund method and the sale's own method are cash-kind types (default: the old ids). */
  cash: { method: boolean; sale: boolean } = { method: method === 'cash', sale: sale.paymentMethod === 'cash' },
): Pick<Refund, 'totalBeforeRoundingSen' | 'roundingAdjustmentSen' | 'totalSen'> {
  const totals = refundTotal(parts, method, cash.method);
  if (!emptiesSale || !cash.method || !cash.sale) return totals;
  return closingCashRefund(sale.summary.totalSen, priorRefunds.map((r) => r.totalSen), totals.totalBeforeRoundingSen);
}

/** Units still refundable per sale line: the line's qty minus everything already refunded for it. */
export function remainingQty(
  saleLines: Array<Pick<SaleLine, 'id' | 'qty'>>,
  refunds: Array<Pick<Refund, 'lines'>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const l of saleLines) out[l.id] = l.qty;
  for (const r of refunds) {
    for (const l of r.lines) if (l.saleLineId in out) out[l.saleLineId] = out[l.saleLineId]! - l.qty;
  }
  return out;
}
