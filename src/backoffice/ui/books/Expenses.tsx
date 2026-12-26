import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { toCsv } from '../../services/exportData';
import {
  cancelExpense, categoryLabel, CATEGORIES, listExpenses, monthlyExpenses, PAID_FROM, paidFromLabel, saveMonthly, skipMonth,
  stopMonthly, type Due, type Expense, type MoneyOverview, type PaidFrom,
} from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { PromptDialog } from '../components/PromptDialog';
import { money } from './common';
import { ExpenseForm } from './ExpenseForm';
import { Choice, Messages, MoneyPage, saveCsv, useAction, useLoad, useRequestId } from './moneyCommon';
import { ReceiptPhoto, WaitingReceipts } from './ReceiptPhoto';

export function Expenses() {
  return (
    <MoneyPage title="Expenses" intro="Rent, wages, bills and everything else the business pays for.">
      {({ overview, canWrite }) => <Body overview={overview} canWrite={canWrite} />}
    </MoneyPage>
  );
}

function Body({ overview, canWrite }: { overview: MoneyOverview; canWrite: boolean }) {
  const deps = useBoDeps();
  const [from, setFrom] = useState(`${overview.today.slice(0, 7)}-01`);
  const [to, setTo] = useState(overview.today);
  const list = useLoad(async () => (from && to ? listExpenses(deps, from, to) : []), `${from}-${to}`);
  const monthly = useLoad(() => monthlyExpenses(deps), 'monthly');
  const [paying, setPaying] = useState<Due | null>(null);
  const refresh = async () => {
    await Promise.all([list.reload(), monthly.reload()]);
  };
  const action = useAction();

  return (
    <>
      {monthly.data?.due.length ? (
        <Panel title="Due this month and last month">
          <ul className="flex flex-col gap-2">
            {monthly.data.due.map((d) => (
              <li key={`${d.id}-${d.month}`} className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 first:border-t-0 first:pt-0">
                <span>
                  <b>{categoryLabel(d.category)}</b> {d.payee ? `- ${d.payee}` : ''} {money(d.amountSen)} ({formatDateDMY(d.month).slice(3)})
                </span>
                <span className="flex gap-2">
                  <Button variant="primary" disabled={!canWrite} onClick={() => setPaying(d)}>Record it</Button>
                  <Button disabled={!canWrite || action.busy} onClick={() => void action.run(async () => { await skipMonth(deps, d.id, d.month); await monthly.reload(); })}>
                    Not this month
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {paying ? (
        <Panel title={`Record ${categoryLabel(paying.category)}`} action={<Button className="text-sm" onClick={() => setPaying(null)}>Close</Button>}>
          <ExpenseForm
            key={`${paying.id}-${paying.month}`}
            overview={overview}
            preset={{
              category: paying.category, amountSen: paying.amountSen, date: paying.date, paidFrom: paying.paidFrom, bankId: paying.bankId,
              payee: paying.payee, note: paying.note, recurringId: paying.id, recurringMonth: paying.month,
            }}
            disabled={!canWrite}
            onSaved={async () => {
              setPaying(null);
              await refresh();
            }}
          />
        </Panel>
      ) : (
        <Panel title="Add an expense">
          <ExpenseForm overview={overview} disabled={!canWrite} onSaved={refresh} />
        </Panel>
      )}
      <Messages error={list.error ?? monthly.error ?? action.error} />
      <ExpenseList rows={list.data} from={from} to={to} setFrom={setFrom} setTo={setTo} canWrite={canWrite} onChanged={refresh} />
      <MonthlyPanel overview={overview} rows={monthly.data?.rows ?? []} canWrite={canWrite} onChanged={monthly.reload} />
    </>
  );
}

function ExpenseList({
  rows, from, to, setFrom, setTo, canWrite, onChanged,
}: {
  rows: Expense[] | null;
  from: string;
  to: string;
  setFrom(v: string): void;
  setTo(v: string): void;
  canWrite: boolean;
  onChanged(): Promise<void>;
}) {
  const deps = useBoDeps();
  const [cancelling, setCancelling] = useState<Expense | null>(null);
  const action = useAction();
  const [version, setVersion] = useState(0);
  const added = () => {
    setVersion((v) => v + 1);
    void onChanged();
  };
  const live = (rows ?? []).filter((r) => !r.cancelled);
  const total = live.reduce((a, r) => a + r.amountSen, 0);
  const csv = () =>
    saveCsv(
      `expenses-${from}-to-${to}.csv`,
      toCsv(
        (rows ?? []).map((r) => ({
          date: r.date, kind: categoryLabel(r.category), amount: r.amountSen / 100, from: paidFromLabel(r.paidFrom), payee: r.payee,
          note: r.note, cancelled: r.cancelled ? `Cancelled: ${r.cancelReason ?? ''}` : '',
        })),
        [
          { key: 'date', header: 'Date' }, { key: 'kind', header: 'What for' }, { key: 'amount', header: 'Amount (RM)', money: true },
          { key: 'from', header: 'Paid from' }, { key: 'payee', header: 'Paid to' }, { key: 'note', header: 'Note' },
          { key: 'cancelled', header: 'Cancelled' },
        ],
      ),
    );
  return (
    <Panel title="Expenses" action={<Button className="text-sm" disabled={!rows?.length} onClick={() => void action.run(csv)}>Spreadsheet</Button>}>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From">
          <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <p className="pb-2 font-bold">Total {money(total)}</p>
      </div>
      <Messages error={action.error} />
      <WaitingReceipts version={version} onSent={() => void onChanged()} />
      {rows && rows.length === 0 ? <p className="mt-2 text-ink-2">Nothing recorded for these days.</p> : null}
      <ul className="mt-2">
        {(rows ?? []).map((r) => (
          <li key={r.id} className={`flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 ${r.cancelled ? 'text-ink-3' : ''}`}>
            <span>
              <b className={r.cancelled ? 'line-through' : ''}>{categoryLabel(r.category)} {money(r.amountSen)}</b>
              <span className="block text-sm">
                {formatDateDMY(r.date)}, {paidFromLabel(r.paidFrom).toLowerCase()}
                {r.payee ? `, to ${r.payee}` : ''}
                {r.note ? ` - ${r.note}` : ''}
              </span>
              {r.cancelled ? <span className="block text-sm">Cancelled: {r.cancelReason}</span> : null}
            </span>
            {!r.cancelled && canWrite ? <Button className="text-sm" onClick={() => setCancelling(r)}>Cancel it</Button> : null}
            <ReceiptPhoto expenseId={r.id} hasPhoto={!!r.photoId} canAdd={canWrite && !r.cancelled} onAdded={added} />
          </li>
        ))}
      </ul>
      {cancelling ? <CancelDialog what={`${categoryLabel(cancelling.category)} ${money(cancelling.amountSen)}`}
        onClose={() => setCancelling(null)}
        onCancel={(reason) =>
          void action.run(async () => {
            await cancelExpense(deps, cancelling.id, reason);
            await onChanged();
          })
        } /> : null}
    </Panel>
  );
}

/** A record is cancelled with a reason, never deleted. */
export function CancelDialog({ what, onClose, onCancel }: { what: string; onClose(): void; onCancel(reason: string): void }) {
  return (
    <PromptDialog
      title={`Cancel ${what}?`}
      label="Why?"
      initial=""
      confirmLabel="Cancel it"
      onSubmit={(reason) => {
        onClose();
        onCancel(reason);
      }}
      onCancel={onClose}
    />
  );
}

function MonthlyPanel({
  overview, rows, canWrite, onChanged,
}: {
  overview: MoneyOverview;
  rows: Array<{ id: string; category: string; amountSen: number; day: number; paidFrom: PaidFrom; payee: string }>;
  canWrite: boolean;
  onChanged(): Promise<void>;
}) {
  const deps = useBoDeps();
  const [category, setCategory] = useState('rent');
  const [amount, setAmount] = useState<number | null>(null);
  const [day, setDay] = useState('1');
  const [paidFrom, setPaidFrom] = useState<PaidFrom>('bank');
  const [payee, setPayee] = useState('');
  const [round, setRound] = useState(0);
  const [requestId, next] = useRequestId({ category, amount, day, paidFrom, payee });
  const action = useAction();
  const add = () =>
    action.run(async () => {
      await saveMonthly(deps, {
        requestId, category, amountSen: amount!, day: Number(day), paidFrom, bankId: paidFrom === 'bank' ? (overview.banks[0]?.id ?? null) : null,
        payee, note: '',
      });
      next();
      setAmount(null);
      setPayee('');
      setRound((n) => n + 1);
      await onChanged();
    });
  return (
    <Panel title="Every month">
      <p className="text-sm text-ink-2">For rent and other regular payments. You are reminded each month; nothing is recorded until you say so.</p>
      <ul className="mt-2">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2">
            <span>{categoryLabel(r.category)} {money(r.amountSen)}, day {r.day}{r.payee ? `, to ${r.payee}` : ''}</span>
            {canWrite ? (
              <Button className="text-sm" disabled={action.busy} onClick={() => void action.run(async () => { await stopMonthly(deps, r.id); await onChanged(); })}>
                Stop reminding
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {canWrite ? (
        <div className="mt-2 flex flex-col gap-3">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Monthly kind">
              <select className={inputClass} value={category} onChange={(e) => setCategory(e.target.value)}>
                {CATEGORIES.map(([k, label]) => (
                  <option key={k} value={k}>{label}</option>
                ))}
              </select>
            </Field>
            <MoneyInput key={round} label="Monthly amount (RM)" value={amount} onChange={setAmount} />
            <Field label="Day of the month">
              <input type="number" min={1} max={31} className={inputClass} value={day} onChange={(e) => setDay(e.target.value)} />
            </Field>
            <Field label="Monthly paid to (optional)">
              <input className={inputClass} maxLength={80} value={payee} onChange={(e) => setPayee(e.target.value)} />
            </Field>
          </div>
          <Choice label="Usually paid from" options={PAID_FROM} value={paidFrom} onChange={setPaidFrom} />
          <Messages error={action.error} />
          <Button className="self-start" disabled={action.busy || !amount || !(Number(day) >= 1 && Number(day) <= 31)} onClick={() => void add()}>
            Add a monthly reminder
          </Button>
        </div>
      ) : null}
    </Panel>
  );
}
