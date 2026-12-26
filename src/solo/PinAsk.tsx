// The owner's or manager's PIN box that opens what is behind it: the back office, printer set-up, restore, the move.
import { useCallback, useState } from 'react';
import type { Staff } from '../counter/db/schema';
import { verifyBackOfficePin, verifyOwnerPin } from '../counter/services/pin';
import { Dialog } from '../counter/ui/components/Dialog';
import { PinPad } from '../counter/ui/components/PinPad';
import { useDeps } from '../counter/ui/DepsContext';

export interface Ask {
  need: 'office' | 'owner';
  then(staff: Staff): void;
  cancel(): void;
}

export function usePinAsk(grant: { current: () => string | null }): {
  ask: Ask | null;
  /** Asks for a PIN, unless the first set-up is still going on. Resolves null when the person closes the box. */
  whoIs(need: Ask['need'], always?: boolean): Promise<string | null>;
  /** Takes the box away without an answer. */
  dropAsk(): void;
} {
  const [ask, setAsk] = useState<Ask | null>(null);
  const { current } = grant;
  const whoIs = useCallback(
    (need: Ask['need'], always = false): Promise<string | null> => {
      const granted = always ? null : current();
      if (granted) return Promise.resolve(granted);
      return new Promise((resolve) => {
        setAsk({
          need,
          then: (s) => {
            setAsk(null);
            resolve(s.id);
          },
          cancel: () => {
            setAsk(null);
            resolve(null);
          },
        });
      });
    },
    [current],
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
