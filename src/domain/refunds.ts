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
 * Cash refund that settles a cash sale: when a refund leaves nothing refundable, pay what is
 * left of the cash collected (sale total minus earlier refunds), so separately rounded refunds
 * add up to exactly what the customer paid. Never negative.
 */
export function closingCashRefund(
  saleTotalSen: Sen,
  priorRefundTotalsSen: Sen[],
  totalBeforeRoundingSen: Sen,
): { totalBeforeRoundingSen: Sen; roundingAdjustmentSen: Sen; totalSen: Sen } {
  const nonNegative = (n: Sen, what: string): Sen => {
    assertSen(n);
    if (n < 0) throw new RangeError(`${what} must not be negative, got ${n}`);
    return n;
  };
  let left = nonNegative(saleTotalSen, 'saleTotalSen');
  for (const p of priorRefundTotalsSen) left -= nonNegative(p, 'prior refund total');
  nonNegative(totalBeforeRoundingSen, 'totalBeforeRoundingSen');
  const totalSen = Math.max(0, left);
  return { totalBeforeRoundingSen, roundingAdjustmentSen: totalSen - totalBeforeRoundingSen, totalSen };
}
