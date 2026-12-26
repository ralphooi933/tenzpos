// How to put TenzPOS on the computer like any other program. Shown in the setup guide of the computer version.
import { useSyncExternalStore } from 'react';
import { Button } from '../ui';
import { canInstall, install, isInstalled, subscribeInstall } from './install';
import { subscribeUpdates, updateState } from './updates';

export function InstallCard() {
  const offered = useSyncExternalStore(subscribeInstall, canInstall);
  const { offlineReady } = useSyncExternalStore(subscribeUpdates, updateState);
  if (isInstalled()) return null;
  return (
    <section aria-label="Install on this computer" className="rounded-2xl border border-line bg-surface p-5">
      <h2 className="text-2xl font-bold">Install TenzPOS on this computer</h2>
      <p className="text-lg text-ink-2">
        It gets its own icon and window, opens without internet, and the browser is less likely to remove its data.
      </p>
      {offered ? (
        <Button variant="primary" className="mt-3 min-h-14 text-xl font-semibold" onClick={() => void install()}>
          Install TenzPOS
        </Button>
      ) : (
        <p className="mt-2 text-lg">
          In Chrome or Edge, click the install icon at the right of the address bar (or the menu, then Install TenzPOS). In
          Safari on a Mac, open File, then Add to Dock. Firefox cannot install it; bookmark this page instead.
        </p>
      )}
      {offlineReady && <p role="status" className="mt-2 text-base font-semibold text-live">Saved on this computer: it opens without internet.</p>}
    </section>
  );
}
