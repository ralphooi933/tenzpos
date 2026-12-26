import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { parseRM } from '../../../domain/money';
import { Button } from '../../../ui';
import { E_INVOICE_NOTICE, invoiceHtml } from '../../services/arDocuments';
import { arInvoice, cancelInvoice, creditNote, deleteDraft, issueInvoice, qtyText, undoWriteOff, writeOff, type Customer, type Invoice } from '../../services/booksAr';
import { invoiceStock, type InvoiceStock } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { OutletPick, returnsFrom, ReturnFields, useOutlets } from './ArGoods';
import { InvoiceForm } from './ArInvoiceForm';
import { Back, newRequestId, PaperButtons, useAction, type Paper } from './ArShared';
import { money } from './common';

export const invoiceState = (i: { status: string; owedSen: number; dueDate: string | null }, today: string): string =>
  i.status === 'draft' ? 'Draft, not counted yet' : i.status === 'cancelled' ? 'Cancelled' : i.owedSen === 0 ? 'Settled'
    : i.dueDate && i.dueDate < today ? 'Overdue' : 'Unpaid';

export function InvoiceView({ id, customer, sstRateBp, today, isOwner, readOnly, output, onBack }: {
  id: string;
  customer: Customer;
  sstRateBp: number;
  today: string;
  isOwner: boolean;
  readOnly: boolean;
  output: Paper;
  onBack(): void;
}) {
  const deps = useBoDeps();
  const action = useAction();
  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [editing, setEditing] = useState(false);
  const [date, setDate] = useState(today);
  const [over, setOver] = useState(false);
  const [mode, setMode] = useState<'credit' | 'cancel' | 'writeoff' | null>(null);
  const [reason, setReason] = useState('');
  const [amount, setAmount] = useState('');
  const [requestId, setRequestId] = useState(newRequestId);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [stock, setStock] = useState<InvoiceStock[]>([]);
  const outlets = useOutlets();
  const [outletId, setOutlet] = useState('');
  const [allowShort, setAllowShort] = useState(false);
  const [back, setBack] = useState<Record<number, string>>({});
  const [keep, setKeep] = useState(false);

  const { run } = action;
  const load = useCallback(async () => {
    await Promise.all([arInvoice(deps, id).then(setInvoice), invoiceStock(deps, id).then(setStock)]);
  }, [deps, id]);
  useEffect(() => {
    void run(load);
  }, [run, load]);

  const act = (work: () => Promise<unknown>) => run(async () => {
    await work();
    setMode(null);
    setReason('');
    setAmount('');
    setBack({});
    setKeep(false);
    setRequestId(newRequestId());
    await load();
  });

  if (!invoice) return <div className="flex flex-col gap-3"><Back label="Back" onClick={onBack} />{action.alert ?? <p className="text-ink-2">Loading...</p>}</div>;
  if (editing) {
    return <InvoiceForm customer={customer} invoice={invoice} sstRateBp={sstRateBp} onCancel={() => setEditing(false)}
      onDone={() => { setEditing(false); void run(load); }} />;
  }
  const amountSen = parseRM(amount);

  return (
    <div className="flex flex-col gap-3">
      <Back label={customer.name} onClick={onBack} />
      <h2 className="text-xl font-bold">
        {invoice.number ?? 'Draft invoice'}: {invoiceState(invoice, today)}
      </h2>
      {action.alert}
      <Panel title="Invoice">
        <p>Billed to {invoice.buyer.name || invoice.customerName}</p>
        {invoice.issueDate ? <p>Dated {formatDateDMY(invoice.issueDate)}, due {formatDateDMY(invoice.dueDate!)}</p> : null}
        <ul className="mt-2">
          {invoice.lines.map((l, i) => (
            <li key={i} className="flex justify-between gap-3 border-t border-line py-1">
              <span>{l.description} ({qtyText(l.qtyMilli)} x {money(l.unitPriceSen)})</span>
              <span>{money(l.amountSen)}</span>
            </li>
          ))}
        </ul>
        <p className="mt-2">SST {money(invoice.sstSen)}. <strong>Total {money(invoice.totalSen)}</strong>{invoice.status === 'issued' ? `, still to pay ${money(invoice.owedSen)}` : ''}</p>
        {invoice.payments.filter((p) => !p.undone).map((p) => <p key={p.id}>Paid {money(p.sen)} on {formatDateDMY(p.date)} ({p.receipt})</p>)}
        {invoice.creditNotes.map((c) => <p key={c.id}>Credit note {c.number} {money(c.totalSen)}: {c.reason}</p>)}
        {invoice.writeOffs.filter((w) => !w.undone).map((w) => (
          <p key={w.id}>
            Written off {money(w.sen)}: {w.reason}{' '}
            {isOwner && !readOnly ? <Button variant="ghost" disabled={action.busy} onClick={() => void act(() => undoWriteOff(deps, w.id))}>Take the write-off back</Button> : null}
          </p>
        ))}
        <p className="mt-2 text-sm text-ink-2">{E_INVOICE_NOTICE}</p>
      </Panel>
      {invoice.status !== 'draft' ? <PaperButtons html={() => invoiceHtml(invoice)} title={invoice.number!} output={output} /> : null}

      {invoice.status === 'draft' && !readOnly ? (
        <Panel title="Finish this draft">
          <div className="flex flex-col gap-2">
            <p className="text-sm text-ink-2">Once issued it gets the next number and cannot be changed, only cancelled.</p>
            <Field label="Invoice date"><input type="date" className={inputClass} max={today} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
            {isOwner && customer.creditLimitSen !== null ? (
              <label className="flex min-h-12 items-center gap-2"><input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} />Allow this over their credit limit</label>
            ) : null}
            {stock.length ? (
              <>
                <p className="text-sm">Issuing takes {stock.map((s) => s.name).join(', ')} out of stock.</p>
                {stock.some((s) => !s.outletId) ? <OutletPick outlets={outlets} value={outletId} onChange={setOutlet} /> : null}
                <label className="flex min-h-12 items-center gap-2"><input type="checkbox" checked={allowShort} onChange={(e) => setAllowShort(e.target.checked)} />Go ahead even if the stock count is too low</label>
              </>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" size="lg" disabled={action.busy || !date} onClick={() => void act(() => issueInvoice(deps, invoice.id, invoice.version, date, over, { allowShort, outletId }))}>Issue invoice</Button>
              <Button size="lg" onClick={() => setEditing(true)}>Change</Button>
              <Button size="lg" onClick={() => setConfirmDelete(true)}>Delete draft</Button>
            </div>
          </div>
        </Panel>
      ) : null}

      {invoice.status === 'issued' && invoice.owedSen > 0 && !readOnly ? (
        <Panel title="Something wrong?">
          <div className="flex flex-col gap-2">
            {mode === null ? (
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => setMode('credit')}>Take some money off (credit note)</Button>
                <Button onClick={() => setMode('cancel')}>Cancel this invoice</Button>
                {isOwner ? <Button onClick={() => setMode('writeoff')}>Write off as a bad debt</Button> : null}
              </div>
            ) : (
              <>
                <p>
                  {mode === 'credit' ? 'For returns, a discount given afterwards or a mistake in the price.'
                    : mode === 'cancel' ? 'A credit note takes the whole invoice back. Its number stays used.'
                      : 'Use this when you no longer expect to be paid. It counts as a loss.'}
                </p>
                {mode === 'credit' ? <Field label="Amount to take off, RM (with SST)"><input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field> : null}
                {mode === 'credit' ? <ReturnFields rows={stock} typed={back} onChange={setBack} /> : null}
                {mode === 'cancel' && stock.some((s) => s.taken && s.stockQty > s.backQty) ? (
                  <label className="flex min-h-12 items-center gap-2"><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />The customer keeps the goods (do not put them back into stock)</label>
                ) : null}
                <Field label="Why"><input className={inputClass} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
                <div className="flex gap-2">
                  <Button variant="primary" disabled={action.busy || !reason.trim() || (mode === 'credit' && !amountSen)}
                    onClick={() => void act(() => mode === 'credit' ? creditNote(deps, invoice.id, amountSen!, reason, requestId, returnsFrom(stock, back))
                      : mode === 'cancel' ? cancelInvoice(deps, invoice.id, reason, requestId, keep) : writeOff(deps, invoice.id, reason, requestId))}>
                    Confirm
                  </Button>
                  <Button onClick={() => setMode(null)}>Back</Button>
                </div>
              </>
            )}
          </div>
        </Panel>
      ) : null}
      {confirmDelete ? (
        <ConfirmDialog title="Delete this draft?" body="It has no number yet, so nothing else changes." onCancel={() => setConfirmDelete(false)}
          onConfirm={async () => { setConfirmDelete(false); if (await run(async () => { await deleteDraft(deps, invoice.id); })) onBack(); }} />
      ) : null}
    </div>
  );
}
