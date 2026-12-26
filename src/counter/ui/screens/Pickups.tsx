import { useRef, useState } from "react";
import { errorBoxClass, Button } from '../../../ui';
import type { PricingContext } from "../../../domain";
import type { Preorder, Staff } from "../../db/schema";
import { loadPricingContext } from "../../services/catalog";
import { collectCart, setPreorderStatus } from "../../services/preorders";
import type { SaleResult } from "../../services/sales";
import { useDeps } from "../DepsContext";
import { Payment } from "./Payment";
import { ReceiptPreview } from "./ReceiptPreview";
import { CancelDialog } from "./pickups/CancelDialog";
import { DayPicker } from "./pickups/DayPicker";
import { errorMessage } from "./pickups/errorMessage";
import { PreorderCard } from "./pickups/PreorderCard";
import { ToHaveReady } from "./pickups/ToHaveReady";
import { UpcomingList } from "./pickups/UpcomingList";
import { usePickupLists } from "./pickups/usePickupLists";

export function Pickups({
  staff,
  onNewOrder,
}: {
  staff: Staff;
  onNewOrder: () => void;
}) {
  const deps = useDeps();
  const { base, day, list, dateText, showDay, typeDay } = usePickupLists();
  const [cancelling, setCancelling] = useState<Preorder | null>(null);
  const [paying, setPaying] = useState<{
    order: Preorder;
    ctx: PricingContext;
  } | null>(null);
  const [receipt, setReceipt] = useState<SaleResult | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  async function move(p: Preorder, to: "ready" | "collected") {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      await setPreorderStatus(deps, {
        staffId: staff.id,
        preorderId: p.id,
        to,
        expectedVersion: p.version,
      });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function collectPay(p: Preorder) {
    setError(null);
    setDone(null);
    try {
      setPaying({ order: p, ctx: await loadPricingContext(deps) });
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  const card = (p: Preorder, overdue: boolean) => (
    <PreorderCard
      key={p.id}
      p={p}
      overdue={overdue}
      busy={busy}
      onMove={(x, to) => void move(x, to)}
      onCollectPay={(x) => void collectPay(x)}
      onCancel={setCancelling}
    />
  );

  return (
    <section className="p-6">
      <div className="mb-4 flex flex-wrap items-center gap-4">
        <h1 className="text-3xl font-bold text-ink">Pickups</h1>
        <Button onClick={onNewOrder} className="text-lg font-semibold">
          New order
        </Button>
      </div>
      <p
        role="status"
        className="mb-2 min-h-6 text-lg font-medium text-success"
      >
        {done}
      </p>
      <p
        role="alert"
        className={`mb-2 min-h-6 text-lg font-medium ${error ? errorBoxClass : ""}`}
      >
        {error}
      </p>

      {base && base.overdue.length > 0 && (
        <section aria-label="Overdue" className="mt-2">
          <h2 className="mb-2 text-lg font-bold uppercase tracking-wide text-danger">
            Overdue
          </h2>
          <ul className="space-y-3">
            {base.overdue.map((p) => card(p, true))}
          </ul>
        </section>
      )}

      <div className="mt-4 flex flex-col gap-6 lg:flex-row lg:items-start">
        <div className="min-w-0 flex-1">
          <DayPicker
            today={base?.today}
            next={base?.next}
            day={day}
            dateText={dateText}
            onDay={showDay}
            onType={typeDay}
          />

          <section aria-label="Orders for the day">
            {list && list.orders.length === 0 && (
              <p className="text-xl text-ink-2">No pickups on this day</p>
            )}
            <ul className="space-y-3">
              {list?.orders.map((p) => card(p, false))}
            </ul>
          </section>

          {base && base.upcoming.length > 0 && (
            <UpcomingList orders={base.upcoming} onDay={showDay} />
          )}
        </div>
        {list && list.skuTotals.length > 0 && (
          <ToHaveReady totals={list.skuTotals} />
        )}
      </div>

      {cancelling && (
        <CancelDialog
          preorder={cancelling}
          staff={staff}
          onDone={() => setCancelling(null)}
          onClose={() => setCancelling(null)}
        />
      )}
      {paying && base?.settings && (
        <Payment
          cart={collectCart(paying.order)}
          ctx={paying.ctx}
          settings={base.settings}
          staff={staff}
          collect={paying.order}
          onClose={() => setPaying(null)}
          onPaid={(result) => {
            setDone(`Collected — ${paying.order.customerName}`);
            setPaying(null);
            setReceipt(result);
          }}
        />
      )}
      {receipt && base?.settings && (
        <ReceiptPreview
          sale={receipt.sale}
          lines={receipt.lines}
          settings={base.settings}
          staffName={staff.name}
          onDone={() => setReceipt(null)}
        />
      )}
    </section>
  );
}
