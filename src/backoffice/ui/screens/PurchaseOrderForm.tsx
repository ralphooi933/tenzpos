import { useEffect, useMemo, useRef, useState } from 'react';
import { formatRM } from '../../../domain/money';
import { parseOrderQty, parseUnitCost, poLineTotalSen, qtyHint } from '../../../domain/purchasing';
import type { SoldBy } from '../../../domain/types';
import { DateField } from '../../../shared/DateField';
import { loadOrder, saveOrder, type OrderableItem, type Supplier } from '../../services/purchasing';
import { Button, errorBoxClass } from '../../../ui';
import { type Ingredient } from '../../services/ingredients';
import { useBoDeps } from '../BoDepsContext';
import { Field, dateBoxClass, inputClass } from '../components/Field';
import { SearchSelect } from '../components/SearchSelect';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';

export interface FormLine {
  /** An item line; empty for an ingredient line. */
  variantId: string;
  /** An ingredient line: the quantity is in purchase units and the cost is per purchase unit. */
  ingredientId?: string;
  qtyText: string;
  costText: string;
}

export const costText = (sen: number): string => (sen / 100).toFixed(2);

export function OrderForm({ suppliers, items, ingredients, id, prefill, outletId: startOutlet, onDone }: {
  suppliers: Supplier[];
  items: OrderableItem[];
  ingredients: Ingredient[];
  id?: string;
  prefill?: FormLine[];
  outletId?: string;
  onDone: (id: string | null) => void;
}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  // Where the goods are delivered; empty means the shop's default outlet (what a one-outlet shop always has).
  const [outletId, setOutletId] = useState<string>(startOutlet ?? '');
  const byId = useMemo(() => new Map(items.map((i) => [i.variantId, i])), [items]);
  const ingById = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients]);
  const [supplierId, setSupplierId] = useState('');
  const [reference, setReference] = useState('');
  const [remark, setRemark] = useState('');
  const [expected, setExpected] = useState('');
  const [lines, setLines] = useState<FormLine[]>(prefill ?? []);
  const [version, setVersion] = useState<number | undefined>();
  const [ready, setReady] = useState(id === undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request id per new order: pressing Save again after a failure cannot make two orders.
  const requestId = useRef(deps.newId());

  useEffect(() => {
    if (!id) return;
    loadOrder(deps, id).then(
      (d) => {
        setSupplierId(d.order.supplierId);
        setOutletId(d.order.outletId);
        setReference(d.order.reference);
        setRemark(d.order.remark);
        setExpected(d.order.expectedDate ?? '');
        setVersion(d.order.version);
        setLines(d.lines.map((l) => ({ variantId: l.variantId, ...(l.ingredientId ? { ingredientId: l.ingredientId } : {}), qtyText: String(l.qtyOrdered), costText: costText(l.unitCostSen) })));
        setReady(true);
      },
      (e: unknown) => setError(reasonOf(e)),
    );
  }, [deps, id]);

  const choosable = suppliers.filter((s) => s.active || s.id === supplierId);
  const parsed = lines.map((l) => {
    const ing = l.ingredientId ? ingById.get(l.ingredientId) : undefined;
    const item = l.ingredientId ? undefined : byId.get(l.variantId);
    const soldBy: SoldBy = item?.soldBy ?? 'unit';
    const label = ing ? `${ing.name}${ing.code ? ` (${ing.code})` : ''}` : item?.label ?? l.ingredientId ?? l.variantId;
    return { l, item, ing, label, soldBy, qty: parseOrderQty(l.qtyText, soldBy), cost: parseUnitCost(l.costText) };
  });
  const total = parsed.reduce((s, p) => (p.qty !== null && p.cost !== null ? s + poLineTotalSen(p.qty, p.cost, p.soldBy) : s), 0);

  const patch = (i: number, p: Partial<FormLine>) => setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...p } : l)));

  async function save() {
    setError(null);
    if (!supplierId) return setError('Choose the supplier');
    if (lines.length === 0) return setError('Add at least one item');
    const bad = parsed.findIndex((p) => p.qty === null || p.cost === null);
    if (bad >= 0) return setError(`Check the quantity and price of ${parsed[bad]!.label}`);
    setBusy(true);
    try {
      const head = await saveOrder(deps, {
        id, requestId: requestId.current, baseVersion: version, supplierId, ...(outlets?.multi && outletId ? { outletId } : {}), reference, remark, expectedDate: expected || null,
        lines: parsed.map((p) => (p.l.ingredientId ? { ingredientId: p.l.ingredientId, qty: p.qty!, unitCostSen: p.cost! } : { variantId: p.l.variantId, qty: p.qty!, unitCostSen: p.cost! })),
      });
      onDone(head.id);
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  if (!ready) return error ? <p role="alert" className={errorBoxClass}>{error}</p> : <p className="text-ink-2">Loading...</p>;
  const unused = items.filter((i) => !lines.some((l) => !l.ingredientId && l.variantId === i.variantId)).map((i) => ({ id: i.variantId, label: i.label }));
  const unusedIngredients = ingredients.filter((i) => i.active && !lines.some((l) => l.ingredientId === i.id)).map((i) => ({ id: i.id, label: i.name }));

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">{id ? 'Edit purchase order' : 'New purchase order'}</h1>
      <form aria-label="Purchase order" noValidate onSubmit={(e) => { e.preventDefault(); void save(); }} className="mt-3 flex max-w-4xl flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="Supplier">
            <select className={`${inputClass} min-h-12`} value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
              <option value="">Choose...</option>
              {choosable.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          {outlets?.multi ? (
            <OutletPicker outlets={outlets} value={outletId || (outlets.all[0]?.id ?? null)} onChange={(v) => setOutletId(v ?? '')} allLabel={null} label="Deliver to" className="col-span-2" />
          ) : null}
          <Field label="Reference"><input className={inputClass} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
          <div className="flex flex-col gap-1">
            <span className="text-sm font-medium text-ink-2">Expected date</span>
            <DateField aria-label="Expected date" value={expected} onChange={setExpected} className={dateBoxClass} clearable />
          </div>
          <Field label="Remark"><input className={inputClass} value={remark} onChange={(e) => setRemark(e.target.value)} /></Field>
        </div>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-ink-2"><th className="py-2">Item</th><th>Quantity</th><th>Unit cost (RM)</th><th className="text-right">Line total</th><th /></tr>
          </thead>
          <tbody>
            {parsed.map((p, i) => (
              <tr key={p.l.ingredientId ?? p.l.variantId} className="border-b border-line align-top">
                <td className="py-2 font-medium">{p.label}<span className="block text-xs text-ink-3">{p.ing ? `ingredient, ordered in ${p.ing.purchaseUnitName || `units of ${p.ing.purchaseUnitSize} ${p.ing.baseUnit}`}` : p.soldBy === 'kg' ? 'priced per kg' : p.soldBy === '100g' ? 'priced per 100 g' : 'priced per piece'}</span></td>
                <td>
                  <input aria-label={`Quantity of ${p.label}`} className={`${inputClass} w-36`} placeholder={p.ing ? 'purchase units' : qtyHint(p.soldBy)} value={p.l.qtyText} onChange={(e) => patch(i, { qtyText: e.target.value })} />
                </td>
                <td>
                  <input aria-label={`Unit cost of ${p.label}`} className={`${inputClass} w-28`} inputMode="decimal" value={p.l.costText} onChange={(e) => patch(i, { costText: e.target.value })} />
                </td>
                <td className="text-right">{p.qty !== null && p.cost !== null ? formatRM(poLineTotalSen(p.qty, p.cost, p.soldBy)) : ''}</td>
                <td className="text-right"><Button aria-label={`Remove ${p.label}`} onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))}>Remove</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
        <SearchSelect
          label="Add item"
          options={unused}
          value={null}
          onChange={(vid) => {
            const it = byId.get(vid);
            if (it) setLines((ls) => [...ls, { variantId: vid, qtyText: '', costText: costText(it.costSen) }]);
          }}
        />
        {ingredients.length > 0 ? (
          <SearchSelect
            label="Add ingredient"
            options={unusedIngredients}
            value={null}
            onChange={(iid) => {
              const ing = ingById.get(iid);
              if (ing) setLines((ls) => [...ls, { variantId: '', ingredientId: iid, qtyText: '', costText: costText(ing.costPerPurchaseUnitSen) }]);
            }}
          />
        ) : null}
        <p className="text-sm text-ink-2">Total (worked out again by the server): <strong>{formatRM(total)}</strong></p>
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" disabled={busy}>Save draft</Button>
          <Button onClick={() => onDone(id ?? null)}>Cancel</Button>
          {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
        </div>
      </form>
    </section>
  );
}
