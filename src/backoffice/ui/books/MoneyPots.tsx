import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import {
  addBankAccount, addMove, bankLabel, cancelMove, editBankAccount, listMoves, closedShifts, type MoneyOverview, type Pot,
} from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { Panel } from '../components/Panel';
import { BankSelect } from './BankSelect';
import { money } from './common';
import { CancelDialog } from './Expenses';
import { Choice, useDrawer, Messages, MoneyPage, useAction, useLoad, useRequestId } from './moneyCommon';

export function MoneyPots() {
  return (
    <MoneyPage title="Bank and petty cash" intro="Where the money is, and what you moved between the drawer, petty cash and the bank.">
      {({ overview, canWrite, reload }) => <Body overview={overview} canWrite={canWrite} reload={reload} />}
    </MoneyPage>
  );
}

type Props = { overview: MoneyOverview; canWrite: boolean; reload(): Promise<void> };

function Body({ overview, canWrite, reload }: Props) {
  const [version, setVersion] = useState(0);
  const changed = async () => {
    setVersion((n) => n + 1);
    await reload();
  };
  const pots = overview.pots;
  return (
    <>
      {pots ? (
        <Panel title="Where the money is, according to the books">
          <dl className="grid gap-3 sm:grid-cols-3">
            <Figure label="In the drawer and on hand" sen={pots.cashSen} />
            <Figure label="Petty cash" sen={pots.pettySen} />
            {overview.banks.length === 0 ? <Figure label="Bank" sen={pots.mainBankSen} /> : null}
            {overview.banks.map((b) => (
              <Figure key={b.id} label={bankLabel(b)} sen={b.balanceSen ?? 0} />
            ))}
            {pots.card_clearingSen ? <Figure label="Card money not yet in the bank" sen={pots.card_clearingSen} /> : null}
            {pots.ewallet_clearingSen ? <Figure label="E-wallet and DuitNow not yet in the bank" sen={pots.ewallet_clearingSen} /> : null}
            {pots.other_clearingSen ? <Figure label="Other payments not yet in the bank" sen={pots.other_clearingSen} /> : null}
          </dl>
        </Panel>
      ) : (
        <p>Balances are shown once bookkeeping is started. <a className="underline" href="#/books">Start it on the Overview screen.</a></p>
      )}
      <Banks overview={overview} canWrite={canWrite} reload={changed} />
      <BankShift overview={overview} canWrite={canWrite} reload={changed} key={`shift-${version}`} />
      <Settle overview={overview} canWrite={canWrite} reload={changed} />
      <MoveMoney overview={overview} canWrite={canWrite} reload={changed} />
      <History overview={overview} canWrite={canWrite} reload={changed} key={`history-${version}`} />
    </>
  );
}

function Figure({ label, sen }: { label: string; sen: number }) {
  return (
    <div>
      <dt className="text-sm text-ink-2">{label}</dt>
      <dd className="text-lg font-bold">{money(sen)}</dd>
    </div>
  );
}

function Banks({ overview, canWrite, reload }: Props) {
  const deps = useBoDeps();
  const [name, setName] = useState('');
  const [bankName, setBankName] = useState('');
  const [number, setNumber] = useState('');
  const [requestId, next] = useRequestId({ name, bankName, number });
  const action = useAction();
  return (
    <Panel title="Bank accounts">
      {overview.banks.length === 0 ? <p className="text-ink-2">Add the account your business money goes into.</p> : null}
      <ul>
        {overview.banks.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 first:border-t-0">
            <span>
              {bankLabel(b)}
              {b.bankName ? `, ${b.bankName}` : ''}
              {b.main ? ' (bank transfers from customers go here)' : ''}
              {b.active ? '' : ' (closed)'}
            </span>
            {canWrite ? (
              <Button
                className="text-sm"
                disabled={action.busy}
                onClick={() => void action.run(async () => { await editBankAccount(deps, b, b.name, !b.active); await reload(); })}
              >
                {b.active ? 'Mark as closed' : 'Use again'}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {canWrite ? (
        <form
          className="mt-2 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void action.run(async () => {
              await addBankAccount(deps, requestId, name, bankName, number);
              next();
              setName('');
              setBankName('');
              setNumber('');
              await reload();
            });
          }}
        >
          <Field label="Account name">
            <input className={inputClass} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Bank">
            <input className={inputClass} maxLength={60} value={bankName} onChange={(e) => setBankName(e.target.value)} />
          </Field>
          <Field label="Account number (only the last 4 digits are kept)">
            <input className={inputClass} inputMode="numeric" maxLength={40} value={number} onChange={(e) => setNumber(e.target.value)} />
          </Field>
          <Button type="submit" disabled={action.busy || name.trim() === ''}>Add bank account</Button>
        </form>
      ) : null}
      <Messages error={action.error} />
    </Panel>
  );
}

function BankShift({ overview, canWrite, reload }: Props) {
  const deps = useBoDeps();
  const { data, error, reload: again } = useLoad(() => closedShifts(deps), 'shifts');
  const banks = overview.banks.filter((b) => b.active);
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [edit, setEdit] = useState<Record<string, number | null>>({});
  const [requestId] = useRequestId({ edit, bankId });
  const action = useAction();
  const rows = (data ?? []).filter((s) => s.suggestSen > 0);
  if (data && rows.length === 0) return null;
  return (
    <Panel title="Bank the cash from a shift">
      <p className="text-sm text-ink-2">The amount suggested is what was counted less the float left in the drawer for the next shift. Change it to what you banked.</p>
      <BankSelect banks={banks} value={bankId} onChange={setBankId} label="Into which account?" />
      <Messages error={error ?? action.error} />
      <ul className="mt-2">
        {rows.map((s) => {
          const amount = s.id in edit ? edit[s.id]! : s.suggestSen;
          return (
            <li key={s.id} className="flex flex-wrap items-end justify-between gap-3 border-t border-line py-2">
              <span className="pb-2">Shift closed {formatDateDMY(s.day)}{s.outlet ? ` at ${s.outlet}` : ''}, counted {money(s.countedSen)}</span>
              <span className="flex items-end gap-2">
                <MoneyInput label={`Banked from ${formatDateDMY(s.day)} (RM)`} value={amount} onChange={(v) => setEdit((e) => ({ ...e, [s.id]: v }))} />
                <Button
                  disabled={!canWrite || action.busy || !amount}
                  onClick={() =>
                    void action.run(async () => {
                      await addMove(deps, { requestId: `${requestId}-${s.id}`, date: s.day, amountSen: amount!, from: 'cash', to: 'bank', toBankId: bankId, drawer: { afterShiftId: s.id } });
                      setEdit(({ [s.id]: _done, ...rest }) => rest);
                      await again();
                      await reload();
                    })
                  }
                >
                  Banked
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

type Clearing = 'card_clearing' | 'ewallet_clearing' | 'other_clearing';

function Settle({ overview, canWrite, reload }: Props) {
  const deps = useBoDeps();
  const banks = overview.banks.filter((b) => b.active);
  const [source, setSource] = useState<Clearing>('card_clearing');
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [arrived, setArrived] = useState<number | null>(null);
  const [fee, setFee] = useState<number | null>(0);
  const [date, setDate] = useState(overview.today);
  const [round, setRound] = useState(0);
  const [requestId, next] = useRequestId({ source, bankId, arrived, fee, date });
  const action = useAction();
  const save = () =>
    action.run(async () => {
      await addMove(deps, {
        requestId, date, amountSen: arrived! + (fee ?? 0), feeSen: fee ?? 0, from: source, to: 'bank', toBankId: bankId,
      });
      next();
      setArrived(null);
      setFee(0);
      setRound((n) => n + 1);
      await reload();
      return 'Saved.';
    });
  return (
    <Panel title="Card or e-wallet money reached the bank">
      <Choice
        label="Which money?"
        options={[['card_clearing', 'Card'], ['ewallet_clearing', 'E-wallet or DuitNow'], ['other_clearing', 'Other']]}
        value={source}
        onChange={setSource}
      />
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <BankSelect banks={banks} value={bankId} onChange={setBankId} label="Into which account?" />
        <MoneyInput key={`a${round}`} label="Amount that reached the bank (RM)" value={arrived} onChange={setArrived} />
        <MoneyInput key={`f${round}`} label="Fee they took off (RM)" value={fee} onChange={setFee} />
        <Field label="Day it arrived">
          <input type="date" className={inputClass} max={overview.today} value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Button variant="primary" disabled={!canWrite || action.busy || !arrived || fee === null || !date} onClick={() => void save()}>
          Save
        </Button>
      </div>
      <Messages error={action.error} note={action.note} />
    </Panel>
  );
}

type Place = 'cash' | 'petty' | 'bank' | 'owner' | 'opening';

function MoveMoney({ overview, canWrite, reload }: Props) {
  const deps = useBoDeps();
  const banks = overview.banks.filter((b) => b.active);
  const [from, setFrom] = useState<Place | null>(null);
  const [to, setTo] = useState<Place | null>(null);
  const [fromBank, setFromBank] = useState(banks[0]?.id ?? '');
  const [toBank, setToBank] = useState(banks[1]?.id ?? banks[0]?.id ?? '');
  const [amount, setAmount] = useState<number | null>(null);
  const [date, setDate] = useState(overview.today);
  const [note, setNote] = useState('');
  const [round, setRound] = useState(0);
  const inDrawer = from === 'cash' && to !== 'cash' ? 'out' : to === 'cash' && from !== null && from !== 'cash' ? 'in' : null;
  const drawer = useDrawer(inDrawer !== null, inDrawer ?? 'out', amount, date);
  const [requestId, next] = useRequestId({ from, to, fromBank, toBank, amount, date, note, drawer: drawer.from });
  const action = useAction();
  const save = () =>
    action.run(async () => {
      await addMove(deps, {
        requestId, date: drawer.day ?? date, amountSen: amount!, from: from as Pot, to: to as Pot, note,
        fromBankId: from === 'bank' ? fromBank : null, toBankId: to === 'bank' ? toBank : null, drawer: drawer.from,
      });
      drawer.reset();
      next();
      setAmount(null);
      setNote('');
      setRound((n) => n + 1);
      await reload();
      return 'Saved.';
    });
  return (
    <Panel title="Move money">
      <p className="text-sm text-ink-2">
        For example topping up petty cash, banking cash, or putting your own money in. "What I already had" is for money held on the first
        day of the books (petty cash, or a second bank account; the first account and the drawer are in the opening balances).
      </p>
      <div className="mt-2 flex flex-col gap-3">
        <Choice
          label="From"
          options={([['cash', 'The drawer'], ['petty', 'Petty cash'], ['bank', 'The bank'], ['owner', 'My own money'], ['opening', 'What I already had']] as Array<[Place, string]>)
            .filter(([k]) => overview.canOwnerMoney !== false || (k !== 'owner' && k !== 'opening'))}
          value={from}
          onChange={setFrom}
        />
        {from === 'bank' ? <BankSelect banks={banks} value={fromBank} onChange={setFromBank} label="From which account?" /> : null}
        <Choice
          label="To"
          options={([['cash', 'The drawer'], ['petty', 'Petty cash'], ['bank', 'The bank'], ['owner', 'The owner takes it']] as Array<['cash' | 'petty' | 'bank' | 'owner', string]>)
            .filter(([k]) => overview.canOwnerMoney !== false || k !== 'owner')}
          value={to as 'cash' | 'petty' | 'bank' | 'owner' | null}
          onChange={setTo}
        />
        {to === 'bank' ? <BankSelect banks={banks} value={toBank} onChange={setToBank} label="To which account?" /> : null}
        {drawer.field}
        <div className="flex flex-wrap items-end gap-3">
          <MoneyInput key={round} label="Amount (RM)" value={amount} onChange={setAmount} />
          {from !== 'opening' && !drawer.day ? (
            <Field label="Date">
              <input type="date" className={inputClass} max={overview.today} value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
          ) : null}
          <Field label="Note (optional)">
            <input className={inputClass} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
        <Messages error={action.error} note={action.note} />
        {drawer.missing ? <p className="text-sm font-semibold">{drawer.missing}</p> : null}
        <Button variant="primary" className="self-start" disabled={!canWrite || action.busy || !!drawer.missing || !from || !to || !amount || !date} onClick={() => void save()}>
          Save
        </Button>
      </div>
    </Panel>
  );
}

function History({ overview, canWrite, reload }: Props) {
  const deps = useBoDeps();
  const [from, setFrom] = useState(`${overview.today.slice(0, 7)}-01`);
  const list = useLoad(() => listMoves(deps, from || overview.today, overview.today), `moves-${from}`);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const action = useAction();
  return (
    <Panel title="Money moved">
      <Field label="Since">
        <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
      </Field>
      <Messages error={list.error ?? action.error} />
      {list.data && list.data.length === 0 ? <p className="mt-2 text-ink-2">Nothing yet.</p> : null}
      <ul className="mt-2">
        {(list.data ?? []).map((m) => (
          <li key={m.id} className={`flex flex-wrap items-center justify-between gap-2 border-t border-line py-2 ${m.cancelled ? 'text-ink-3' : ''}`}>
            <span>
              {formatDateDMY(m.date)}: <b className={m.cancelled ? 'line-through' : ''}>{money(m.amountSen)}</b> from {m.from} to {m.to}
              {m.feeSen ? `, fee ${money(m.feeSen)}` : ''}
              {m.note ? ` - ${m.note}` : ''}
              {m.cancelled ? ' (cancelled)' : ''}
            </span>
            {!m.cancelled && canWrite ? <Button className="text-sm" onClick={() => setCancelling(m.id)}>Cancel it</Button> : null}
          </li>
        ))}
      </ul>
      {cancelling ? (
        <CancelDialog
          what="this record"
          onClose={() => setCancelling(null)}
          onCancel={(reason) => void action.run(async () => { await cancelMove(deps, cancelling, reason); await reload(); })}
        />
      ) : null}
    </Panel>
  );
}
