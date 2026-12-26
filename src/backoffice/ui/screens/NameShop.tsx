import { useEffect, useState, type FormEvent } from 'react';
import { GatewayError } from '../../data/gateway';
import { createShop, setActiveShop, signupAcceptedTerms, signupShopName } from '../../services/auth';
import { billingEnabled } from '../../services/billing';
import { useBoDeps } from '../BoDepsContext';
import { BrandLogo, Button, Panel } from '../../../ui';
import { Field, inputClass } from '../components/Field';

function messageFor(err: unknown): string {
  if (err instanceof GatewayError) {
    if (err.kind === 'rejected') return `Could not create the shop: ${err.reason}`;
    if (err.kind === 'network') return 'Cannot reach the server. Check the connection and try again.';
  }
  return err instanceof Error ? err.message : 'Could not create the shop';
}

/** For a signed-in user with no shop yet (signed up with email confirmation on, or invited nowhere). */
export function NameShop({ onDone, onSignOut }: { onDone: () => void; onSignOut: () => void }) {
  const deps = useBoDeps();
  const [name, setName] = useState('');
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Hosted only. Someone who ticked the box on the sign-up form is not asked twice.
  const hosted = billingEnabled(deps);
  const [askTerms, setAskTerms] = useState(hosted);
  const [agreed, setAgreed] = useState(false);

  useEffect(() => {
    let live = true;
    void signupAcceptedTerms(deps).then((yes) => {
      if (live && yes) setAskTerms(false);
    });
    void signupShopName(deps).then((n) => {
      if (live && n) {
        setHint(n);
        setName((cur) => (cur === '' ? n : cur));
      }
    });
    return () => {
      live = false;
    };
  }, [deps]);

  async function submit(e: FormEvent, chosen: string = name) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const id = await createShop(deps, chosen, !askTerms || agreed);
      // Someone who already works in another shop goes to their new one.
      await setActiveShop(deps, id);
      onDone();
    } catch (err) {
      setError(messageFor(err));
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
        <h1 className="mt-5 text-center text-[26px] font-[750] tracking-tight">Name your shop</h1>
        <p className="mt-2 text-ink-2">This is the name on your receipts and reports. You can change it later in Settings.</p>
        <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
          <Field label="Shop name" error={error}>
            <input className={inputClass} value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
          </Field>
          {askTerms ? (
            <label className="flex items-start gap-3 text-sm">
              <input type="checkbox" className="mt-0.5 size-5 flex-none" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>
                I agree to the{' '}
                <a className="underline" href="/terms.html" target="_blank" rel="noopener">
                  Terms of Service
                </a>{' '}
                and{' '}
                <a className="underline" href="/privacy.html" target="_blank" rel="noopener">
                  Privacy Policy
                </a>
              </span>
            </label>
          ) : null}
          {hint ? (
            <Button variant="primary" disabled={busy || (askTerms && !agreed)} onClick={(e) => void submit(e, hint)}>
              {`Finish setting up ${hint}`}
            </Button>
          ) : null}
          <Button type="submit" variant={hint ? undefined : 'primary'} disabled={busy || (askTerms && !agreed)}>
            Create shop
          </Button>
          <Button variant="ghost" onClick={onSignOut}>
            Sign out
          </Button>
        </form>
      </Panel>
    </main>
  );
}
