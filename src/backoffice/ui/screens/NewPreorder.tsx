import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { OutletPicker } from '../components/OutletPicker';
import type { OutletSet } from '../../services/outlets';
import { formatRM, mytInstant, type PaymentMethod } from '../../../domain';
import type { CatalogData } from '../../services/catalog';
import { createPreorder, pricePreorder } from '../../services/preorders';
import { useBoDeps } from '../BoDepsContext';
import { usePaymentTypes } from '../usePaymentTypes';
import { Field, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { addDays } from '../../services/dashboardPeriod';
import { messageOf } from '../errors';
import { PickupFields } from './PreorderForms';

interface DraftLine {
  variantId: string;
  qty: number;
}

interface Price {
  total: number;
  promo: number;
  sst: number;
  rounding: number;
}

/** What the chosen lines cost with this payment method, asked again whenever either changes. */
function usePreorderPrice(lines: DraftLine[], method: PaymentMethod): { pricing: Price | null; priceError: string | null } {
  const deps = useBoDeps();
  const [pricing, setPricing] = useState<Price | null>(null);
  const [priceError, setPriceError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    if (lines.length === 0) {
      setPricing(null);
      setPriceError(null);
      return;
    }
    pricePreorder(deps, { lines, paymentMethod: method })
      .then(({ priced }) => {
        if (!live) return;
        setPriceError(null);
        setPricing({
          total: priced.totalSen,
          promo: priced.promotionDiscountSen,
          sst: priced.sstSen,
          rounding: priced.roundingAdjustmentSen,
        });
      })
      .catch((e: unknown) => {
        if (!live) return;
        setPricing(null);
        setPriceError(messageOf(e));
      });
    return () => {
      live = false;
    };
  }, [deps, lines, method]);

  return { pricing, priceError };
}

function OrderLines({ lines, nameOf, onRemove }: { lines: DraftLine[]; nameOf: (variantId: string) => string; onRemove: (variantId: string) => void }) {
  return (
    <ul aria-label="Order items" className="col-span-2 text-sm">
      {lines.map((l) => (
        <li key={l.variantId} className="flex items-center justify-between border-b border-line-soft py-1">
          <span>
            {l.qty} x {nameOf(l.variantId)}
          </span>
          <Button onClick={() => onRemove(l.variantId)} className="text-sm">
            {`Remove ${nameOf(l.variantId)}`}
          </Button>
        </li>
      ))}
      {lines.length === 0 ? <li className="text-ink-3">No items yet.</li> : null}
    </ul>
  );
}

function PriceQuote({ pricing, error }: { pricing: Price | null; error: string | null }) {
  return (
    <div className="self-end pb-2 text-sm text-ink-2">
      {pricing ? (
        <>
          {pricing.promo > 0 ? <p>Promotion discount -{formatRM(pricing.promo)}</p> : null}
          {pricing.sst > 0 ? <p>SST {formatRM(pricing.sst)}</p> : null}
          {pricing.rounding !== 0 ? <p>Rounding {pricing.rounding > 0 ? '+' : '-'}{formatRM(Math.abs(pricing.rounding))}</p> : null}
          <p className="text-base font-bold tabular-nums text-ink">Total {formatRM(pricing.total)}</p>
        </>
      ) : null}
      {error ? (
        <p role="alert" className={errorBoxClass}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function NewPreorder({
  catalog,
  staffId,
  today,
  onSaved,
  onClose,
  outlets,
  startOutletId,
}: {
  catalog: CatalogData;
  staffId: string;
  today: string;
  onSaved(receiptNo: string, savedAt?: string): Promise<void>;
  onClose(): void;
  /** For a shop with more than one outlet: the outlets, and the one chosen on the list (the order is taken, and held, there). */
  outlets?: OutletSet | null;
  startOutletId?: string | null;
}) {
  const deps = useBoDeps();
  const [orderOutlet, setOrderOutlet] = useState<string>(startOutletId ?? outlets?.all.find((o) => o.isDefault)?.id ?? '');
  const [customer, setCustomer] = useState('');
  const [phone, setPhone] = useState('');
  const [date, setDate] = useState(addDays(today, 1));
  const [time, setTime] = useState('10:00');
  const [notes, setNotes] = useState('');
  const { types: payTypes } = usePaymentTypes();
  const [methodChoice, setMethod] = useState<PaymentMethod | null>(null);
  const activeTypes = payTypes.filter((t) => t.active);
  const method: PaymentMethod = methodChoice ?? activeTypes.find((t) => t.kind === 'card')?.id ?? activeTypes[0]?.id ?? 'cash';
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [pickVariant, setPickVariant] = useState('');
  const [pickQty, setPickQty] = useState('1');
  const [error, setError] = useState<string | null>(null);
  const { pricing, priceError } = usePreorderPrice(lines, method);
  const [busy, setBusy] = useState(false);
  // One id for this form: pressing Save again after a lost answer is a replay, not a second order.
  const requestId = useMemo(() => deps.newId(), [deps]);

  const items = useMemo(() => new Map(catalog.items.map((i) => [i.id, i])), [catalog]);
  const variants = useMemo(
    () =>
      catalog.variants
        .filter((v) => v.active && !v.isClearance && items.get(v.itemId)?.active !== false)
        .sort((a, b) => label(a.itemId, a.name).localeCompare(label(b.itemId, b.name))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, items],
  );
  function label(itemId: string, variantName: string): string {
    return `${items.get(itemId)?.name ?? ''} ${variantName}`.trim();
  }
  const byId = useMemo(() => new Map(catalog.variants.map((v) => [v.id, v])), [catalog]);

  function addLine() {
    setError(null);
    const qty = Number(pickQty.trim());
    if (pickVariant === '') return setError('Choose an item');
    if (!/^[0-9]+$/.test(pickQty.trim()) || !Number.isInteger(qty) || qty < 1) return setError('Quantity must be a whole number of at least 1');
    setLines((prev) => {
      const i = prev.findIndex((l) => l.variantId === pickVariant);
      if (i === -1) return [...prev, { variantId: pickVariant, qty }];
      return prev.map((l, j) => (j === i ? { ...l, qty: l.qty + qty } : l));
    });
    setPickQty('1');
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (customer.trim() === '') return setError('Enter the customer name');
    const pickupAt = mytInstant(date.trim(), time.trim());
    if (pickupAt === null) return setError('Choose the pickup date and time');
    if (lines.length === 0) return setError('Add at least one item');
    if (staffId === '') return setError('There is no active owner to record the order under');
    setBusy(true);
    try {
      const r = await createPreorder(deps, {
        staffId, customerName: customer, phone, pickupAt, notes, lines, paymentMethod: method, requestId,
        ...(outlets?.multi ? { outletId: orderOutlet } : {}),
      });
      await onSaved(r.receiptNo, r.savedAt);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="New pre-order form" onSubmit={(e) => void submit(e)} className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 className="col-span-2 text-lg font-bold tracking-tight">New pre-order</h2>
      <PickupFields {...{ customer, setCustomer, phone, setPhone, date, setDate, time, setTime, notes, setNotes }} />

      {outlets?.multi ? (
        <div className="col-span-2">
          <OutletPicker outlets={outlets} value={orderOutlet} allLabel={null} label="Take this order at" onChange={(id) => setOrderOutlet(id ?? '')} />
        </div>
      ) : null}

      <div className="col-span-2 grid grid-cols-[1fr_6rem_auto] items-end gap-2">
        <Field label="Item">
          <select className={inputClass} value={pickVariant} onChange={(e) => setPickVariant(e.target.value)}>
            <option value="">Choose an item</option>
            {variants.map((v) => (
              <option key={v.id} value={v.id}>
                {label(v.itemId, v.name)} ({formatRM(v.priceSen)})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Quantity">
          <input className={inputClass} inputMode="numeric" value={pickQty} onChange={(e) => setPickQty(e.target.value)} />
        </Field>
        <Button onClick={addLine} className="text-sm">
          Add item
        </Button>
      </div>

      <OrderLines
        lines={lines}
        nameOf={(variantId) => {
          const v = byId.get(variantId);
          return v ? label(v.itemId, v.name) : variantId;
        }}
        onRemove={(variantId) => setLines((prev) => prev.filter((x) => x.variantId !== variantId))}
      />

      <Field label="Payment method">
        <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as PaymentMethod)}>
          {activeTypes.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </Field>
      <PriceQuote pricing={pricing} error={priceError} />

      <div className="col-span-2 flex gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Save pre-order
        </Button>
        <Button onClick={onClose} className="text-sm">
          Close
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
