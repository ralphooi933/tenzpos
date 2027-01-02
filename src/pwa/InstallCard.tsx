// How to put TenzPOS on the computer like any other program: one link. Where the browser hands out its own install question, the
// link opens it at once; elsewhere it shows where that browser keeps it.
import { useState, useSyncExternalStore } from 'react';
import { Icon } from '../ui';
import { canInstall, install, isInstalled, subscribeInstall } from './install';

export function InstallLink() {
  const offered = useSyncExternalStore(subscribeInstall, canInstall);
  const [how, setHow] = useState(false);
  if (isInstalled()) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={offered ? undefined : how}
        onClick={() => (offered ? void install() : setHow(!how))}
        className="inline-flex min-h-11 items-center gap-2 text-base font-semibold text-link underline decoration-1 underline-offset-4 hover:decoration-2"
      >
        <Icon name="download" className="h-5 w-5" />
        Install TenzPOS on this computer
      </button>
      {how && !offered && (
        <p role="status" className="max-w-xl text-base text-ink-2">
          In Chrome or Edge, click the install icon at the right of the address bar (or the menu, then Install TenzPOS). If it is not
          there, TenzPOS may be installed already. In Safari on a Mac, open File, then Add to Dock. Firefox cannot install it;
          bookmark this page instead.
        </p>
      )}
    </div>
  );
}
