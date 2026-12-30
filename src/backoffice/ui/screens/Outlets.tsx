import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { loadOutlets, saveOutlet, setDefaultOutlet, setOutletActive, type OutletRow, type OutletSet } from '../../services/outlets';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { messageOf } from '../errors';

interface Draft {
  id?: string;
  name: string;
  code: string;
  address: string;
  phone: string;
}

const blank: Draft = { name: '', code: '', address: '', phone: '' };

/**
 * Settings > Outlets: the places the shop sells from. Items, prices, promotions and members are shared; stock, sales, shifts
 * and pre-orders belong to an outlet. Switched off, never deleted (old sales name them). Exactly one is the default.
 */
export function Outlets() {
  const deps = useBoDeps();
  const [set, setSet] = useState<OutletSet | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => setSet(await loadOutlets(deps)), [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(messageOf(e)));
  }, [reload]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setFormError(null);
    setBusy(true);
    try {
      await saveOutlet(deps, draft);
      setDraft(null);
      await reload();
    } catch (err) {
      // (It may have been saved and only the answer lost: show it.)
      await reload().catch(() => undefined);
      setFormError(messageOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function act(run: () => Promise<void>) {
    setError(null);
    try {
      await run();
      await reload();
    } catch (err) {
      setError(messageOf(err));
    }
  }

  const edit = (o: OutletRow): void => setDraft({ id: o.id, name: o.name, code: o.code, address: o.address, phone: o.phone });

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Outlets</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        A shop can sell from more than one place. Each tablet belongs to one outlet (move it on the Devices screen), and stock, sales, shifts and
        pre-orders are kept per outlet. Items, prices, promotions, vouchers and members are shared by all outlets.
      </p>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      <div className="mt-3">
        <Button variant="primary" className="text-sm" onClick={() => { setDraft(blank); setFormError(null); }}>
          Add outlet
        </Button>
      </div>

      {draft ? (
        <form
          aria-label="Outlet form"
          onSubmit={(e) => void submit(e)}
          className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
        >
          <Field label="Name">
            <input className={inputClass} value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label="Short code">
            <input className={inputClass} value={draft.code} maxLength={8} onChange={(e) => setDraft({ ...draft, code: e.target.value })} />
          </Field>
          <div className="col-span-2">
            <Field label="Address (printed on receipts; blank uses the shop address)">
              <input className={inputClass} value={draft.address} maxLength={300} onChange={(e) => setDraft({ ...draft, address: e.target.value })} />
            </Field>
          </div>
          <Field label="Phone (blank uses the shop phone)">
            <input className={inputClass} value={draft.phone} maxLength={40} onChange={(e) => setDraft({ ...draft, phone: e.target.value })} />
          </Field>
          <div className="col-span-2 flex items-center gap-2">
            <Button variant="primary" type="submit" disabled={busy} className="text-sm">
              Save outlet
            </Button>
            <Button onClick={() => setDraft(null)} className="text-sm">
              Cancel
            </Button>
          </div>
          {formError ? (
            <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
              {formError}
            </p>
          ) : null}
        </form>
      ) : null}

      {set === null ? (
        error ? null : <p className="mt-3 text-ink-2">Loading...</p>
      ) : (
        <ul aria-label="Outlets" className="mt-4 flex max-w-3xl flex-col gap-2">
          {set.all.map((o) => (
            <li key={o.id} className="flex items-start justify-between gap-3 rounded-2xl border border-line bg-surface p-4">
              <div>
                <p className="font-bold">
                  {o.name} <span className="font-mono text-sm font-normal text-ink-3">{o.code}</span>
                </p>
                {o.address ? <p className="text-sm text-ink-2">{o.address}</p> : null}
                {o.phone ? <p className="text-sm text-ink-2">{o.phone}</p> : null}
                <p className="mt-1 flex gap-2">
                  {o.isDefault ? <Badge tone="success">Default</Badge> : null}
                  {!o.active ? <Badge tone="warn">Switched off</Badge> : null}
                </p>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button aria-label={`Edit ${o.name}`} onClick={() => edit(o)} className="text-sm">
                  Edit
                </Button>
                {o.active && !o.isDefault ? (
                  <Button aria-label={`Make ${o.name} the default`} onClick={() => void act(() => setDefaultOutlet(deps, o.id))} className="text-sm">
                    Make default
                  </Button>
                ) : null}
                {!o.isDefault ? (
                  <Button
                    aria-label={`${o.active ? 'Switch off' : 'Switch on'} ${o.name}`}
                    onClick={() => void act(() => setOutletActive(deps, o.id, !o.active))}
                    className="text-sm"
                  >
                    {o.active ? 'Switch off' : 'Switch on'}
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
