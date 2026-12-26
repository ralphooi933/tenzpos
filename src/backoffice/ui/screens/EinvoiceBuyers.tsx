import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { formatRM } from '../../../domain';
import { emptyBuyer, type BuyerDetails } from '../../../domain/einvoice';
import { BuyerFields } from '../../../shared/BuyerFields';
import { Button, errorBoxClass } from '../../../ui';
import { loadBuyer, removeBuyer, saveBuyer, searchEinvoiceSales, type EinvoiceSale } from '../../services/einvoice';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { useShop } from '../ShopContext';
import { messageOf } from '../errors';
import { MonthField } from './EinvoiceMonth';

export function BuyersTab({ month, setMonth, initial }: { month: string; setMonth(v: string): void; initial: { saleId: string; receiptNo: string } | null }) {
  const deps = useBoDeps();
  const shop = useShop();
  const [text, setText] = useState(initial?.receiptNo ?? '');
  const [rows, setRows] = useState<EinvoiceSale[] | null>(null);
  const [open, setOpen] = useState<{ saleId: string; receiptNo: string } | null>(initial);
  const [buyer, setBuyer] = useState<BuyerDetails | null>(null);
  const [exported, setExported] = useState(false);
  const [had, setHad] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ticket = useRef(0);

  const reload = useCallback(async () => {
    const mine = (ticket.current += 1);
    setError(null);
    if (!month) return;
    try {
      const r = await searchEinvoiceSales(deps, month, text);
      if (mine === ticket.current) setRows(r);
    } catch (e) {
      if (mine === ticket.current) setError(messageOf(e));
    }
  }, [deps, month, text]);
  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    let live = true;
    setBuyer(null);
    setFormError(null);
    if (!open) return;
    loadBuyer(deps, open.saleId).then(
      (r) => {
        if (!live) return;
        setBuyer(r.buyer ?? emptyBuyer());
        setHad(r.buyer !== null);
        setExported(r.exported);
      },
      (e: unknown) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, open]);

  async function act(run: () => Promise<void>, done: string) {
    setBusy(true);
    setFormError(null);
    setNote(null);
    try {
      await run();
      setOpen(null);
      setNote(done);
      await reload();
    } catch (e) {
      setFormError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  const locked = exported || shop.readOnly;
  return (
    <div className="mt-3 flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <MonthField value={month} onChange={setMonth} />
        <Field label="Find a receipt">
          <input className={inputClass} value={text} placeholder="Receipt number" onChange={(e) => setText(e.target.value)} />
        </Field>
      </div>
      <p className="text-xs text-ink-3">Without a receipt number, the list is the month&apos;s sales that already have buyer details.</p>
      {error ? <p role="alert" className={errorBoxClass}>{error}</p> : null}
      {note ? <p role="status" className="text-success">{note}</p> : null}
      {rows === null ? (
        <p className="text-ink-2">Loading...</p>
      ) : rows.length === 0 ? (
        <p className="text-ink-2">No sales to show.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2">Receipt</th>
              <th>Date</th>
              <th>Buyer</th>
              <th className="text-right">Total</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.saleId} className="border-b border-line-soft">
                <td className="py-2 font-mono">{r.receiptNo}</td>
                <td>{r.date}</td>
                <td>
                  {r.buyerName ?? ''}
                  {r.exported ? <span className="block text-xs text-ink-3">Exported</span> : null}
                </td>
                <td className="text-right tabular-nums">{formatRM(r.totalSen)}</td>
                <td className="text-right">
                  <Button className="text-sm" aria-label={`Buyer of ${r.receiptNo}`} onClick={() => setOpen({ saleId: r.saleId, receiptNo: r.receiptNo })}>
                    {r.hasBuyer ? 'View' : 'Add buyer'}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && buyer ? (
        <Panel title={`Buyer of ${open.receiptNo}`}>
          {exported ? <p className="mb-2 text-sm text-warn">This sale has been exported, so its buyer details can no longer change.</p> : null}
          <form
            aria-label={`Buyer of ${open.receiptNo}`}
            onSubmit={(e: FormEvent) => {
              e.preventDefault();
              void act(() => saveBuyer(deps, open.saleId, buyer), `Saved the buyer of ${open.receiptNo}.`);
            }}
          >
            <BuyerFields value={buyer} onChange={setBuyer} disabled={locked || busy} />
            {formError ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{formError}</p> : null}
            <div className="mt-3 flex gap-2">
              <Button type="submit" variant="primary" disabled={locked || busy}>
                Save buyer
              </Button>
              {had ? (
                <Button disabled={locked || busy} onClick={() => void act(() => removeBuyer(deps, open.saleId), `Removed the buyer of ${open.receiptNo}.`)}>
                  Remove buyer
                </Button>
              ) : null}
              <Button onClick={() => setOpen(null)}>Close</Button>
            </div>
          </form>
        </Panel>
      ) : null}
    </div>
  );
}
