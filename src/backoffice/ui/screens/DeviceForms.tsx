import { useState, type FormEvent } from 'react';
import { formatMytDateTime } from '../../format';
import { addTablet, type PairingCode } from '../../services/devices';
import { useShop } from '../ShopContext';
import { useBoDeps } from '../BoDepsContext';
import { Field, inputClass } from '../components/Field';
import { Button, errorBoxClass } from '../../../ui';
import { reasonOf } from '../errors';

type Kind = 'device' | 'kitchen';

export function ProvisionForm({ kitchen, onProvision }: { kitchen: boolean; onProvision(email: string, id: string, kind: Kind): Promise<void> }) {
  const [kind, setKind] = useState<Kind>('device');
  const [email, setEmail] = useState('');
  const [id, setId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await onProvision(email, id, kitchen ? kind : 'device');
      setEmail('');
      setId('');
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      aria-label="Provision tablet"
      onSubmit={(e) => void submit(e)}
      className="mt-3 grid max-w-2xl grid-cols-2 items-end gap-3 rounded-2xl border border-line bg-surface p-4"
    >
      <Field label="Tablet login email">
        <input className={inputClass} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </Field>
      <Field label="Device id">
        <input className={inputClass} value={id} maxLength={8} onChange={(e) => setId(e.target.value)} />
      </Field>
      {kitchen ? (
        <Field label="Used as">
          <select className={inputClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            <option value="device">Counter tablet</option>
            <option value="kitchen">Kitchen display</option>
          </select>
        </Field>
      ) : null}
      <div className="col-span-2 flex items-center gap-2">
        <Button variant="primary" type="submit" disabled={busy} className="text-sm">
          Provision tablet
        </Button>
        <span className="text-sm text-ink-2">
          For a login made in Supabase Studio (self-hosted servers). Provisioning a revoked tablet again brings it back.
        </span>
      </div>
      {error ? (
        <p role="alert" className={`col-span-2 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Adds a tablet: the server makes its login, and the tablet takes it over with the code. */
export function AddTablet({ kitchen, onAdded }: { kitchen: boolean; onAdded(): Promise<void> }) {
  const deps = useBoDeps();
  const { shopId } = useShop();
  const [id, setId] = useState('');
  const [kind, setKind] = useState<Kind>('device');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<(PairingCode & { deviceId: string }) | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setMade(null);
    try {
      const code = await addTablet(deps, shopId, id, kitchen ? kind : 'device');
      setMade({ ...code, deviceId: id.trim().toUpperCase() });
      setId('');
      await onAdded();
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form aria-label="Add a tablet" onSubmit={(e) => void submit(e)} className="mt-3 flex max-w-2xl flex-col gap-3 rounded-2xl border border-line bg-surface p-4">
      <h2 className="text-lg font-bold">Add a tablet</h2>
      <p className="text-sm text-ink-2">Give the tablet a short id, such as T1. We make its login and show a code to type on the tablet.</p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="New tablet device id">
          <input className={inputClass} value={id} maxLength={8} onChange={(e) => setId(e.target.value)} />
        </Field>
        {kitchen ? (
          <Field label="It will be">
            <select className={inputClass} value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
              <option value="device">Counter tablet</option>
              <option value="kitchen">Kitchen display</option>
            </select>
          </Field>
        ) : null}
        <Button variant="primary" type="submit" disabled={busy || id.trim() === ''} className="text-sm">
          Make pairing code
        </Button>
      </div>
      {made ? (
        <div role="status" className="rounded-2xl border border-line p-4">
          <p className="text-sm text-ink-2">{`Pairing code for ${made.deviceId}`}</p>
          <p data-testid="pairing-code" className="font-mono text-3xl font-bold tracking-widest">
            {made.code}
          </p>
          <p className="text-sm text-ink-2">
            {`On the tablet, type it next to "Pair with code" before ${formatMytDateTime(made.expiresAt)}. It works once.`}
          </p>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className={`text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
    </form>
  );
}
