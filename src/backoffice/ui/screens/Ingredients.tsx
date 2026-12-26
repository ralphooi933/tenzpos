import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { formatRM } from '../../../domain/money';
import {
  describePurchaseUnit, formatIngredientQty, INGREDIENT_UNITS, parseIngredientQty, qtyPlaceholder, UNIT_LABELS, type IngredientUnit,
} from '../../../domain/recipes';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { formatMytDateTime } from '../../format';
import {
  listIngredients, loadIngredientLevels, loadIngredientMovements, moveIngredient, movementLabel, saveIngredient, signedQty, totalLevels,
  type Ingredient, type IngredientLevel, type IngredientMovementRow, type StockEntryKind,
} from '../../services/ingredients';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { MoneyInput } from '../components/MoneyInput';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';

interface Draft {
  id?: string;
  name: string;
  code: string;
  baseUnit: IngredientUnit;
  low: string;
  puName: string;
  puSize: string;
  costSen: number | null;
  active: boolean;
}

const blank: Draft = { name: '', code: '', baseUnit: 'g', low: '0', puName: '', puSize: '1', costSen: 0, active: true };
const WHOLE = /^[0-9]+$/;

function IngredientForm({ start, onDone, onCancel }: { start: Draft; onDone: () => Promise<void>; onCancel: () => void }) {
  const deps = useBoDeps();
  const [d, setD] = useState(start);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!WHOLE.test(d.low.trim())) return setError('The low-stock level must be a whole number, 0 or more');
    if (!WHOLE.test(d.puSize.trim()) || Number(d.puSize) < 1) return setError('How many it holds must be a whole number of at least 1');
    if (d.costSen === null) return setError('Enter the cost of one purchase unit');
    setBusy(true);
    try {
      await saveIngredient(deps, {
        ...(d.id ? { id: d.id } : {}), name: d.name, code: d.code, baseUnit: d.baseUnit, lowStockThreshold: Number(d.low),
        purchaseUnitName: d.puName, purchaseUnitSize: Number(d.puSize), costPerPurchaseUnitSen: d.costSen, active: d.active,
      });
      await onDone();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Ingredient form" noValidate onSubmit={(e) => void submit(e)} className="mt-4 grid max-w-3xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 className="col-span-2 text-lg font-bold">{d.id ? 'Edit ingredient' : 'New ingredient'}</h2>
      <Field label="Name"><input className={inputClass} value={d.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="Code (optional)"><input className={inputClass} value={d.code} onChange={(e) => set({ code: e.target.value })} /></Field>
      <Field label="Unit">
        <select className={`${inputClass} min-h-12`} value={d.baseUnit} onChange={(e) => set({ baseUnit: e.target.value as IngredientUnit })}>
          {INGREDIENT_UNITS.map((u) => <option key={u} value={u}>{UNIT_LABELS[u]}</option>)}
        </select>
      </Field>
      <Field label="Low-stock level"><input className={inputClass} inputMode="numeric" value={d.low} onChange={(e) => set({ low: e.target.value })} /></Field>
      <Field label="Bought as (for example 25 kg bag)"><input className={inputClass} value={d.puName} onChange={(e) => set({ puName: e.target.value })} /></Field>
      <Field label="Units in one purchase unit"><input className={inputClass} inputMode="numeric" value={d.puSize} onChange={(e) => set({ puSize: e.target.value })} /></Field>
      <MoneyInput label="Cost of one purchase unit (RM)" value={d.costSen} onChange={(v) => set({ costSen: v })} />
      <label className="flex min-h-12 items-center gap-2 text-sm">
        <input type="checkbox" className="size-5" checked={d.active} onChange={(e) => set({ active: e.target.checked })} />
        In use (switch off instead of deleting)
      </label>
      <div className="col-span-2 flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy}>Save ingredient</Button>
        <Button onClick={onCancel}>Cancel</Button>
        {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
      </div>
    </form>
  );
}

function EntryPanel({ ingredient, kind, onHand, outletId: startOutlet, onDone, onClose }: {
  ingredient: Ingredient;
  kind: StockEntryKind;
  /** The on-hand at the outlet chosen in the screen (for a count). */
  onHand: (outletId: string | null) => number;
  outletId: string | null;
  onDone: () => Promise<void>;
  onClose: () => void;
}) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(startOutlet ?? outlets?.all.find((o) => o.isDefault)?.id ?? null);
  const [packs, setPacks] = useState('');
  const [qty, setQty] = useState('');
  const [reason, setReason] = useState('');
  const [supplier, setSupplier] = useState('');
  const [costSen, setCostSen] = useState<number | null>(ingredient.costPerPurchaseUnitSen);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moves, setMoves] = useState<IngredientMovementRow[] | null>(null);
  // One request id per set of entries: pressing Save again after a failure cannot enter it twice.
  const requestId = useRef(deps.newId());
  const unit = ingredient.baseUnit;
  const title = kind === 'stock_in' ? 'Stock in' : kind === 'disposal' ? 'Dispose' : 'Adjust';

  useEffect(() => {
    let live = true;
    loadIngredientMovements(deps, ingredient.id, 20, outletId).then((m) => live && setMoves(m), () => live && setMoves([]));
    return () => {
      live = false;
    };
  }, [deps, ingredient.id, outletId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    let entry;
    if (kind === 'stock_in' && packs.trim() !== '') {
      if (!WHOLE.test(packs.trim()) || Number(packs) < 1) return setError('Enter a whole number of purchase units');
      entry = { purchaseQty: Number(packs) };
    } else {
      const neg = kind === 'adjustment' && qty.trim().startsWith('-');
      const q = parseIngredientQty(neg ? qty.trim().slice(1) : qty, unit);
      if (q === null || q === 0) return setError(`Enter the quantity in ${unit === 'piece' ? 'pieces' : unit}${kind === 'adjustment' ? ' (use - to take away)' : ''}`);
      entry = { qty: neg ? -q : q };
    }
    if (kind !== 'stock_in' && reason.trim() === '') return setError('Enter a reason');
    if (kind === 'stock_in' && packs.trim() !== '' && costSen === null) return setError('Enter the cost');
    setBusy(true);
    try {
      await moveIngredient(deps, {
        ingredientId: ingredient.id, kind, ...entry, ...(outlets?.multi && outletId ? { outletId } : {}), reason, supplierName: supplier,
        ...(kind === 'stock_in' && packs.trim() !== '' && costSen !== null ? { unitCostSen: costSen } : {}), requestId: requestId.current,
        ...(kind === 'adjustment' ? { expectedOnHand: onHand(outletId) } : {}),
      });
      await onDone();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label={`${title} ${ingredient.name}`} noValidate onSubmit={(e) => void submit(e)} className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">{title}: {ingredient.name}</h2>
      <p className="text-sm text-ink-2">On hand: {formatIngredientQty(onHand(outletId), unit)}. {describePurchaseUnit(ingredient)}</p>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} allLabel={null} label="Outlet" className="col-span-2" />
        {kind === 'stock_in' ? (
          <>
            <Field label={`Purchase units received${ingredient.purchaseUnitName ? ` (${ingredient.purchaseUnitName})` : ''}`}>
              <input className={inputClass} inputMode="numeric" value={packs} onChange={(e) => { requestId.current = deps.newId(); setPacks(e.target.value); }} />
            </Field>
            <MoneyInput label="Cost of one purchase unit (RM)" value={costSen} onChange={setCostSen} />
            <Field label="Supplier (optional)"><input className={inputClass} value={supplier} onChange={(e) => setSupplier(e.target.value)} /></Field>
            <p className="self-end text-sm text-ink-2">Or leave the purchase units empty and type the quantity below.</p>
          </>
        ) : null}
        {kind === 'stock_in' && packs.trim() !== '' ? null : (
          <Field label={kind === 'adjustment' ? 'Change (use - to take away)' : 'Quantity'}>
            <input className={inputClass} placeholder={qtyPlaceholder(unit)} value={qty} onChange={(e) => { requestId.current = deps.newId(); setQty(e.target.value); }} />
          </Field>
        )}
        {kind !== 'stock_in' ? <Field label="Reason"><input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} /></Field> : null}
      </div>
      <div className="mt-3 flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={busy}>Save entry</Button>
        <Button onClick={onClose}>Close</Button>
        {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
      </div>
      <h3 className="mt-4 text-sm font-semibold">Recent movements</h3>
      <ul aria-label="Recent ingredient movements" className="mt-1 max-h-56 overflow-auto text-sm">
        {(moves ?? []).map((m) => (
          <li key={m.id} className="flex gap-3 border-b border-line-soft py-1">
            <span className="w-40 text-ink-2">{formatMytDateTime(m.createdAt)}</span>
            <span className="w-36">{movementLabel(m.type)}</span>
            <span className="w-28 text-right tabular-nums">{signedQty(m.qty, unit)}</span>
            <span className="text-ink-2">{m.reason || m.supplierName || ''}</span>
          </li>
        ))}
      </ul>
    </form>
  );
}

/** Stock > Ingredients: what is in the store room at each outlet, with stock-in, disposal and counting corrections. */
export function Ingredients() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [ingredients, setIngredients] = useState<Ingredient[] | null>(null);
  const [levels, setLevels] = useState<IngredientLevel[]>([]);
  const [lowOnly, setLowOnly] = useState(false);
  const [showOff, setShowOff] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<Draft | null>(null);
  const [entry, setEntry] = useState<{ id: string; kind: StockEntryKind } | null>(null);

  const reload = useCallback(async () => {
    const [ing, lv] = await Promise.all([listIngredients(deps), loadIngredientLevels(deps, outletId)]);
    setIngredients(ing);
    setLevels(lv);
  }, [deps, outletId]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  const totals = useMemo(() => totalLevels(levels), [levels]);
  const onHandAt = (id: string) => (oid: string | null): number =>
    oid ? levels.find((l) => l.ingredientId === id && l.outletId === oid)?.onHand ?? 0 : totals.get(id)?.onHand ?? 0;

  if (!ingredients) {
    return <section><h1 className="text-[26px] font-[750] tracking-tight">Ingredients</h1>{error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : <p className="mt-2 text-ink-2">Loading...</p>}</section>;
  }
  const shown = ingredients
    .filter((i) => showOff || i.active)
    .filter((i) => !lowOnly || totals.get(i.id)?.low === true)
    .sort((a, b) => Number(totals.get(b.id)?.negative ?? 0) - Number(totals.get(a.id)?.negative ?? 0) || Number(totals.get(b.id)?.low ?? 0) - Number(totals.get(a.id)?.low ?? 0) || a.name.localeCompare(b.name));
  const current = entry ? ingredients.find((i) => i.id === entry.id) ?? null : null;

  return (
    <section>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">Ingredients</h1>
        <OutletPicker outlets={outlets} value={outletId} onChange={setOutletId} />
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" className="size-5" checked={lowOnly} onChange={(e) => setLowOnly(e.target.checked)} />
          Low stock only
        </label>
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <input type="checkbox" className="size-5" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} />
          Show ingredients switched off
        </label>
        <Button variant="primary" onClick={() => { setEntry(null); setForm(blank); }}>+ New ingredient</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {shown.length === 0 ? <p className="mt-3 text-ink-2">{ingredients.length === 0 ? 'No ingredients yet.' : 'No ingredients match.'}</p> : (
        <table className="mt-3 w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs uppercase tracking-wide text-ink-3">
              <th className="py-2 font-medium">Ingredient</th><th className="text-right">On hand</th><th className="text-right">Low-stock level</th><th>Bought as</th><th />
            </tr>
          </thead>
          <tbody>
            {shown.map((i) => {
              const t = totals.get(i.id);
              return (
                <tr key={i.id} data-low={String(t?.low === true)} className={`border-b border-line-soft hover:bg-surface ${t?.low ? 'bg-warn/10' : ''}`}>
                  <td className="py-2 font-medium">
                    {i.name} {i.code ? <span className="text-xs text-ink-3">{i.code}</span> : null}
                    {t?.negative ? <span className="ml-2"><Badge tone="danger">Negative stock</Badge></span> : t?.low ? <span className="ml-2"><Badge tone="warn">Low</Badge></span> : null}
                    {!i.active ? <span className="ml-2 text-xs text-ink-3">switched off</span> : null}
                    {outlets?.multi && !outletId ? (
                      <p className="text-xs font-normal text-ink-3">
                        {levels.filter((l) => l.ingredientId === i.id).map((l) => `${l.outletName}: ${formatIngredientQty(l.onHand, i.baseUnit)}`).join(' · ')}
                      </p>
                    ) : null}
                  </td>
                  <td className="text-right tabular-nums">{formatIngredientQty(t?.onHand ?? 0, i.baseUnit)}</td>
                  <td className="text-right tabular-nums">{formatIngredientQty(i.lowStockThreshold, i.baseUnit)}</td>
                  <td className="text-ink-2">{i.purchaseUnitName || formatIngredientQty(i.purchaseUnitSize, i.baseUnit)} at {formatRM(i.costPerPurchaseUnitSen)}</td>
                  <td className="space-x-1 py-1 text-right">
                    <Button className="text-sm" aria-label={`Stock in ${i.name}`} onClick={() => { setForm(null); setEntry({ id: i.id, kind: 'stock_in' }); }}>Stock in</Button>
                    <Button className="text-sm" aria-label={`Dispose ${i.name}`} onClick={() => { setForm(null); setEntry({ id: i.id, kind: 'disposal' }); }}>Dispose</Button>
                    <Button className="text-sm" aria-label={`Adjust ${i.name}`} onClick={() => { setForm(null); setEntry({ id: i.id, kind: 'adjustment' }); }}>Adjust</Button>
                    <Button className="text-sm" aria-label={`Edit ${i.name}`} onClick={() => {
                      setEntry(null);
                      setForm({ id: i.id, name: i.name, code: i.code, baseUnit: i.baseUnit, low: String(i.lowStockThreshold), puName: i.purchaseUnitName, puSize: String(i.purchaseUnitSize), costSen: i.costPerPurchaseUnitSen, active: i.active });
                    }}>Edit</Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {form ? <IngredientForm key={form.id ?? 'new'} start={form} onCancel={() => setForm(null)} onDone={async () => { setForm(null); await reload(); }} /> : null}
      {current && entry ? (
        <EntryPanel
          key={`${current.id}:${entry.kind}`} ingredient={current} kind={entry.kind} onHand={onHandAt(current.id)} outletId={outletId}
          onClose={() => setEntry(null)} onDone={async () => { setEntry(null); await reload(); }}
        />
      ) : null}
    </section>
  );
}
