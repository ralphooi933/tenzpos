// "A new version is ready": shown until the owner taps Update now, which works only while no sale is open.
import { useState, useSyncExternalStore } from 'react';
import { Button } from '../ui';
import { applyUpdate, subscribeUpdates, updateState } from './updates';

/** A cart with something in it, or any box open (payment above all). */
export function saleOpen(doc: Document = document): boolean {
  let draft: string | null = null;
  try {
    draft = sessionStorage.getItem('cartDraft');
  } catch {
    // No session storage: the screen below still tells.
  }
  return draft !== null || doc.querySelector('[role="dialog"], [data-testid="cart-line"]') !== null;
}

export function UpdateNotice({ apply = () => applyUpdate() }: { apply?: () => Promise<void> }) {
  const { available } = useSyncExternalStore(subscribeUpdates, updateState);
  const [blocked, setBlocked] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!available) return null;
  return (
    <aside
      aria-label="App update"
      className="fixed bottom-3 left-24 z-40 flex max-w-lg flex-wrap items-center gap-3 border-2 border-live bg-raised p-3 text-ink shadow-xl print:hidden"
    >
      <p role="status" className="min-w-56 flex-1 text-base font-semibold">
        {blocked ? 'Finish or clear the open sale first, then tap Update now.' : 'You are still on the old version of TenzPOS. The new one is ready, and your shop stays as it is.'}
      </p>
      <Button
        variant="primary"
        disabled={busy}
        onClick={() => {
          if (saleOpen()) return setBlocked(true);
          setBusy(true);
          void apply().finally(() => setBusy(false));
        }}
      >
        Update now
      </Button>
    </aside>
  );
}
