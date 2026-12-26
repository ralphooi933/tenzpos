import { useState, type FormEvent } from 'react';
import { MIN_PASSWORD, setNewPassword } from '../../services/password';
import { useBoDeps } from '../BoDepsContext';
import { BrandLogo, Button, Panel, errorBoxClass } from '../../../ui';
import { Field, inputClass } from '../components/Field';

/** Where the link in the reset email leads: choose a new password. */
export function SetPassword({ onDone }: { onDone: () => void }) {
  const deps = useBoDeps();
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await setNewPassword(deps, password, again);
      window.history.replaceState(null, '', window.location.pathname);
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-16">
      <Panel className="w-full max-w-sm p-8">
        <div className="flex flex-col items-center gap-1">
          <BrandLogo />
          <h1 className="text-sm font-medium text-ink-3">Set a new password</h1>
        </div>
        {saved ? (
          <div className="mt-4 flex flex-col gap-3">
            <p role="status" className="text-ink">Your password has been changed. Use it from now on to sign in.</p>
            <Button variant="primary" onClick={onDone}>
              Continue
            </Button>
          </div>
        ) : (
          <form noValidate onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
            <p className="text-sm text-ink-2">{`Choose a password of at least ${MIN_PASSWORD} characters.`}</p>
            <Field label="New password">
              <input className={inputClass} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Field label="New password again">
              <input className={inputClass} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
            </Field>
            {error ? (
              <p role="alert" className={`text-sm ${errorBoxClass}`}>
                {error}
              </p>
            ) : null}
            <Button type="submit" variant="primary" disabled={busy}>
              Save new password
            </Button>
          </form>
        )}
      </Panel>
    </main>
  );
}
