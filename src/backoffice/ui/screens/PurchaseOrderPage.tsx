import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { canCancelOrder, canCloseShort, canEditOrder, canReceiveOrder, formatOrderQty, formatUnitCost, outstandingQty, parseOrderQty, parseUnitCost, PO_STATUS_LABELS, qtyHint } from '../../../domain/purchasing';
import { formatMytDateTime } from '../../format';
import { changeOrderStatus, loadOrder, receiveOrder, type OrderableItem, type OrderDetail, type Supplier } from '../../services/purchasing';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';
import { costText } from './PurchaseOrderForm';
import { showDay } from './showDay';

interface RecvRow {
  qtyText: string;
  costText: string;
  updateCost: boolean;
}

function PrintableOrder({ detail, supplier, deliverTo, print, onClose }: {
  detail: OrderDetail;
  supplier: Supplier | undefined;
  /** The outlet's name, for a shop with more than one. */
  deliverTo: string | null;
  print: () => void;
  onClose: () => void;
}) {
  const { order, lines } = detail;
  return (
    <section aria-label="Printable purchase order" className="print-area max-w-3xl bg-[#ffffff] p-6 text-[#000000]">
      <div className="print:hidden mb-4 flex gap-3">
        <Button variant="primary" onClick={print}>Print</Button>
        <Button onClick={onClose}>Back to the order</Button>
      </div>
      <h1 className="text-2xl font-bold">Purchase order {order.label}</h1>
      <p className="mt-1">Date: {showDay(order.createdAt)}{order.expectedDate ? `   Expected: ${showDay(order.expectedDate)}` : ''}</p>
      <div className="mt-3">
        <p className="font-semibold">{supplier?.name ?? ''}</p>
        {supplier?.contactPerson ? <p>Attn: {supplier.contactPerson}</p> : null}
        {supplier?.address ? <p className="whitespace-pre-line">{supplier.address}</p> : null}
        {supplier?.phone ? <p>Tel: {supplier.phone}</p> : null}
      </div>
      {order.reference ? <p className="mt-2">Reference: {order.reference}</p> : null}
      {deliverTo !== null ? <p className="mt-1">Deliver to: {deliverTo}</p> : null}
      <table className="mt-4 w-full border-collapse text-left text-sm">
        <thead><tr className="border-b border-[#000000]"><th className="py-1">No.</th><th>Item</th><th className="text-right">Quantity</th><th className="text-right">Unit cost</th><th className="text-right">Amount</th></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={l.id} className="border-b border-[#cccccc]">
              <td className="py-1">{i + 1}</td><td>{l.description}</td>
              <td className="text-right">{formatOrderQty(l.qtyOrdered, l.soldBy)}</td>
              <td className="text-right">{formatUnitCost(l.unitCostSen, l.soldBy)}</td>
              <td className="text-right">{formatRM(l.lineTotalSen)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-right text-lg font-bold">Total {formatRM(order.totalSen)}</p>
      {order.remark ? <p className="mt-3">Remark: {order.remark}</p> : null}
    </section>
  );
}

function Receipts({ receipts, lines }: { receipts: OrderDetail['receipts']; lines: OrderDetail['lines'] }) {
  return (
    <>
      <h2 className="mt-6 text-lg font-bold">Receipts</h2>
      {receipts.length === 0 ? <p className="text-sm text-ink-2">Nothing received yet.</p> : receipts.map((r) => (
        <div key={r.id} className="mt-2 max-w-4xl rounded-xl border border-line p-3 text-sm">
          <p className="font-medium">Receipt {r.receiptNo} / {formatMytDateTime(r.receivedAt)} / {r.receivedByLabel} / {formatRM(r.totalSen)}{r.overConfirmed ? ' / extra confirmed' : ''}</p>
          {r.note ? <p className="text-ink-2">{r.note}</p> : null}
          <ul className="mt-1">
            {r.lines.map((rl) => {
              const pl = lines.find((x) => x.id === rl.poLineId);
              return <li key={rl.id}>{pl?.description ?? ''}: {formatOrderQty(rl.qty, pl?.soldBy ?? 'unit')} at {formatUnitCost(rl.unitCostSen, pl?.soldBy ?? 'unit')}{rl.costUpdated ? (rl.ingredientId ? ' (ingredient cost updated)' : ' (item cost updated)') : ''}</li>;
            })}
          </ul>
        </div>
      ))}
    </>
  );
}

function ReceiveForm({ detail, outletName, onDone }: { detail: OrderDetail; outletName: string | null; onDone: () => Promise<void> }) {
  const deps = useBoDeps();
  const { order, lines } = detail;
  const [rows, setRows] = useState<Record<string, RecvRow>>(() =>
    Object.fromEntries(lines.map((l) => [l.id, { qtyText: '', costText: costText(l.unitCostSen), updateCost: false }])),
  );
  const [note, setNote] = useState('');
  const [confirmOver, setConfirmOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The same request id is kept for retries of the same entries; any change to them starts a new one.
  const requestId = useRef<string | null>(null);

  const edit = (lineId: string, p: Partial<RecvRow>) => {
    requestId.current = null;
    setRows((r) => ({ ...r, [lineId]: { ...r[lineId]!, ...p } }));
  };
  const parsed = lines.map((l) => ({ l, row: rows[l.id]!, qty: rows[l.id]!.qtyText.trim() === '' ? 0 : parseOrderQty(rows[l.id]!.qtyText, l.soldBy), cost: parseUnitCost(rows[l.id]!.costText) }));
  const anyOver = parsed.some((p) => p.qty !== null && p.qty > outstandingQty(p.l));

  async function submit() {
    setError(null);
    const bad = parsed.find((p) => p.qty === null || p.cost === null);
    if (bad) return setError(`Check the quantity and price of ${bad.l.description}`);
    if (parsed.every((p) => p.qty === 0)) return setError('Enter what arrived');
    setBusy(true);
    requestId.current ??= deps.newId();
    try {
      await receiveOrder(deps, {
        poId: order.id, requestId: requestId.current, note, confirmOver,
        lines: parsed.filter((p) => (p.qty ?? 0) > 0).map((p) => ({
          poLineId: p.l.id, qty: p.qty!, unitCostSen: p.cost!, updateCost: p.row.updateCost,
        })),
      });
      await onDone();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Receive stock" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-4 max-w-4xl rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Receive stock</h2>
      <p className="text-sm text-ink-2">Enter what arrived in this delivery. Leave a line empty if it did not come. The price is the one on the delivery note. Ingredient lines count purchase units (bags, boxes) and add stock in the ingredient's own unit.</p>
      {outletName ? <p className="text-sm font-medium">The stock is added at {outletName}.</p> : null}
      <table className="mt-2 w-full text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th>Still expected</th><th>Arrived</th><th>Unit cost (RM)</th><th>Update item cost</th></tr></thead>
        <tbody>
          {parsed.map(({ l, row }) => (
            <tr key={l.id} className="border-b border-line align-top">
              <td className="py-2 font-medium">{l.description}</td>
              <td>{formatOrderQty(outstandingQty(l), l.soldBy)}</td>
              <td>
                <input aria-label={`Arrived: ${l.description}`} className={`${inputClass} w-32`} placeholder={qtyHint(l.soldBy)} value={row.qtyText} onChange={(e) => edit(l.id, { qtyText: e.target.value })} />
              </td>
              <td><input aria-label={`Delivery cost: ${l.description}`} className={`${inputClass} w-28`} inputMode="decimal" value={row.costText} onChange={(e) => edit(l.id, { costText: e.target.value })} /></td>
              <td>
                <label className="flex min-h-12 items-center gap-2">
                  <input type="checkbox" className="size-5" aria-label={`Update ${l.ingredientId ? 'ingredient' : 'item'} cost to this price: ${l.description}`} checked={row.updateCost} onChange={(e) => edit(l.id, { updateCost: e.target.checked })} />
                  Update {l.ingredientId ? 'ingredient' : 'item'} cost to this price
                </label>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-3"><Field label="Note"><input className={inputClass} value={note} onChange={(e) => { requestId.current = null; setNote(e.target.value); }} /></Field></div>
      {anyOver ? (
        <label className="mt-2 flex min-h-12 items-center gap-3 text-sm font-medium">
          <input type="checkbox" className="size-5" checked={confirmOver} onChange={(e) => { requestId.current = null; setConfirmOver(e.target.checked); }} />
          More than ordered is arriving: I confirm the extra
        </label>
      ) : null}
      <div className="mt-3 flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy}>Save receipt</Button>
        {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
      </div>
    </form>
  );
}

export function OrderPage({ id, suppliers, items, print, onBack, onEdit }: {
  id: string;
  suppliers: Supplier[];
  items: OrderableItem[];
  print: () => void;
  onBack: () => void;
  onEdit: () => void;
}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [reason, setReason] = useState('');

  const reload = useCallback(async () => setDetail(await loadOrder(deps, id)), [deps, id]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function act(action: 'send' | 'cancel' | 'close_short') {
    if (!detail) return;
    setError(null);
    setBusy(true);
    try {
      await changeOrderStatus(deps, id, action, reason, detail.order.version);
      setReason('');
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!detail) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const { order, lines, receipts } = detail;
  const supplier = suppliers.find((s) => s.id === order.supplierId);
  const labelOf = (variantId: string) => items.find((i) => i.variantId === variantId)?.label;

  if (printing) {
    return <PrintableOrder detail={detail} supplier={supplier} deliverTo={outlets?.multi ? outlets.nameOf(order.outletId) : null} print={print} onClose={() => setPrinting(false)} />;
  }

  return (
    <section>
      <div className="flex items-center gap-3">
        <Button onClick={onBack}>Back to orders</Button>
        <h1 className="text-[26px] font-[750] tracking-tight">{order.label}</h1>
        <span className="rounded-full border border-line px-3 py-1 text-sm">{PO_STATUS_LABELS[order.status]}{order.closedShort ? ' (closed short)' : ''}</span>
      </div>
      <p className="mt-2 text-sm text-ink-2">
        {supplier?.name ?? ''}{order.reference ? ` / ${order.reference}` : ''} / Created {formatMytDateTime(order.createdAt)} by {order.createdByLabel}
        {order.expectedDate ? ` / Expected ${showDay(order.expectedDate)}` : ''}
        {outlets?.multi ? ` / Deliver to ${outlets.nameOf(order.outletId)}` : ''}
      </p>
      {order.remark ? <p className="mt-1 text-sm">Remark: {order.remark}</p> : null}
      {order.cancelReason ? <p className="mt-1 text-sm">Cancelled: {order.cancelReason}</p> : null}
      {order.closeReason ? <p className="mt-1 text-sm">Closed short: {order.closeReason}</p> : null}
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}

      <table className="mt-4 w-full max-w-4xl text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th className="text-right">Ordered</th><th className="text-right">Received</th><th className="text-right">Unit cost</th><th className="text-right">Line total</th></tr></thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className="border-b border-line">
              <td className="py-2 font-medium">{l.description || labelOf(l.variantId)}</td>
              <td className="text-right">{formatOrderQty(l.qtyOrdered, l.soldBy)}</td>
              <td className="text-right">{formatOrderQty(l.qtyReceived, l.soldBy)}</td>
              <td className="text-right">{formatUnitCost(l.unitCostSen, l.soldBy)}</td>
              <td className="text-right">{formatRM(l.lineTotalSen)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 max-w-4xl text-right font-semibold">Total {formatRM(order.totalSen)}</p>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {canEditOrder(order.status) ? <Button onClick={onEdit}>Edit</Button> : null}
        {canEditOrder(order.status) ? <Button variant="primary" disabled={busy} onClick={() => void act('send')}>Mark as sent</Button> : null}
        {canReceiveOrder(order.status) ? <Button variant="primary" onClick={() => setReceiving((r) => !r)}>Receive stock</Button> : null}
        <Button onClick={() => setPrinting(true)}>Print view</Button>
      </div>
      {(canCancelOrder(order.status, receipts.length) || canCloseShort(order.status)) ? (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <Field label="Reason (optional)"><input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          {canCancelOrder(order.status, receipts.length) ? <Button disabled={busy} onClick={() => void act('cancel')}>Cancel order</Button> : null}
          {canCloseShort(order.status) ? <Button disabled={busy} onClick={() => void act('close_short')}>Close short</Button> : null}
        </div>
      ) : null}

      {receiving && canReceiveOrder(order.status) ? (
        <ReceiveForm detail={detail} outletName={outlets?.multi ? outlets.nameOf(order.outletId) : null} onDone={async () => { setReceiving(false); await reload(); }} />
      ) : null}

      <Receipts receipts={receipts} lines={lines} />
    </section>
  );
}
