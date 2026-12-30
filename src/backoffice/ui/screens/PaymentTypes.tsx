import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { PAYMENT_KINDS, PAYMENT_KIND_LABELS, PAYMENT_NAME_MAX, type PaymentType } from '../../../domain/paymentTypes';
import type { PaymentKind } from '../../../domain/types';
import { loadPaymentTypes, savePaymentType } from '../../services/paymentTypes';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { reasonOf } from '../errors';

interface Draft {
  id?: string;
  name: string;
  kind: PaymentKind;
  opensDrawer: boolean;
  needsReference: boolean;
  active: boolean;
  sortOrder: string;
  /** The type as it was when Edit was pressed. */
  was?: PaymentType;
}

const blank = (next: number): Draft => ({ name: '', kind: 'other', opensDrawer: false, needsReference: false, active: true, sortOrder: String(next) });

/** Settings > Payment types: the ways a customer can pay at the counter. Turned off, never deleted (old sales name them). */
export function PaymentTypes() {
  const deps = useBoDeps();
  const [types, setTypes] = useState<PaymentType[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reload = useCallback(async () => {
    setTypes(await loadPaymentTypes(deps));
  }, [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!draft) return;
    setFormError(null);
    setBusy(true);
    try {
      await savePaymentType(deps, {
        id: draft.id,
        was: draft.was,
        name: draft.name,
        kind: draft.kind,
        opensDrawer: draft.opensDrawer,
        needsReference: draft.needsReference,
        active: draft.active,
        sortOrder: Number(draft.sortOrder.trim() === '' ? NaN : draft.sortOrder),
      });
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

  async function toggleActive(t: PaymentType) {
    setError(null);
    try {
      await savePaymentType(deps, { ...t, active: !t.active, was: t });
      await reload();
    } catch (err) {
      setError(reasonOf(err));
    }
  }

  const nextSort = (types?.reduce((n, t) => Math.max(n, t.sortOrder), 0) ?? 0) + 1;

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Payment types</h1>
      <p className="mt-1 max-w-2xl text-sm text-ink-2">
        The ways customers can pay. The counter lists the active ones in this order. Cash is rounded to the nearest 5 sen; other kinds are
        charged exactly. A type is turned off, never deleted, so old sales and reports keep their names.
      </p>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {!types ? (
        <p className="mt-2 text-ink-2">Loading...</p>
      ) : (
        <>
          <table className="mt-4 w-full max-w-3xl text-left text-sm">
            <thead>
              <tr className="border-b border-line text-ink-2">
                <th className="py-2">Name</th>
                <th>Kind</th>
                <th>Opens drawer</th>
                <th>Asks for reference</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {types.map((t) => (
                <tr key={t.id} className="border-b border-line">
                  <td className="py-2 font-medium">{t.name}</td>
                  <td>{PAYMENT_KIND_LABELS[t.kind]}</td>
                  <td>{t.opensDrawer ? 'Yes' : 'No'}</td>
                  <td>{t.needsReference ? 'Yes' : 'No'}</td>
                  <td>{t.active ? 'On' : 'Off'}</td>
                  <td className="flex justify-end gap-2 py-1">
                    <Button
                      aria-label={`Edit ${t.name}`}
                      onClick={() => {
                        setFormError(null);
                        setDraft({ ...t, sortOrder: String(t.sortOrder), was: t });
                      }}
                    >
                      Edit
                    </Button>
                    <Button aria-label={`${t.active ? 'Turn off' : 'Turn on'} ${t.name}`} onClick={() => void toggleActive(t)}>
                      {t.active ? 'Turn off' : 'Turn on'}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Button
            className="mt-3"
            onClick={() => {
              setFormError(null);
              setDraft(blank(nextSort));
            }}
          >
            + Add payment type
          </Button>
        </>
      )}

      {draft ? (
        <form
          aria-label={draft.id ? 'Edit payment type' : 'Add payment type'}
          noValidate
          onSubmit={(e) => void submit(e)}
          className="mt-4 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
        >
          <Field label="Name">
            <input
              className={inputClass}
              maxLength={PAYMENT_NAME_MAX}
              value={draft.name}
              onChange={(e) => setDraft({ ...draft, name: e.target.value })}
            />
          </Field>
          <Field label="Kind">
            <select
              className={`${inputClass} min-h-12`}
              value={draft.kind}
              disabled={draft.id !== undefined}
              onChange={(e) => {
                const kind = e.target.value as PaymentKind;
                setDraft({ ...draft, kind, opensDrawer: kind === 'cash' });
              }}
            >
              {PAYMENT_KINDS.map((k) => (
                <option key={k} value={k}>
                  {PAYMENT_KIND_LABELS[k]}
                </option>
              ))}
            </select>
          </Field>
          <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
            <input type="checkbox" className="size-5" checked={draft.opensDrawer} onChange={(e) => setDraft({ ...draft, opensDrawer: e.target.checked })} />
            Opens the cash drawer
          </label>
          <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
            <input
              type="checkbox"
              className="size-5"
              checked={draft.needsReference}
              onChange={(e) => setDraft({ ...draft, needsReference: e.target.checked })}
            />
            Ask for a reference (approval code, transaction id)
          </label>
          <Field label="Sort order">
            <input className={inputClass} inputMode="numeric" value={draft.sortOrder} onChange={(e) => setDraft({ ...draft, sortOrder: e.target.value })} />
          </Field>
          <label className="flex min-h-12 items-center gap-3 text-sm font-medium">
            <input type="checkbox" className="size-5" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} />
            On at the counter
          </label>
          {draft.id ? <p className="col-span-2 text-xs text-ink-3">The kind cannot be changed once the type exists.</p> : null}
          <div className="col-span-2 flex items-center gap-3">
            <Button type="submit" variant="primary" disabled={busy}>
              Save payment type
            </Button>
            <Button onClick={() => setDraft(null)}>Cancel</Button>
            {formError ? (
              <p role="alert" className={`text-sm ${errorBoxClass}`}>
                {formError}
              </p>
            ) : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
