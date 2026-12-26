import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { parseRM } from '../../../domain/money';
import { Button } from '../../../ui';
import { applyAdvance, cancelPayment, METHODS, methodLabel, notGivenBack, recordPayment, spread, takeOffInvoice, unpaidInvoices, type CustomerDetail, type Method, type Receipt } from '../../services/booksAr';
import { useBoDeps } from '../BoDepsContext';
import { PromptDialog } from '../components/PromptDialog';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { newRequestId, useAction } from './ArShared';
import { BankSelect, useBankChoice } from './BankSelect';
import { money } from './common';
import type { FromDrawer } from '../../services/moneyBooks';
import { Choice, useDrawer } from './moneyCommon';

export function PaymentForm({ detail, today, onDone, onCancel }: { detail: CustomerDetail; today: string; onDone(): void; onCancel(): void }) {
  const deps = useBoDeps();
  const action = useAction();
  const [requestId] = useState(newRequestId);
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(today);
  const [method, setMethod] = useState<Method>('bank_transfer');
  const [reference, setReference] = useState('');
  const bank = useBankChoice();
  const toBank = method === 'bank_transfer' || method === 'cheque';
  // Null: share it out oldest first. Otherwise what the person typed against each invoice.
  const [chosen, setChosen] = useState<Record<string, string> | null>(null);
  const open = unpaidInvoices(detail);
  const amountSen = parseRM(amount);
  const auto = spread(amountSen ?? 0, open);
  const allocations = chosen === null
    ? auto
    : open.flatMap((i) => { const sen = parseRM(chosen[i.id] ?? ''); return sen ? [{ invoiceId: i.id, sen }] : []; });
  const used = allocations.reduce((n, a) => n + a.sen, 0);
  const cash = useDrawer(method === 'cash', 'in', amountSen, date, 'It did not go into the drawer (kept apart, counted as petty cash)');
  const shown = (id: string): string => {
    if (chosen) return chosen[id] ?? '';
    const sen = auto.find((a) => a.invoiceId === id)?.sen;
    return sen ? (sen / 100).toFixed(2) : '';
  };
  const change = (id: string, value: string) =>
    setChosen({ ...(chosen ?? Object.fromEntries(open.map((i) => [i.id, shown(i.id)]))), [id]: value });

  return (
    <Panel title={`Payment from ${detail.customer.name}`}>
      <div className="flex flex-col gap-3">
        {action.alert}
        <Field label="Amount received, RM"><input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field label="Date received"><input type="date" className={inputClass} max={today} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field label="How it was paid">
          <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as Method)}>
            {METHODS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </Field>
        {toBank ? <BankSelect label="Into which account?" banks={bank.banks} value={bank.bankId} onChange={bank.setBankId} /> : null}
        {cash.field}
        <Field label="Reference (cheque or transfer number)"><input className={inputClass} maxLength={60} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        {open.map((i) => (
          <Field key={i.id} label={`For ${i.number} (owes ${money(i.owedSen)}), RM`}>
            <input className={inputClass} inputMode="decimal" value={shown(i.id)} onChange={(e) => change(i.id, e.target.value)} />
          </Field>
        ))}
        {amountSen !== null && amountSen > used ? <p>{money(amountSen - used)} is kept as money paid in advance.</p> : null}
        {amountSen !== null && used > amountSen ? <p role="alert">The amounts against invoices add up to more than was received.</p> : null}
        {cash.missing ? <p className="text-sm font-semibold">{cash.missing}</p> : null}
        <div className="flex gap-2">
          <Button variant="primary" size="lg" disabled={action.busy || !!cash.missing || !amountSen || !date || used > amountSen}
            onClick={() => void action.run(async () => {
              await recordPayment(deps, { requestId, customerId: detail.customer.id, date: cash.day ?? date, method, reference, amountSen: amountSen!, allocations, bankId: toBank ? bank.bankId : null, drawer: cash.from, keptApart: cash.keptApart });
              onDone();
            })}>
            Save payment
          </Button>
          <Button size="lg" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </Panel>
  );
}

export function Payments({ detail, today, readOnly, onChange }: { detail: CustomerDetail; today: string; readOnly: boolean; onChange(): void }) {
  const deps = useBoDeps();
  const action = useAction();
  const [cancelling, setCancelling] = useState<Receipt | null>(null);
  const [requestId, setRequestId] = useState(newRequestId);
  const open = unpaidInvoices(detail);
  const act = async (work: () => Promise<unknown>) => {
    if (await action.run(async () => { await work(); })) {
      setRequestId(newRequestId());
      onChange();
    }
  };
  if (detail.receipts.length === 0) return null;
  return (
    <Panel title="Payments">
      {action.alert}
      <ul>
        {detail.receipts.map((r) => (
          <li key={r.id} className="border-t border-line py-2">
            <p>
              <strong>{money(r.amountSen)}</strong> on {formatDateDMY(r.date)}, {methodLabel(r.method)} ({r.number})
              {r.cancelled ? `. Cancelled ${formatDateDMY(r.cancelled)}: ${r.cancelReason}` : ''}
              {r.handedBack ? '. The money was given back.' : ''}
            </p>
            {!readOnly && r.handedBack ? (
              <Button variant="ghost" disabled={action.busy} onClick={() => void act(() => notGivenBack(deps, r.id))}>I did not give it back</Button>
            ) : null}
            {r.used.map((u) => (
              <p key={u.id} className="text-sm text-ink-2">
                {money(u.sen)} for {u.invoice}{' '}
                {!readOnly ? <Button variant="ghost" disabled={action.busy} onClick={() => void act(() => takeOffInvoice(deps, u.id))}>Take off {u.invoice}</Button> : null}
              </p>
            ))}
            {r.unusedSen > 0 ? <p className="text-sm">{money(r.unusedSen)} paid in advance</p> : null}
            {!readOnly && !r.cancelled ? (
              <div className="flex flex-wrap gap-2">
                {r.unusedSen > 0 ? open.map((i) => (
                  <Button key={i.id} disabled={action.busy} onClick={() => void act(() => applyAdvance(deps, r.id, i.id, Math.min(r.unusedSen, i.owedSen), requestId))}>
                    Use {money(Math.min(r.unusedSen, i.owedSen))} for {i.number}
                  </Button>
                )) : null}
                <Button variant="ghost" onClick={() => setCancelling(r)}>Cancel {r.number}</Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {cancelling?.askBack ? (
        <CancelCash key={cancelling.id} receipt={cancelling} today={today} busy={action.busy} onBack={() => setCancelling(null)}
          onCancelIt={async (why, back) => { const r = cancelling; setCancelling(null); await act(() => cancelPayment(deps, r.id, why, back)); }} />
      ) : cancelling ? (
        <PromptDialog title={`Cancel ${cancelling.number}? Use this for a mistake, a bounced cheque or money given back.`} label="Why" initial="" confirmLabel="Cancel the payment"
          onCancel={() => setCancelling(null)}
          onSubmit={async (why) => { const r = cancelling; setCancelling(null); await act(() => cancelPayment(deps, r.id, why)); }} />
      ) : null}
    </Panel>
  );
}

/** Cancelling cash received before the books started: whether it was handed back changes what is booked. */
function CancelCash({ receipt, today, busy, onBack, onCancelIt }: {
  receipt: Receipt;
  today: string;
  busy: boolean;
  onBack(): void;
  onCancelIt(why: string, back?: FromDrawer): Promise<void>;
}) {
  const [why, setWhy] = useState('');
  const [handed, setHanded] = useState<'no' | 'yes' | null>(null);
  // Cancelling is dated today: only a till record can be named, not an earlier closing.
  const drawer = useDrawer(handed === 'yes', 'out', receipt.amountSen, today, undefined, true);
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-line pt-2">
      <p className="font-semibold">Cancel {receipt.number}</p>
      <Field label="Why"><input className={inputClass} maxLength={300} value={why} onChange={(e) => setWhy(e.target.value)} /></Field>
      <Choice label="Did you hand the money back?" options={[['no', 'No, it never happened (a mistake)'], ['yes', 'Yes, I gave it back']]} value={handed} onChange={setHanded} />
      {drawer.field}
      {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
      <div className="flex gap-2">
        <Button variant="primary" disabled={busy || !!drawer.missing || why.trim() === '' || handed === null}
          onClick={() => void onCancelIt(why.trim(), handed === 'yes' ? { link: drawer.from.link } : undefined)}>
          Cancel the payment
        </Button>
        <Button onClick={onBack}>Back</Button>
      </div>
    </div>
  );
}
