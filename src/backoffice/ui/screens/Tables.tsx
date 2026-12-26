import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { loadFloor, saveArea, saveTable, type DiningTable, type FloorArea } from '../../services/floor';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { OutletPicker } from '../components/OutletPicker';
import { useOutlets } from '../useOutlets';
import { messageOf } from '../errors';
import { reloadingAction } from '../reloadingAction';

interface TableDraft {
  id?: string;
  areaId: string;
  name: string;
  seats: string;
  posX: string;
  posY: string;
}

/**
 * Settings > Tables: the areas of an outlet and the tables in them. Column and row say where a table sits on the tablet's floor
 * plan. Switched off, never deleted.
 */
export function Tables() {
  const deps = useBoDeps();
  const outlets = useOutlets();
  const [picked, setPicked] = useState<string | null>(null);
  const outletId = picked ?? outlets?.all.find((o) => o.isDefault)?.id ?? null;
  const [floor, setFloor] = useState<{ areas: FloorArea[]; tables: DiningTable[] } | null>(null);
  const [areaName, setAreaName] = useState('');
  const [draft, setDraft] = useState<TableDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    if (outletId) setFloor(await loadFloor(deps, outletId));
  }, [deps, outletId]);
  useEffect(() => {
    setFloor(null);
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  const act = reloadingAction({ reload, setError, setBusy, explain: messageOf });

  async function addArea(e: FormEvent) {
    e.preventDefault();
    if (outletId && (await act(() => saveArea(deps, { outletId, name: areaName })))) setAreaName('');
  }

  async function submitTable(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    const t = { ...draft, seats: Number(draft.seats), posX: Number(draft.posX), posY: Number(draft.posY) };
    if (await act(() => saveTable(deps, t))) setDraft(null);
  }

  const number = (label: string, key: 'seats' | 'posX' | 'posY', min: number, max: number) =>
    draft && (
      <Field label={label}>
        <input
          type="number"
          className={inputClass}
          min={min}
          max={max}
          required
          value={draft[key]}
          onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
        />
      </Field>
    );

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Tables</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        Areas and tables for dine-in. The counter shows them when dine-in is switched on in Settings.
      </p>
      <OutletPicker outlets={outlets} value={outletId} onChange={setPicked} allLabel={null} className="mt-2" />
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}

      <form aria-label="Area form" onSubmit={(e) => void addArea(e)} className="mt-3 flex max-w-xl items-end gap-2">
        <Field label="New area">
          <input className={inputClass} value={areaName} maxLength={40} required onChange={(e) => setAreaName(e.target.value)} />
        </Field>
        <Button type="submit" variant="primary" className="text-sm" disabled={busy || !outletId}>
          Add area
        </Button>
      </form>

      {draft ? (
        <form
          aria-label="Table form"
          onSubmit={(e) => void submitTable(e)}
          className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
        >
          <Field label="Table name">
            <input className={inputClass} value={draft.name} maxLength={20} required onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          {number('Seats', 'seats', 1, 100)}
          {number('Column', 'posX', 0, 99)}
          {number('Row', 'posY', 0, 99)}
          <div className="col-span-2 flex gap-2">
            <Button variant="primary" type="submit" className="text-sm" disabled={busy}>
              Save table
            </Button>
            <Button className="text-sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      {floor === null ? (
        error ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : (
        floor.areas.map((a) => (
          <section key={a.id} aria-label={`Area ${a.name}`} className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-bold">
                {a.name} {!a.active ? <Badge tone="warn">Switched off</Badge> : null}
              </h2>
              <div className="flex gap-2">
                {a.active ? (
                  <Button
                    className="text-sm"
                    aria-label={`Add table to ${a.name}`}
                    onClick={() => setDraft({ areaId: a.id, name: '', seats: '2', posX: '0', posY: '0' })}
                  >
                    Add table
                  </Button>
                ) : null}
                <Button
                  className="text-sm"
                  aria-label={`${a.active ? 'Switch off' : 'Switch on'} area ${a.name}`}
                  onClick={() => void act(() => saveArea(deps, { ...a, active: !a.active }))}
                >
                  {a.active ? 'Switch off' : 'Switch on'}
                </Button>
              </div>
            </div>
            <ul className="mt-2 text-sm">
              {floor.tables
                .filter((t) => t.areaId === a.id)
                .map((t) => (
                  <li key={t.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft py-2">
                    <span>
                      <span className="font-medium">{t.name}</span>
                      <span className="text-ink-3">
                        {' '}
                        {t.seats} seats, column {t.posX}, row {t.posY}
                      </span>{' '}
                      {!t.active ? <Badge tone="warn">Switched off</Badge> : null}
                    </span>
                    <span className="flex gap-2">
                      <Button
                        className="text-sm"
                        aria-label={`Edit table ${t.name}`}
                        onClick={() =>
                          setDraft({ id: t.id, areaId: a.id, name: t.name, seats: String(t.seats), posX: String(t.posX), posY: String(t.posY) })
                        }
                      >
                        Edit
                      </Button>
                      <Button
                        className="text-sm"
                        aria-label={`${t.active ? 'Switch off' : 'Switch on'} table ${t.name}`}
                        onClick={() => void act(() => saveTable(deps, { ...t, active: !t.active }))}
                      >
                        {t.active ? 'Switch off' : 'Switch on'}
                      </Button>
                    </span>
                  </li>
                ))}
            </ul>
          </section>
        ))
      )}
    </section>
  );
}
