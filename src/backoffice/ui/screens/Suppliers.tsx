import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { deleteSupplier, listSuppliers, saveSupplier, type Supplier } from '../../services/purchasing';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { SupplierDetails } from '../books/SupplierDetails';
import { reasonOf } from '../errors';

interface Draft {
  id?: string;
  name: string;
  contactPerson: string;
  phone: string;
  email: string;
  address: string;
  notes: string;
  active: boolean;
  was?: Supplier;
}

const blank = (): Draft => ({ name: '', contactPerson: '', phone: '', email: '', address: '', notes: '', active: true });

/** Purchasing > Suppliers: who the shop buys from. Switched off rather than deleted once orders name them. Never sent to the tablets. */
export function Suppliers() {
  const deps = useBoDeps();
  const [list, setList] = useState<Supplier[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The supplier whose switch-on/off or delete is being saved: its buttons are off until the server answers.
  const [working, setWorking] = useState<string | null>(null);
  const workingRef = useRef<string | null>(null);

  const reload = useCallback(async () => setList(await listSuppliers(deps)), [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setFormError(null);
    setBusy(true);
    try {
      await saveSupplier(deps, draft);
      setDraft(null);
      await reload();
    } catch (err) {
      // (It may have been saved and only the answer lost: show it.)
      await reload().catch(() => undefined);
      setFormError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  async function toggle(s: Supplier) {
    if (workingRef.current) return;
    workingRef.current = s.id;
    setWorking(s.id);
    setError(null);
    try {
      await saveSupplier(deps, { ...s, active: !s.active, was: s });
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      workingRef.current = null;
      setWorking(null);
    }
  }

  async function remove(s: Supplier) {
    if (workingRef.current) return;
    workingRef.current = s.id;
    setWorking(s.id);
    setError(null);
    try {
      await deleteSupplier(deps, s.id);
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      workingRef.current = null;
      setWorking(null);
    }
  }

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Suppliers</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        The people and companies you buy from. A supplier is only visible here, never on the counter tablets. One with orders is switched off, not
        deleted, so old orders keep their name.
      </p>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {!list ? (
        <p className="mt-2 text-ink-2">Loading...</p>
      ) : (
        <>
          {list.length === 0 ? <p className="mt-3 text-ink-2">No suppliers yet.</p> : (
            <table className="mt-4 w-full max-w-4xl text-left text-sm">
              <thead>
                <tr className="border-b border-line text-ink-2">
                  <th className="py-2">Name</th>
                  <th>Contact</th>
                  <th>Phone</th>
                  <th>Email</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.map((s) => (
                  <tr key={s.id} className="border-b border-line">
                    <td className="py-2 font-medium">{s.name}</td>
                    <td>{s.contactPerson}</td>
                    <td>{s.phone}</td>
                    <td>{s.email}</td>
                    <td>{working === s.id ? <span role="status">Saving...</span> : s.active ? 'Active' : 'Off'}</td>
                    <td className="flex justify-end gap-2 py-1">
                      <Button aria-label={`Edit ${s.name}`} onClick={() => { setFormError(null); setDraft({ ...s, was: s }); }}>Edit</Button>
                      <Button aria-label={`${s.active ? 'Switch off' : 'Switch on'} ${s.name}`} disabled={working !== null} onClick={() => void toggle(s)}>
                        {s.active ? 'Switch off' : 'Switch on'}
                      </Button>
                      <Button aria-label={`Delete ${s.name}`} disabled={working !== null} onClick={() => void remove(s)}>Delete</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <Button className="mt-3" onClick={() => { setFormError(null); setDraft(blank()); }}>+ Add supplier</Button>
        </>
      )}

      {draft ? (
        <form aria-label={draft.id ? 'Edit supplier' : 'Add supplier'} noValidate onSubmit={(e) => void submit(e)}
          className="mt-4 grid max-w-3xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
          <Field label="Name"><input className={inputClass} maxLength={120} value={draft.name} onChange={(e) => set({ name: e.target.value })} /></Field>
          <Field label="Contact person"><input className={inputClass} value={draft.contactPerson} onChange={(e) => set({ contactPerson: e.target.value })} /></Field>
          <Field label="Phone"><input className={inputClass} inputMode="tel" value={draft.phone} onChange={(e) => set({ phone: e.target.value })} /></Field>
          <Field label="Email"><input className={inputClass} inputMode="email" value={draft.email} onChange={(e) => set({ email: e.target.value })} /></Field>
          <div className="col-span-2"><Field label="Address"><textarea className={inputClass} rows={2} value={draft.address} onChange={(e) => set({ address: e.target.value })} /></Field></div>
          <div className="col-span-2"><Field label="Notes"><textarea className={inputClass} rows={2} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} /></Field></div>
          <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
            <input type="checkbox" className="size-5" checked={draft.active} onChange={(e) => set({ active: e.target.checked })} />
            Active (can be chosen on new orders)
          </label>
          <div className="col-span-2 flex items-center gap-3">
            <Button type="submit" variant="primary" disabled={busy}>Save supplier</Button>
            <Button onClick={() => setDraft(null)}>Cancel</Button>
            {formError ? <p role="alert" className={`text-sm ${errorBoxClass}`}>{formError}</p> : null}
          </div>
        </form>
      ) : null}
      {draft?.id ? <SupplierDetails supplierId={draft.id} /> : null}
    </section>
  );
}
