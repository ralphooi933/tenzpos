import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import type { PreparedPhoto } from '../../../shared/billPhoto';
import { BillPhotoPicker, type Prepare } from '../../../shared/BillPhotoPicker';
import { parseReceipt } from '../../../shared/billText';
import { CHECK_FIRST, FromPhoto, useFromPhoto } from '../../../shared/FromPhoto';
import type { Read } from '../../../shared/readText';
import { Button } from '../../../ui';
import {
  addExpense, CATEGORIES, PAID_FROM, type MoneyOverview, type PaidFrom, type TillLink,
} from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { BankSelect } from './BankSelect';
import { money } from './common';
import { useShop } from '../ShopContext';
import { keepReceipt } from './ReceiptPhoto';
import { Choice, useDrawer, Messages, useAction, useRequestId } from './moneyCommon';

export interface ExpensePreset {
  category?: string;
  amountSen?: number;
  date?: string;
  paidFrom?: PaidFrom;
  bankId?: string | null;
  payee?: string;
  note?: string;
  /** From "Drawer money to explain": paid from the drawer, and this is the till record it was. */
  link?: TillLink;
  /** A line of a bank statement: the amount, day and source are fixed. */
  bankLineId?: string;
  recurringId?: string;
  recurringMonth?: string;
}

export function ExpenseForm({
  overview, preset = {}, eventId, categories, onSaved, disabled = false, prepare, read,
}: {
  prepare?: Prepare;
  read?: Read;
  overview: MoneyOverview;
  preset?: ExpensePreset;
  eventId?: string;
  /** Only these kinds are offered (an event has fewer). */
  categories?: string[];
  onSaved(): void | Promise<void>;
  disabled?: boolean;
}) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const fixed = !!(preset.link || preset.bankLineId);
  const banks = overview.banks.filter((b) => b.active);
  const kinds = CATEGORIES.filter(([k]) => !categories || categories.includes(k));
  const [category, setCategory] = useState(preset.category ?? '');
  const [amount, setAmount] = useState<number | null>(preset.amountSen ?? null);
  const [date, setDate] = useState(preset.date ?? overview.today);
  const [paidFrom, setPaidFrom] = useState<PaidFrom | null>(preset.link ? 'drawer' : preset.bankLineId ? 'bank' : (preset.paidFrom ?? null));
  const [bankId, setBankId] = useState(preset.bankId ?? banks[0]?.id ?? '');
  const [payee, setPayee] = useState(preset.payee ?? '');
  const [note, setNote] = useState(preset.note ?? '');
  const [photo, setPhoto] = useState<PreparedPhoto | null>(null);
  const [round, setRound] = useState(0);
  const [adding, setAdding] = useState(false);
  // What came with the form (a till cash-out, a bank line, a repeating expense) is not the photo's to change.
  const given = (): Array<'payee' | 'date' | 'amount'> => [
    ...(preset.payee ? ['payee' as const] : []), ...(preset.date ? ['date' as const] : []), ...(preset.amountSen ? ['amount' as const] : []),
  ];
  const from = useFromPhoto(given());

  function addReceipt(p: PreparedPhoto, text?: string) {
    setPhoto(p);
    if (!text) return;
    const guess = parseReceipt(text, overview.today);
    from.fill('payee', guess.payee, setPayee);
    if (fixed) return;
    from.fill('date', guess.date, setDate);
    from.fill('amount', guess.amountSen, setAmount);
  }
  const onlyCost = !!overview.eventCostsOnly;
  const drawer = useDrawer(!preset.link && paidFrom === 'drawer', 'out', amount, date);
  const values = { category, amount, date: drawer.day ?? date, paidFrom, bankId, payee, note, from: drawer.from, preset };
  const [requestId, next] = useRequestId(values);
  const { busy, error, note: said, run } = useAction();
  const ready = !disabled && !busy && !drawer.missing && category !== '' && (values.amount ?? 0) > 0 && paidFrom !== null && values.date !== '' && !adding && !from.any;

  const save = () =>
    run(async () => {
      const saved = await addExpense(deps, {
        requestId,
        date: values.date,
        amountSen: values.amount!,
        category,
        paidFrom: paidFrom!,
        bankId: paidFrom === 'bank' && !onlyCost ? bankId : null,
        payee,
        note,
        drawer: preset.link ? { link: preset.link } : drawer.from,
        eventId,
        recurringId: preset.recurringId,
        recurringMonth: preset.recurringMonth,
        bankLineId: preset.bankLineId,
      });
      if (photo) await keepReceipt(deps, saved.id, photo, shopId);
      setPhoto(null);
      next();
      setRound((n) => n + 1);
      setAmount(preset.amountSen ?? null);
      setCategory(preset.category ?? '');
      setPayee(preset.payee ?? '');
      setNote(preset.note ?? '');
      drawer.reset();
      setDate(preset.date ?? overview.today);
      from.reset(given());
      await onSaved();
      return 'Saved.';
    });

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void save();
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label="What was it for?">
          <select className={`${inputClass} min-h-11`} value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">Choose...</option>
            {kinds.map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </Field>
        {fixed ? (
          <p className="pb-2 text-lg font-bold">
            {money(values.amount ?? 0)} on {formatDateDMY(values.date)}
          </p>
        ) : (
          <>
            <div>
              <MoneyInput key={round} label="Amount (RM)" value={amount} onChange={(v) => { from.typed('amount'); setAmount(v); }} />
              <FromPhoto show={from.has('amount')} name="amount" onRight={() => from.right('amount')} />
            </div>
            <div>
              <Field label="Date">
                <input type="date" className={inputClass} max={overview.today} value={date} onChange={(e) => { from.typed('date'); setDate(e.target.value); }} />
              </Field>
              <FromPhoto show={from.has('date')} name="date" onRight={() => from.right('date')} />
            </div>
          </>
        )}
      </div>
      {fixed ? null : <Choice label="Paid from" options={PAID_FROM.filter(([k]) => k !== 'own' || overview.canOwnerMoney !== false)} value={paidFrom} onChange={setPaidFrom} />}
      {paidFrom === 'bank' && !onlyCost && !preset.bankLineId ? <BankSelect label="Which account?" banks={banks} value={bankId} onChange={setBankId} /> : null}
      {drawer.field}
      <div className="flex flex-wrap gap-3">
        <div>
          <Field label="Paid to (optional)">
            <input className={inputClass} maxLength={80} value={payee} onChange={(e) => { from.typed('payee'); setPayee(e.target.value); }} />
          </Field>
          <FromPhoto show={from.has('payee')} name="name paid" onRight={() => from.right('payee')} />
        </div>
        <Field label="Note (optional)">
          <input className={inputClass} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
      </div>
      <div>
        {onlyCost ? null : <BillPhotoPicker key={round} label="Photo of the receipt (optional)" keepLabel="Keep it anyway" prepare={prepare} read={read} onBusy={setAdding} onPhoto={addReceipt} />}
        {from.any ? <p className="text-sm font-semibold">{CHECK_FIRST}</p> : null}
        <p className="text-xs text-ink-3">Keep the paper receipt too. Records like this are kept for 7 years.</p>
      </div>
      <Messages error={error} note={said} />
      {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
      <Button type="submit" variant="primary" size="lg" disabled={!ready} className="self-start">Save expense</Button>
    </form>
  );
}
