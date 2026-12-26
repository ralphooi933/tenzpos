import { useCallback, useEffect, useState } from 'react';
import { formatDateDMY } from '../../../domain';
import { DateField } from '../../../shared/DateField';
import { Button, errorBoxClass } from '../../../ui';
import { METHOD_LABELS, statement, tickRow, type ApInfo, type PayMethod, type Statement } from '../../services/ap';
import { useBoDeps } from '../BoDepsContext';
import { dateBoxClass, Field, inputClass } from '../components/Field';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { ApPage, headClass, rowClass, tableClass, useApInfo } from './apCommon';
import { money } from './common';

const what = (w: string) => (w === 'bill' ? 'Bill' : w === 'credit' ? 'Credit note' : `Paid, ${METHOD_LABELS[w as PayMethod].toLowerCase()}`);

/** Bookkeeping > Supplier statements: one supplier over a period, to print and to tick off against their own statement. */
export function SupplierStatements() {
  const { info, error } = useApInfo();
  return (
    <ApPage title="Supplier statements" intro="Compare with the statement your supplier sends: tick each line that is on theirs too." info={info} error={error}>
      {info?.setUp ? <Body info={info} /> : null}
    </ApPage>
  );
}

function Body({ info }: { info: ApInfo }) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [supplierId, setSupplierId] = useState('');
  const [from, setFrom] = useState(`${info.today.slice(0, 7)}-01`);
  const [to, setTo] = useState(info.today);
  const [data, setData] = useState<Statement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const supplier = info.suppliers.find((s) => s.id === supplierId);

  const load = useCallback(async () => {
    if (!supplierId || !from || !to) return setData(null);
    try {
      setData(await statement(deps, supplierId, from, to));
      setError(null);
    } catch (e) {
      setData(null);
      setError(messageOf(e));
    }
  }, [deps, supplierId, from, to]);
  useEffect(() => {
    void load();
  }, [load]);

  async function tick(key: string, ticked: boolean) {
    try {
      await tickRow(deps, key, ticked);
      await load();
    } catch (e) {
      setError(messageOf(e));
    }
  }

  return (
    <>
      <div className="grid max-w-3xl gap-3 sm:grid-cols-3 print:hidden">
        <Field label="Supplier">
          <select className={inputClass} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">Choose a supplier</option>
            {info.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="From"><DateField value={from} onChange={setFrom} className={dateBoxClass} /></Field>
        <Field label="To"><DateField value={to} onChange={setTo} className={dateBoxClass} /></Field>
      </div>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {!supplierId ? <p className="text-ink-2">Choose a supplier to see their account.</p> : null}
      {data && supplier ? (
        <div className="print-area flex flex-col gap-2">
          <h2 className="text-lg font-bold">Account with {supplier.name}, {formatDateDMY(data.from)} to {formatDateDMY(data.to)}</h2>
          <p className="text-sm">Owed at the start: {money(data.openingSen)}</p>
          <table className={tableClass}>
            <thead><tr className={headClass}><th className="py-2">Date</th><th>What</th><th>Number</th><th className="text-right">Amount</th><th className="text-right">Owed after</th><th className="text-center">On theirs</th></tr></thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.key} className={rowClass}>
                  <td className="py-2">{formatDateDMY(r.date)}</td>
                  <td>{what(r.what)}</td>
                  <td>{r.ref}</td>
                  <td className="text-right tabular-nums">{money(r.amountSen)}</td>
                  <td className="text-right tabular-nums">{money(r.balanceSen)}</td>
                  <td className="text-center">
                    <input type="checkbox" className="size-6" aria-label={`On their statement: ${what(r.what)} ${r.ref}`} checked={r.ticked}
                      disabled={readOnly || !info.available} onChange={(e) => void tick(r.key, e.target.checked)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.rows.length === 0 ? <p className="text-sm text-ink-2">Nothing in this period.</p> : null}
          <p className="font-bold">Owed at the end: {money(data.closingSen)}</p>
          <div className="print:hidden"><Button onClick={() => window.print()}>Print</Button></div>
        </div>
      ) : null}
    </>
  );
}
