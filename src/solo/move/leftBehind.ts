// After the switch, on the server tablet: what the old on-device copy and the waiting queue still hold, sent with the
// owner's own sign-in (the tablet's login cannot reach the back office).
import { photoCall } from '../../shared/billFiles';
import { queued, retrySend, sendQueued, type QueuedSend } from '../../shared/billQueue';
import { openSoloDb } from '../database';
import { loadShop } from '../shop';
import { sendPhotos, type PhotoProblem } from './photos';
import { MoveError, type MoveServer } from './server';

/** Receipt photos and bill pages from the back office. */
export const fromOffice = (s: QueuedSend) => s.fn === 'bo_ap_photo' || s.fn === 'bo_money_write';

/** The photos of the old on-device copy. Null when the server has them all. */
export async function sendOldPhotos(a: {
  server: MoveServer; newShopId: string; signal?: AbortSignal; onProgress?: (done: number, total: number) => void; name?: string;
}): Promise<PhotoProblem | null> {
  const db = await openSoloDb(a.name ? { name: a.name } : {});
  try {
    const shop = await loadShop(db);
    if (!shop) throw new MoveError('The old copy on this tablet could not be found.');
    return await sendPhotos({ ...a, db, shopId: shop.shopId });
  } finally {
    await db.close();
  }
}

/** The queue's receipt photos and pages that moved with the tablet. What the server refuses stays, with its reason. */
export async function sendOffice(server: MoveServer, shop: string): Promise<void> {
  await server.rpc('set_active_shop', { p_shop: shop });
  const mine = (s: QueuedSend) => fromOffice(s) && s.shop === shop;
  for (const s of (await queued()).filter(mine)) await retrySend(s.id);
  await sendQueued(
    (fn, p) => photoCall(
      server,
      () => server.rpc(fn, { p }),
      () => {
        if (!server.invoke) throw new MoveError('Photos cannot be sent to this server from here.');
        return server.invoke('bill-files', { fn, p });
      },
      (reason) => new MoveError(`rejected: ${reason}`),
    ),
    (e) => (e instanceof MoveError && e.message.startsWith('rejected: ') ? e.message.slice('rejected: '.length) : null),
    mine,
  );
}
