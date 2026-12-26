import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { canCancelTransfer, canEditTransfer, canReceiveTransfer, canSendTransfer, formatTransferQty, parseReceivedQty, TRANSFER_STATUS_LABELS } from '../../../domain/transfers';
import { qtyHint } from '../../../domain/purchasing';
import { Button, errorBoxClass } from '../../../ui';
import { formatMytDateTime } from '../../format';
import { type OrderableItem } from '../../services/purchasing';
import { cancelTransfer, isInsufficientStock, loadTransfer, receiveTransfer, sendTransfer, type TransferDetail } from '../../services/transfers';
import { useBoDeps } from '../BoDepsContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field, inputClass } from '../components/Field';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';
import { showDay } from './showDay';

function PrintableTransfer({ detail, fromName, toName, print, onClose }: {
  detail: TransferDetail;
  fromName: string;
  toName: string;
  print: () => void;
  onClose: () => void;
}) {
  const { transfer: t, lines } = detail;
  return (
    <section aria-label="Printable transfer" className="print-area max-w-3xl bg-[#ffffff] p-6 text-[#000000]">
      <div className="print:hidden mb-4 flex gap-3">
        <Button variant="primary" onClick={print}>Print</Button>
        <Button onClick={onClose}>Back to the transfer</Button>
      </div>
      <h1 className="text-2xl font-bold">Stock transfer {t.label}</h1>
      <p className="mt-1">Date: {showDay(t.createdAt)}</p>
      <p className="mt-2">From: <strong>{fromName}</strong>   To: <strong>{toName}</strong></p>
      <table className="mt-4 w-full border-collapse text-left text-sm">
        <thead><tr className="border-b border-[#000000]"><th className="py-1">No.</th><th>Item</th><th className="text-right">Sent</th><th className="text-right">Received</th></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={l.id} className="border-b border-[#cccccc]">
              <td className="py-1">{i + 1}</td><td>{l.description}</td>
              <td className="text-right">{formatTransferQty(l.qty, l.soldBy)}</td>
              <td className="text-right">{l.qtyReceived === null ? '' : formatTransferQty(l.qtyReceived, l.soldBy)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {t.lossSen > 0 ? <p className="mt-3">Shortage written off: {formatRM(t.lossSen)}</p> : null}
      {t.remark ? <p className="mt-3">Remark: {t.remark}</p> : null}
    </section>
  );
}

function ReceiveForm({ detail, toName, onDone }: { detail: TransferDetail; toName: string; onDone: () => Promise<void> }) {
  const deps = useBoDeps();
  const { transfer, lines } = detail;
  // Every line starts as "all of it arrived"; change a line when less came.
  const [texts, setTexts] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, String(l.qty)])));
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Nothing arrived at all: ask before writing the whole load off.
  const [confirmNothing, setConfirmNothing] = useState(false);
  // The same request id is kept for retries of the same entries; any change to them starts a new one.
  const requestId = useRef<string | null>(null);

  const parsed = lines.map((l) => ({ l, qty: parseReceivedQty(texts[l.id]!, l.soldBy) }));
  const short = parsed.filter((p) => p.qty !== null && p.qty < p.l.qty);

  async function submit(confirmed = false) {
    setError(null);
    setConfirmNothing(false);
    const bad = parsed.find((p) => p.qty === null);
    if (bad) return setError(`Check the quantity of ${bad.l.description}`);
    const over = parsed.find((p) => p.qty! > p.l.qty);
    if (over) return setError(`${over.l.description}: more than was sent (${formatTransferQty(over.l.qty, over.l.soldBy)})`);
    if (!confirmed && parsed.every((p) => p.qty === 0)) return setConfirmNothing(true);
    setBusy(true);
    requestId.current ??= deps.newId();
    try {
      await receiveTransfer(deps, transfer.id, parsed.map((p) => ({ lineId: p.l.id, qty: p.qty! })), { requestId: requestId.current, note });
      await onDone();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <form aria-label="Receive transfer" noValidate onSubmit={(e) => { e.preventDefault(); void submit(); }} className="mt-4 max-w-4xl rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Receive at {toName}</h2>
      <p className="text-sm text-ink-2">Enter what actually arrived. Anything less than was sent is written off as a shortage. More than was sent cannot be received.</p>
      <table className="mt-2 w-full text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th>Sent</th><th>Arrived</th></tr></thead>
        <tbody>
          {parsed.map(({ l }) => (
            <tr key={l.id} className="border-b border-line align-top">
              <td className="py-2 font-medium">{l.description}</td>
              <td>{formatTransferQty(l.qty, l.soldBy)}</td>
              <td>
                <input
                  aria-label={`Arrived: ${l.description}`}
                  className={`${inputClass} w-32`}
                  placeholder={qtyHint(l.soldBy)}
                  value={texts[l.id]}
                  onChange={(e) => { requestId.current = null; setTexts((t) => ({ ...t, [l.id]: e.target.value })); }}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {short.length > 0 ? (
        <p role="status" className="mt-2 text-sm font-medium">
          Short: {short.map((p) => `${p.l.description} ${formatTransferQty(p.l.qty - p.qty!, p.l.soldBy)}`).join(', ')}. This will be written off as a loss.
        </p>
      ) : null}
      <div className="mt-3"><Field label="Note"><input className={inputClass} value={note} onChange={(e) => { requestId.current = null; setNote(e.target.value); }} /></Field></div>
      <div className="mt-3 flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy}>Confirm received</Button>
        {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
      </div>
    </form>
    {confirmNothing ? (
      <ConfirmDialog
        title="Nothing arrived?"
        body="Every quantity is 0, so the whole load will be written off as a loss. This cannot be undone."
        onConfirm={() => submit(true)}
        onCancel={() => setConfirmNothing(false)}
      />
    ) : null}
    </>
  );
}

export function TransferPage({ id, items, print, onBack, onEdit }: { id: string; items: OrderableItem[]; print: () => void; onBack: () => void; onEdit: () => void }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [detail, setDetail] = useState<TransferDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [receiving, setReceiving] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [reason, setReason] = useState('');
  // The send was refused because the source holds less than the transfer: the person may confirm and send anyway.
  const [overMessage, setOverMessage] = useState<string | null>(null);
  const sendRequest = useRef<string | null>(null);
  // One request id per cancel attempt, kept through retries: a retry after a lost reply is then answered as a repeat, not an error.
  const cancelRequest = useRef<string | null>(null);

  const reload = useCallback(async () => setDetail(await loadTransfer(deps, id)), [deps, id]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function send(confirmInsufficient: boolean) {
    if (!detail) return;
    setError(null);
    setBusy(true);
    sendRequest.current ??= deps.newId();
    try {
      await sendTransfer(deps, id, { requestId: sendRequest.current, confirmInsufficient, baseVersion: detail.transfer.version });
      setOverMessage(null);
      await reload();
    } catch (e) {
      if (isInsufficientStock(e)) {
        // The refused request moved nothing, so the next try may use a fresh request id.
        sendRequest.current = null;
        setOverMessage(reasonOf(e));
      } else setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    setError(null);
    setBusy(true);
    try {
      cancelRequest.current ??= deps.newId();
      await cancelTransfer(deps, id, reason, cancelRequest.current);
      cancelRequest.current = null;
      setReason('');
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!detail) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const { transfer: t, lines } = detail;
  const labelOf = (variantId: string) => items.find((i) => i.variantId === variantId)?.label;
  const fromName = outlets?.nameOf(t.fromOutletId) ?? '';
  const toName = outlets?.nameOf(t.toOutletId) ?? '';

  if (printing) {
    return <PrintableTransfer detail={detail} fromName={fromName} toName={toName} print={print} onClose={() => setPrinting(false)} />;
  }

  return (
    <section>
      <div className="flex items-center gap-3">
        <Button onClick={onBack}>Back to transfers</Button>
        <h1 className="text-[26px] font-[750] tracking-tight">{t.label}</h1>
        <span className="rounded-full border border-line px-3 py-1 text-sm">{TRANSFER_STATUS_LABELS[t.status]}</span>
      </div>
      <p className="mt-2 text-sm text-ink-2">
        {fromName} to {toName} / Created {formatMytDateTime(t.createdAt)} by {t.createdByLabel}
        {t.sentAt ? ` / Sent ${formatMytDateTime(t.sentAt)} by ${t.sentByLabel}` : ''}
        {t.receivedAt ? ` / Received ${formatMytDateTime(t.receivedAt)} by ${t.receivedByLabel}` : ''}
      </p>
      {t.remark ? <p className="mt-1 text-sm">Remark: {t.remark}</p> : null}
      {t.status === 'sent' ? <p className="mt-1 text-sm font-medium">The goods are in transit: they are not counted at either outlet until they are received.</p> : null}
      {t.cancelReason ? <p className="mt-1 text-sm">Cancelled: {t.cancelReason}</p> : null}
      {t.cancelledAfterSend ? <p className="mt-1 text-sm">The goods were returned to {fromName}.</p> : null}
      {t.sendOverConfirmed ? <p className="mt-1 text-sm">Sent with more than {fromName} had on hand (confirmed).</p> : null}
      {t.receiveNote ? <p className="mt-1 text-sm">Receiving note: {t.receiveNote}</p> : null}
      {t.status === 'received' && t.lossSen > 0 ? <p className="mt-1 text-sm font-medium">Shortage written off: {formatRM(t.lossSen)}</p> : null}
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {overMessage ? (
        <div role="alert" className={`mt-2 ${errorBoxClass}`}>
          <p>{overMessage}</p>
          <div className="mt-2 flex gap-3">
            <Button variant="primary" disabled={busy} onClick={() => void send(true)}>Send anyway</Button>
            <Button onClick={() => setOverMessage(null)}>Do not send</Button>
          </div>
        </div>
      ) : null}

      <table className="mt-4 w-full max-w-4xl text-left text-sm">
        <thead><tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th className="text-right">Sent</th><th className="text-right">Received</th><th className="text-right">Short</th></tr></thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className="border-b border-line">
              <td className="py-2 font-medium">{l.description || labelOf(l.variantId)}</td>
              <td className="text-right">{formatTransferQty(l.qty, l.soldBy)}</td>
              <td className="text-right">{l.qtyReceived === null ? '' : formatTransferQty(l.qtyReceived, l.soldBy)}</td>
              <td className="text-right">{l.qtyShort > 0 ? formatTransferQty(l.qtyShort, l.soldBy) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {canEditTransfer(t.status) ? <Button onClick={onEdit}>Edit</Button> : null}
        {canSendTransfer(t.status) ? <Button variant="primary" disabled={busy} onClick={() => void send(false)}>Send</Button> : null}
        {canReceiveTransfer(t.status) ? <Button variant="primary" onClick={() => setReceiving((r) => !r)}>Receive</Button> : null}
        <Button onClick={() => setPrinting(true)}>Print view</Button>
      </div>
      {canCancelTransfer(t.status) ? (
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <Field label="Reason (optional)"><input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <Button disabled={busy} onClick={() => void cancel()}>{t.status === 'sent' ? 'Cancel and return the goods' : 'Cancel transfer'}</Button>
        </div>
      ) : null}

      {receiving && canReceiveTransfer(t.status) ? <ReceiveForm detail={detail} toName={toName} onDone={async () => { setReceiving(false); await reload(); }} /> : null}
    </section>
  );
}
