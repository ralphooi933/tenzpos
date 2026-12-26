import type { PaymentType } from '../../domain';
import { syncConfig } from '../sync/pull';
import type { Deps } from './deps';

/*
 * The seller's payment QR must show with no signal, so the tablet keeps a copy of each image as a data: URL (in meta, keyed by
 * payment type). Only an image of this shop's own server, or one already given as data:, is ever fetched or shown.
 */

const key = (typeId: string): string => `qr:${typeId}`;
const MAX_BYTES = 3 * 1024 * 1024;
const TYPES = ['image/png', 'image/jpeg', 'image/webp'];

interface Cached { url: string; data: string }

/** True for an address this tablet may load: a data: image, or a file in its own server's photo bucket. */
async function allowed(deps: Deps, url: string): Promise<boolean> {
  if (/^data:image\/(png|jpeg|webp);base64,/.test(url)) return true;
  const cfg = await syncConfig(deps);
  return !!cfg && url.startsWith(`${cfg.url.replace(/\/+$/, '')}/storage/v1/object/public/product-photos/`);
}

/** What to put in the <img>: the saved copy, else the address itself (needs signal), else null. */
export async function qrImageFor(deps: Deps, type: Pick<PaymentType, 'id' | 'qrImageUrl'>): Promise<string | null> {
  const url = type.qrImageUrl;
  if (!url || !(await allowed(deps, url))) return null;
  if (url.startsWith('data:')) return url;
  const saved = (await deps.db.meta.get(key(type.id)))?.value as Cached | undefined;
  return saved?.url === url ? saved.data : url;
}

const toDataUrl = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the image'));
    r.readAsDataURL(blob);
  });

/** Saves every payment QR not saved yet. A failure (no signal) is left for the next try. */
export async function cacheQrImages(deps: Deps, fetchFn: typeof fetch = fetch): Promise<void> {
  for (const t of await deps.db.paymentTypes.toArray()) {
    const url = t.qrImageUrl;
    if (!url || url.startsWith('data:') || !(await allowed(deps, url))) continue;
    if (((await deps.db.meta.get(key(t.id)))?.value as Cached | undefined)?.url === url) continue;
    try {
      const res = await fetchFn(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!TYPES.includes(blob.type) || blob.size > MAX_BYTES) continue;
      await deps.db.meta.put({ key: key(t.id), value: { url, data: await toDataUrl(blob) } satisfies Cached });
    } catch {
      /* tried again later */
    }
  }
}
