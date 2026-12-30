import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { BACKOFFICE_PERMISSIONS, COUNTER_PERMISSIONS, PERMISSION_LABELS, type Permission } from '../../../domain/permissions';
import { deleteRole, listRoles, roleUsage, saveRole, type RoleRow } from '../../services/roles';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

interface Draft {
  id?: string;
  name: string;
  permissions: Permission[];
  maxDiscountPct: number;
  /** The role as it was when Edit was pressed. */
  was?: RoleRow;
}

function RoleForm({ draft, onSave, onCancel }: { draft: Draft; onSave(d: Draft): Promise<void>; onCancel(): void }) {
  const [name, setName] = useState(draft.name);
  const [perms, setPerms] = useState<Set<Permission>>(new Set(draft.permissions));
  const [pct, setPct] = useState(String(draft.maxDiscountPct));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (p: Permission) =>
    setPerms((cur) => {
      const next = new Set(cur);
      if (next.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSave({ id: draft.id, was: draft.was, name, permissions: [...perms], maxDiscountPct: Number(pct === '' ? '0' : pct) });
    } catch (err) {
      setError(reasonOf(err));
      setBusy(false);
    }
  }

  const group = (title: string, list: readonly Permission[]) => (
    <fieldset className="min-w-0">
      <legend className="text-sm font-semibold text-ink-2">{title}</legend>
      <div className="mt-1 flex flex-col gap-1">
        {list.map((p) => (
          <label key={p} className="flex min-h-[32px] items-center gap-2 text-sm">
            <input type="checkbox" checked={perms.has(p)} onChange={() => toggle(p)} />
            {PERMISSION_LABELS[p]}
          </label>
        ))}
      </div>
    </fieldset>
  );

  return (
    <form
      aria-label={draft.id ? `Edit role ${draft.name}` : 'New role'}
      onSubmit={(e) => void submit(e)}
      className="mt-3 max-w-3xl rounded-2xl border border-line bg-surface p-4"
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Role name">
          <input className={inputClass} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Largest manual discount (%)">
          <input
            className={inputClass}
            inputMode="numeric"
            value={pct}
            disabled={!perms.has('manual_discount')}
            onChange={(e) => setPct(e.target.value.replace(/[^0-9]/g, ''))}
          />
        </Field>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-4">
        {group('On the tablet', COUNTER_PERMISSIONS)}
        {group('In the back office', BACKOFFICE_PERMISSIONS)}
      </div>
      <div className="mt-4 flex items-center gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Save role
        </Button>
        <Button onClick={onCancel} className="text-sm">
          Cancel
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Roles: what each kind of staff member (and each restricted manager) may do. The owner always may do everything. */
export function Roles() {
  const deps = useBoDeps();
  const [roles, setRoles] = useState<RoleRow[] | null>(null);
  const [usage, setUsage] = useState<Map<string, number>>(new Map());
  const [editing, setEditing] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    await Promise.all([listRoles(deps).then(setRoles), roleUsage(deps).then(setUsage)]);
  }, [deps]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function save(d: Draft) {
    try {
      await saveRole(deps, d);
    } catch (e) {
      // (It may have been saved and only the answer lost: show it.)
      await reload().catch(() => undefined);
      throw e;
    }
    setEditing(null);
    await reload();
  }

  async function remove(r: RoleRow) {
    setError(null);
    try {
      await deleteRole(deps, r.id);
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Roles</h1>
      <p className="mt-1 max-w-2xl text-ink-2">
        A role lists what a person may do. Give each staff member a role on the Staff page; a manager can be limited to a role on the
        Team page. The owner can always do everything. Without permission, the tablet asks for a manager&apos;s PIN.
      </p>
      <div className="mt-3">
        <Button variant="primary" className="text-sm" onClick={() => setEditing({ name: '', permissions: ['sell'], maxDiscountPct: 0 })}>
          New role
        </Button>
      </div>
      {editing && !editing.id ? <RoleForm draft={editing} onCancel={() => setEditing(null)} onSave={save} /> : null}
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      {roles ? (
        <ul aria-label="Roles" className="mt-4 flex max-w-3xl flex-col gap-2">
          {roles.map((r) => (
            <li key={r.id} aria-label={r.name} className="rounded-2xl border border-line bg-surface p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="font-medium">
                    {r.name} {r.preset ? <Badge tone="neutral">Default</Badge> : null}
                  </p>
                  <p className="text-sm text-ink-2">
                    {r.permissions.length} of {COUNTER_PERMISSIONS.length + BACKOFFICE_PERMISSIONS.length} permissions
                    {r.permissions.includes('manual_discount') ? ` · discount up to ${r.maxDiscountPct}%` : ''}
                    {` · ${usage.get(r.id) ?? 0} staff`}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    aria-label={`Edit ${r.name}`}
                    className="text-sm"
                    onClick={() => setEditing({ id: r.id, name: r.name, permissions: r.permissions, maxDiscountPct: r.maxDiscountPct, was: r })}
                  >
                    Edit
                  </Button>
                  {r.preset ? null : (
                    <Button aria-label={`Delete ${r.name}`} className="text-sm" onClick={() => void remove(r)}>
                      Delete
                    </Button>
                  )}
                </div>
              </div>
              {editing?.id === r.id ? (
                <RoleForm
                  key={r.id}
                  draft={editing}
                  onCancel={() => setEditing(null)}
                  onSave={save}
                />
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-ink-2">Loading...</p>
      )}
    </section>
  );
}
