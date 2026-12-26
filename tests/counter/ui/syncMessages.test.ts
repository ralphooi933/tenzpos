import { describe, expect, it } from 'vitest';
import { PinError, ValidationError } from '../../../src/counter/services/errors';
import { AuthSyncError, RejectedSyncError, TransientSyncError } from '../../../src/counter/sync/transport';
import { syncErrorMessage } from '../../../src/counter/ui/syncMessages';

/* Fix wave item 13: what staff see when a sync action fails. Never raw error text. */
describe('syncErrorMessage', () => {
  it('says what to do for each kind of failure', () => {
    expect(syncErrorMessage(new TransientSyncError('fetch failed: ECONNRESET 10.0.0.1'))).toBe('No connection — try again');
    expect(syncErrorMessage(new AuthSyncError('revoked'))).toBe('This tablet was revoked by the owner');
    expect(syncErrorMessage(new AuthSyncError('not_provisioned'))).toBe(
      "This tablet isn't added yet. In the back office, open Devices and provision this tablet's email, then try again",
    );
    expect(syncErrorMessage(new AuthSyncError('signed_out'))).toBe('Sign in on this screen first');
    expect(syncErrorMessage(new PinError('wrong'))).toBe('Owner PIN needed');
    expect(syncErrorMessage(new PinError('locked'))).toBe('Too many tries — wait 5 minutes');
  });

  it('shows our own validation messages as they are', () => {
    expect(syncErrorMessage(new ValidationError('Sync pending changes first'))).toBe('Sync pending changes first');
  });

  it('never shows raw text from anything else', () => {
    for (const e of [
      new Error('duplicate key value violates unique constraint "sales_pkey"'),
      new RejectedSyncError('bad totals'),
      new TypeError("Cannot read properties of undefined (reading 'x')"),
      'a string',
      null,
    ]) {
      const m = syncErrorMessage(e);
      expect(m).toBe('Something went wrong — try again');
    }
  });
});
