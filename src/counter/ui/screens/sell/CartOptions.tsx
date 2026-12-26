import { useLiveQuery } from 'dexie-react-hooks';
import { activePaymentTypes, formatRM, type PaymentMethod } from '../../../../domain';
import { Button } from '../../../../ui';
import { listPaymentTypes } from '../../../services/paymentTypes';
import type { CollectDetails } from '../../components/CollectDialog';
import { useDeps } from '../../DepsContext';
import { shortWhen } from '../../pickupFormat';
import type { UseCart } from '../../useCart';
// EVENT:
import { eventFeaturesEnabled } from '../../../../shared/eventFlag';
import { has } from '../../../../shared/mode';

/** Now or later, the voucher and the member. */
export function CartOptions({
  cartApi,
  collect,
  laterShown,
  onNow,
  onLater,
  onVoucher,
  onMember,
}: {
  cartApi: UseCart;
  collect: CollectDetails | null;
  /** The highlight sits on Later while a choice is saved or the dialog is open. */
  laterShown: boolean;
  onNow: () => void;
  onLater: () => void;
  onVoucher: () => void;
  onMember: () => void;
}) {
  const deps = useDeps();
  const { cart } = cartApi;
  // Store credit customers hold stays spendable in Event, which otherwise has no members.
  const creditOwed = useLiveQuery(async () => (await deps.db.members.filter((x) => x.creditBalanceSen > 0).first()) !== undefined, [deps]) ?? false;
  return (
    <div className="mb-3 flex gap-2">
      <div role="group" aria-label="Collection" className="relative grid min-w-0 flex-1 grid-cols-[1fr_2fr] gap-1 rounded-full border border-line bg-surface p-1">
        <span aria-hidden="true" className="pointer-events-none absolute inset-1">
          <span
            data-testid="collect-indicator"
            data-later={laterShown}
            className={`absolute inset-y-0 left-0 rounded-full shadow-sm transition-[transform,width,background-color] duration-[250ms] ease-out motion-reduce:transition-none ${
              laterShown ? 'w-[calc((100%-0.25rem)*2/3)] translate-x-[calc(50%+0.25rem)] bg-preorder/20 ring-1 ring-preorder' : 'w-[calc((100%-0.25rem)/3)] translate-x-0 bg-raised'
            }`}
          />
        </span>
        <button
          type="button"
          aria-label={collect ? 'Collect now' : 'Collect: Now'}
          aria-pressed={!collect}
          onClick={onNow}
          className={`relative min-h-12 rounded-full px-3 text-lg font-bold ${collect ? 'text-ink-2' : 'text-ink'}`}
        >
          Now
        </button>
        <button
          type="button"
          aria-label={collect ? `Collect: ${shortWhen(collect.pickupAt)} · ${collect.customerName}` : 'Collect later'}
          aria-pressed={!!collect}
          onClick={onLater}
          className={`relative min-h-12 truncate rounded-full px-3 text-lg font-bold ${laterShown ? 'text-preorder-ink' : 'text-ink-2'}`}
        >
          {collect ? `Later · ${shortWhen(collect.pickupAt)} · ${collect.customerName}` : 'Later'}
        </button>
      </div>
      {/* One already on the cart keeps its button, so it can be taken off. */}
      {(has('vouchers') || cart.voucherCode !== null) && (
        <button
          type="button"
          aria-label={cart.voucherCode === null ? 'Voucher' : `Voucher ${cart.voucherCode.toUpperCase()} applied`}
          title="Voucher"
          onClick={onVoucher}
          className={`flex min-h-14 min-w-14 shrink-0 items-center justify-center rounded-2xl border text-xl font-bold ${
            cart.voucherCode === null ? 'border-line bg-surface text-ink-2 hover:bg-raised' : 'border-live bg-live/15 text-live'
          }`}
        >
          %
        </button>
      )}
      {(has('members') || !!cartApi.member || creditOwed) && (
        <button
          type="button"
          aria-label={cartApi.member ? `Member ${cartApi.member.member.name}` : 'Add member'}
          title="Member"
          onClick={onMember}
          className={`flex min-h-14 min-w-14 shrink-0 items-center justify-center rounded-2xl border px-3 text-base font-bold ${
            cartApi.member ? 'border-live bg-live/15 text-live' : 'border-line bg-surface text-ink-2 hover:bg-raised'
          }`}
        >
          {cartApi.member ? cartApi.member.member.name.split(' ')[0] : 'Member'}
        </button>
      )}
    </div>
  );
}

/** Kitchen remarks typed for this round, listed above the buttons. */
export function KitchenRemarks({ cartApi, notes }: { cartApi: UseCart; notes: Record<string, string> }) {
  const { cart, ctx } = cartApi;
  if (!cart.lines.some((l) => notes[l.lineId]?.trim())) return null;
  return (
    <ul aria-label="Kitchen remarks" className="text-base text-ink-2">
      {cart.lines.map((l) =>
        notes[l.lineId]?.trim() ? (
          <li key={l.lineId}>
            {ctx?.variants[l.variantId]?.name ?? 'Item'}: {notes[l.lineId]}
          </li>
        ) : null,
      )}
    </ul>
  );
}

/** EVENT: a "QR pay" button for each payment type that carries the seller's own QR picture. */
export function QrPayButtons({ shown, payable, onPay }: { shown: boolean; payable: boolean; onPay: (type: PaymentMethod) => void }) {
  const deps = useDeps();
  const storedTypes = useLiveQuery(() => listPaymentTypes(deps), [deps]);
  const qrTypes = eventFeaturesEnabled() ? activePaymentTypes(storedTypes ?? []).filter((t) => t.qrImageUrl && t.kind !== 'store_credit') : [];
  if (!shown || qrTypes.length === 0) return null;
  return (
    <div className="mb-2.5 flex gap-2.5">
      {qrTypes.map((t) => (
        <Button key={t.id} size="xl" disabled={!payable} onClick={() => onPay(t.id)} className="min-w-0 flex-1 truncate font-extrabold">
          {qrTypes.length === 1 ? 'QR pay' : `QR: ${t.name}`}
        </Button>
      ))}
    </div>
  );
}
