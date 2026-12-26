import { photoCall } from '../../shared/billFiles';
import { ofShop, sendQueued, type SendResult } from '../../shared/billQueue';
import type { PosDb } from '../db/schema';
import { finishQueueMove } from '../../solo/move/afterSwitch';
import { RejectedSyncError, TransientSyncError, type SyncTransport } from '../sync/transport';

/** The shop this tablet works for, or null before it is known. */
export async function counterShop(db: PosDb): Promise<string | null> {
  const v = (await db.meta.get('shopId'))?.value;
  return typeof v === 'string' && v !== '' ? v : null;
}

/** Sends the bills and photos waiting on this tablet for the shop it works for now. */
export async function sendBills(transport: SyncTransport, db: PosDb): Promise<SendResult> {
  // A tablet that just moved from Solo: what was waiting gets the new shop's ids first. Tried again next time if it fails.
  await finishQueueMove(db).catch(() => undefined);
  return sendQueued(
    (fn, p) => (fn === 'bill_counter_photo'
      ? photoCall(
          transport,
          () => transport.rpc(fn, { p }),
          () => {
            if (!transport.invoke) throw new TransientSyncError('This tablet cannot send photos to this server.');
            return transport.invoke('bill-files', { fn, p });
          },
          (reason) => new RejectedSyncError(reason),
        )
      : transport.rpc(fn, { p })),
    (e) => (e instanceof RejectedSyncError ? e.reason : null),
    async (s) => s.fn.startsWith('bill_counter_') && ofShop(s, await counterShop(db)),
  );
}
