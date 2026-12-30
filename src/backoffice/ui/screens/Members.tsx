import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { formatRM } from '../../../domain/money';
import { formatMyPhone } from '../../../domain/members';
import type { Tier } from '../../../domain/loyalty';
import { filterMembers, listMembers, listTiers, membersToCsv, saveMember, type BoMember } from '../../services/members';
import { Badge, Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { useFormId } from '../useFormId';
import { downloadBlob, type Download } from '../download';
import { Field, inputClass } from '../components/Field';
import { useShop } from '../ShopContext';
import { reasonOf } from '../errors';
import { MemberDetail } from './MemberDetail';
import { MemberImportDialog } from './MemberImportDialog';

interface FormState {
  id?: string;
  name: string;
  phone: string;
  email: string;
  birthday: string;
  notes: string;
  marketingConsent: boolean;
  active: boolean;
  was?: BoMember['was'];
}

const blank = (): FormState => ({ name: '', phone: '', email: '', birthday: '', notes: '', marketingConsent: false, active: true });

function MemberForm({ initial, onSave, onCancel }: { initial: FormState; onSave(f: FormState): Promise<void>; onCancel(): void }) {
  const [f, setF] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formId] = useFormId();
  const set = (p: Partial<FormState>) => setF((x) => ({ ...x, ...p }));
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      // A new member sent again after a lost answer is the same member.
      await onSave({ ...f, id: f.id ?? formId });
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form aria-label="Member form" onSubmit={(e) => void submit(e)} className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4">
      <Field label="Name">
        <input className={inputClass} value={f.name} onChange={(e) => set({ name: e.target.value })} />
      </Field>
      <Field label="Phone">
        <input className={inputClass} inputMode="tel" value={f.phone} onChange={(e) => set({ phone: e.target.value })} />
      </Field>
      <Field label="Email (optional)">
        <input className={inputClass} type="email" value={f.email} onChange={(e) => set({ email: e.target.value })} />
      </Field>
      <Field label="Birthday (YYYY-MM-DD, optional)">
        <input className={inputClass} value={f.birthday} placeholder="1990-05-31" onChange={(e) => set({ birthday: e.target.value })} />
      </Field>
      <div className="col-span-2">
        <Field label="Notes">
          <textarea className={inputClass} rows={2} value={f.notes} onChange={(e) => set({ notes: e.target.value })} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
        <input type="checkbox" className="size-5" checked={f.marketingConsent} onChange={(e) => set({ marketingConsent: e.target.checked })} />
        OK to send offers
      </label>
      <label className="flex items-center gap-2 text-sm font-medium text-ink-2">
        <input type="checkbox" className="size-5" checked={f.active} onChange={(e) => set({ active: e.target.checked })} />
        Active
      </label>
      <div className="col-span-2 flex items-center gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Save member
        </Button>
        <Button onClick={onCancel} className="text-sm">
          Cancel
        </Button>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function Members({ download = downloadBlob }: { download?: Download } = {}) {
  const deps = useBoDeps();
  const { readOnly } = useShop();
  const [members, setMembers] = useState<BoMember[] | null>(null);
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [form, setForm] = useState<FormState | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const reload = useCallback(async () => {
    const [m, t] = await Promise.all([listMembers(deps), listTiers(deps)]);
    setMembers(m);
    setTiers(t);
  }, [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  const shown = useMemo(() => filterMembers(members ?? [], query), [members, query]);
  const current = members?.find((m) => m.id === selected) ?? null;

  if (!members) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Members</h1>
        {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : <p className="mt-2 text-ink-2">Loading...</p>}
      </section>
    );
  }

  return (
    <section>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[26px] font-[750] tracking-tight">Members</h1>
        <Button variant={form ? 'secondary' : 'primary'} onClick={() => setForm(blank())} disabled={readOnly} className="text-sm">New member</Button>
        <Button onClick={() => setImporting(true)} disabled={readOnly} className="text-sm">Import</Button>
        <Button
          className="text-sm"
          onClick={() => download('members.csv', new Blob([membersToCsv(members, tiers)], { type: 'text/csv;charset=utf-8' }))}
        >
          Export CSV
        </Button>
      </div>
      <input
        type="search"
        aria-label="Search members"
        placeholder="Search by name or phone"
        className={`${inputClass} mt-3 max-w-md`}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {form ? (
        <MemberForm
          key={form.id ?? 'new'}
          initial={form}
          onCancel={() => setForm(null)}
          onSave={async (f) => {
            const saved = await saveMember(deps, { ...f });
            await reload();
            setSelected(saved.id);
            setForm(null);
          }}
        />
      ) : null}

      {current ? (
        <MemberDetail
          key={current.id}
          member={current}
          tier={tiers.find((t) => t.id === current.tierId)}
          onChanged={reload}
          onClose={() => setSelected(null)}
          onEdit={() => setForm({ id: current.id, name: current.name, phone: formatMyPhone(current.phone), email: current.email ?? '', birthday: current.birthday ?? '', notes: current.notes, marketingConsent: current.marketingConsent, active: current.active, was: current.was })}
        />
      ) : null}

      <ul className="mt-4 flex max-w-3xl flex-col gap-2">
        {shown.length === 0 ? <li className="text-ink-2">{members.length === 0 ? 'No members yet.' : 'No member matches.'}</li> : null}
        {shown.map((m) => (
          <li key={m.id}>
            <button type="button" onClick={() => setSelected(m.id)} className="flex w-full items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-4 text-left hover:bg-raised">
              <span>
                <span className="block font-bold">{m.name}{!m.active ? ' ' : ''}{!m.active ? <Badge tone="danger">Off</Badge> : null}</span>
                <span className="block text-sm text-ink-2">{formatMyPhone(m.phone)}</span>
              </span>
              <span className="text-right text-sm tabular-nums text-ink-2">
                {tiers.find((t) => t.id === m.tierId)?.name ?? ''}
                <span className="block">{m.pointsBalance < 0 ? `owes ${-m.pointsBalance} pts` : `${m.pointsBalance} pts`} · {formatRM(m.creditBalanceSen)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}
      {importing ? <MemberImportDialog existing={members} onClose={() => setImporting(false)} onApplied={reload} /> : null}
    </section>
  );
}
