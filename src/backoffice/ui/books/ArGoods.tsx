import { useEffect, useState } from 'react';
import { Button } from '../../../ui';
import { parseQty } from '../../services/booksAr';
import { stockItems, type InvoiceStock, type StockItem } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { useAction } from './ArShared';

/* Goods on an invoice: naming the item from stock, choosing the outlet they leave from, and goods coming back. */

export interface Outlet { id: string; name: string }

export function useOutlets(): Outlet[] {
  const deps = useBoDeps();
  const [outlets, setOutlets] = useState<Outlet[]>([]);
  useEffect(() => {
    // Without them the invoice still works; the server asks for an outlet when it needs one.
    stockItems(deps, '').then((r) => setOutlets(r.outlets), () => undefined);
  }, [deps]);
  return outlets;
}

export function OutletPick({ outlets, value, onChange }: { outlets: Outlet[]; value: string; onChange(id: string): void }) {
  if (outlets.length < 2) return null;
  return (
    <Field label="Goods leave from">
      <select className={inputClass} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose an outlet</option>
        {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </Field>
  );
}

export function ItemPick({ line, linkedName, onPick, onClear }: { line: number; linkedName: string | null; onPick(item: StockItem): void; onClear(): void }) {
  const deps = useBoDeps();
  const action = useAction();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [found, setFound] = useState<StockItem[] | null>(null);
  const search = (text: string) => {
    setQ(text);
    void action.run(async () => setFound((await stockItems(deps, text)).items));
  };

  if (linkedName !== null) {
    return (
      <p className="flex w-full items-center gap-2 text-sm">
        <span>From stock: <strong>{linkedName}</strong>. Issuing takes it out.</span>
        <Button variant="ghost" aria-label={`Do not take line ${line} from stock`} onClick={onClear}>Do not take from stock</Button>
      </p>
    );
  }
  if (!open) {
    return <Button variant="ghost" aria-label={`Take line ${line} from stock`} onClick={() => { setOpen(true); search(''); }}>Take from stock</Button>;
  }
  return (
    <div className="flex w-full flex-col gap-1">
      {action.alert}
      <Field label="Find the item"><input className={inputClass} value={q} maxLength={60} onChange={(e) => search(e.target.value)} /></Field>
      <ul className="flex flex-wrap gap-2">
        {(found ?? []).map((i) => (
          <li key={i.id}><Button onClick={() => { setOpen(false); onPick(i); }}>{i.name}{i.soldBy === 'kg' ? ' (per kg)' : i.soldBy === '100g' ? ' (per 100 g)' : ''}</Button></li>
        ))}
      </ul>
      {found && found.length === 0 ? <p className="text-sm text-ink-2">No item with that name.</p> : null}
      <Button variant="ghost" className="self-start" onClick={() => setOpen(false)}>Close</Button>
    </div>
  );
}

/** Stock is in pieces or grams; invoices count thousandths of a piece, kilo or 100 g. */
const toMilli = (qty: number, soldBy: InvoiceStock['soldBy']): number => qty * (soldBy === 'kg' ? 1 : soldBy === '100g' ? 10 : 1000);
export const stillOut = (s: InvoiceStock): number => toMilli(s.stockQty - s.backQty, s.soldBy);

export function returnsFrom(rows: InvoiceStock[], typed: Record<number, string>): Array<{ lineNo: number; qtyMilli: number }> {
  return rows.flatMap((r) => {
    const qtyMilli = parseQty(typed[r.lineNo] ?? '');
    return qtyMilli === null ? [] : [{ lineNo: r.lineNo, qtyMilli }];
  });
}

export function ReturnFields({ rows, typed, onChange }: { rows: InvoiceStock[]; typed: Record<number, string>; onChange(v: Record<number, string>): void }) {
  const out = rows.filter((r) => r.taken && r.stockQty > r.backQty);
  if (!out.length) return null;
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">Goods that came back to you (leave empty if none)</legend>
      {out.map((r) => (
        <Field key={r.lineNo} label={`${r.name}, up to ${stillOut(r) / 1000}${r.soldBy === 'kg' ? ' kg' : r.soldBy === '100g' ? ' x 100 g' : ''}`}>
          <input className={`${inputClass} w-32`} inputMode="decimal" value={typed[r.lineNo] ?? ''} onChange={(e) => onChange({ ...typed, [r.lineNo]: e.target.value })} />
        </Field>
      ))}
    </fieldset>
  );
}
