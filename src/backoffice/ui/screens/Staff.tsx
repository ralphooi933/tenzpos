import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { listRoles, setStaffRole, type RoleRow } from '../../services/roles';
import { addStaff, listStaff, renameStaff, setStaffActive, setStaffPin, type StaffRow } from '../../services/staff';
import { useBoDeps } from '../BoDepsContext';
import { useShop } from '../ShopContext';
import { Field, inputClass } from '../components/Field';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

type Editor = { kind: 'pin' | 'rename' | 'restore'; id: string } | null;

/** PIN inputs are password fields that autofill and the browser must never remember. */
const pinProps = { type: 'password', inputMode: 'numeric', autoComplete: 'off', maxLength: 6 } as const;

function AddForm({ manager, onAdd }: { manager: boolean; onAdd(a: { name: string; pin: string; role: 'owner' | 'staff' }): Promise<void> }) {
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [role, setRole] = useState<'owner' | 'staff'>('staff');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onAdd({ name, pin, role });
      setName('');
      setPin('');
      setRole('staff');
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label="Staff form"
      onSubmit={(e) => void submit(e)}
      className="mt-3 grid max-w-2xl grid-cols-3 items-end gap-3 rounded-2xl border border-line bg-surface p-4"
    >
      <Field label="Name">
        <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="PIN">
        <input className={inputClass} {...pinProps} value={pin} onChange={(e) => setPin(e.target.value)} />
      </Field>
      <Field label="Role">
        <select className={inputClass} value={role} onChange={(e) => setRole(e.target.value as 'owner' | 'staff')}>
          <option value="staff">Staff</option>
          {manager ? null : <option value="owner">Owner</option>}
        </select>
      </Field>
      <div className="col-span-3 flex items-center gap-2">
        <Button variant="primary" type="submit" disabled={busy} data-guide="staff" className="text-sm">
          Add staff
        </Button>
        <span className="text-sm text-ink-2">The PIN is six digits and is never shown again.</span>
      </div>
      {error ? (
        <p role="alert" className={`col-span-3 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

function RowEditor({
  editor,
  current,
  onDone,
  onSubmit,
}: {
  editor: NonNullable<Editor>;
  current: StaffRow;
  onDone(): void;
  onSubmit(value: string): Promise<void>;
}) {
  const [value, setValue] = useState(editor.kind === 'rename' ? current.name : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isName = editor.kind === 'rename';
  const label = isName ? 'New name' : 'New PIN';
  const action = isName ? 'Save name' : editor.kind === 'restore' ? 'Restore' : 'Save PIN';

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onSubmit(value);
      onDone();
    } catch (err) {
      setError(reasonOf(err));
      setBusy(false);
    }
  }

  return (
    <form aria-label={`${label} for ${current.name}`} onSubmit={(e) => void submit(e)} className="mt-2 flex flex-wrap items-end gap-2">
      <Field label={label}>
        {isName ? (
          <input className={inputClass} value={value} onChange={(e) => setValue(e.target.value)} />
        ) : (
          <input className={inputClass} {...pinProps} value={value} onChange={(e) => setValue(e.target.value)} />
        )}
      </Field>
      <Button type="submit" disabled={busy} className="text-sm">
        {action}
      </Button>
      <Button onClick={onDone} className="text-sm">
        Cancel
      </Button>
      {error ? (
        <p role="alert" className={`w-full text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function Staff() {
  const deps = useBoDeps();
  // Lapsed: only switching someone off works. A manager cannot change an owner.
  const { readOnly, role: myRole } = useShop();
  const manager = myRole === 'manager';
  const [staff, setStaff] = useState<StaffRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editor, setEditor] = useState<Editor>(null);
  const [roles, setRoles] = useState<RoleRow[]>([]);

  const reload = useCallback(async () => setStaff(await listStaff(deps)), [deps]);

  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
    listRoles(deps).then(setRoles, () => undefined);
  }, [reload, deps]);

  async function changeRole(s: StaffRow, roleId: string) {
    setError(null);
    try {
      await setStaffRole(deps, s.id, roleId);
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  async function toggle(s: StaffRow) {
    setError(null);
    if (!s.active) {
      setEditor({ kind: 'restore', id: s.id });
      return;
    }
    try {
      await setStaffActive(deps, s.id, false);
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  if (!staff) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Staff</h1>
        {error ? (
          <p role="alert" className={`mt-2 ${errorBoxClass}`}>
            {error}
          </p>
        ) : (
          <p className="mt-2 text-ink-2">Loading...</p>
        )}
      </section>
    );
  }

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Staff</h1>
      <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
        <AddForm
          manager={manager}
          onAdd={async (a) => {
            // (Also after a failure: it may have been saved and only the answer lost.)
            await addStaff(deps, a).finally(() => reload().catch((e: unknown) => setError(reasonOf(e))));
          }}
        />
      </fieldset>
      <ul className="mt-4 flex max-w-3xl flex-col gap-2">
        {staff.map((s) => (
          <li key={s.id} className="rounded-2xl border border-line bg-surface p-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="font-medium">{s.name}</p>
                <p className="text-sm text-ink-2">
                  {s.role === 'owner' ? 'Owner' : 'Staff'}
                  {!s.active ? ' · ' : ''}
                  {!s.active ? <Badge tone="danger">Archived</Badge> : null}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {s.role === 'staff' && s.active && roles.length > 0 ? (
                  <select
                    aria-label={`Role for ${s.name}`}
                    className={`${inputClass} !min-h-0 py-1 text-sm`}
                    value={s.roleId ?? ''}
                    disabled={readOnly}
                    onChange={(e) => void changeRole(s, e.target.value)}
                  >
                    {s.roleId === null ? <option value="">Cashier (default)</option> : null}
                    {roles.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                ) : null}
                <Button aria-label={`Rename ${s.name}`} disabled={readOnly} onClick={() => setEditor({ kind: 'rename', id: s.id })} className="text-sm">
                  Rename
                </Button>
                {s.active && !(manager && s.role === 'owner') ? (
                  <Button aria-label={`Set PIN for ${s.name}`} disabled={readOnly} onClick={() => setEditor({ kind: 'pin', id: s.id })} className="text-sm">
                    Set PIN
                  </Button>
                ) : null}
                {manager && s.role === 'owner' ? null : (
                  <Button
                    aria-label={`${s.active ? 'Archive' : 'Restore'} ${s.name}`}
                    disabled={readOnly && !s.active}
                    onClick={() => void toggle(s)}
                    className="text-sm"
                  >
                    {s.active ? 'Archive' : 'Restore'}
                  </Button>
                )}
              </div>
            </div>
            {editor?.id === s.id ? (
              <RowEditor
                key={`${editor.kind}-${s.id}`}
                editor={editor}
                current={s}
                onDone={() => setEditor(null)}
                onSubmit={async (value) => {
                  if (editor.kind === 'rename') await renameStaff(deps, s.id, value);
                  else if (editor.kind === 'pin') await setStaffPin(deps, s.id, value);
                  else await setStaffActive(deps, s.id, true, value);
                  await reload();
                }}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className={`mt-2 ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </section>
  );
}
