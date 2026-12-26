import { useState } from 'react';
import { answerInvite, type Invitation } from '../../services/auth';
import { useBoDeps } from '../BoDepsContext';
import { Button, errorBoxClass } from '../../../ui';

const ROLE = { owner: 'an owner', manager: 'a manager', staff: 'staff (tablet only)' } as const;

/** Invitations waiting for this email. Each needs a yes; "Not now" leaves them and goes on (to your own shop). */
export function Invitations({ invites, onDone, onSkip, onSignOut }: { invites: Invitation[]; onDone: () => void; onSkip: () => void; onSignOut: () => void }) {
  const deps = useBoDeps();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function answer(shopId: string, accept: boolean) {
    setBusy(true);
    setError(null);
    try {
      await answerInvite(deps, shopId, accept);
      onDone();
    } catch (e) {
      setError(`Could not answer the invitation: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto mt-16 max-w-md p-4">
      <h1 className="text-xl font-bold tracking-tight">You have been invited</h1>
      <p className="mt-2 text-ink-2">Accept only if you know who sent this. Anyone can give their shop any name.</p>
      <ul aria-label="Invitations" className="mt-4 flex flex-col gap-3">
        {invites.map((i) => (
          <li key={i.shopId} className="rounded-2xl border border-line bg-surface p-4">
            <p className="font-medium">{i.shopName}</p>
            <p className="text-sm text-ink-2">{`As ${ROLE[i.role]}${i.invitedBy ? `, invited by ${i.invitedBy}` : ''}`}</p>
            <Button variant="primary" disabled={busy} onClick={() => void answer(i.shopId, true)} className="mt-3 text-sm">
              {`Join ${i.shopName}`}
            </Button>
            <Button disabled={busy} onClick={() => void answer(i.shopId, false)} className="ml-2 mt-3 text-sm">
              {`Decline ${i.shopName}`}
            </Button>
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className={`mt-3 text-sm ${errorBoxClass}`}>
          {error}
        </p>
      ) : null}
      <Button onClick={onSkip} className="mt-4">
        Not now
      </Button>
      <Button onClick={onSignOut} className="ml-2 mt-4">
        Sign out
      </Button>
    </main>
  );
}
