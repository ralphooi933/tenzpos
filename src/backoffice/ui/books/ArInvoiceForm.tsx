import { useEffect, useState } from 'react';
import { parseRM } from '../../../domain/money';
import { Button } from '../../../ui';
import { lineAmount, lineSst, parseQty, qtyText, saveInvoice, type Customer, type Invoice } from '../../services/booksAr';
import { invoiceStock } from '../../services/booksReports';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { TERMS } from './ArCustomerForm';
import { ItemPick, OutletPick, useOutlets } from './ArGoods';
import { newRequestId, useAction } from './ArShared';
import { money } from './common';

interface Draft { description: string; qty: string; price: string; taxed: boolean; item?: { id: string; name: string } }
const empty = (): Draft => ({ description: '', qty: '1', price: '', taxed: true });

export function InvoiceForm({ customer, invoice, sstRateBp, onDone, onCancel }: {
  customer: Customer;
  invoice?: Invoice;
  sstRateBp: number;
  onDone(id: string): void;
  onCancel(): void;
}) {
  const deps = useBoDeps();
  const action = useAction();
  const [requestId] = useState(newRequestId);
  const [lines, setLines] = useState<Draft[]>(() => invoice
    ? invoice.lines.map((l) => ({ description: l.description, qty: qtyText(l.qtyMilli), price: (l.unitPriceSen / 100).toFixed(2), taxed: l.taxed }))
    : [empty()]);
  const [termsDays, setTerms] = useState(invoice?.termsDays ?? customer.termsDays);
  const [reference, setReference] = useState(invoice?.reference ?? '');
  const [note, setNote] = useState(invoice?.note ?? '');
  const outlets = useOutlets();
  const [outletId, setOutlet] = useState('');
  // A draft being changed keeps the items its lines name: saving before they are read would drop them.
  const [linked, setLinked] = useState(!invoice);
  const { run } = action;
  useEffect(() => {
    if (!invoice) return;
    void run(async () => {
      const rows = await invoiceStock(deps, invoice.id);
      setLines((all) => all.map((l, i) => {
        const r = rows.find((x) => x.lineNo === i + 1);
        return r ? { ...l, item: { id: r.variantId, name: r.name } } : l;
      }));
      setOutlet(rows.find((r) => r.outletId)?.outletId ?? '');
      setLinked(true);
    });
    // Once per draft: a fresh `invoice` object with the same id is not a reason to read again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, invoice?.id, run]);

  const parsed = lines.map((l) => ({ description: l.description.trim(), qtyMilli: parseQty(l.qty), unitPriceSen: parseRM(l.price), taxed: l.taxed }));
  const ready = parsed.every((l) => l.description && l.qtyMilli !== null && l.unitPriceSen !== null);
  const amounts = parsed.map((l) => (l.qtyMilli !== null && l.unitPriceSen !== null ? lineAmount(l.qtyMilli, l.unitPriceSen) : 0));
  const sub = amounts.reduce((n, a) => n + a, 0);
  const sst = parsed.reduce((n, l, i) => n + (sstRateBp > 0 && l.taxed ? lineSst(amounts[i]!, sstRateBp) : 0), 0);
  const change = (i: number, patch: Partial<Draft>) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));

  const save = () => action.run(async () => {
    const r = await saveInvoice(deps, {
      id: invoice?.id, version: invoice?.version, requestId, customerId: customer.id, termsDays, reference, note,
      lines: parsed.map((l, i) => ({ description: l.description, qtyMilli: l.qtyMilli!, unitPriceSen: l.unitPriceSen!, taxed: l.taxed, variantId: lines[i]!.item?.id })),
      outletId: lines.some((l) => l.item) ? outletId : undefined,
    });
    onDone(r.id);
  });

  return (
    <Panel title={`${invoice ? 'Change the draft' : 'New invoice'} for ${customer.name}`}>
      <div className="flex flex-col gap-3">
        {action.alert}
        <p className="text-sm text-ink-2">
          Use this for goods or work the customer will pay for later. Do not also ring it up on the till, or it counts twice. For goods you keep
          in stock, press "Take from stock" on the line.
        </p>
        {lines.map((l, i) => (
          <fieldset key={i} className="flex flex-wrap items-end gap-2 border-b border-line pb-3">
            <legend className="sr-only">Line {i + 1}</legend>
            <Field label="What was sold"><input className={inputClass} maxLength={200} value={l.description} onChange={(e) => change(i, { description: e.target.value })} /></Field>
            <Field label="How many"><input className={`${inputClass} w-24`} inputMode="decimal" value={l.qty} onChange={(e) => change(i, { qty: e.target.value })} /></Field>
            <Field label="Price each, RM"><input className={`${inputClass} w-32`} inputMode="decimal" value={l.price} onChange={(e) => change(i, { price: e.target.value })} /></Field>
            {sstRateBp > 0 ? (
              <label className="flex min-h-12 items-center gap-2"><input type="checkbox" checked={l.taxed} onChange={(e) => change(i, { taxed: e.target.checked })} />SST</label>
            ) : null}
            <span className="min-h-12 self-end py-3 font-semibold">{money(amounts[i]!)}</span>
            <ItemPick line={i + 1} linkedName={l.item?.name ?? null} onClear={() => change(i, { item: undefined })}
              onPick={(it) => change(i, { item: { id: it.id, name: it.name }, description: l.description.trim() ? l.description : it.name, price: l.price.trim() ? l.price : (it.priceSen / 100).toFixed(2) })} />
            {lines.length > 1 ? <Button variant="ghost" onClick={() => setLines(lines.filter((_, j) => j !== i))}>Remove</Button> : null}
          </fieldset>
        ))}
        <Button className="self-start" disabled={lines.length >= 100} onClick={() => setLines([...lines, empty()])}>Add another line</Button>
        {lines.some((l) => l.item) ? <OutletPick outlets={outlets} value={outletId} onChange={setOutlet} /> : null}
        <Field label="Time to pay">
          <select className={inputClass} value={termsDays} onChange={(e) => setTerms(Number(e.target.value))}>
            {TERMS.map(([d, label]) => <option key={d} value={d}>{label}</option>)}
          </select>
        </Field>
        <Field label="Their order number (optional)"><input className={inputClass} maxLength={60} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <Field label="Note on the invoice (optional)"><input className={inputClass} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
        <p role="status">
          Before SST {money(sub)}{sstRateBp > 0 ? `, SST ${money(sst)}` : ''}. <strong>Total {money(sub + sst)}</strong>
        </p>
        <div className="flex gap-2">
          <Button variant="primary" size="lg" disabled={!ready || !linked || action.busy} onClick={() => void save()}>Save draft</Button>
          <Button size="lg" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </Panel>
  );
}
