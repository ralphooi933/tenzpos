import { useState, type FormEvent } from 'react';
import { GatewayError } from '../../data/gateway';
import { claimFirstOwner } from '../../services/auth';
import { saveShopEdition } from '../../services/edition';
import { onDevice, type Edition } from '../../../shared/mode';
import { useBoDeps } from '../BoDepsContext';
import { BrandLogo, Button, Panel } from '../../../ui';
import { Field, inputClass } from '../components/Field';

function messageFor(err: unknown): string {
  if (err instanceof GatewayError) {
    if (err.kind === 'rejected' && err.reason === 'no shop') {
      return 'This account has no shop yet. Name your shop first, then set up the owner.';
    }
    if (err.kind === 'rejected') return `Could not set up the owner: ${err.reason}`;
    if (err.kind === 'network') return 'Cannot reach the server. Check the connection and try again.';
  }
  return err instanceof Error ? err.message : 'Could not set up the owner';
}

export function FirstRun({ onDone, onSignOut }: { onDone: () => void; onSignOut: () => void }) {
  const deps = useBoDeps();
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [edition, setEdition] = useState<Edition>('full');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(pin)) {
      setError('The PIN must be exactly six digits');
      return;
    }
    if (pin !== again) {
      setError('The PINs do not match');
      return;
    }
    setBusy(true);
    try {
      // Before the owner, so a failure here leaves this screen to try again. (A device-mode tablet asked already.)
      if (!onDevice() && edition === 'event') await saveShopEdition(deps, 'event');
      await claimFirstOwner(deps, { name, pin });
      onDone();
    } catch (err) {
      setError(messageFor(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-16">
      <Panel className="w-full max-w-sm p-8">
      <div className="flex flex-col items-center gap-1">
        <BrandLogo />
        <p className="text-sm text-ink-3">Back office</p>
      </div>
      <h1 className="mt-5 text-center text-[26px] font-[750] tracking-tight">Set up the owner</h1>
      <p className="mt-2 text-ink-2">
        This login becomes the owner of the shop. The PIN unlocks the owner tools on the tablet.
      </p>
      <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
        {!onDevice() && (
          <fieldset className="flex flex-col gap-1 border-0 p-0">
            <legend className="mb-1 text-sm font-semibold">What will you use TenzPOS for?</legend>
            {([['full', 'A shop or restaurant'], ['event', 'An event or market stall']] as const).map(([value, label]) => (
              <label key={value} className="flex min-h-11 items-center gap-3 text-sm">
                <input type="radio" name="edition" className="size-5" checked={edition === value} onChange={() => setEdition(value)} />
                {label}
              </label>
            ))}
            <p className="text-sm text-ink-3">You can change this later in Settings.</p>
          </fieldset>
        )}
        <Field label="Your name">
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Owner PIN (6 digits)">
          <input
            className={inputClass}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            value={pin}
            onChange={(e) => setPin(e.target.value)}
          />
        </Field>
        <Field label="Repeat the PIN" error={error}>
          <input
            className={inputClass}
            type="password"
            inputMode="numeric"
            autoComplete="off"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={busy}>
          Create owner
        </Button>
        <Button variant="ghost" onClick={onSignOut}>
          Sign out
        </Button>
      </form>
      </Panel>
    </main>
  );
}
