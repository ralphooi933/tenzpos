import { useCallback, useEffect, useState } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import {
  accounts, addAccount, signOf, TYPE_LABELS, type AccountRow, type AccountType, type BooksStatus,
} from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { AccountLines } from './AccountLines';
import { Journals } from './Journals';
import { messageOf } from '../errors';
import { AccountantToggle, BooksPage, money, useAccountantView, useBooksStatus } from './common';

const TYPES = Object.keys(TYPE_LABELS) as AccountType[];

/** The accounts with their balances; open one to see what went into it. */
export function BooksAccounts() {
  const { status, error } = useBooksStatus();
  const [accountant, setAccountant] = useAccountantView();
  return (
    <BooksPage
      title="Accounts"
      intro="Where each amount was recorded. Press an account to see what went into it."
      status={status}
      error={error}
      action={<AccountantToggle on={accountant} onChange={setAccountant} />}
    >
      {status?.setUp ? <Accounts status={status} accountant={accountant} /> : null}
    </BooksPage>
  );
}

function Accounts({ status, accountant }: { status: BooksStatus; accountant: boolean }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [from, setFrom] = useState(status.fyStart! > status.startDate! ? status.fyStart! : status.startDate!);
  const [to, setTo] = useState(status.today);
  const [rows, setRows] = useState<AccountRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canWrite = !readOnly && status.available;

  const load = useCallback(async () => {
    if (!from || !to) return;
    try {
      setRows(await accounts(deps, from, to));
      setError(null);
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, from, to]);
  useEffect(() => {
    void load();
  }, [load]);

  const used = (r: AccountRow) => r.closingSen !== 0 || r.debitSen !== 0 || r.creditSen !== 0 || r.systemKey === null;
  const shown = (rows ?? []).filter((r) => showAll || (used(r) && !r.hidden));
  const totals = shown.reduce((a, r) => ({ debit: a.debit + r.debitSen, credit: a.credit + r.creditSen }), { debit: 0, credit: 0 });

  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From">
          <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 pb-3 text-sm">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} />
          Show unused and hidden accounts
        </label>
      </div>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {!rows && !error ? <p className="text-ink-2">Loading...</p> : null}
      {rows && accountant ? (
        <Panel title="Trial balance">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-ink-3">
                  <th>Code</th><th>Account</th><th className="text-right">Opening</th><th className="text-right">Debit</th>
                  <th className="text-right">Credit</th><th className="text-right">Closing</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.id} className="border-t border-line">
                    <td className="py-1">{r.code}</td>
                    <td><button type="button" className="underline" onClick={() => setOpen(r.id)}>{r.name}</button></td>
                    <td className="text-right">{money(r.openingSen)}</td>
                    <td className="text-right">{money(r.debitSen)}</td>
                    <td className="text-right">{money(r.creditSen)}</td>
                    <td className="text-right">{money(r.closingSen)}</td>
                  </tr>
                ))}
                <tr className="border-t-2 border-line font-bold">
                  <td /><td>Total</td><td /><td className="text-right">{money(totals.debit)}</td><td className="text-right">{money(totals.credit)}</td><td />
                </tr>
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}
      {rows && !accountant
        ? TYPES.filter((t) => shown.some((r) => r.type === t)).map((t) => (
            <Panel key={t} title={TYPE_LABELS[t]}>
              <ul>
                {shown.filter((r) => r.type === t).map((r) => (
                  <li key={r.id} className="flex justify-between gap-3 border-t border-line py-1 first:border-t-0">
                    <button type="button" className="text-left underline" onClick={() => setOpen(r.id)}>{r.name}</button>
                    <span>{money(r.closingSen * signOf(r.type))}</span>
                  </li>
                ))}
              </ul>
            </Panel>
          ))
        : null}
      {open && rows ? (
        <AccountLines
          key={`${open}-${from}-${to}`}
          account={rows.find((r) => r.id === open)!}
          from={from}
          to={to}
          accountant={accountant}
          canWrite={canWrite}
          onClose={() => setOpen(null)}
          onChanged={load}
        />
      ) : null}
      {canWrite ? <NewAccount onAdded={load} /> : null}
      {accountant && rows ? <Journals status={status} rows={rows} from={from} to={to} canWrite={canWrite && status.canJournal} onChanged={load} /> : null}
    </>
  );
}

function NewAccount({ onAdded }: { onAdded(): Promise<void> }) {
  const deps = useBoDeps();
  const [name, setName] = useState('');
  const [type, setType] = useState<AccountType>('expense');
  const [error, setError] = useState<string | null>(null);
  return (
    <Panel title="Add an account">
      <p className="text-sm text-ink-2">For something you want to see on its own, for example stall fees.</p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <Field label="Name">
          <input className={inputClass} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Kind">
          <select className={inputClass} value={type} onChange={(e) => setType(e.target.value as AccountType)}>
            {TYPES.map((t) => (
              <option key={t} value={t}>{TYPE_LABELS[t]}</option>
            ))}
          </select>
        </Field>
        <Button
          disabled={name.trim() === ''}
          onClick={() => {
            setError(null);
            addAccount(deps, name, type).then(
              async () => {
                setName('');
                await onAdded();
              },
              (e) => setError(messageOf(e)),
            );
          }}
        >
          Add account
        </Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
    </Panel>
  );
}
