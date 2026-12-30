import { useCallback, useEffect, useState } from 'react';
import { formatRM, parseRM } from '../../../domain/money';
import type { LoyaltySettings, Tier } from '../../../domain/loyalty';
import { addDefaultTiers, deleteTier, expirePoints, listTiers, loadLoyaltySettings, saveLoyaltySettings, saveTier } from '../../services/members';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { useShop } from '../ShopContext';
import { reasonOf } from '../errors';

export function Loyalty() {
  const deps = useBoDeps();
  // Expiring points by hand is owner-only on the server (the daily job runs on its own).
  const canExpire = useShop().role !== 'manager';
  const [s, setS] = useState<LoyaltySettings | null>(null);
  const [loaded, setLoaded] = useState<LoyaltySettings | null>(null);
  const [expiry, setExpiry] = useState('');
  const [tiers, setTiers] = useState<Tier[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [spend, setSpend] = useState('');
  const [mult, setMult] = useState('1');

  const reload = useCallback(async () => {
    const [a, t] = await Promise.all([loadLoyaltySettings(deps), listTiers(deps)]);
    setS(a);
    setLoaded(a);
    setExpiry(a.expiryMonths === null ? '' : String(a.expiryMonths));
    setTiers(t);
  }, [deps]);
  useEffect(() => {
    reload().catch((e: unknown) => setError(reasonOf(e)));
  }, [reload]);

  async function run(fn: () => Promise<string | void>) {
    setError(null);
    setStatus(null);
    try {
      const msg = await fn();
      if (msg) setStatus(msg);
      await reload();
    } catch (e) {
      setError(reasonOf(e));
    }
  }

  if (!s) {
    return (
      <section>
        <h1 className="text-[26px] font-[750] tracking-tight">Loyalty</h1>
        {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : <p className="mt-2 text-ink-2">Loading...</p>}
      </section>
    );
  }
  const num = (v: string) => (v.trim() === '' ? 0 : Number(v));

  return (
    <section>
      <h1 className="text-[26px] font-[750] tracking-tight">Loyalty</h1>
      <form
        aria-label="Loyalty settings"
        className="mt-3 grid max-w-2xl grid-cols-2 gap-3 rounded-2xl border border-line bg-surface p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await saveLoyaltySettings(deps, { ...s, expiryMonths: expiry.trim() === '' ? null : Number(expiry) }, loaded ?? undefined);
            return 'Saved';
          });
        }}
      >
        <label className="col-span-2 flex items-center gap-2 text-sm font-medium text-ink-2">
          <input type="checkbox" className="size-5" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} />
          Loyalty is on
        </label>
        <Field label="Points earned per RM1 spent">
          <input className={inputClass} inputMode="numeric" value={s.earnPointsPerRm} onChange={(e) => setS({ ...s, earnPointsPerRm: num(e.target.value) })} />
        </Field>
        <Field label="Points worth RM1 off">
          <input className={inputClass} inputMode="numeric" value={s.redeemPointsPerRm} onChange={(e) => setS({ ...s, redeemPointsPerRm: num(e.target.value) })} />
        </Field>
        <Field label="Fewest points to redeem">
          <input className={inputClass} inputMode="numeric" value={s.minRedeemPoints} onChange={(e) => setS({ ...s, minRedeemPoints: num(e.target.value) })} />
        </Field>
        <Field label="Points expire after (months, blank = never)">
          <input className={inputClass} inputMode="numeric" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
        </Field>
        <div className="col-span-2 flex gap-2">
          <Button variant="primary" type="submit" className="text-sm">Save loyalty settings</Button>
          {canExpire ? (
            <Button
              className="text-sm"
              onClick={() => void run(async () => {
                const r = await expirePoints(deps);
                return `Expired ${r.points} points from ${r.members} members`;
              })}
            >
              Expire old points now
            </Button>
          ) : (
            <span className="self-center text-sm text-ink-3">Points expire on their own each day. Only the owner can run it by hand.</span>
          )}
        </div>
      </form>
      {status ? <p role="status" className="mt-2 text-success">{status}</p> : null}
      {error ? <p role="alert" className={`mt-2 ${errorBoxClass}`}>{error}</p> : null}

      <h2 className="mt-6 text-lg font-bold">Tiers</h2>
      <p className="text-sm text-ink-2">A member moves up when their total spend reaches the tier's spend. Tiers never go down.</p>
      <ul className="mt-2 flex max-w-2xl flex-col gap-2">
        {tiers.length === 0 ? (
          <li className="flex items-center gap-3 text-ink-2">
            No tiers yet.
            <Button className="text-sm" onClick={() => void run(() => addDefaultTiers(deps))}>Add Silver and Gold</Button>
          </li>
        ) : null}
        {tiers.map((t) => (
          <li key={t.id} className="flex items-center justify-between gap-3 rounded-2xl border border-line bg-surface p-3">
            <span>
              <span className="font-bold">{t.name}</span>
              <span className="block text-sm text-ink-2">From {formatRM(t.minSpendSen)} spent · {t.multiplierBp / 10000}x points</span>
            </span>
            <Button aria-label={`Delete ${t.name}`} className="text-sm" onClick={() => void run(() => deleteTier(deps, t.id))}>Delete</Button>
          </li>
        ))}
      </ul>
      <form
        aria-label="New tier"
        className="mt-3 grid max-w-2xl grid-cols-3 items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const sen = spend.trim() === '' ? 0 : parseRM(spend);
            if (sen === null) throw new Error('Enter the spend as RM');
            try {
              await saveTier(deps, { name, minSpendSen: sen, multiplierBp: Math.round(Number(mult) * 10000) });
            } catch (e) {
              // (It may have been saved and only the answer lost: show it.)
              await listTiers(deps).then(setTiers, () => undefined);
              throw e;
            }
            setName('');
            setSpend('');
            setMult('1');
          });
        }}
      >
        <Field label="Tier name"><input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Spend to reach (RM)"><input className={inputClass} inputMode="decimal" value={spend} onChange={(e) => setSpend(e.target.value)} /></Field>
        <Field label="Points multiplier"><input className={inputClass} inputMode="decimal" value={mult} onChange={(e) => setMult(e.target.value)} /></Field>
        <Button type="submit" className="col-span-3 w-fit text-sm">Add tier</Button>
      </form>
    </section>
  );
}
