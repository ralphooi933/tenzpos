import { assertSen, type Sen } from './money';
import { roundCash } from './rounding';
import type { PaymentMethod, PricedLine } from './types';

/**
 * Refund amount for part of a line, using cumulative flooring so that
 * successive partial refunds always sum exactly to the line total.
 */
export function refundLineAmount(
  line: Pick<PricedLine, 'qty' | 'netSen' | 'sstSen' | 'unitCostSen'>,
  alreadyRefundedQty: number,
  refundQty: number,
): { netSen: Sen; sstSen: Sen; costSen: Sen } {
  if (!Number.isInteger(refundQty) || refundQty < 1) {
    throw new RangeError(`refundQty must be an integer >= 1, got ${refundQty}`);
  }
  if (!Number.isInteger(alreadyRefundedQty) || alreadyRefundedQty < 0) {
    throw new RangeError(`alreadyRefundedQty must be an integer >= 0, got ${alreadyRefundedQty}`);
  }
  const upTo = alreadyRefundedQty + refundQty;
  if (upTo > line.qty) {
    throw new RangeError(`Cannot refund ${upTo} of ${line.qty} units`);
  }
  const amountFor = (total: Sen, n: number): Sen => Math.floor((total * n) / line.qty);
  return {
    netSen: amountFor(line.netSen, upTo) - amountFor(line.netSen, alreadyRefundedQty),
    sstSen: amountFor(line.sstSen, upTo) - amountFor(line.sstSen, alreadyRefundedQty),
    costSen: line.unitCostSen * refundQty,
  };
}

/**
 * Total refund across parts; only cash is rounded to 5 sen. `isCash` says whether the refund method is a cash-kind payment
 * type; it defaults to the old rule (the method id is 'cash').
 */
export function refundTotal(
  parts: { netSen: Sen; sstSen: Sen }[],
  method: PaymentMethod,
  isCash: boolean = method === 'cash',
): { totalBeforeRoundingSen: Sen; roundingAdjustmentSen: Sen; totalSen: Sen } {
  const part = (n: Sen, what: string): Sen => {
    assertSen(n);
    if (n < 0) throw new RangeError(`${what} must not be negative, got ${n}`);
    return n;
  };
  let total = 0;
  for (const p of parts) total += part(p.netSen, 'netSen') + part(p.sstSen, 'sstSen');
  if (!isCash) {
    return { totalBeforeRoundingSen: total, roundingAdjustmentSen: 0, totalSen: total };
  }
  const { roundedSen, adjustmentSen } = roundCash(total);
  return { totalBeforeRoundingSen: total, roundingAdjustmentSen: adjustmentSen, totalSen: roundedSen };
}

/**
 * The money one refund gives back. The server follows the same rule.
 *   exactCum = exact (unrounded) value of everything refunded so far, this refund included
 *   soFar    = money already given back
 *   paid     = what the customer really paid for the sale
 *   due      = exactCum - soFar, or paid - soFar when everything left is being refunded
 * Cash gives roundTo5sen(due), never more than roundTo5sen(paid - soFar): always an amount coins can make. Any other method
 * gives due, never more than paid - soFar. Neither goes below 0. soFar is what was really given, so rounding never piles up.
 */
export function refundMoney(args: {
  /** The exact value of this refund. */
  exactSen: Sen;
  prior: ReadonlyArray<{ totalBeforeRoundingSen: Sen; totalSen: Sen }>;
  paidSen: Sen;
  cash: boolean;
  /** Nothing is left to refund after this one. */
  everythingLeft: boolean;
}): { totalBeforeRoundingSen: Sen; roundingAdjustmentSen: Sen; totalSen: Sen } {
  const nonNegative = (n: Sen, what: string): Sen => {
    assertSen(n);
    if (n < 0) throw new RangeError(`${what} must not be negative, got ${n}`);
    return n;
  };
  const exact = nonNegative(args.exactSen, 'exactSen');
  let exactCum = exact;
  let soFar = 0;
  for (const r of args.prior) {
    exactCum += nonNegative(r.totalBeforeRoundingSen, 'prior refund value');
    soFar += nonNegative(r.totalSen, 'prior refund total');
  }
  const left = Math.max(0, nonNegative(args.paidSen, 'paidSen') - soFar);
  const due = Math.max(0, args.everythingLeft ? left : exactCum - soFar);
  const give = (sen: Sen): Sen => (args.cash ? roundCash(sen).roundedSen : sen);
  const totalSen = Math.min(give(due), give(left));
  return { totalBeforeRoundingSen: exact, roundingAdjustmentSen: totalSen - exact, totalSen };
}
