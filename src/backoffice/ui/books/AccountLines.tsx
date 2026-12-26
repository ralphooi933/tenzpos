import { useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { accountDetail, hideAccount, renameAccount, signOf, type AccountDetail, type AccountRow } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { messageOf } from '../errors';
import { money } from './common';

/** What went into one account, 200 lines at a time; an account of the shop's own can be renamed or hidden here. */
export function AccountLines({
  account, from, to, accountant, canWrite, onClose, onChanged,
}: {
  account: AccountRow;
  from: string;
  to: string;
  accountant: boolean;
  canWrite: boolean;
  onClose(): void;
  onChanged(): Promise<void>;
}) {
  const deps = useBoDeps();
  const [data, setData] = useState<AccountDetail | null>(null);
  const [offset, setOffset] = useState(0);
  const [name, setName] = useState(account.name);
  const [error, setError] = useState<string | null>(null);
  const sign = accountant ? 1 : signOf(account.type);

  useEffect(() => {
    let live = true;
    setData(null);
    accountDetail(deps, account.id, from, to, offset).then(
      (d) => live && setData(d),
      (e) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, account.id, from, to, offset]);

  async function change(work: () => Promise<unknown>) {
    setError(null);
    try {
      await work();
      await onChanged();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  return (
    <Panel title={account.name} action={<Button className="text-sm" onClick={onClose}>Close</Button>}>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {account.systemKey === null && canWrite ? (
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <Field label="Account name">
            <input className={inputClass} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Button disabled={name.trim() === '' || name === account.name} onClick={() => void change(() => renameAccount(deps, account.id, name))}>Rename</Button>
          <Button onClick={() => void change(() => hideAccount(deps, account.id, !account.hidden))}>{account.hidden ? 'Show again' : 'Hide'}</Button>
        </div>
      ) : account.systemKey !== null ? (
        <p className="mb-2 text-xs text-ink-2">The till records into this account, so it cannot be renamed or removed.</p>
      ) : null}
      {!data && !error ? <p className="text-ink-2">Loading...</p> : null}
      {data ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-ink-3">
                <th>Date</th><th>What</th>
                {accountant ? (<><th className="text-right">Debit</th><th className="text-right">Credit</th></>) : <th className="text-right">Change</th>}
                <th className="text-right">Balance</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-line">
                <td /><td>Balance before {formatDateDMY(from)}</td>{accountant ? (<><td /><td /></>) : <td />}
                <td className="text-right">{money(data.openingSen * sign)}</td>
              </tr>
              {data.rows.slice(0, 200).map((r) => (
                <tr key={`${r.entryId}`} className="border-t border-line align-top">
                  <td className="py-1">{formatDateDMY(r.date)}</td>
                  <td>
                    {r.memo}
                    {r.late ? <span className="text-ink-2"> (late: happened {formatDateDMY(r.happened)})</span> : null}
                  </td>
                  {accountant ? (
                    <><td className="text-right">{r.debitSen ? money(r.debitSen) : ''}</td><td className="text-right">{r.creditSen ? money(r.creditSen) : ''}</td></>
                  ) : (
                    <td className="text-right">{money((r.debitSen - r.creditSen) * sign)}</td>
                  )}
                  <td className="text-right">{money(r.balanceSen * sign)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 flex gap-2">
            {offset > 0 ? <Button className="text-sm" onClick={() => setOffset(offset - 200)}>Earlier</Button> : null}
            {data.rows.length > 200 ? <Button className="text-sm" onClick={() => setOffset(offset + 200)}>Later</Button> : null}
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
