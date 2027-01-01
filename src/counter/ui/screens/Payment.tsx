import { useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  activePaymentTypes,
  cashChange,
  LEGACY_PAYMENT_TYPES,
  STORE_CREDIT_TYPE,
  legacyNameOf,
  formatRM,
  priceCart,
  type CartInput,
  type LineQty,
  type ManualDiscount,
  type PaymentMethod,
  type PaymentType,
  type PricingContext,
  type Sen,
  withoutServiceCharge,
  splitDeposit,
} from '../../../domain';
import type { Preorder, Settings, Staff } from '../../db/schema';
import { loadPricingContext } from '../../services/catalog';
import { NoOpenShiftError, PriceChangedError, PricingValidationError, ValidationError } from '../../services/errors';
import { memberView } from '../../services/members';
import { createPreorder } from '../../services/preorders';
import { listPaymentTypes } from '../../services/paymentTypes';
import { checkDiscount, discountApprovalOf, type DiscountApproval } from '../../services/permissions';
import { discountPercent } from '../../../domain/permissions';
import type { SaleResult } from '../../services/sales';
import type { BuyerDetails } from '../../../domain/einvoice';
import { Button, inputClass, errorBoxClass } from '../../../ui';
import { ApproverPinDialog, useApproval } from '../components/Approval';
import { BuyerDialog } from '../components/BuyerDialog';
import { Dialog } from '../components/Dialog';
import { useDeps } from '../DepsContext';
import { pricingErrorMessage } from '../useCart';
import { useEnterKey } from '../useKeys';
import { CounterHelp } from '../../../help/CounterHelp';
import type { CollectDetails } from '../components/CollectDialog';
// EVENT:
import { eventFeaturesEnabled } from '../../../shared/eventFlag';
import { has } from '../../../shared/mode';
import { EventQrPay } from '../event/EventQrPay';
import { CashPanel } from './payment/CashPanel';
import { CollectExtras } from './payment/CollectExtras';
import { DepositPicker } from './payment/DepositPicker';
import { PreorderTiming } from './payment/PreorderTiming';
import { cashIsShort, recordSale } from './payment/recordSale';
import { useHeldDeposit } from './payment/useHeldDeposit';

/** Plain-English text for a completeSale failure. */
function saleErrorMessage(e: unknown, cashShort: boolean): string {
  if (e instanceof NoOpenShiftError) return 'No shift is open — open a shift first';
  if (e instanceof PricingValidationError) return [...new Set(e.errors.map(pricingErrorMessage))].join('. ');
  if (e instanceof ValidationError) return e.message;
  if (e instanceof RangeError && cashShort) return 'Cash received is less than the total';
  return 'Something went wrong — please try again';
}

export function Payment({
  requestId: givenRequestId,
  cart: cartProp,
  ctx: liveCtx,
  settings,
  staff,
  approval: cartApproval,
  preorder,
  collect,
  tableOrder,
  startWith,
  onPaid,
  onOrdered,
  onClose,
}: {
  /** Idempotency key kept by the caller (e.g. in the cart draft); without one, one is made per dialog open. */
  requestId?: string;
  cart: CartInput;
  ctx: PricingContext;
  settings: Settings;
  staff: Staff;
  /** A manager's approval of the manual discount already in this cart. It is checked again when the sale is paid. */
  approval?: DiscountApproval | null;
  /** The cart is a pre-order for later: shows the details and offers "Pay at collection". */
  preorder?: CollectDetails;
  /** Collect & pay: the cart is this unpaid order's frozen lines; paying also collects it. */
  collect?: Preorder;
  /** Paying a table order: the cart is these of its lines. */
  tableOrder?: { id: string; picks: LineQty[] };
  /** Open with this payment type already chosen (the Event counter's "QR pay" button). */
  startWith?: PaymentMethod;
  onPaid: (result: SaleResult) => void;
  /** Pay at collection: the order was saved with no sale. */
  onOrdered?: (order: Preorder) => void;
  onClose: () => void;
}) {
  const deps = useDeps();
  // The prices as when the dialog opened: what the customer is shown is what is recorded, until the cashier takes new ones.
  const [ctxProp, setCtx] = useState(liveCtx);
  const [changed, setChanged] = useState<{ from: Sen; to: Sen } | null>(null);
  // One id per dialog open, so a retry or double tap can never record two sales.
  const [requestId] = useState(() => givenRequestId ?? deps.newId());
  // The shop's active payment types. Until the tablet's own list is read, the four every shop began with, narrowed by the
  // settings' old list, so the buttons are there at once.
  const stored = useLiveQuery(() => listPaymentTypes(deps), [deps]);
  const all: PaymentType[] = stored ?? LEGACY_PAYMENT_TYPES.filter((t) => settings.paymentMethods.includes(t.id));
  // Store credit is never in the shop's list: it is offered below when a member can cover the whole sale.
  const types: PaymentType[] = activePaymentTypes(all.filter((t) => t.kind !== 'store_credit'));
  const creditType: PaymentType = all.find((t) => t.id === 'credit') ?? STORE_CREDIT_TYPE;
  const memberId = cartProp.memberId ?? null;
  const memberInfo = useLiveQuery(() => (memberId ? memberView(deps, memberId) : Promise.resolve(null)), [deps, memberId]);
  const [chosen, setMethod] = useState<PaymentMethod | null>(startWith ?? null);
  const picked: PaymentMethod | null = chosen ?? (types.length === 1 ? types[0]!.id : null);
  const deposit = useHeldDeposit({ applies: !preorder && !collect, cart: cartProp, ctx: ctxProp, types: all, tableOrder });
  const { held, coveredBy } = deposit;
  const method: PaymentMethod | null = coveredBy ?? picked;
  const type = method === 'credit' ? creditType : coveredBy
    ? (all.find((t) => t.id === method) ?? LEGACY_PAYMENT_TYPES.find((t) => t.id === method) ?? null)
    : (types.find((t) => t.id === method) ?? null);
  const label = type?.name ?? (method === null ? '' : legacyNameOf(method));
  const [tendered, setTendered] = useState<Sen>(0);
  const [paymentRef, setPaymentRef] = useState('');
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [later, setLater] = useState(false);
  // Collect & pay: a voucher or a manual discount may be added now (not at key-in).
  const [voucher, setVoucher] = useState<string | null>(null);
  const [cartDiscount, setCartDiscount] = useState<ManualDiscount | null>(null);
  const [approval, setApproval] = useState<DiscountApproval | null>(cartApproval ?? null);
  // Set while a manager is being asked at payment.
  const [asking, setAsking] = useState<{ pct: number; paidAlready: boolean } | null>(null);
  const grants = useApproval(staff);
  const [buyer, setBuyer] = useState<BuyerDetails | null>(null);
  const [buyerOpen, setBuyerOpen] = useState(false);
  const cart: CartInput = collect ? { ...cartProp, voucherCode: voucher, cartManualDiscount: cartDiscount } : cartProp;
  const hasDiscount =
    (cart.voucherCode ?? '').trim() !== '' ||
    cart.cartManualDiscount !== null ||
    cart.lines.some((l) => l.manualDiscount !== null);

  // A pre-order (paid ahead, paid at collection or collected) carries no service charge.
  const forPreorder = !!preorder || !!collect;
  const ctx = forPreorder ? withoutServiceCharge(ctxProp) : ctxProp;
  const priced = priceCart({ ...cart, paymentMethod: method, paymentKind: type?.kind }, ctx);
  const total = priced.totalSen;
  const discountPct = discountPercent(priced.manualDiscountSen, priced.subtotalSen);
  const split = held ? splitDeposit(total, held.deposit.sen) : null;
  const due = split ? split.dueSen : total;
  // Store credit pays a whole sale, and only a member with enough credit can use it.
  const creditOk = !collect && !held && !!memberInfo && total > 0 && memberInfo.creditAvailableSen >= total;
  const shownTypes: PaymentType[] = creditOk ? [...types, creditType] : types;
  const isCash = type?.kind === 'cash';
  const takesCash = isCash && due > 0;
  const change = takesCash && tendered >= due ? cashChange(due, tendered) : null;
  const cartErrors = collect ? priced.errors : [];
  const refMissing = (type?.needsReference ?? false) && paymentRef.trim() === '';
  const canComplete = method !== null && !pending && !changed && !asking && cartErrors.length === 0 && (!takesCash || tendered >= due) && (!refMissing || due === 0);

  // Enter on a keyboard does what the green button does.
  const keysRef = useRef<HTMLSpanElement>(null);
  useEnterKey(keysRef, later ? (pending ? null : () => void saveUnpaid()) : canComplete ? () => void complete() : null);

  function start() {
    pendingRef.current = true;
    setPending(true);
    setError(null);
  }

  function release() {
    pendingRef.current = false;
    setPending(false);
  }

  /** Pay at collection: the order is saved with its prices frozen and no money is taken. */
  async function saveUnpaid() {
    if (!preorder || pendingRef.current || changed) return;
    start();
    try {
      const order = await createPreorder(deps, {
        requestId,
        staffId: staff.id,
        ...preorder,
        cart: { ...cart, paymentMethod: null },
        payment: 'later',
        // An order is frozen at its non-cash price.
        shownSen: priceCart({ ...cart, paymentMethod: 'card' }, ctx).totalSen,
      });
      onOrdered?.(order);
    } catch (e) {
      if (e instanceof PriceChangedError) setChanged({ from: e.shownSen, to: e.newSen });
      else setError(saleErrorMessage(e, false));
      release();
    }
  }

  /** The cashier takes the new prices: everything on the screen is worked out again, and nothing is charged yet. */
  async function takeNewPrices() {
    setCtx(await loadPricingContext(deps));
    setChanged(null);
  }

  /** `paidAlready`: the customer has paid the amount shown (by QR), so it is recorded with the prices it was made from. */
  async function complete(paidAlready = false, approvedNow?: string) {
    if (method === null || pendingRef.current || (changed && !paidAlready)) return;
    start();
    try {
      // The one place money is taken: the discount is measured as the bill is now.
      let approvedBy = approvedNow;
      if (!approvedBy) {
        const check = await checkDiscount(deps, staff.id, discountPct, approval);
        if (!check.ok) {
          setAsking({ pct: discountPct, paidAlready });
          release();
          return;
        }
        approvedBy = check.approvedBy;
      }
      const result = await recordSale(deps, {
        requestId,
        staffId: staff.id,
        cart: { ...cart, paymentMethod: method },
        tenderedSen: isCash ? (due > 0 ? tendered : 0) : null,
        paymentRef: paymentRef.trim() === '' ? null : paymentRef.trim(),
        buyer,
        price: paidAlready ? { priceFrom: ctxProp } : { shownSen: total },
        approvedBy,
        collect,
        preorder,
        tableOrder,
        deposit: held ? { reservationId: held.reservation.id, depositId: held.deposit.id } : undefined,
      });
      onPaid(result);
    } catch (e) {
      if (e instanceof PriceChangedError) {
        setChanged({ from: e.shownSen, to: e.newSen });
        release();
        return;
      }
      const cashShort = isCash && (await cashIsShort(deps, { ...cart, paymentMethod: method }, type?.kind, forPreorder, tendered, held?.deposit.sen ?? 0));
      setError(saleErrorMessage(e, cashShort));
      release();
    }
  }

  /** Collect & pay: a discount added now needs the same approval as one given on the Sell screen. */
  function giveDiscount(d: ManualDiscount | null) {
    if (d === null) {
      setCartDiscount(null);
      return;
    }
    const next = priceCart({ ...cart, cartManualDiscount: d }, ctx);
    const pct = discountPercent(next.manualDiscountSen, next.subtotalSen);
    grants.require(
      'manual_discount',
      (by) => {
        setCartDiscount(d);
        setApproval(by ? discountApprovalOf(deps, by.id, pct) : null);
      },
      { discountPct: pct, title: 'Ask a manager to allow this discount' },
    );
  }

  const priceNotice = (qr: boolean) =>
    changed && (
      <div role="alert" className="space-y-3 rounded-2xl border border-warn p-4">
        <p className="text-xl font-bold text-ink">
          The price changed from {formatRM(changed.from)} to {formatRM(changed.to)}. Nothing was saved.
        </p>
        <div className="flex flex-wrap gap-3">
          <Button variant="primary" size="lg" disabled={pending} onClick={() => void takeNewPrices()}>
            Use the new price
          </Button>
          <Button size="lg" disabled={pending} onClick={onClose}>
            Go back
          </Button>
          {qr && (
            <Button size="lg" disabled={pending} onClick={() => void complete(true)}>
              Customer already paid {formatRM(due)}: record that
            </Button>
          )}
        </div>
      </div>
    );

  // EVENT: a type with the seller's own QR shows it big, with "Paid" completing the sale.
  const eventQr = eventFeaturesEnabled() && !later && type?.qrImageUrl && due > 0 && cartErrors.length === 0 ? type : null;

  return (
    <Dialog title={collect ? 'Collect & pay' : 'Payment'} size="lg" onClose={pending || buyerOpen ? undefined : onClose}>
      <div className="-mt-3 mb-2 flex justify-end">
        <CounterHelp screen="counter:payment" staff={staff} />
      </div>
      {eventQr && (
        <EventQrPay
          type={eventQr}
          amount={due}
          reference={paymentRef}
          onReference={setPaymentRef}
          busy={pending}
          error={error}
          notice={priceNotice(true)}
          onPaid={() => void complete()}
          onBack={() => (types.length === 1 ? onClose() : setMethod(null))}
        />
      )}
      <span ref={keysRef} />
      {collect && (
        <p className="mb-4 text-lg text-ink-2">
          Order for <b>{collect.customerName}</b>
          {collect.phone && ` · ${collect.phone}`}. Prices are as when the order was taken.
        </p>
      )}
      {collect && (
        <CollectExtras voucher={voucher} onVoucher={setVoucher} discount={cartDiscount} onDiscount={giveDiscount} errors={cartErrors} pending={pending} />
      )}
      {grants.dialog}
      {asking && (
        <ApproverPinDialog
          permission="manual_discount"
          discountPct={asking.pct}
          title="Ask a manager to allow this discount"
          onCancel={() => setAsking(null)}
          onApproved={(approver) => {
            setApproval(discountApprovalOf(deps, approver.id, asking.pct));
            setAsking(null);
            void complete(asking.paidAlready, approver.id);
          }}
        />
      )}
      {buyerOpen && (
        <BuyerDialog
          initial={buyer}
          onCancel={() => setBuyerOpen(false)}
          onSave={(b) => {
            setBuyer(b);
            setBuyerOpen(false);
          }}
          onRemove={() => {
            setBuyer(null);
            setBuyerOpen(false);
          }}
        />
      )}
      {preorder && (
        <PreorderTiming
          preorder={preorder}
          later={later}
          onLater={(value) => {
            setLater(value);
            setError(null);
          }}
          hasDiscount={hasDiscount}
          pending={pending}
        />
      )}
      {later ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-2xl bg-sunk p-4">
            <p className="text-lg text-ink-2">Due at collection</p>
            <p data-testid="payment-total" className="text-5xl font-bold tabular-nums text-ink">
              {formatRM(total)}
            </p>
          </div>
          <p className="text-lg text-ink-2">No money is taken now. The order slip shows what is due.</p>
          <p role="alert" className={`min-h-6 text-lg font-medium ${error ? errorBoxClass : ''}`}>
            {error}
          </p>
          <Button variant="primary" size="xl" disabled={pending} onClick={() => void saveUnpaid()}>
            Save order
          </Button>
        </div>
      ) : (
        <div className="flex gap-8 max-sm:flex-col max-sm:gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-4 max-sm:contents">
            <div className="rounded-2xl bg-sunk p-5">
              <p className="text-lg text-ink-2">Total{isCash ? ' (cash, rounded)' : ''}</p>
              <p data-testid="payment-total" className="text-5xl font-bold tabular-nums text-ink">
                {formatRM(total)}
              </p>
            </div>

            <DepositPicker deposit={deposit} split={split} pending={pending} />

            <div role="group" aria-label="Payment method" className="grid grid-cols-2 gap-3">
              {(coveredBy ? [] : shownTypes).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={method === m.id}
                  disabled={pending}
                  onClick={() => setMethod(m.id)}
                  className={`min-h-[84px] rounded-2xl border text-xl font-bold text-ink active:translate-y-px disabled:opacity-40 ${
                    method === m.id ? 'border-transparent bg-raised ring-2 ring-live' : 'border-line bg-surface hover:bg-raised'
                  }`}
                >
                  {m.name}
                </button>
              ))}
            </div>

            {method !== null && !isCash && due > 0 && (
              <p className="text-lg text-ink-2">
                Take {formatRM(due)} by {label}, then complete the sale.
              </p>
            )}
            {method === null && <p className="text-lg text-ink-2">Choose how the customer is paying.</p>}

            <input
              type="text"
              aria-label={type?.needsReference ? 'Reference' : 'Reference (optional)'}
              placeholder={type?.needsReference ? 'Reference (required)' : 'Reference (optional)'}
              maxLength={60}
              value={paymentRef}
              disabled={pending}
              onChange={(e) => setPaymentRef(e.target.value)}
              className={`${inputClass} w-full text-lg`}
            />

            {has('einvoice') && (
              <Button disabled={pending} onClick={() => setBuyerOpen(true)} className="text-base font-semibold">
                {buyer ? `E-invoice for ${buyer.name}` : 'Customer wants an e-invoice'}
              </Button>
            )}

            {!eventQr && priceNotice(false)}
            {/* On a phone the cash pad comes before these two. */}
            <p role="alert" className={`min-h-6 text-lg font-medium max-sm:order-last ${error ? errorBoxClass : ''}`}>
              {error}
            </p>
            <Button variant="primary" size="xl" disabled={!canComplete} onClick={() => void complete()} className="mt-auto max-sm:sticky max-sm:bottom-0 max-sm:order-last max-sm:mt-0 max-sm:disabled:static">
              {collect ? 'Collect & pay' : 'Complete sale'}
            </Button>
          </div>
          {takesCash && <CashPanel due={due} change={change} tendered={tendered} onTendered={setTendered} pending={pending} />}
        </div>
      )}
    </Dialog>
  );
}
