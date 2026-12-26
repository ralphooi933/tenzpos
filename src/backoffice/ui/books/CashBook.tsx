import { useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { Button } from '../../../ui';
import { toCsv } from '../../services/exportData';
import { bankLabel, cashBook, type CashBook as Book, type MoneyOverview } from '../../services/moneyBooks';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { money } from './common';
import { escapeHtml, Messages, MoneyPage, printPage, saveCsv, useAction, useLoad } from './moneyCommon';

export function CashBookScreen() {
  return (
    <MoneyPage title="Cash book" intro="All money in and out of the drawer, petty cash or a bank account, with the balance after each.">
      {({ overview }) => <Body overview={overview} />}
    </MoneyPage>
  );
}

function Body({ overview }: { overview: MoneyOverview }) {
  const deps = useBoDeps();
  const [pot, setPot] = useState('cash');
  const [from, setFrom] = useState(`${overview.today.slice(0, 7)}-01`);
  const [to, setTo] = useState(overview.today);
  const bankId = pot.startsWith('bank:') ? pot.slice(5) : null;
  const kind = bankId ? 'bank' : (pot as 'cash' | 'petty' | 'bank');
  const { data, error } = useLoad(
    async () => (overview.setUp && from && to ? cashBook(deps, kind, bankId, from, to) : null),
    `${pot}-${from}-${to}`,
  );
  const action = useAction();
  if (!overview.setUp) {
    return <p>The cash book comes from the books. <a className="underline" href="#/books">Start bookkeeping on the Overview screen.</a></p>;
  }
  const name = bankId ? bankLabel(overview.banks.find((b) => b.id === bankId)!) : pot === 'cash' ? 'Drawer and cash on hand' : pot === 'petty' ? 'Petty cash' : 'Bank';
  const title = `Cash book: ${name}, ${formatDateDMY(from)} to ${formatDateDMY(to)}`;
  return (
    <>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Which money">
          <select className={`${inputClass} min-h-11`} value={pot} onChange={(e) => setPot(e.target.value)}>
            <option value="cash">Drawer and cash on hand</option>
            <option value="petty">Petty cash</option>
            {overview.banks.length === 0 ? <option value="bank">Bank</option> : null}
            {overview.banks.map((b) => (
              <option key={b.id} value={`bank:${b.id}`}>{bankLabel(b)}</option>
            ))}
          </select>
        </Field>
        <Field label="From">
          <input type="date" className={inputClass} value={from} onChange={(e) => setFrom(e.target.value)} />
        </Field>
        <Field label="To">
          <input type="date" className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} />
        </Field>
      </div>
      <Messages error={error ?? action.error} />
      {data ? (
        <Panel
          title={name}
          action={
            <span className="flex gap-2">
              <Button className="text-sm" onClick={() => void action.run(() => printPage(title, bookHtml(title, data)))}>Print</Button>
              <Button className="text-sm" onClick={() => void action.run(() => saveCsv(`cash-book-${from}-to-${to}.csv`, bookCsv(data)))}>Spreadsheet</Button>
            </span>
          }
        >
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-ink-3">
                  <th>Date</th><th>What</th><th className="text-right">In</th><th className="text-right">Out</th><th className="text-right">Balance</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-line">
                  <td /><td>Balance brought forward</td><td /><td /><td className="text-right">{money(data.openingSen)}</td>
                </tr>
                {data.rows.map((r, i) => (
                  <tr key={i} className="border-t border-line align-top">
                    <td className="py-1">{formatDateDMY(r.date)}</td>
                    <td>{r.memo}</td>
                    <td className="text-right">{r.inSen ? money(r.inSen) : ''}</td>
                    <td className="text-right">{r.outSen ? money(r.outSen) : ''}</td>
                    <td className="text-right">{money(r.balanceSen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}
    </>
  );
}

export function bookHtml(title: string, data: Book): string {
  const row = (cells: string[]) => `<tr>${cells.map((c, i) => `<td${i > 1 ? ' class="r"' : ''}>${escapeHtml(c)}</td>`).join('')}</tr>`;
  return `<h1>${escapeHtml(title)}</h1><table><thead><tr><th>Date</th><th>What</th><th class="r">In</th><th class="r">Out</th><th class="r">Balance</th></tr></thead><tbody>${
    row(['', 'Balance brought forward', '', '', money(data.openingSen)])
  }${data.rows.map((r) => row([formatDateDMY(r.date), r.memo, r.inSen ? money(r.inSen) : '', r.outSen ? money(r.outSen) : '', money(r.balanceSen)])).join('')}</tbody></table>`;
}

export const bookCsv = (data: Book): string =>
  toCsv(
    data.rows.map((r) => ({ date: r.date, memo: r.memo, in: r.inSen / 100, out: r.outSen / 100, balance: r.balanceSen / 100 })),
    [
      { key: 'date', header: 'Date' }, { key: 'memo', header: 'What' }, { key: 'in', header: 'In (RM)', money: true },
      { key: 'out', header: 'Out (RM)', money: true }, { key: 'balance', header: 'Balance (RM)', money: true },
    ],
  );
