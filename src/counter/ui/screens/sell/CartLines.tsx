import { formatRate, formatWeight, lineDiscountSen, type PricedCart, type PricedLine } from '../../../../domain';
import { Icon } from '../../../../ui';
import { describeManual } from '../../components/ManualDiscountDialog';
import { Money } from '../../components/Money';
import { pricingErrorMessage, type UseCart } from '../../useCart';

/** The cart's lines; tapping one opens its options. */
export function CartLines({ cartApi, onLine }: { cartApi: UseCart; onLine: (lineId: string) => void }) {
  const { cart, ctx, priced } = cartApi;
  const pricedById = new Map<string, PricedLine>((priced?.lines ?? []).map((l) => [l.lineId, l]));
  return (
    <ul className="flex-1 overflow-y-auto px-4 py-2">
      {ctx &&
        cart.lines.map((l) => (
          <CartLineRow key={l.lineId} line={l} variant={ctx.variants[l.variantId]} priced={pricedById.get(l.lineId)} errors={priced?.errors ?? []} onTap={() => onLine(l.lineId)} />
        ))}
      {cart.lines.length === 0 && (
        <li className="flex flex-col items-center justify-center gap-3 py-16 text-center text-lg text-ink-3">
          <Icon name="sell" className="h-16 w-16 text-line" />
          <span>Tap an item to start</span>
        </li>
      )}
    </ul>
  );
}

function CartLineRow({
  line: l,
  variant,
  priced: pl,
  errors,
  onTap,
}: {
  line: UseCart['cart']['lines'][number];
  variant: NonNullable<UseCart['ctx']>['variants'][string] | undefined;
  priced: PricedLine | undefined;
  /** All the cart's errors; this line shows its own. */
  errors: PricedCart['errors'];
  onTap: () => void;
}) {
  const lineErrors = errors.filter((e) => e.lineId === l.lineId);
  const name = variant?.name ?? 'Unknown item';
  // Full line discount, including its share of voucher and cart discounts.
  const lineDiscount = pl ? lineDiscountSen(pl) : 0;
  return (
    <li data-testid="cart-line" className="border-b border-line-soft">
      <button
        type="button"
        aria-label={`Edit ${name}`}
        onClick={onTap}
        className="flex min-h-12 w-full items-start gap-3 py-3 text-left hover:bg-surface active:bg-raised"
      >
        <span
          data-testid="cart-line-qty"
          className="mt-px flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full bg-raised px-1.5 text-[13px] font-bold tabular-nums text-ink ring-1 ring-line"
        >
          {l.weightG !== undefined ? '1' : l.qty}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold leading-7 text-ink" title={name}>
            {name}
          </span>
          {l.weightG !== undefined && variant && (
            <span data-testid="cart-line-weight" className="block text-xs text-ink-3">
              {formatWeight(l.weightG)} @ {formatRate(variant.priceSen, variant.soldBy!)}
            </span>
          )}
          {l.openPriceSen !== undefined && (
            <span data-testid="cart-line-open-price" className="block text-xs text-ink-3">
              Price entered
            </span>
          )}
          {lineDiscount > 0 && (
            <span className="block text-xs font-semibold text-live">
              <Money sen={-lineDiscount} />
            </span>
          )}
          {l.manualDiscount && <span className="sr-only">{describeManual(l.manualDiscount)}</span>}
          {l.addons && l.addons.length > 0 && (
            <span data-testid="cart-line-addons" className="block truncate text-xs text-ink-3">
              {l.addons.map((a) => `+ ${a.name}`).join(', ')}
            </span>
          )}
          {lineErrors.map((e) => (
            <span key={e.code} role="alert" className="block text-sm font-medium text-danger">
              {pricingErrorMessage(e)}
            </span>
          ))}
        </span>
        {pl && <Money sen={pl.grossSen} className="shrink-0 whitespace-nowrap text-right text-[15px] font-semibold leading-7 tabular-nums text-ink" />}
      </button>
    </li>
  );
}
