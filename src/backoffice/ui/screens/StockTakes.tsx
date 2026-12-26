import { useEffect, useRef, useState } from 'react';
import { formatVarianceSen, STOCKTAKE_STATUSES, STOCKTAKE_STATUS_LABELS, type StocktakeStatus } from '../../../domain/transfers';
import { Button, errorBoxClass } from '../../../ui';
import { createStocktake, listStocktakes, loadCategoryChoices, type CategoryChoice, type Stocktake } from '../../services/stocktake';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { downloadBlob, type Download } from '../download';
import { useOutlets } from '../useOutlets';
import { reasonOf } from '../errors';
import { showDay } from './showDay';
import { Sheet } from './StocktakeSheet';

type View = { kind: 'list' } | { kind: 'new' } | { kind: 'sheet'; id: string };

/** Stock > Stock-takes: count the shelves of one outlet and post the differences as stock adjustments. Works for every shop. */
export function StockTakes({ download = downloadBlob, print = () => window.print() }: { download?: Download; print?: () => void } = {}) {
  const [view, setView] = useState<View>({ kind: 'list' });
  if (view.kind === 'new') return <NewSheet onDone={(id) => setView(id ? { kind: 'sheet', id } : { kind: 'list' })} />;
  if (view.kind === 'sheet') return <Sheet id={view.id} download={download} print={print} onBack={() => setView({ kind: 'list' })} />;
  return <TakeList onOpen={(id) => setView({ kind: 'sheet', id })} onNew={() => setView({ kind: 'new' })} />;
}

// ------------------------------------------------------------------ list

function TakeList({ onOpen, onNew }: { onOpen: (id: string) => void; onNew: () => void }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [status, setStatus] = useState<StocktakeStatus | ''>('');
  const [rows, setRows] = useState<Stocktake[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listStocktakes(deps, status).then(
      (r) => live && setRows(r),
      (e: unknown) => live && setError(reasonOf(e)),
    );
    return () => {
      live = false;
    };
  }, [deps, status]);

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Stock-takes</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Count what is on the shelves. Each count is compared with the stock at the moment you counted that item, so sales while you count do not upset the result.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <Field label="Status">
          <select className={`${inputClass} min-h-12`} value={status} onChange={(e) => setStatus(e.target.value as StocktakeStatus | '')}>
            <option value="">All</option>
            {STOCKTAKE_STATUSES.map((s) => <option key={s} value={s}>{STOCKTAKE_STATUS_LABELS[s]}</option>)}
          </select>
        </Field>
        <Button variant="primary" onClick={onNew}>+ New stock-take</Button>
      </div>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {!rows ? <p className="mt-2 text-ink-2">Loading...</p> : rows.length === 0 ? <p className="mt-3 text-ink-2">No stock-takes yet.</p> : (
        <table className="mt-4 w-full max-w-5xl text-left text-sm">
          <thead>
            <tr className="border-b border-line text-ink-2">
              <th className="py-2">Stock-take</th>{outlets?.multi ? <th>Outlet</th> : null}<th>Covers</th><th>Created</th><th>Status</th><th className="text-right">Variance</th><th />
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className="border-b border-line">
                <td className="py-2 font-medium">{t.label}{t.blind ? ' (blind)' : ''}</td>
                {outlets?.multi ? <td>{outlets.nameOf(t.outletId)}</td> : null}
                <td>{t.scopeLabel}</td>
                <td>{showDay(t.createdAt)}</td>
                <td>{STOCKTAKE_STATUS_LABELS[t.status]}</td>
                <td className="text-right">{t.status === 'posted' ? formatVarianceSen(t.postedVarianceSen) : ''}</td>
                <td className="py-1 text-right"><Button aria-label={`Open ${t.label}`} onClick={() => onOpen(t.id)}>Open</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ------------------------------------------------------------------ new sheet

function NewSheet({ onDone }: { onDone: (id: string | null) => void }) {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [outletId, setOutletId] = useState<string | null>(null);
  const [categories, setCategories] = useState<CategoryChoice[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([]);
  const [blind, setBlind] = useState(false);
  const [remark, setRemark] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One request id per new sheet: pressing Create again after a failure cannot make two sheets.
  const requestId = useRef(deps.newId());

  useEffect(() => {
    loadCategoryChoices(deps).then(setCategories, (e: unknown) => setError(reasonOf(e)));
  }, [deps]);

  async function create() {
    setError(null);
    setBusy(true);
    try {
      const target = outlets?.multi ? (outletId ?? outlets.active[0]?.id) : undefined;
      const r = await createStocktake(deps, { requestId: requestId.current, ...(target ? { outletId: target } : {}), categoryIds: chosen, blind, remark });
      onDone(r.id);
    } catch (e) {
      setError(reasonOf(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">New stock-take</h1>
      <form aria-label="New stock-take" noValidate onSubmit={(e) => { e.preventDefault(); void create(); }} className="mt-3 flex max-w-3xl flex-col gap-3">
        <OutletPicker outlets={outlets} value={outletId ?? outlets?.active[0]?.id ?? null} onChange={setOutletId} allLabel={null} label="Outlet to count" />
        <fieldset className="rounded-xl border border-line p-3">
          <legend className="px-1 text-sm font-medium text-ink-2">What to count</legend>
          <p className="text-sm text-ink-2">{chosen.length === 0 ? 'Every item (tick categories to count only some).' : `${chosen.length} categories chosen.`}</p>
          <div className="mt-2 flex flex-wrap gap-4">
            {(categories ?? []).map((c) => (
              <label key={c.id} className="flex min-h-12 items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  className="size-5"
                  checked={chosen.includes(c.id)}
                  onChange={(e) => setChosen((cs) => (e.target.checked ? [...cs, c.id] : cs.filter((x) => x !== c.id)))}
                />
                {c.name}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
          <input type="checkbox" className="size-5" checked={blind} onChange={(e) => setBlind(e.target.checked)} />
          Blind count: hide the quantities the system expects from whoever is counting
        </label>
        <Field label="Remark"><input className={inputClass} value={remark} onChange={(e) => setRemark(e.target.value)} /></Field>
        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" disabled={busy}>Create count sheet</Button>
          <Button onClick={() => onDone(null)}>Cancel</Button>
          {error ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{error}</p> : null}
        </div>
      </form>
    </section>
  );
}
