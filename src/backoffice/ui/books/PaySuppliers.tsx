import { useCallback, useEffect, useRef, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { DateField } from '../../../shared/DateField';
import { Button, errorBoxClass } from '../../../ui';
import {
  dueBills, listPayments, METHOD_LABELS, newRequestId, paySupplier, undoPayment, type ApInfo, type Due, type PayMethod, type Payment,
} from '../../services/ap';
import { useDrawer } from './moneyCommon';
import { useBoDeps } from '../BoDepsContext';
import { dateBoxClass, Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { ApPage, headClass, rowClass, tableClass, useApInfo } from './apCommon';
import { BankSelect, useBankChoice } from './BankSelect';
import { money } from './common';
import { usePayPreset, type PayPreset } from './payPreset';

const AGES: Array<[keyof Due['aging'], string]> = [
  ['notDueSen', 'Not due yet'], ['d30Sen', '1 to 30 days late'], ['d60Sen', '31 to 60 days late'], ['d90Sen', '61 to 90 days late'],
  ['over90Sen', 'More than 90 days late'], ['totalSen', 'All you owe on bills'],
];

/** Bookkeeping > Pay suppliers: what is due and overdue, paying, and undoing a payment. */
export function PaySuppliers() {
  const { info, error, reload } = useApInfo();
  return (
    <ApPage title="Pay suppliers" intro="Bills still to pay, the oldest first. Record a payment after you have made it." info={info} error={error}>
      {info?.setUp ? <Pay info={info} onChanged={reload} /> : null}
    </ApPage>
  );
}

function Pay({ info, onChanged }: { info: ApInfo; onChanged(): Promise<void> }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [due, setDue] = useState<Due | null>(null);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [supplierId, setSupplierId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [preset, dropPreset] = usePayPreset();

  const load = useCallback(async () => {
    try {
      await Promise.all([dueBills(deps).then(setDue), listPayments(deps).then(setPayments)]);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!due) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const suppliers = [...new Map(due.bills.map((b) => [b.supplierId!, b.supplier]))];
  const changed = async () => {
    await load();
    await onChanged();
  };
  return (
    <>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      <Panel title="How late">
        <dl className="grid max-w-md grid-cols-2 gap-1 text-sm">
          {AGES.map(([k, label]) => (
            <div key={k} className="contents">
              <dt>{label}</dt>
              <dd className="text-right tabular-nums">{money(due.aging[k])}</dd>
            </div>
          ))}
        </dl>
        {due.unusedCreditSen > 0 ? <p className="mt-2 text-sm">You also have {money(due.unusedCreditSen)} of unused supplier credit.</p> : null}
      </Panel>

      {preset ? (
        <div role="status" className="max-w-2xl rounded-2xl border border-line bg-surface p-3 text-sm">
          <p className="font-semibold">
            {preset.kind === 'cash'
              ? `Paying a supplier with the ${money(preset.sen)} taken out of the drawer on ${formatDateDMY(preset.day)}.`
              : `Recording the ${money(preset.sen)} that left the bank on ${formatDateDMY(preset.day)}${preset.description ? ` (${preset.description})` : ''}.`}
          </p>
          <p>Choose the supplier and the bills it paid. If the bill is not entered yet, enter and approve it first.</p>
          <Button className="mt-1" onClick={dropPreset}>Forget this and pay something else</Button>
        </div>
      ) : null}
      {due.bills.length === 0 ? <p className="text-ink-2">Nothing to pay. Approved bills show here.</p> : (
        <table className={tableClass}>
          <thead><tr className={headClass}><th className="py-2">Pay by</th><th>Supplier</th><th>Bill</th><th className="text-right">Still to pay</th><th /></tr></thead>
          <tbody>
            {due.bills.map((b) => (
              <tr key={b.id} className={rowClass}>
                <td className="py-2">{formatDateDMY(b.dueDate ?? b.date)}{b.daysLate ? <span className="font-semibold"> ({b.daysLate} days late)</span> : null}</td>
                <td>{b.supplier}</td>
                <td>{b.number}</td>
                <td className="text-right tabular-nums">{money(b.owedSen)}</td>
                <td />
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {due.bills.length && !readOnly && info.available ? (
        <Panel title="Record a payment">
          <Field label="Who did you pay?">
            <select className={inputClass} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">Choose a supplier</option>
              {suppliers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </Field>
          {supplierId && due.bills.some((b) => b.supplierId === supplierId) ? (
            <PayForm
              key={`${supplierId}:${preset ? preset.kind : ''}`} info={info} due={due} supplierId={supplierId} preset={preset}
              onPaid={async () => { dropPreset(); await changed(); }}
            />
          ) : null}
        </Panel>
      ) : null}

      {payments.length ? (
        <Panel title="Payments recorded">
          <table className={tableClass}>
            <thead><tr className={headClass}><th className="py-2">Date</th><th>Supplier</th><th>How</th><th className="text-right">Amount</th><th /></tr></thead>
            <tbody>
              {payments.slice(0, 100).map((p) => <PaymentRow key={p.id} payment={p} onUndone={changed} />)}
            </tbody>
          </table>
        </Panel>
      ) : null}
    </>
  );
}

function PaymentRow({ payment: p, onUndone }: { payment: Payment; onUndone(): Promise<void> }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function undo() {
    setBusy(true);
    setError(null);
    try {
      await undoPayment(deps, p.id, reason.trim());
      setAsking(false);
      await onUndone();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <tr className={rowClass}>
      <td className="py-2">{formatDateDMY(p.date)}</td>
      <td>{p.supplier}<span className="block text-ink-2">{p.bills.map((b) => b.number).filter(Boolean).join(', ')}</span></td>
      <td>{METHOD_LABELS[p.method]} {p.reference}{p.bankName ? <span className="block text-ink-2">{p.bankName}</span> : null}</td>
      <td className="text-right tabular-nums">{money(p.totalSen)}</td>
      <td className="py-1 text-right">
        {p.status === 'undone' ? <span>Undone: {p.undoneReason}</span> : readOnly ? null : asking ? (
          <span className="flex flex-col items-end gap-1">
            <input aria-label="Why undo it?" placeholder="Why undo it?" className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} />
            <span className="flex gap-2">
              <Button variant="danger" disabled={busy || !reason.trim()} onClick={() => void undo()}>Undo the payment</Button>
              <Button onClick={() => setAsking(false)}>Keep it</Button>
            </span>
            {error ? <span role="alert" className={errorBoxClass}>{error}</span> : null}
          </span>
        ) : <Button onClick={() => setAsking(true)}>Undo</Button>}
      </td>
    </tr>
  );
}

/** Money already paid, shared over the bills in the order shown (the one due longest first). */
function share(bills: Due['bills'], sen: number): Record<string, number> {
  let left = sen;
  return Object.fromEntries(bills.map((b) => {
    const take = Math.min(left, b.owedSen);
    left -= take;
    return [b.id, take];
  }));
}

function PayForm({ info, due, supplierId, preset, onPaid }: {
  info: ApInfo; due: Due; supplierId: string; preset: PayPreset | null; onPaid(): Promise<void>;
}) {
  const deps = useBoDeps();
  const bills = due.bills.filter((b) => b.supplierId === supplierId);
  const supplier = info.suppliers.find((s) => s.id === supplierId);
  const requestId = useRef(newRequestId());
  const [amounts, setAmounts] = useState<Record<string, number | null>>(
    () => (preset ? share(bills, preset.sen) : Object.fromEntries(bills.map((b) => [b.id, b.owedSen]))),
  );
  const [method, setMethod] = useState<PayMethod>(preset?.kind === 'cash' ? 'cash_drawer' : 'bank');
  const [date, setDate] = useState(preset?.day ?? info.today);
  const bank = useBankChoice();
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const list = bills.map((b) => ({ billId: b.id, amountSen: amounts[b.id] ?? 0 })).filter((b) => b.amountSen > 0);
  const total = list.reduce((a, b) => a + b.amountSen, 0);
  // A statement line is recorded whole; cash from the drawer may pay part now.
  const wrongTotal = preset?.kind === 'bank' && total !== preset.sen;
  const drawer = useDrawer(method === 'cash_drawer' && preset?.kind !== 'cash', 'out', total || null, date);

  async function pay() {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await paySupplier(deps, {
        requestId: requestId.current, supplierId, method, date: drawer.day ?? date, reference: reference.trim(),
        drawer: method !== 'cash_drawer' ? {} : preset?.kind === 'cash' ? { link: preset.link } : drawer.from,
        bankId: method === 'cash_drawer' ? null : bank.bankId || null, bankLineId: preset?.kind === 'bank' ? preset.bankLineId : null, bills: list,
      });
      requestId.current = newRequestId();
      drawer.reset();
      setNote(`Recorded ${money(total)}.`);
      await onPaid();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 flex flex-col gap-3">
      {supplier?.accountNoMasked ? <p className="text-sm">Their account: {supplier.bankName} {supplier.accountNoMasked}</p> : null}
      {bills.map((b) => (
        <MoneyInput key={b.id} label={`Paying on bill ${b.number || formatDateDMY(b.date)} (still to pay ${money(b.owedSen)})`}
          value={amounts[b.id] ?? 0} onChange={(sen) => setAmounts((a) => ({ ...a, [b.id]: sen }))} />
      ))}
      <Field label="How was it paid?">
        <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value as PayMethod)}>
          {(Object.keys(METHOD_LABELS) as PayMethod[])
            .filter((m) => !preset || (preset.kind === 'cash') === (m === 'cash_drawer'))
            .map((m) => <option key={m} value={m}>{METHOD_LABELS[m]}</option>)}
        </select>
      </Field>
      {method === 'cash_drawer' ? (
        <>
          {preset?.kind === 'cash' || drawer.day ? null : <Field label="Date paid"><DateField value={date} onChange={setDate} max={info.today} className={dateBoxClass} /></Field>}
          {drawer.field}
        </>
      ) : (
        <>
          {preset?.kind === 'bank' ? null : (
            <>
              <Field label="Date paid"><DateField value={date} onChange={setDate} max={info.today} className={dateBoxClass} /></Field>
              <BankSelect label="Paid from which account?" banks={bank.banks} value={bank.bankId} onChange={bank.setBankId} />
            </>
          )}
          <Field label={method === 'cheque' ? 'Cheque number' : 'Bank reference'}><input className={inputClass} maxLength={80} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        </>
      )}
      {wrongTotal ? <p className="text-sm font-semibold">The amounts on the bills must add up to {money(preset.sen)}, as on the statement.</p> : null}
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
      <div>
        <Button variant="primary" size="lg" disabled={busy || !!drawer.missing || total <= 0 || wrongTotal} onClick={() => void pay()}>
          Record {money(total)} paid
        </Button>
      </div>
    </div>
  );
}
