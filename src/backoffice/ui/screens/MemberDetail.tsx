import { useCallback, useEffect, useState } from 'react';
import { formatRM, parseRM } from '../../../domain/money';
import { formatMyPhone } from '../../../domain/members';
import type { Tier } from '../../../domain/loyalty';
import { formatMytDateTime } from '../../format';
import { adjustPoints, changeCredit, creditHistory, pointsHistory, type BoMember, type LedgerRow } from '../../services/members';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { useShop } from '../ShopContext';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { eraseMember } from '../../services/leaving';
import { reasonOf } from '../errors';
import { AlreadySaved } from '../../services/saved';
import { useFormId } from '../useFormId';

function History({ title, rows, money }: { title: string; rows: LedgerRow[] | null; money: boolean }) {
  return (
    <div>
      <h3 className="font-semibold">{title}</h3>
      {rows === null ? <p className="text-sm text-ink-3">Loading...</p> : rows.length === 0 ? <p className="text-sm text-ink-3">Nothing yet.</p> : null}
      <ul className="mt-1 flex flex-col gap-1 text-sm">
        {(rows ?? []).map((r) => (
          <li key={r.id} className="flex justify-between gap-3 border-b border-line-soft py-1">
            <span>
              <span className="capitalize">{r.kind}</span>
              {r.method ? ` (${r.method})` : ''}
              {r.note ? ` · ${r.note}` : ''}
              {r.staffName ? ` · taken by ${r.staffName}` : ''}
              <span className="block text-xs text-ink-3">{formatMytDateTime(r.createdAt)}</span>
            </span>
            <span className={`tabular-nums ${r.amount < 0 ? 'text-danger' : 'text-live'}`}>
              {money ? (r.amount < 0 ? '-' : '+') + formatRM(Math.abs(r.amount)) : `${r.amount > 0 ? '+' : ''}${r.amount}`}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function MemberDetail({ member, tier, onChanged, onEdit, onClose }: { member: BoMember; tier: Tier | undefined; onChanged(): Promise<void>; onEdit(): void; onClose(): void }) {
  const deps = useBoDeps();
  // The server lets only the owner adjust points and store credit; a manager sees the history but no controls.
  // A lapsed shop can read but not change.
  const { role, readOnly } = useShop();
  const canAdjust = role !== 'manager' && !readOnly;
  const [erasing, setErasing] = useState(false);
  const [points, setPoints] = useState<LedgerRow[] | null>(null);
  const [credit, setCredit] = useState<LedgerRow[] | null>(null);
  const [pts, setPts] = useState('');
  const [amt, setAmt] = useState('');
  const [method, setMethod] = useState('cash');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pointsFormId, renewPointsForm] = useFormId();
  const [creditFormId, renewCreditForm] = useFormId();

  const load = useCallback(async () => {
    const [p, c] = await Promise.all([pointsHistory(deps, member.id), creditHistory(deps, member.id)]);
    setPoints(p);
    setCredit(c);
  }, [deps, member.id]);
  useEffect(() => {
    load().catch((e: unknown) => setError(reasonOf(e)));
  }, [load, member.pointsBalance, member.creditBalanceSen]);

  async function run(fn: () => Promise<unknown>, renew?: () => void) {
    setError(null);
    try {
      await fn();
      renew?.();
      setPts('');
      setAmt('');
      setNote('');
      await onChanged();
      await load();
    } catch (e) {
      setError(reasonOf(e));
      if (e instanceof AlreadySaved) {
        // The person has been told: show what was saved, and a further save is a new one.
        renew?.();
        await onChanged().then(load).catch(() => undefined);
      }
    }
  }

  return (
    <section aria-label="Member detail" className="mt-4 max-w-3xl rounded-2xl border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold">{member.name}</h2>
          <p className="text-ink-2">{formatMyPhone(member.phone)}{member.email ? ` · ${member.email}` : ''}</p>
          <p className="text-sm text-ink-3">Joined {member.joinedOn}{member.birthday ? ` · Birthday ${member.birthday}` : ''}</p>
        </div>
        <div className="flex gap-2">
          <Button onClick={onEdit} disabled={readOnly} className="text-sm">Edit</Button>
          <Button onClick={onClose} className="text-sm">Close</Button>
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
        <div className="rounded-xl bg-sunk p-3"><dt className="text-ink-2">Tier</dt><dd className="text-lg font-bold">{tier?.name ?? 'None'}</dd></div>
        <div className="rounded-xl bg-sunk p-3"><dt className="text-ink-2">{member.pointsBalance < 0 ? 'Points owed' : 'Points'}</dt><dd data-testid="detail-points" className="text-lg font-bold tabular-nums">{Math.abs(member.pointsBalance)}</dd></div>
        <div className="rounded-xl bg-sunk p-3"><dt className="text-ink-2">Store credit</dt><dd data-testid="detail-credit" className="text-lg font-bold tabular-nums">{formatRM(member.creditBalanceSen)}</dd></div>
      </dl>
      {member.notes ? <p className="mt-2 text-sm text-ink-2">{member.notes}</p> : null}

      {canAdjust ? (
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-2 rounded-xl border border-line p-3">
          <Field label="Adjust points (+ or -)">
            <input className={inputClass} inputMode="numeric" value={pts} onChange={(e) => setPts(e.target.value)} />
          </Field>
          <Button
            className="text-sm"
            onClick={() => void run(() => adjustPoints(deps, member.id, Number(pts), note, pointsFormId), renewPointsForm)}
          >
            Adjust points
          </Button>
        </div>
        <div className="flex flex-col gap-2 rounded-xl border border-line p-3">
          <Field label="Store credit amount (RM, - to take off)">
            <input className={inputClass} inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} />
          </Field>
          <Field label="Paid by (for a top-up)">
            <select className={inputClass} value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="cash">Cash</option>
              <option value="duitnow">DuitNow</option>
              <option value="tng">E-wallet</option>
              <option value="card">Card</option>
            </select>
          </Field>
          <div className="flex gap-2">
            <Button
              className="text-sm"
              onClick={() =>
                void run(async () => {
                  const sen = parseRM(amt.replace(/^-/, ''));
                  const takeOff = amt.trim().startsWith('-');
                  if (sen === null || sen <= 0) throw new Error('Enter an amount');
                  await changeCredit(deps, member.id, takeOff ? -sen : sen, takeOff ? 'adjust' : 'topup', note, takeOff ? '' : method, creditFormId);
                }, renewCreditForm)
              }
            >
              Apply credit
            </Button>
          </div>
        </div>
        <div className="col-span-2">
          <Field label="Note (optional)">
            <input className={inputClass} value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          </Field>
        </div>
      </div>
      ) : (
        <p className="mt-4 rounded-xl bg-sunk p-3 text-sm text-ink-2">
          {readOnly ? 'Renew the subscription to make changes.' : 'Only the owner can adjust points or store credit.'}
        </p>
      )}
      {error ? <p role="alert" className={`mt-2 text-sm ${errorBoxClass}`}>{error}</p> : null}

      <div className="mt-4 grid grid-cols-2 gap-4">
        <History title="Points history" rows={points} money={false} />
        <History title="Store credit history" rows={credit} money />
      </div>
      {canAdjust ? (
        <div className="mt-4">
          <Button variant="danger" onClick={() => setErasing(true)} className="text-sm">
            Delete personal data
          </Button>
        </div>
      ) : null}
      {erasing ? (
        <ConfirmDialog
          title={`Delete ${member.name}'s personal data?`}
          body="Their name, phone number, email, birthday and notes are removed for good. Past sales stay, so your totals do not change. Invoices kept for tax keep the buyer details."
          confirmText="DELETE"
          onCancel={() => setErasing(false)}
          onConfirm={async () => {
            setErasing(false);
            await run(async () => {
              await eraseMember(deps, member.id);
              onClose();
            });
          }}
        />
      ) : null}
    </section>
  );
}
