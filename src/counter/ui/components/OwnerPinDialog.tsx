import type { Staff } from '../../db/schema';
import type { PinError } from '../../services/errors';
import { verifyOwnerPin } from '../../services/pin';
import { useDeps } from '../DepsContext';
import { Dialog } from './Dialog';
import { PinPad } from './PinPad';

/** Message for a PinError from a service that checked a PIN typed into OwnerPinDialog (onEntered). */
export function ownerPinErrorMessage(e: PinError): string {
  return e.reason === 'locked' ? 'Too many tries — wait 5 minutes' : 'Owner PIN needed';
}

/** Message for a PinError from a service that checked a manager's PIN (anyone whose role holds the permission, or an owner). */
export function approverPinErrorMessage(e: PinError): string {
  return e.reason === 'locked' ? 'Too many tries — wait 5 minutes' : 'Manager PIN needed';
}

/**
 * Asks for an owner PIN. With `onVerified` it checks the PIN itself and passes on the owner and the PIN.
 * With `onEntered` it checks nothing and hands over the PIN as typed, for callers whose service
 * verifies it as part of the action.
 */
export function OwnerPinDialog({
  title = 'Owner PIN required',
  note,
  onVerified,
  onEntered,
  onCancel,
}: {
  title?: string;
  /** What the owner is agreeing to, above the keypad. */
  note?: string;
  onCancel: () => void;
} & (
  | { onVerified: (owner: Staff, pin: string) => void; onEntered?: never }
  | { onEntered: (pin: string) => void; onVerified?: never }
)) {
  const deps = useDeps();
  return (
    <Dialog title={title} onClose={onCancel}>
      {note && <p className="mb-3 text-center text-lg text-ink">{note}</p>}
      <div className="flex justify-center">
        <PinPad
          onSubmit={async (pin) => {
            if (onEntered) {
              onEntered(pin);
              return;
            }
            const owner = await verifyOwnerPin(deps, pin);
            onVerified(owner, pin);
          }}
        />
      </div>
    </Dialog>
  );
}
