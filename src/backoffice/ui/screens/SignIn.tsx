import { useState, type FormEvent } from 'react';
import { GatewayError } from '../../data/gateway';
import { useBoDeps } from '../BoDepsContext';
import { BrandLogo, Button, Panel, errorBoxClass } from '../../../ui';
import { requestPasswordReset } from '../../services/password';
import { Field, inputClass } from '../components/Field';

export function SignIn({ onSignedIn, notice }: { onSignedIn: () => void; notice?: string }) {
  const deps = useBoDeps();
  const { gw } = deps;
  const [forgot, setForgot] = useState(false);
  const [sent, setSent] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function sendLink(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSent(false);
    try {
      await requestPasswordReset(deps, email, window.location.origin);
      setSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function swap(to: boolean) {
    setForgot(to);
    setSent(false);
    setError(null);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await gw.auth.signIn(email.trim(), password);
      onSignedIn();
    } catch (err) {
      setError(
        err instanceof GatewayError && err.kind === 'network'
          ? 'Sign-in failed: cannot reach the server'
          : 'Sign-in failed: check the email and password',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-canvas px-4 py-16">
      <Panel className="w-full max-w-sm p-8">
      <div className="flex flex-col items-center gap-1">
        <BrandLogo />
        <h1 className="text-sm font-medium text-ink-3">Back office</h1>
      </div>
      {notice && !forgot ? (
        <p role="alert" className={`mt-4 text-sm ${errorBoxClass}`}>{notice}</p>
      ) : null}
      {forgot ? (
        <form noValidate onSubmit={(e) => void sendLink(e)} className="mt-4 flex flex-col gap-3">
          <p className="text-sm text-ink-2">Enter the email you sign in with. We will send a link to set a new password.</p>
          <Field label="Email" error={error}>
            <input className={inputClass} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          {sent ? (
            <p role="status" className="text-sm text-ink">
              If that email has a TenzPOS account, we have sent it a link to set a new password. Check your inbox and spam folder.
            </p>
          ) : null}
          <Button type="submit" variant="primary" disabled={busy}>
            Send the link
          </Button>
          <button type="button" className="text-sm text-ink-2 underline" onClick={() => swap(false)}>
            Back to sign in
          </button>
        </form>
      ) : (
      <form onSubmit={(e) => void submit(e)} className="mt-4 flex flex-col gap-3">
        <Field label="Email">
          <input className={inputClass} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="Password" error={error}>
          <input
            className={inputClass}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" disabled={busy}>
          Sign in
        </Button>
        <button type="button" className="text-sm text-ink-2 underline" onClick={() => swap(true)}>
          Forgot password?
        </button>
      </form>
      )}
      </Panel>
    </main>
  );
}
