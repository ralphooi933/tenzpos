import { useState, type FormEvent } from 'react';
import { parseRM } from '../../../domain/money';
import { Button } from '../../../ui';
import { arMembers, saveCustomer, type Customer } from '../../services/booksAr';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Panel } from '../components/Panel';
import { newRequestId, useAction } from './ArShared';

export const TERMS: Array<[number, string]> = [[0, 'Pay at once'], [7, '7 days'], [14, '14 days'], [30, '30 days'], [60, '60 days']];

const TEXT_FIELDS = [
  ['name', 'Name of the person or company', 120], ['regNo', 'Company registration number (if any)', 40], ['tin', 'Tax number, TIN (if any)', 20],
  ['address', 'Address', 500], ['contactName', 'Contact person', 120], ['phone', 'Phone', 40], ['email', 'Email', 200], ['note', 'Note', 500],
] as const;

export function CustomerForm({ customer, canLinkMembers, onDone, onCancel }: {
  customer?: Customer;
  canLinkMembers: boolean;
  onDone(id: string): void;
  onCancel(): void;
}) {
  const deps = useBoDeps();
  const action = useAction();
  const [requestId] = useState(newRequestId);
  const [text, setText] = useState(() => Object.fromEntries(TEXT_FIELDS.map(([k]) => [k, customer?.[k] ?? ''])) as Record<(typeof TEXT_FIELDS)[number][0], string>);
  const [termsDays, setTerms] = useState(customer?.termsDays ?? 30);
  const [limit, setLimit] = useState(customer?.creditLimitSen == null ? '' : (customer.creditLimitSen / 100).toFixed(2));
  const [active, setActive] = useState(customer?.active ?? true);
  const [memberId, setMemberId] = useState(customer?.memberId ?? null);
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<Array<{ id: string; name: string; phone: string }>>([]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const creditLimitSen = limit.trim() === '' ? null : parseRM(limit);
    if (limit.trim() !== '' && creditLimitSen === null) return action.setError('Enter the limit like 500.00, or leave it empty.');
    await action.run(async () => {
      const r = await saveCustomer(deps, { ...text, id: customer?.id, version: customer?.version, requestId, termsDays, creditLimitSen, active, memberId });
      onDone(r.id);
    });
  }

  return (
    <Panel title={customer ? 'Change details' : 'New customer on account'}>
      <form className="flex flex-col gap-3" onSubmit={(e) => void submit(e)}>
        {action.alert}
        {TEXT_FIELDS.map(([key, label, max]) => (
          <Field key={key} label={label}>
            <input className={inputClass} maxLength={max} required={key === 'name'} value={text[key]}
              onChange={(e) => setText({ ...text, [key]: e.target.value })} />
          </Field>
        ))}
        <Field label="Time to pay">
          <select className={inputClass} value={termsDays} onChange={(e) => setTerms(Number(e.target.value))}>
            {TERMS.map(([d, label]) => <option key={d} value={d}>{label}</option>)}
          </select>
        </Field>
        <Field label="Most they may owe, RM (empty for no limit)">
          <input className={inputClass} inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Field>
        <label className="flex min-h-12 items-center gap-2">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          Allowed to buy on account (untick to stop)
        </label>
        {canLinkMembers ? (
          <div className="flex flex-col gap-2">
            {memberId ? (
              <p>Linked to a member. <Button variant="ghost" onClick={() => setMemberId(null)}>Remove the link</Button></p>
            ) : (
              <>
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Also a member? Search by name">
                    <input className={inputClass} value={search} onChange={(e) => setSearch(e.target.value)} />
                  </Field>
                  <Button disabled={!search.trim()} onClick={() => void action.run(async () => setFound(await arMembers(deps, search.trim())))}>Search</Button>
                </div>
                {found.map((m) => (
                  <Button key={m.id} className="self-start" onClick={() => { setMemberId(m.id); setFound([]); }}>{m.name} {m.phone}</Button>
                ))}
              </>
            )}
          </div>
        ) : null}
        <p className="text-sm text-ink-2">These are personal details. Keep only what you need to be paid.</p>
        <div className="flex gap-2">
          <Button type="submit" variant="primary" size="lg" disabled={action.busy || !text.name.trim()}>Save</Button>
          <Button size="lg" onClick={onCancel}>Cancel</Button>
        </div>
      </form>
    </Panel>
  );
}
