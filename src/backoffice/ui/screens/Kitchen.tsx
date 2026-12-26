import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { has } from '../../../shared/mode';
import { loadKitchen, routeCategory, routeItem, saveStation, type KitchenSetup, type KitchenStation } from '../../services/kitchen';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';
import { reloadingAction } from '../reloadingAction';

/** Items listed without searching are those with their own route; a search adds matches up to this many. */
const MATCHES = 20;

interface Draft {
  id?: string;
  name: string;
  printer: string;
  amber: string;
  red: string;
}

const blank: Draft = { name: '', printer: '', amber: '10', red: '20' };

/** Settings > Kitchen: the stations of an outlet and what goes to each. */
export function Kitchen() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [picked, setPicked] = useState<string | null>(null);
  const outletId = picked ?? outlets?.all.find((o) => o.isDefault)?.id ?? null;
  const [setup, setSetup] = useState<KitchenSetup | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (outletId) setSetup(await loadKitchen(deps, outletId));
  }, [deps, outletId]);
  useEffect(() => {
    setSetup(null);
    setDraft(null);
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  const act = reloadingAction({ reload, setError, setBusy, explain: messageOf });

  const save = (s: KitchenStation, active: boolean) => act(() => saveStation(deps, { ...s, active }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!draft || !outletId) return;
    const old = setup?.stations.find((s) => s.id === draft.id);
    const ok = await act(() =>
      saveStation(deps, {
        ...(draft.id ? { id: draft.id } : {}), outletId, name: draft.name, printerDeviceId: draft.printer || null,
        amberMin: Number(draft.amber), redMin: Number(draft.red), sortOrder: old?.sortOrder ?? 0, active: old?.active ?? true,
      }),
    );
    if (ok) setDraft(null);
  }

  const live = setup?.stations.filter((s) => s.active) ?? [];
  const stationName = (id: string) => setup?.stations.find((s) => s.id === id)?.name ?? '';
  const q = search.trim().toLowerCase();
  const items = setup
    ? [
        ...setup.items.filter((i) => i.id in setup.itemRoutes),
        ...(q === '' ? [] : setup.items.filter((i) => !(i.id in setup.itemRoutes) && i.name.toLowerCase().includes(q)).slice(0, MATCHES)),
      ]
    : [];
  const minutes = (label: string, key: 'amber' | 'red') =>
    draft && (
      <Field label={label}>
        <input
          type="number" className={inputClass} min={1} max={240} required value={draft[key]}
          onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
        />
      </Field>
    );

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Kitchen</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        {has('kitchenDisplay')
          ? 'Stations get a ticket for what the counter sends them, on a printer, a kitchen display, or both. A kitchen display is added on the Devices screen.'
          : 'Stations get a printed ticket for what the counter sends them. Choose T1, this tablet, as the printer.'}
      </p>
      <OutletPicker outlets={outlets} value={outletId} onChange={setPicked} allLabel={null} className="mt-2" />
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}

      {draft ? (
        <form
          aria-label="Station form"
          onSubmit={(e) => void submit(e)}
          className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
        >
          <Field label="Station name">
            <input className={inputClass} value={draft.name} maxLength={30} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label="Printer on tablet">
            <select className={inputClass} value={draft.printer} onChange={(e) => setDraft({ ...draft, printer: e.target.value })}>
              <option value="">{has('kitchenDisplay') ? 'No printer (display only)' : 'No printer'}</option>
              {[...new Set([...(setup?.printerTablets ?? []), ...(draft.printer ? [draft.printer] : [])])].map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
          </Field>
          {minutes('Amber after (minutes)', 'amber')}
          {minutes('Red after (minutes)', 'red')}
          <div className="col-span-2 flex gap-2">
            <Button variant="primary" type="submit" className="text-sm" disabled={busy}>
              Save station
            </Button>
            <Button className="text-sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button variant="primary" className="mt-3 text-sm" disabled={!outletId} onClick={() => setDraft(blank)}>
          Add station
        </Button>
      )}

      {setup === null ? (
        error ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : setup.stations.length === 0 ? (
        <p className="mt-3 text-ink-2">No stations yet. Until there is one, nothing is sent to a kitchen.</p>
      ) : (
        <>
          <ul aria-label="Stations" className="mt-3 max-w-3xl rounded-2xl border border-line bg-surface px-4 text-sm">
            {setup.stations.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft py-2 first:border-t-0">
                <span>
                  <span className="font-medium">{s.name}</span>
                  <span className="text-ink-3">
                    {' '}
                    {s.printerDeviceId ? `printer on ${s.printerDeviceId}` : 'display only'}, amber {s.amberMin} min, red {s.redMin} min
                  </span>{' '}
                  {!s.active ? <Badge tone="warn">Switched off</Badge> : null}
                </span>
                <span className="flex gap-2">
                  <Button
                    className="text-sm" aria-label={`Edit station ${s.name}`}
                    onClick={() => setDraft({ id: s.id, name: s.name, printer: s.printerDeviceId ?? '', amber: String(s.amberMin), red: String(s.redMin) })}
                  >
                    Edit
                  </Button>
                  <Button className="text-sm" aria-label={`${s.active ? 'Switch off' : 'Switch on'} station ${s.name}`} onClick={() => void save(s, !s.active)}>
                    {s.active ? 'Switch off' : 'Switch on'}
                  </Button>
                </span>
              </li>
            ))}
          </ul>

          <section aria-label="Category routing" className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
            <h2 className="font-bold">Which station gets each category</h2>
            {setup.categories.map((c) => {
              const at = setup.categoryRoutes[c.id] ?? '';
              return (
                <label key={c.id} className="mt-2 flex items-center justify-between gap-3 text-sm">
                  <span className="font-medium">{c.name}</span>
                  <select
                    aria-label={`Station for category ${c.name}`}
                    className={`${inputClass} max-w-64`}
                    value={at}
                    disabled={busy || !outletId}
                    onChange={(e) => void act(() => routeCategory(deps, outletId!, c.id, e.target.value || null))}
                  >
                    <option value="">Not sent to the kitchen</option>
                    {live.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                    {at && !live.some((s) => s.id === at) ? <option value={at}>{stationName(at)} (switched off)</option> : null}
                  </select>
                </label>
              );
            })}
          </section>

          <section aria-label="Item routing" className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
            <h2 className="font-bold">Items that differ from their category</h2>
            <Field label="Find an item">
              <input type="search" className={inputClass} value={search} onChange={(e) => setSearch(e.target.value)} />
            </Field>
            {items.length === 0 ? <p className="mt-2 text-sm text-ink-2">{q ? 'No item matches.' : 'None. Search to set one.'}</p> : null}
            {items.map((i) => {
              const own = i.id in setup.itemRoutes ? (setup.itemRoutes[i.id] ?? 'none') : 'inherit';
              return (
                <label key={i.id} className="mt-2 flex items-center justify-between gap-3 text-sm">
                  <span className="font-medium">{i.name}</span>
                  <select
                    aria-label={`Station for item ${i.name}`}
                    className={`${inputClass} max-w-64`}
                    value={own}
                    disabled={busy || !outletId}
                    onChange={(e) => void act(() => routeItem(deps, outletId!, i.id, e.target.value))}
                  >
                    <option value="inherit">As its category</option>
                    <option value="none">Never sent to the kitchen</option>
                    {live.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                    {own !== 'inherit' && own !== 'none' && !live.some((s) => s.id === own) ? (
                      <option value={own}>{stationName(own)} (switched off)</option>
                    ) : null}
                  </select>
                </label>
              );
            })}
          </section>
        </>
      )}
    </section>
  );
}
