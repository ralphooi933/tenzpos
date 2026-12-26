import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { errorBoxClass } from '../../../ui';
import { checkBooks, type Check, type CheckRow } from '../../services/books';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { messageOf } from '../errors';
import { BooksPage, money, useBooksStatus } from './common';

/** What usually explains a difference on each line. */
function why(r: CheckRow): string {
  if (r.key === 'stock') {
    return 'The books hold stock at what it cost when it moved; this figure uses today\'s cost price. A changed cost price, goods on the way between outlets, made-to-order items, pre-orders not yet collected, or no opening balance also make a difference.';
  }
  if (r.key === 'store_credit' || r.key === 'deposits') {
    return 'Money held for customers from before the books started belongs in the opening balances. A journal entry on this account also shows here.';
  }
  if (r.key === 'receivables' || r.key === 'customer_advances') {
    return 'Invoices from before the books started must be in the opening balance for what customers owe you. A journal entry on this account also shows here, as does anything still waiting to be recorded.';
  }
  if (r.key.startsWith('bank_')) {
    return 'Open Check the bank: something on the statement or in the books is not matched yet. The figure under Tills and reports is the bank statement.';
  }
  if (r.key.startsWith('pay_')) {
    return 'A payment type changed after money was taken with it, or some records are still waiting or could not be recorded.';
  }
  return 'Some records are still waiting or could not be recorded, or sales were deleted from the history.';
}

/** The books against the till reports, for any period. A difference is always shown, never hidden. */
export function BooksCheck() {
  const { status, error } = useBooksStatus();
  return (
    <BooksPage
      title="Check the books"
      intro="Compares what was recorded in the books with what your sales and stock reports say."
      status={status}
      error={error}
    >
      {status?.setUp ? <CheckBody start={status.startDate!} today={status.today} /> : null}
    </BooksPage>
  );
}

function CheckBody({ start, today }: { start: string; today: string }) {
  const deps = useBoDeps();
  const monthStart = `${today.slice(0, 7)}-01`;
  const [from, setFrom] = useState(monthStart > start ? monthStart : start);
  const [to, setTo] = useState(today);
  const [check, setCheck] = useState<Check | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setCheck(null);
    if (!from || !to) return;
    try {
      setCheck(await checkBooks(deps, from, to));
    } catch (e) {
      setError(messageOf(e));
    }
  }, [deps, from, to]);
  useEffect(() => {
    void load();
  }, [load]);

  const different = check?.rows.filter((r) => r.diffSen !== 0) ?? [];
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="From">
          <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {!check && !error ? <p className="text-ink-2">Loading...</p> : null}
      {check ? (
        <>
          <p role="status" className="font-semibold">
            {different.length === 0 ? 'The books and the reports agree.' : `${different.length} of ${check.rows.length} lines are different.`}
          </p>
          {check.waiting > 0 ? <p>{check.waiting} records of this period are not recorded yet. Press Update now on the Overview.</p> : null}
          {check.failed > 0 ? <p>{check.failed} records of this period could not be recorded. The Overview says which.</p> : null}
          {check.clearedBefore && check.clearedBefore > check.from ? (
            <p>Sales before {formatDateDMY(check.clearedBefore)} were deleted from the history, so the reports no longer show them.</p>
          ) : null}
          <Panel title={`${formatDateDMY(check.from)} to ${formatDateDMY(check.to)}`}>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-ink-3">
                    <th className="py-1">What</th>
                    <th className="py-1 text-right">Tills and reports</th>
                    <th className="py-1 text-right">Books</th>
                    <th className="py-1 text-right">Difference</th>
                  </tr>
                </thead>
                <tbody>
                  {check.rows.map((r) => (
                    <tr key={r.key} className="border-t border-line align-top">
                      <td className="py-2 pr-2">
                        {r.label}
                        {r.at === 'end' ? ` (on ${formatDateDMY(check.to)})` : ''}
                        {r.diffSen !== 0 ? <p className="text-xs text-ink-2">{why(r)}</p> : null}
                        {r.otherSen !== 0 ? <p className="text-xs text-ink-2">Also changed by other entries: {money(r.otherSen)} (not counted here).</p> : null}
                      </td>
                      <td className="py-2 text-right">{money(r.posSen)}</td>
                      <td className="py-2 text-right">{money(r.booksSen)}</td>
                      <td className={`py-2 text-right ${r.diffSen !== 0 ? 'font-bold' : ''}`}>{money(r.diffSen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      ) : null}
    </>
  );
}
