import { useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button, errorBoxClass } from '../../../ui';
import { reminderText, statementHtml } from '../../services/arDocuments';
import { AGING_LABELS, arStatement, unpaidInvoices, type CustomerDetail, type Statement } from '../../services/booksAr';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { messageOf } from '../errors';
import { Back, PaperButtons, useAction, type Paper } from './ArShared';
import { money } from './common';

/** The first day of the month `n` months back: this month and the two before are what people usually send. */
const monthsBack = (today: string, n: number): string => {
  const d = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 10);
};

export function StatementView({ detail, today, shopName, output, onBack }: {
  detail: CustomerDetail;
  today: string;
  shopName: string;
  output: Paper;
  onBack(): void;
}) {
  const deps = useBoDeps();
  const action = useAction();
  const [from, setFrom] = useState(() => monthsBack(today, 2));
  const [to, setTo] = useState(today);
  const [statement, setStatement] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    setError(null);
    setStatement(null);
    if (!from || !to) return;
    arStatement(deps, detail.customer.id, from, to)
      .then((s) => live && setStatement(s))
      .catch((e) => live && setError(messageOf(e)));
    return () => { live = false; };
  }, [deps, detail.customer.id, from, to]);

  const unpaid = unpaidInvoices(detail);
  const reminder = reminderText(detail.customer.contactName || detail.customer.name, statement?.shop?.name || shopName, [...unpaid].reverse());

  return (
    <div className="flex flex-col gap-3">
      <Back label={detail.customer.name} onClick={onBack} />
      <h2 className="text-xl font-bold">Statement of account</h2>
      <div className="flex flex-wrap gap-3">
        <Field label="From"><input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {statement ? (
        <>
          <Panel title={`${formatDateDMY(statement.from)} to ${formatDateDMY(statement.to)}`}>
            <p>Brought forward {money(statement.openingSen)}</p>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-ink-3"><th>Date</th><th>What</th><th className="text-right">Amount</th><th className="text-right">Balance</th></tr></thead>
                <tbody>
                  {statement.rows.map((r, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="py-1">{formatDateDMY(r.date)}</td>
                      <td>{r.what} {r.ref}</td>
                      <td className="text-right">{money(r.chargeSen - r.creditSen)}</td>
                      <td className="text-right">{money(r.balanceSen)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 font-bold">Balance {money(statement.closingSen)}</p>
            <p className="text-sm text-ink-2">{AGING_LABELS.map(([k, label]) => `${label} ${money(statement.aging[k])}`).join(' | ')}</p>
          </Panel>
          <PaperButtons html={() => statementHtml(statement)} title={`Statement ${detail.customer.name}`} output={output} />
        </>
      ) : null}
      {unpaid.length > 0 ? (
        <Panel title="Reminder message">
          <p className="text-sm text-ink-2">Nothing is sent for you. Copy it, or share it to the app you use.</p>
          <label className="mt-2 flex flex-col gap-1">
            <span className="sr-only">Reminder text</span>
            <textarea readOnly className={`${inputClass} min-h-48 py-2`} value={reminder} />
          </label>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="lg" onClick={() => void action.run(async () => { await navigator.clipboard.writeText(reminder); setCopied(true); })}>Copy</Button>
            {typeof navigator.share === 'function' ? <Button size="lg" onClick={() => void navigator.share({ text: reminder }).catch(() => undefined)}>Share</Button> : null}
          </div>
          {copied ? <p role="status">Copied.</p> : null}
          {action.alert}
        </Panel>
      ) : null}
    </div>
  );
}
