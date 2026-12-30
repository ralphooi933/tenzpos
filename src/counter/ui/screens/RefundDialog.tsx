import { useId, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { legacyKindOf, refundLineAmount, type PaymentMethod } from '../../../domain';
import type { Refund, Sale, SaleLine } from '../../db/schema';
import { NoOpenShiftError, PinError, ValidationError } from '../../services/errors';
import { listPaymentTypes } from '../../services/paymentTypes';
import { refundChargeFor, refundSale, refundTotalsFor } from '../../services/refunds';
import { Button, Chip, inputClass, errorBoxClass } from '../../../ui';
import { Dialog } from '../components/Dialog';
import { Money } from '../components/Money';
import { OwnerPinDialog, approverPinErrorMessage } from '../components/OwnerPinDialog';
import { useDeps } from '../DepsContext';

/** Plain-English message for an error thrown by refundSale or voidSale. */
export function actionErrorMessage(e: unknown): string {
  if (e instanceof PinError) return approverPinErrorMessage(e);
  if (e instanceof NoOpenShiftError) return 'Open a shift first';
  if (e instanceof ValidationError) {
    return e.message === 'exceeds remaining' ? 'That is more than what is left to refund' : e.message;
  }
  return 'Something went wrong';
}

export function RefundDialog({
  sale,
  lines,
  remaining,
  refunds,
  staffId,
  onDone,
  onClose,
}: {
  sale: Sale;
  lines: SaleLine[];
  remaining: Record<string, number>;
  /** Refunds already made on this sale. */
  refunds: Refund[];
  staffId: string;
  onDone: (refund: Refund) => void;
  onClose: () => void;
}) {
  const uid = useId();
  const deps = useDeps();
  // One request id per dialog open, so a retried confirm cannot refund twice.
  const [requestId] = useState(() => deps.newId());
  const [qty, setQty] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState('');
  const [method, setMethod] = useState<PaymentMethod>(sale.paymentMethod);
  const [pinOpen, setPinOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const chosen = lines.filter((l) => (qty[l.id] ?? 0) > 0);
  const parts = chosen.map((l) => {
    const already = l.qty - (remaining[l.id] ?? 0);
    return refundLineAmount(l, already, qty[l.id]!);
  });
  const emptiesSale = chosen.length > 0 && lines.every((l) => (remaining[l.id] ?? 0) === (qty[l.id] ?? 0));
  const charge = refundChargeFor(sale, lines, refunds, chosen.map((l) => ({ saleLineId: l.id, qty: qty[l.id]! })));
  // Promotions that depended on what was bought: a part refund leaves their discount on what is kept.
  const conditional = useLiveQuery(async () => {
    const rows = await deps.db.promotions.bulkGet(sale.summary.appliedPromotionIds ?? []);
    return rows.filter((p) => p !== undefined && (p.rule.type.includes('buy_x') || p.rule.type.startsWith('bxgy') || p.rule.type === 'bundle_price' || p.rule.type === 'combo_fixed' || (p.optionalSettings.minSpendSen ?? 0) > 0));
  }, [deps, sale]);
  // A minimum spend, and "buy A, get B", rest on lines that do not carry the promotion themselves.
  const touched = (conditional ?? []).filter(
    (p) => (p!.optionalSettings.minSpendSen ?? 0) > 0 || p!.rule.type === 'bxgy_different' || chosen.some((l) => l.promotionId === p!.id),
  );
  // The shop's own payment types may be cash too.
  const types = useLiveQuery(() => listPaymentTypes(deps), [deps]);
  const isCash = (id: string) => (types?.find((t) => t.id === id)?.kind ?? legacyKindOf(id)) === 'cash';
  const total = refundTotalsFor(sale, refunds, [...parts, { netSen: charge.chargeSen, sstSen: charge.sstSen }], method, emptiesSale, isCash(method));
  const canConfirm = chosen.length > 0 && reason.trim() !== '' && !busy;

  function step(l: SaleLine, delta: number) {
    setError(null);
    setQty((q) => ({ ...q, [l.id]: Math.max(0, Math.min(remaining[l.id] ?? 0, (q[l.id] ?? 0) + delta)) }));
  }

  async function submit(pin: string) {
    setPinOpen(false);
    setBusy(true);
    setError(null);
    try {
      const refund = await refundSale(deps, {
        requestId,
        staffId,
        ownerPin: pin,
        saleId: sale.id,
        reason,
        method,
        lines: chosen.map((l) => ({ saleLineId: l.id, qty: qty[l.id]!, restock: restock[l.id] ?? true })),
      });
      onDone(refund);
    } catch (e) {
      setError(actionErrorMessage(e));
      setBusy(false);
    }
  }

  const btn = 'min-w-12 text-2xl font-bold';
  return (
    <>
      <Dialog title="Refund" size="lg" onClose={pinOpen || busy ? undefined : onClose}>
        <ul className="mb-4 divide-y divide-line-soft text-ink">
          {lines.map((l) => {
            const left = remaining[l.id] ?? 0;
            return (
              <li key={l.id} className="flex items-center gap-4 py-3" data-testid="refund-line">
                <div className="flex-1">
                  <div className="text-lg font-semibold">{l.variantName}</div>
                  {l.addons && l.addons.length > 0 && (
                    <div className="text-sm text-ink-3">{l.addons.map((a) => `+ ${a.name}`).join(', ')}</div>
                  )}
                  <div className="text-ink-2">Remaining {left} of {l.qty}</div>
                </div>
                <div className="flex items-center gap-2">
                  <Button aria-label={`Less ${l.variantName}`} className={btn} disabled={busy || (qty[l.id] ?? 0) <= 0} onClick={() => step(l, -1)}>
                    −
                  </Button>
                  <span aria-label={`Refund quantity ${l.variantName}`} className="w-10 text-center text-2xl font-bold tabular-nums">
                    {qty[l.id] ?? 0}
                  </span>
                  <Button aria-label={`More ${l.variantName}`} className={btn} disabled={busy || (qty[l.id] ?? 0) >= left} onClick={() => step(l, 1)}>
                    +
                  </Button>
                </div>
                <label className="flex min-h-12 items-center gap-2 text-lg">
                  <input
                    type="checkbox"
                    aria-label={`Return ${l.variantName} to stock`}
                    className="h-6 w-6"
                    checked={restock[l.id] ?? true}
                    onChange={(e) => setRestock((r) => ({ ...r, [l.id]: e.target.checked }))}
                  />
                  Return to stock
                </label>
              </li>
            );
          })}
        </ul>

        <label htmlFor={`${uid}-reason`} className="mb-4 block text-lg font-semibold">
          Reason
          <input
            id={`${uid}-reason`}
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className={`${inputClass} mt-1 w-full text-lg font-normal`}
          />
        </label>

        {sale.paymentMethod === 'cash' && !sale.memberId ? (
          <p className="mb-4 text-lg font-semibold">Refund to Cash</p>
        ) : (
          <div role="group" aria-label="Refund method" className="mb-4 flex gap-2">
            {[
              ...(sale.paymentMethod === 'cash' ? [] : [{ id: sale.paymentMethod, label: 'Original method' }]),
              { id: 'cash' as PaymentMethod, label: 'Cash' },
              ...(sale.memberId && sale.paymentMethod !== 'credit' ? [{ id: 'credit' as PaymentMethod, label: 'Store credit' }] : []),
            ].map((m) => (
              <Chip
                key={m.label}
                selected={method === m.id}
                onClick={() => setMethod(m.id)}
                className="flex-1 text-lg font-semibold"
              >
                {m.label}
              </Chip>
            ))}
          </div>
        )}

        {chosen.length > 0 && !emptiesSale && touched.length > 0 ? (
          <p role="status" className="mb-4 rounded-xl bg-warn/10 px-3 py-2 text-lg text-warn ring-1 ring-warn/40">
            {`This sale had a promotion that needed a certain purchase (${touched.map((p) => p!.name).join(', ')}). Refunding only part keeps the discount on the rest. Check that is right before you confirm.`}
          </p>
        ) : null}
        <div className="mb-4 flex items-baseline justify-between text-2xl font-bold tabular-nums">
          <span>Refund total</span>
          <span data-testid="refund-total">
            <Money sen={total.totalSen} />
          </span>
        </div>
        {error && (
          <p role="alert" className={`mb-3 text-lg font-medium ${errorBoxClass}`}>
            {error}
          </p>
        )}
        <Button variant="primary" size="lg" disabled={!canConfirm} onClick={() => setPinOpen(true)} className="w-full text-xl">
          Confirm refund
        </Button>
      </Dialog>
      {pinOpen && <OwnerPinDialog title="Manager PIN required" onEntered={(pin) => void submit(pin)} onCancel={() => setPinOpen(false)} />}
    </>
  );
}
