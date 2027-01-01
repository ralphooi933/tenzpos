// Step 1 of the guide, the only one that cannot be left for later: without a shop name and an owner PIN there is no shop to open.
import { useState, type FormEvent } from 'react';
import { deviceWord, onComputer } from '../counter/native/platform';
import { askToKeep, deletesShop } from './persist';
import { BrandLogo, Button, errorBoxClass, inputClass } from '../ui';
import { stepsFor } from './guide';
import { appMode } from '../shared/mode';
import { newShopProblem } from './shop';

export interface ShopForm {
  shopName: string;
  ownerName: string;
  pin: string;
}

export function SetupShop({ onCreate, onBack, onRestore }: {
  onCreate: (f: ShopForm) => Promise<void>;
  onBack: () => void;
  onRestore?: () => void;
}) {
  const [form, setForm] = useState<ShopForm>({ shopName: '', ownerName: '', pin: '' });
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const event = appMode().edition === 'event';
  const steps = stepsFor(appMode().edition);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const problem = newShopProblem(form) ?? (form.pin !== again ? 'The two PINs are not the same. Type them again.' : null);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setBusy(true);
    // From the tap itself, so a browser that asks the person may do so.
    if (onComputer()) void askToKeep();
    try {
      await onCreate(form);
    } catch {
      setError('Your shop could not be saved. Tap Create my shop again. If it keeps happening, close the app and open it again.');
      setBusy(false);
    }
  }

  const field = (label: string, value: string, set: (v: string) => void, pin = false) => (
    <label className="block text-lg font-semibold">
      {label}
      <input
        className={`${inputClass} mt-1 min-h-14 w-full text-xl font-normal`}
        value={value}
        type={pin ? 'password' : 'text'}
        inputMode={pin ? 'numeric' : undefined}
        maxLength={pin ? 6 : 80}
        autoComplete="off"
        onChange={(e) => set(pin ? e.target.value.replace(/[^0-9]/g, '') : e.target.value)}
      />
    </label>
  );

  return (
    <main className="min-h-dvh overflow-y-auto bg-canvas p-6 text-ink">
      <form onSubmit={(e) => void submit(e)} aria-label={event ? 'Set up your stall' : 'Set up your shop'} className="mx-auto flex w-full max-w-xl flex-col gap-4">
        <BrandLogo className="mx-auto" />
        <p className="text-center text-lg text-ink-2">{`Step 1 of ${steps.length}`}</p>
        <h1 className="text-center text-3xl font-bold">{`Name your ${event ? 'stall' : 'shop'} and set your owner PIN`}</h1>
        <p className="text-center text-lg text-ink-2">The name goes on your receipts. The PIN opens your {event ? 'stall' : 'shop'}, so only you should know it.</p>
        {field(event ? 'Stall name' : 'Shop name', form.shopName, (shopName) => setForm({ ...form, shopName }))}
        {field('Your name', form.ownerName, (ownerName) => setForm({ ...form, ownerName }))}
        {field('Owner PIN (6 numbers)', form.pin, (pin) => setForm({ ...form, pin }), true)}
        {field('Type the PIN again', again, setAgain, true)}
        <p className="rounded-xl border border-warn p-3 text-base">
          Write your PIN down and keep it somewhere safe. If you forget it, it cannot be recovered.
        </p>
        {onComputer() && (
          <p className="rounded-xl border border-warn p-3 text-base">
            {deviceWord() === 'computer'
              ? 'Your shop is saved inside this browser on this computer. We ask the browser to keep it, so it is not removed when the disk is full. If your browser asks, choose Allow. '
              : `Your shop is saved only on this ${deviceWord()}. Always open it from the TenzPOS icon. `}
            {deletesShop()}
          </p>
        )}
        <p role="alert" className={`min-h-6 text-lg ${error ? errorBoxClass : ''}`}>{error}</p>
        <Button type="submit" variant="primary" size="lg" disabled={busy} className="min-h-14 text-xl font-bold">
          {busy ? 'Saving…' : event ? 'Create my stall' : 'Create my shop'}
        </Button>
        {onRestore && (
          <Button onClick={onRestore} disabled={busy} className="min-h-14 text-xl font-semibold">
            Restore my shop from a backup
          </Button>
        )}
        <button type="button" onClick={onBack} disabled={busy} className="min-h-12 self-center px-4 text-lg font-semibold text-ink-2 underline">
          Back to the first questions
        </button>
      </form>
    </main>
  );
}
