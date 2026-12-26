import { useEffect, useState } from 'react';
import { toMyt, type PaymentMethod } from '../../../../domain';
import type { Preorder, Settings, Staff } from '../../../db/schema';
import type { SaleResult } from '../../../services/sales';
import { CollectDialog, type CollectDetails } from '../../components/CollectDialog';
import { OrderSlipDialog } from '../../components/OrderSlipDialog';
import { useDeps } from '../../DepsContext';
import type { UseCart } from '../../useCart';
import { Payment } from '../Payment';
import { ReceiptPreview } from '../ReceiptPreview';

/** From the cart to the money: the Collect choice, the payment box, then the receipt or order slip. */
export function useCheckout({
  cartApi,
  staff,
  settings,
  collect,
  setCollect,
  discountApprover,
  openCollect,
  onCollectOpened,
  resetSale,
}: {
  cartApi: UseCart;
  staff: Staff;
  settings: Settings | undefined;
  collect: CollectDetails | null;
  setCollect: (c: CollectDetails | null) => void;
  discountApprover: string | null;
  /** Open with the Collect dialog up (Pickups' New order button). */
  openCollect: boolean;
  onCollectOpened: (() => void) | undefined;
  /** Empties the cart once it has been paid or ordered. */
  resetSale: () => void;
}) {
  const deps = useDeps();
  const { cart, ctx } = cartApi;
  const [paying, setPaying] = useState(false);
  // EVENT: a "QR pay" button for each payment type that carries the seller's own QR picture.
  const [payWith, setPayWith] = useState<PaymentMethod | undefined>(undefined);
  const [collecting, setCollecting] = useState(openCollect);
  const [receipt, setReceipt] = useState<{ result: SaleResult; collectAt?: string } | null>(null);
  const [slip, setSlip] = useState<Preorder | null>(null);
  useEffect(() => {
    if (openCollect) onCollectOpened?.();
  }, [openCollect, onCollectOpened]);

  /** Opens payment, with `type` already chosen (the Event counter's QR buttons). */
  function startPayment(type?: PaymentMethod) {
    setPayWith(type);
    cartApi.beginPayment();
    setPaying(true);
  }

  const dialogs = (
    <>
      {paying && ctx && settings && cartApi.paymentRequestId && (
        <Payment
          requestId={cartApi.paymentRequestId}
          cart={cart}
          ctx={ctx}
          settings={settings}
          staff={staff}
          approvedBy={discountApprover ?? undefined}
          preorder={collect ?? undefined}
          startWith={payWith}
          onClose={() => setPaying(false)}
          onPaid={(result) => {
            const collectAt = collect?.pickupAt;
            resetSale();
            setPaying(false);
            setReceipt({ result, ...(collectAt ? { collectAt } : {}) });
          }}
          onOrdered={(order) => {
            resetSale();
            setPaying(false);
            setSlip(order);
          }}
        />
      )}
      {collecting && settings && (
        <CollectDialog
          initial={collect}
          startLater
          todayISO={toMyt(deps.now()).dateISO}
          closedWeekdays={settings.closedWeekdays}
          holidays={settings.holidays}
          onClose={() => setCollecting(false)}
          onSave={(d) => {
            setCollect(d);
            setCollecting(false);
          }}
        />
      )}
      {slip && settings && (
        <OrderSlipDialog order={slip} settings={settings} staffName={staff.name} onDone={() => setSlip(null)} />
      )}
      {receipt && settings && (
        <ReceiptPreview
          sale={receipt.result.sale}
          lines={receipt.result.lines}
          settings={settings}
          staffName={staff.name}
          {...(receipt.collectAt ? { collectAt: receipt.collectAt } : {})}
          onDone={() => setReceipt(null)}
        />
      )}
    </>
  );

  return { paying, collecting, chooseLater: () => setCollecting(true), startPayment, dialogs };
}
