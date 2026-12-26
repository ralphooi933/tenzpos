import { useEffect, useMemo, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { PO_STATUSES, PO_STATUS_LABELS, type PoStatus } from '../../../domain/purchasing';
import { DateField } from '../../../shared/DateField';
import { todayMyt } from '../../format';
import { buildOrderWorkbook, listOrders, listSuppliers, loadOrderableItems, loadOrderExport, loadReorderSuggestions, orderExportFileName, type OrderableItem, type PurchaseOrder, type Supplier } from '../../services/purchasing';
import { Button, errorBoxClass } from '../../../ui';
import { listIngredients, loadIngredientReorderSuggestions, type Ingredient } from '../../services/ingredients';
import { useBoDeps } from '../BoDepsContext';
import { downloadBlob, type Download } from '../download';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';
import { showDay } from './showDay';
import { costText, OrderForm, type FormLine } from './PurchaseOrderForm';
import { OrderPage } from './PurchaseOrderPage';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

type View = { kind: 'list' } | { kind: 'form'; id?: string; prefill?: FormLine[]; outletId?: string } | { kind: 'detail'; id: string };

/** Purchasing > Purchase orders: a list, a draft form, and an order page (receive, close short, cancel, print). */
export function PurchaseOrders({ download = downloadBlob, print = () => window.print() }: { download?: Download; print?: () => void } = {}) {
  const deps = useBoDeps();
  const [view, setView] = useState<View>({ kind: 'list' });
  const [suppliers, setSuppliers] = useState<Supplier[] | null>(null);
  const [items, setItems] = useState<OrderableItem[] | null>(null);
  const [ingredients, setIngredients] = useState<Ingredient[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Ingredients are optional: a person who may order but not read them still gets the item lines.
    Promise.all([listSuppliers(deps), loadOrderableItems(deps), listIngredients(deps).catch(() => [] as Ingredient[])]).then(
      ([s, i, g]) => {
        setSuppliers(s);
        setItems(i);
        setIngredients(g);
      },
      (e: unknown) => setError(reasonOf(e)),
    );
  }, [deps]);

  if (error) return <p role="alert" className={errorBoxClass}>{error}</p>;
  if (!suppliers || !items) return <p className="text-ink-2">Loading...</p>;
  if (view.kind === 'form') {
    return <OrderForm suppliers={suppliers} items={items} ingredients={ingredients} id={view.id} prefill={view.prefill} outletId={view.outletId} onDone={(id) => setView(id ? { kind: 'detail', id } : { kind: 'list' })} />;
  }
  if (view.kind === 'detail') {
    return <OrderPage id={view.id} suppliers={suppliers} items={items} print={print} onBack={() => setView({ kind: 'list' })} onEdit={() => setView({ kind: 'form', id: view.id })} />;
  }
  return <OrderList suppliers={suppliers} items={items} download={download} onOpen={(id) => setView({ kind: 'detail', id })} onNew={(prefill, outletId) => setView({ kind: 'form', prefill, outletId })} />;
}

// ------------------------------------------------------------------ list

function OrderList({ suppliers, items, download, onOpen, onNew }: {
  suppliers: Supplier[];
  items: OrderableItem[];
  download: Download;
  onOpen: (id: string) => void;
  onNew: (prefill?: FormLine[], outletId?: string) => void;
}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [status, setStatus] = useState<PoStatus | ''>('');
  const [supplierId, setSupplierId] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [orders, setOrders] = useState<PurchaseOrder[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const names = useMemo(() => new Map(suppliers.map((s) => [s.id, s.name])), [suppliers]);

  useEffect(() => {
    let live = true;
    setError(null);
    listOrders(deps, { status, supplierId, from, to, ...(outletId ? { outletId } : {}) }).then(
      (o) => live && setOrders(o),
      (e: unknown) => live && setError(reasonOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, status, supplierId, from, to, outletId]);

  async function exportExcel() {
    setError(null);
    setNote(null);
    try {
      const data = await loadOrderExport(deps, orders ?? [], suppliers, outlets?.multi ? (id) => outlets.nameOf(id) : undefined);
      const bytes = await buildOrderWorkbook(data);
      const name = orderExportFileName(todayMyt(deps));
      if ((await download(name, new Blob([bytes as BlobPart], { type: XLSX_TYPE }))) === false) return;
      setNote(`Downloaded ${name}: ${(orders ?? []).length} orders.`);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  async function reorder() {
    setError(null);
    setNote(null);
    try {
      // A multi-outlet shop reorders for the outlet on screen (the default outlet when every outlet is shown): its own low stock, delivered there.
      const target = outlets?.multi ? (outletId ?? outlets.all[0]?.id ?? null) : null;
      const [low, lowIngredients] = await Promise.all([
        loadReorderSuggestions(deps, target),
        loadIngredientReorderSuggestions(deps, target).catch(() => []),
      ]);
      if (low.length === 0 && lowIngredients.length === 0) {
        setNote('Nothing is low on stock.');
        return;
      }
      onNew([
        ...low.map((l) => ({ variantId: l.variantId, qtyText: String(l.suggestedQty), costText: costText(l.costSen) })),
        ...lowIngredients.map((l) => ({ variantId: '', ingredientId: l.ingredient.id, qtyText: String(l.suggestedPurchaseQty), costText: costText(l.ingredient.costPerPurchaseUnitSen) })),
      ], target ?? undefined);
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Purchase orders</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Orders to your suppliers. Receiving an order adds the stock at the price on the delivery. Items in the catalog: {items.length}.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="Status">
          <select className={`${inputClass} min-h-12`} value={status} onChange={(e) => setStatus(e.target.value as PoStatus | '')}>
            <option value="">All</option>
            {PO_STATUSES.map((s) => <option key={s} value={s}>{PO_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        <Field label="Supplier">
          <select className={`${inputClass} min-h-12`} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">All</option>
            {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">From</span>
          <DateField aria-label="From date" value={from} onChange={setFrom} className={dateBoxClass} clearable />
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm font-medium text-ink-2">To</span>
          <DateField aria-label="To date" value={to} onChange={setTo} className={dateBoxClass} clearable />
        </div>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <Button variant="primary" onClick={() => onNew(undefined, outletId ?? undefined)}>+ New purchase order</Button>
        <Button onClick={() => void reorder()}>Reorder low stock</Button>
        <Button onClick={() => void exportExcel()} disabled={!orders || orders.length === 0}>Export to Excel</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {note ? <p role="status" className="mt-2 text-sm text-ink-2">{note}</p> : null}
      {!orders ? <p className="mt-2 text-ink-2">Loading...</p> : orders.length === 0 ? <p className="mt-3 text-ink-2">No purchase orders match.</p> : (
        <table className="mt-4 w-full max-w-5xl text-left text-sm">
          <thead>
            <tr className="border-b border-line text-ink-2">
              <th className="py-2">PO</th><th>Supplier</th>{outlets?.multi ? <th>Deliver to</th> : null}<th>Reference</th><th>Created</th><th>Expected</th><th>Status</th><th className="text-right">Total</th><th />
            </tr>
          </thead>
          <tbody>
            {orders.map((o) => (
              <tr key={o.id} className="border-b border-line">
                <td className="py-2 font-medium">{o.label}</td>
                <td>{names.get(o.supplierId) ?? ''}</td>
                {outlets?.multi ? <td>{outlets.nameOf(o.outletId)}</td> : null}
                <td>{o.reference}</td>
                <td>{showDay(o.createdAt)}</td>
                <td>{showDay(o.expectedDate)}</td>
                <td>{PO_STATUS_LABELS[o.status]}{o.closedShort ? ' (closed short)' : ''}</td>
                <td className="text-right">{formatRM(o.totalSen)}</td>
                <td className="py-1 text-right"><Button aria-label={`Open ${o.label}`} onClick={() => onOpen(o.id)}>Open</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
