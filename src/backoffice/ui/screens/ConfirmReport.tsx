import { useState } from 'react';
import { Button, errorBoxClass } from '../../../ui';
import { useBoDeps } from '../BoDepsContext';

/**
 * From the link mailed to an address outside a shop that lists it for the daily report. No sign-in: the token is the
 * proof. A button, not the link itself, says yes, so that a mail scanner opening links confirms nothing.
 */
export function ConfirmReport({ token }: { token: string }) {
  const deps = useBoDeps();
  const [shop, setShop] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  async function yes() {
    setBusy(true);
    setFailed(false);
    try {
      setShop((await deps.gw.invoke<{ shopName: string }>('daily-report', { mode: 'confirm', token })).shopName);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto mt-24 max-w-sm p-4">
      <h1 className="text-xl font-bold tracking-tight">Daily sales report</h1>
      {shop === null ? (
        <>
          <p className="mt-2 text-ink-2">A shop on TenzPOS wants to email you its daily sales report. Say yes only if you know the shop.</p>
          <Button variant="primary" disabled={busy} onClick={() => void yes()} className="mt-4">
            Yes, send me the reports
          </Button>
        </>
      ) : (
        <p role="status" className="mt-2 text-live">{`Done. You will receive the daily report of ${shop}.`}</p>
      )}
      {failed ? (
        <p role="alert" className={`mt-3 text-sm ${errorBoxClass}`}>
          That did not work. The link may be older than 7 days; ask the shop to send a new one.
        </p>
      ) : null}
    </main>
  );
}
