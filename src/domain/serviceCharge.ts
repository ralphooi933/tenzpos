import { allocate } from './allocate';
import { assertSen, percentOf, type BasisPoints, type Sen } from './money';
import type { OrderType, ServiceChargeConfig } from './types';

export const ORDER_TYPES: readonly OrderType[] = ['takeaway', 'dine_in', 'delivery'];

export const ORDER_TYPE_LABELS: Record<OrderType, string> = { takeaway: 'Takeaway', dine_in: 'Dine in', delivery: 'Delivery' };

/** The order type a sale is made as: the one asked for if it is switched on, else takeaway, else the first switched on. */
export function effectiveOrderType(requested: OrderType | undefined, enabled: readonly OrderType[] = ['takeaway']): OrderType {
  const want = requested ?? 'takeaway';
  if (enabled.includes(want)) return want;
  return enabled.includes('takeaway') ? 'takeaway' : (enabled[0] ?? 'takeaway');
}

/** A shop with only takeaway on has no order type to choose and gives no queue numbers. */
export const usesOrderTypes = (enabled: readonly OrderType[] = ['takeaway']): boolean => enabled.some((t) => t !== 'takeaway');

/** Pre-orders are takeaway and carry no service charge: they are priced without it. */
export const withoutServiceCharge = <T extends { serviceCharge?: ServiceChargeConfig }>(ctx: T): T => ({ ...ctx, serviceCharge: undefined });

/**
 * The service charge of one bill: a share of the net after discounts, rounded once, half up, for the chosen order types only.
 * `sstBp` is the shop's SST rate (0 when SST is off); it applies to the charge only when the shop says so.
 */
export function serviceChargeFor(
  netSen: Sen,
  orderType: OrderType,
  config: ServiceChargeConfig | undefined,
  sstBp: BasisPoints,
): { chargeSen: Sen; sstSen: Sen } {
  if (!config || !config.orderTypes.includes(orderType)) return { chargeSen: 0, sstSen: 0 };
  const chargeSen = percentOf(netSen, config.rateBp);
  return { chargeSen, sstSen: config.sstOnCharge ? percentOf(chargeSen, sstBp) : 0 };
}

/**
 * The service charge (and its SST) that goes back with a refund. The sale's charge is shared over its lines by net value
 * (allocate), and each line's share over its units with a cumulative floor, as refundLineAmount does for the line itself.
 * So partial refunds in any order add up to exactly the charge. `saleLines` must be in the sale's line order.
 */
export function refundServiceCharge(
  saleLines: readonly { id: string; qty: number; netSen: Sen }[],
  chargeSen: Sen,
  chargeSstSen: Sen,
  refundedBefore: Readonly<Record<string, number>>,
  refundNow: readonly { id: string; qty: number }[],
): { chargeSen: Sen; sstSen: Sen } {
  const back = (total: Sen): Sen => {
    if (assertSen(total) === 0) return 0;
    const shares = allocate(total, saleLines.map((l) => l.netSen));
    let sum = 0;
    for (const n of refundNow) {
      const i = saleLines.findIndex((l) => l.id === n.id);
      const line = saleLines[i];
      if (!line) throw new RangeError(`Unknown sale line ${n.id}`);
      const already = refundedBefore[n.id] ?? 0;
      if (already + n.qty > line.qty) throw new RangeError(`Cannot refund ${already + n.qty} of ${line.qty} units`);
      const share = shares[i] as Sen;
      sum += Math.floor((share * (already + n.qty)) / line.qty) - Math.floor((share * already) / line.qty);
    }
    return sum;
  };
  return { chargeSen: back(chargeSen), sstSen: back(chargeSstSen) };
}

/** The receipt's order fields. A takeaway sale without a queue number (a shop not using order types) prints neither. */
export function orderLabels(orderType: OrderType | undefined, queueNo: string | null | undefined): { orderType?: string; queueNo?: string } {
  const type = orderType ?? 'takeaway';
  return {
    ...(type !== 'takeaway' || queueNo ? { orderType: ORDER_TYPE_LABELS[type] } : {}),
    ...(queueNo ? { queueNo } : {}),
  };
}

/** A queue number as shown to the customer: the tablet's prefix and the day's count, e.g. "A-012". */
export function formatQueueNo(deviceId: string, seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) throw new RangeError(`seq must be an integer >= 1, got ${seq}`);
  return `${deviceId}-${String(seq).padStart(3, '0')}`;
}
