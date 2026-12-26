import type { Sen } from './money';
import type { PricedCart, PricedLine } from './types';

/** Everything taken off one line: its promotion, its manual discount and its share of cart-level discounts. */
export function lineDiscountSen(
  line: Pick<PricedLine, 'promotionDiscountSen' | 'manualDiscountSen' | 'cartDiscountSen'>,
): Sen {
  return line.promotionDiscountSen + line.manualDiscountSen + line.cartDiscountSen;
}

/** Everything taken off the sale: promotions, voucher, manual discounts and a points redemption. */
export function totalDiscountSen(
  cart: Pick<PricedCart, 'promotionDiscountSen' | 'voucherDiscountSen' | 'manualDiscountSen'> & { pointsDiscountSen?: Sen },
): Sen {
  return cart.promotionDiscountSen + cart.voucherDiscountSen + cart.manualDiscountSen + (cart.pointsDiscountSen ?? 0);
}
