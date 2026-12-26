import { assertSen, percentOf, type Sen } from './money';
import { serviceChargeFor } from './serviceCharge';

/**
 * The total of a QR order, as the server works it out (qr_place_order) and as the tablet prices the same lines with no
 * promotion: SST per line, the service charge once on the whole order, SST on the charge when the shop says so. The
 * customer page shows this; the server's figure is the one that counts.
 */
export interface QrCharges {
  /** 0 when SST is off. */
  sstBp: number;
  /** 0 when table orders carry no service charge. */
  serviceChargeBp: number;
  sstOnServiceCharge: boolean;
}

export interface QrTotals {
  subtotalSen: Sen;
  serviceChargeSen: Sen;
  sstSen: Sen;
  totalSen: Sen;
}

export function qrTotals(lines: ReadonlyArray<{ unitPriceSen: Sen; qty: number; taxed: boolean }>, charges: QrCharges): QrTotals {
  let subtotalSen = 0;
  let sstSen = 0;
  for (const l of lines) {
    const net = assertSen(l.unitPriceSen * l.qty);
    subtotalSen += net;
    if (l.taxed) sstSen += percentOf(net, charges.sstBp);
  }
  const charge = serviceChargeFor(
    subtotalSen,
    'dine_in',
    { rateBp: charges.serviceChargeBp, orderTypes: ['dine_in'], sstOnCharge: charges.sstOnServiceCharge },
    charges.sstBp,
  );
  sstSen += charge.sstSen;
  return { subtotalSen, serviceChargeSen: charge.chargeSen, sstSen, totalSen: subtotalSen + charge.chargeSen + sstSen };
}
