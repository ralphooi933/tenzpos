import { ORDER_TYPES, ORDER_TYPE_LABELS, totalDiscountSen, usesOrderTypes } from '../../../../domain';
import { errorBoxClass } from '../../../../ui';
import { describeManual } from '../../components/ManualDiscountDialog';
import { Money } from '../../components/Money';
import { pricingErrorMessage, type UseCart } from '../../useCart';

/** Under the lines: what is wrong with the cart, the order type (not for a later collection) and the totals. */
export function CartSummary({ cartApi, later }: { cartApi: UseCart; later: boolean }) {
  const { cart, ctx, priced } = cartApi;
  const cartErrors = (priced?.errors ?? []).filter((e) => e.lineId === undefined);
  return (
    <>
      {(cartErrors.length > 0 || cart.cartManualDiscount) && (
        <div className="border-t border-line-soft px-5 py-3">
          {cartErrors.map((e) => (
            <p key={e.code} role="alert" className={`mt-1 text-base font-medium ${errorBoxClass}`}>
              {pricingErrorMessage(e)}
            </p>
          ))}
          {cart.cartManualDiscount && (
            <p className="truncate text-sm text-live">{describeManual(cart.cartManualDiscount)}</p>
          )}
        </div>
      )}

      {!later && usesOrderTypes(ctx?.orderTypes) && (
        <div role="group" aria-label="Order type" className="flex gap-2 border-t border-line-soft px-5 pt-3">
          {ORDER_TYPES.filter((t) => ctx!.orderTypes!.includes(t)).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={cartApi.orderType === t}
              onClick={() => cartApi.setOrderType(t)}
              className={`min-h-12 flex-1 rounded-xl border text-base font-bold ${
                cartApi.orderType === t ? 'border-live bg-live/15 text-live' : 'border-line bg-surface text-ink-2 hover:bg-raised'
              }`}
            >
              {ORDER_TYPE_LABELS[t]}
            </button>
          ))}
        </div>
      )}

      <dl className="border-t border-line-soft px-5 py-3 text-sm text-ink-2">
        <div className="flex justify-between">
          <dt>Subtotal</dt>
          <dd>
            <Money sen={priced?.subtotalSen ?? 0} />
          </dd>
        </div>
        {priced && totalDiscountSen(priced) > 0 && (
          <div className="flex justify-between text-live">
            <dt>Discounts</dt>
            <dd>
              <Money sen={-totalDiscountSen(priced)} />
            </dd>
          </div>
        )}
        {priced?.serviceChargeSen !== undefined && (
          <div className="flex justify-between">
            <dt>Service charge</dt>
            <dd>
              <Money sen={priced.serviceChargeSen} />
            </dd>
          </div>
        )}
        {ctx?.sst.enabled && (
          <div className="flex justify-between">
            <dt>SST</dt>
            <dd>
              <Money sen={priced?.sstSen ?? 0} />
            </dd>
          </div>
        )}
        <div className="flex items-baseline justify-between pt-2 text-ink">
          <dt className="text-sm font-semibold text-ink-2">Total</dt>
          <dd data-testid="cart-total" className="text-[34px] font-extrabold leading-none tracking-tight">
            <Money sen={priced?.totalSen ?? 0} />
          </dd>
        </div>
      </dl>
    </>
  );
}
