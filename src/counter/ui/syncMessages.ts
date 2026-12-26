import { PinError, ValidationError } from '../services/errors';
import { AuthSyncError, SuspendedSyncError, TransientSyncError } from '../sync/transport';
import { ownerPinErrorMessage } from './components/OwnerPinDialog';

/** Shown on a banner and as the sync error while the subscription is lapsed. */
export const SUSPENDED_TEXT = 'Subscription lapsed — sales are kept on this tablet; ask the owner to renew';

/** What staff see when a sync action fails: what to do next, never raw error text. */
export function syncErrorMessage(e: unknown): string {
  if (e instanceof TransientSyncError) return 'No connection — try again';
  if (e instanceof SuspendedSyncError) return SUSPENDED_TEXT;
  if (e instanceof AuthSyncError) {
    if (e.kind === 'revoked') return 'This tablet was revoked by the owner';
    if (e.kind === 'not_provisioned') {
      return "This tablet isn't added yet. In the back office, open Devices and provision this tablet's email, then try again";
    }
    return 'Sign in on this screen first';
  }
  if (e instanceof PinError) return ownerPinErrorMessage(e);
  // Our own messages are written for staff.
  if (e instanceof ValidationError) return e.message;
  return 'Something went wrong — try again';
}
