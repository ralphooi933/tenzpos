// The owner's or manager's PIN box that opens what is behind it: the back office, printer set-up, restore, the move.
import { useCallback, useState } from 'react';
import type { Staff } from '../counter/db/schema';
import { verifyBackOfficePin, verifyOwnerPin } from '../counter/services/pin';
import { Dialog } from '../counter/ui/components/Dialog';
import { PinPad } from '../counter/ui/components/PinPad';
import { useDeps } from '../counter/ui/DepsContext';
import type { Need, SetupGrant } from './setupGrant';

export interface Ask {
  need: Need;
  then(staff: Staff): void;
  cancel(): void;
}

export function usePinAsk(grant: Pick<SetupGrant, 'current' | 'start'>): {
  ask: Ask | null;
  /** Asks for a PIN, unless one that is enough was typed already (or `always`). Resolves null when the person closes the box. */
  whoIs(need: Ask['need'], always?: boolean): Promise<string | null>;
  /** Takes the box away without an answer. */
  dropAsk(): void;
} {
  const [ask, setAsk] = useState<Ask | null>(null);
  const { current, start } = grant;
  const whoIs = useCallback(
    (need: Ask['need'], always = false): Promise<string | null> => {
      const granted = always ? null : current(need);
      if (granted) return Promise.resolve(granted);
      return new Promise((resolve) => {
        setAsk({
          need,
          then: (s) => {
            setAsk(null);
            // Only the PIN that opens the back office is remembered: an owner who approves one thing for a manager has not
            // signed in for them.
            if (need === 'office' && !always) start({ staffId: s.id, owner: s.role === 'owner' });
            resolve(s.id);
          },
          cancel: () => {
            setAsk(null);
            resolve(null);
          },
        });
      });
    },
    [current, start],
  );
  const dropAsk = useCallback(() => setAsk(null), []);
  return { ask, whoIs, dropAsk };
}

export function PinAsk({ ask }: { ask: Ask }) {
  const deps = useDeps();
  return (
    <Dialog title={ask.need === 'owner' ? 'Owner PIN' : 'Owner or manager PIN'} onClose={ask.cancel}>
      <div className="flex justify-center">
        <PinPad
          onSubmit={async (pin) => {
            ask.then(await (ask.need === 'owner' ? verifyOwnerPin : verifyBackOfficePin)(deps, pin));
          }}
        />
      </div>
    </Dialog>
  );
}
