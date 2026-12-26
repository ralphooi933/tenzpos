import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import {
  approveBill, cancelBill, discardDraft, getBill, listBills, METHOD_LABELS, newRequestId, spendCredit,
  type ApInfo, type Bill, type BillDetail, type PayMethod,
} from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { BillForm } from './BillForm';
import { BillPhotos } from './BillPhotos';
import { money } from './common';

/** One bill or credit note: what it says, what to check before approving, and what has been paid. */
export function BillView({ info, id, onGone, onSupplierAdded }: {
  info: ApInfo; id: string; onGone(): void; onSupplierAdded(): Promise<void>;
}) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [bill, setBill] = useState<BillDetail | null>(null);
  const [unpaid, setUnpaid] = useState<Bill[]>([]);
  const [apply, setApply] = useState<Record<string, number | null>>({});
  const [checks, setChecks] = useState({ own: false, duplicate: false, difference: false });
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creditRequest, setCreditRequest] = useState(newRequestId);

  const load = useCallback(async () => {
    const b = await getBill(deps, id);
    setBill(b);
    if (b.kind === 'credit' && b.supplierId && info.canApprove) {
      setUnpaid((await listBills(deps, 'unpaid', 0, b.supplierId)).rows);
    }
  }, [deps, id, info.canApprove]);
  useEffect(() => {
    load().catch((e: unknown) => setError(messageOf(e)));
  }, [load]);

  async function run(action: () => Promise<unknown>, after: () => unknown = load) {
    setBusy(true);
    setError(null);
    try {
      await action();
      await after();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!bill) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  if (editing) {
    return <BillForm info={info} kind={bill.kind} draft={bill} onSupplierAdded={onSupplierAdded}
      onSaved={() => { setEditing(false); setChecks({ own: false, duplicate: false, difference: false }); void run(async () => undefined); }} />;
  }
  const word = bill.kind === 'credit' ? 'credit note' : 'bill';
  const draft = bill.status === 'draft';
  const left = bill.totalSen - bill.settledSen;
  const applied = unpaid.map((b) => ({ billId: b.id, amountSen: apply[b.id] ?? 0 })).filter((a) => a.amountSen > 0);
  const selfBlocked = bill.enteredByMe && !info.isOwner;
  const needed = (bill.enteredByMe && !checks.own) || (bill.duplicates.length > 0 && !checks.duplicate) || (bill.match.differs && !checks.difference);
  const tick = (key: keyof typeof checks, label: string) => (
    <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
      <input type="checkbox" className="size-5" checked={checks[key]} onChange={(e) => setChecks((c) => ({ ...c, [key]: e.target.checked }))} />
      {label}
    </label>
  );
  const creditRows = unpaid.map((b) => (
    <MoneyInput key={b.id} label={`Take off bill ${b.number || formatDateDMY(b.date)} (still to pay ${money(b.owedSen)})`}
      value={apply[b.id] ?? 0} onChange={(sen) => setApply((a) => ({ ...a, [b.id]: sen }))} />
  ));

  return (
    <div className="flex max-w-3xl flex-col gap-3">
      <Panel title={`${bill.kind === 'credit' ? 'Credit note' : 'Bill'} ${bill.number}`}>
        <dl className="grid grid-cols-2 gap-1 text-sm">
          <dt>Supplier</dt><dd>{bill.supplier || 'Not chosen yet'}</dd>
          <dt>Date</dt><dd>{formatDateDMY(bill.date)}</dd>
          {bill.dueDate ? <><dt>Pay by</dt><dd>{formatDateDMY(bill.dueDate)}</dd></> : null}
          <dt>Total</dt><dd className="font-bold">{money(bill.totalSen)}</dd>
          <dt>SST in it</dt><dd>{money(bill.sstSen)}</dd>
          {bill.einvoiceUuid ? <><dt>E-invoice UUID</dt><dd className="break-all">{bill.einvoiceUuid}</dd></> : null}
          {bill.note ? <><dt>Note</dt><dd>{bill.note}</dd></> : null}
          <dt>Entered by</dt><dd>{bill.enteredBy}</dd>
          {bill.approvedBy ? <><dt>Approved by</dt><dd>{bill.approvedBy}{bill.selfApproved ? ' (entered and approved by the same person)' : ''}</dd></> : null}
          {bill.status === 'cancelled' ? <><dt>Cancelled because</dt><dd>{bill.cancelReason}</dd></> : null}
        </dl>
        {bill.bookedOnStart ? (
          <p role="status" className="mt-2 text-sm font-semibold">
            This bill is dated before your books start, but goods on it arrived after. It is booked on the start date.
            {bill.openingSen ? ` ${money(bill.openingSen)} of it is for goods that arrived earlier: include that amount in the opening balance "money you owe suppliers".` : ''}
          </p>
        ) : null}
        {bill.lines.length ? (
          <ul className="mt-2 text-sm">
            {bill.lines.map((l, i) => <li key={i}>{l.account}: {money(l.amountSen)}</li>)}
          </ul>
        ) : null}
      </Panel>

      {bill.match.items.length || bill.match.differs ? (
        <Panel title="Against what was ordered and received">
          <ul className="text-sm">
            {bill.match.items.map((i) => (
              <li key={i.poLineId} className={i.qtyDiffers || i.priceDiffers ? 'font-semibold' : ''}>
                {i.description}: ordered {i.orderedQty} at {money(i.orderCostSen)}, received {i.receivedQty} at {money(i.receivedCostSen)}, billed {i.billedQty} at {money(i.billedCostSen)}
                {i.qtyDiffers ? '. Quantity differs' : ''}{i.priceDiffers ? '. Price differs' : ''}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-sm">The total differs from the deliveries and lines by {money(bill.match.differenceSen)}.</p>
        </Panel>
      ) : null}

      {bill.paid.length ? (
        <Panel title={bill.kind === 'credit' ? 'Where it was used' : 'Paid so far'}>
          <ul className="text-sm">
            {bill.paid.map((p, i) => (
              <li key={i}>
                {formatDateDMY(p.date)}: {money(p.amountSen)} {bill.kind === 'credit' ? '' : p.how === 'credit' ? `credit note ${p.number}` : METHOD_LABELS[p.how as PayMethod]}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <BillPhotos billId={bill.id} draft={draft} canAccept={info.canApprove} />

      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}

      {draft && !readOnly ? (
        <Panel title="Check against the paper">
          {bill.duplicates.length ? (
            <div role="alert" className="text-sm">
              <p className="font-semibold">This may already be entered:</p>
              <ul>
                {bill.duplicates.map((d) => (
                  <li key={d.id}>{d.supplier} {d.number}, {formatDateDMY(d.date)}, {money(d.totalSen)} ({d.why === 'number' ? 'same number' : 'same total and date'})</li>
                ))}
              </ul>
            </div>
          ) : null}
          {info.canApprove && !selfBlocked ? (
            <>
              {bill.kind === 'credit' && unpaid.length ? <div className="grid gap-2">{creditRows}</div> : null}
              {bill.enteredByMe ? tick('own', 'I entered this myself and have checked it against the paper') : null}
              {bill.duplicates.length ? tick('duplicate', 'It is not a double entry') : null}
              {bill.match.differs ? tick('difference', 'I accept the difference from what was ordered and received') : null}
            </>
          ) : (
            <p className="text-sm">{selfBlocked ? 'You entered this one, so another manager or the owner must approve it.' : 'A manager or the owner approves it.'}</p>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            {info.canApprove && !selfBlocked ? (
              <Button variant="primary" size="lg" disabled={busy || needed}
                onClick={() => void run(() => approveBill(deps, bill.id, bill.version, { ...checks, apply: applied }))}>
                Approve this {word}
              </Button>
            ) : null}
            <Button size="lg" disabled={busy} onClick={() => setEditing(true)}>Change it</Button>
            <Button size="lg" disabled={busy} onClick={() => void run(() => discardDraft(deps, bill.id), onGone)}>Throw this draft away</Button>
          </div>
        </Panel>
      ) : null}

      {bill.status === 'approved' && info.canApprove && !readOnly ? (
        <>
          {bill.kind === 'credit' && left > 0 && unpaid.length ? (
            <Panel title={`Use the ${money(left)} that is left`}>
              <div className="grid gap-2">{creditRows}</div>
              <Button className="mt-2" variant="primary" disabled={busy || applied.length === 0}
                onClick={() => void run(async () => { await spendCredit(deps, bill.id, creditRequest, applied); setCreditRequest(newRequestId()); setApply({}); })}>
                Use the credit
              </Button>
            </Panel>
          ) : null}
          <Panel title={`Cancel this ${word}`}>
            <p className="text-sm text-ink-2">Only if it was wrong. It stays on record and the books are reversed. Payments on a bill must be undone first.</p>
            <Field label="Why is it cancelled?"><input className={inputClass} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
            <Button className="mt-2" variant="danger" disabled={busy || !reason.trim()} onClick={() => void run(() => cancelBill(deps, bill.id, reason.trim()))}>
              Cancel the {word}
            </Button>
          </Panel>
        </>
      ) : null}
    </div>
  );
}
