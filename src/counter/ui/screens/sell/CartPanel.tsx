import { useRef } from 'react';
import { formatRM, type PaymentMethod } from '../../../../domain';
import { Button } from '../../../../ui';
import type { CollectDetails } from '../../components/CollectDialog';
import { useEnterKey } from '../../useKeys';
import type { UseCart } from '../../useCart';
import { CartLines } from './CartLines';
import { CartOptions, KitchenRemarks, QrPayButtons } from './CartOptions';
import { CartSummary } from './CartSummary';

/** The cart column: the lines, the totals and the button that takes the money (or, for a table round, adds to it). */
export function CartPanel({
  cartApi,
  collect,
  collecting,
  round,
  payable,
  onClear,
  onNow,
  onLater,
  onLine,
  onDiscountSale,
  onVoucher,
  onMember,
  onPay,
}: {
  cartApi: UseCart;
  collect: CollectDetails | null;
  /** The Collect dialog is open. */
  collecting: boolean;
  /** Set while keying a round for a table. */
  round: { tableName: string; notes: Record<string, string>; sending: boolean; send: () => void } | null;
  /** The cart can be paid for as it is. */
  payable: boolean;
  onClear: () => void;
  onNow: () => void;
  onLater: () => void;
  onLine: (lineId: string) => void;
  onDiscountSale: () => void;
  onVoucher: () => void;
  onMember: () => void;
  onPay: (type?: PaymentMethod) => void;
}) {
  const { cart, priced } = cartApi;
  const ref = useRef<HTMLElement>(null);
  // Enter on a keyboard opens payment, like the Pay button.
  useEnterKey(ref, !round && payable ? () => onPay() : null);
  const laterShown = collect !== null || collecting;

  return (
    <aside ref={ref} data-testid="cart" aria-label="Cart" className="flex w-[392px] shrink-0 flex-col border-l border-line-soft bg-sunk text-ink">
      <div className="flex items-center justify-between px-5 pt-5">
        <h2 className="text-[17px] font-bold text-ink">Cart</h2>
        {cart.lines.length > 0 && (
          <button type="button" onClick={onClear} className="min-h-12 rounded-xl px-4 text-[13px] font-semibold text-ink-3 hover:bg-surface">
            Clear
          </button>
        )}
      </div>

      <CartLines cartApi={cartApi} onLine={onLine} />
      <CartSummary cartApi={cartApi} later={!!collect} />

      <div className="sticky bottom-0 bg-sunk p-5 pt-0">
        <CartOptions cartApi={cartApi} collect={collect} laterShown={laterShown} onNow={onNow} onLater={onLater} onVoucher={onVoucher} onMember={onMember} />
        {round && <KitchenRemarks cartApi={cartApi} notes={round.notes} />}
        <QrPayButtons shown={!round && !collect} payable={payable} onPay={onPay} />
        <div className="grid grid-cols-[auto_1fr] gap-2.5">
          <Button size="xl-compact" disabled={cart.lines.length === 0} onClick={onDiscountSale} className="whitespace-nowrap font-semibold">
            Discount sale
          </Button>
          {round ? (
            <Button variant="primary" size="xl" disabled={cart.lines.length === 0 || round.sending} onClick={round.send} className="w-full whitespace-nowrap font-extrabold">
              Add to table {round.tableName}
            </Button>
          ) : (
            <Button variant="primary" size="xl" disabled={!payable} onClick={() => onPay()} className="w-full whitespace-nowrap font-extrabold tabular-nums">
              Pay {formatRM(priced?.totalSen ?? 0)}
            </Button>
          )}
        </div>
      </div>
    </aside>
  );
}
