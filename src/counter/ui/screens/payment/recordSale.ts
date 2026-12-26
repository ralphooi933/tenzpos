import { priceCart, withoutServiceCharge, type CartInput, type PaymentKind, type PaymentMethod, type PricingContext, type Sen } from '../../../../domain';
import type { BuyerDetails } from '../../../../domain/einvoice';
import type { Preorder } from '../../../db/schema';
import { loadPricingContext } from '../../../services/catalog';
import type { Deps } from '../../../services/deps';
import { collectAndPay, createPreorder } from '../../../services/preorders';
import { completeSale, type SaleResult } from '../../../services/sales';
import type { CollectDetails } from '../../components/CollectDialog';

/** Takes the money: a collected order, a pre-order paid ahead, or a sale (possibly of a table order). */
export async function recordSale(
  deps: Deps,
  input: {
    requestId: string;
    staffId: string;
    /** With its payment method set. */
    cart: CartInput;
    tenderedSen: Sen | null;
    paymentRef: string | null;
    buyer: BuyerDetails | null;
    /** The total the cashier was shown, or the prices a QR amount already paid was made from. */
    price: { priceFrom: PricingContext } | { shownSen: Sen };
    approvedBy: string | undefined;
    collect: Preorder | undefined;
    preorder: CollectDetails | undefined;
    tableOrder: { id: string; picks: { lineId: string; qty: number }[] } | undefined;
    deposit: { reservationId: string; depositId: string } | undefined;
  },
): Promise<SaleResult> {
  const { requestId, staffId, cart, tenderedSen, paymentRef, buyer, price, approvedBy, collect, preorder, tableOrder, deposit } = input;
  const approval = approvedBy ? { approvedBy } : {};
  if (collect) {
    return collectAndPay(deps, { requestId, staffId, preorderId: collect.id, cart, tenderedSen, paymentRef, buyer, ...price, ...approval });
  }
  if (preorder) {
    // Paid now for pickup later: the sale and the order are made together.
    const order = await createPreorder(deps, {
      requestId,
      staffId,
      ...preorder,
      cart,
      payment: { tenderedSen, paymentRef },
      buyer,
      ...price,
      ...approval,
    });
    const sale = order.saleId === null ? undefined : await deps.db.sales.get(order.saleId);
    if (!sale) throw new Error('The paid order has no sale');
    const lines = await deps.db.saleLines.where('saleId').equals(sale.id).toArray();
    return { sale, lines: lines.sort((a, b) => a.lineIndex - b.lineIndex) };
  }
  return completeSale(deps, {
    requestId,
    staffId,
    cart,
    tenderedSen,
    paymentRef,
    buyer,
    ...price,
    ...(tableOrder ? { tableOrder } : {}),
    ...(deposit ? { deposit } : {}),
    ...approval,
  });
}

/**
 * After a failed cash sale: was the cash short of the total as the prices are now? The service re-prices with a fresh
 * context, so the shown total is not the one to check against.
 */
export async function cashIsShort(
  deps: Deps,
  cart: CartInput,
  paymentKind: PaymentKind | undefined,
  forPreorder: boolean,
  tendered: Sen,
  depositSen: Sen,
): Promise<boolean> {
  try {
    const loaded = await loadPricingContext(deps);
    const fresh = priceCart({ ...cart, paymentKind }, forPreorder ? withoutServiceCharge(loaded) : loaded);
    return tendered < fresh.totalSen - depositSen;
  } catch {
    return false;
  }
}
