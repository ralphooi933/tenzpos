import type { Deps } from '../services/deps';
import { onDevice, resolveDeviceLogo } from '../../shared/mode';
import { syncConfig } from '../sync/pull';

/** What settings.receiptLogoUrl may hold: the object path of a PNG in the shop's own folder (the server enforces the folder). */
export const LOGO_PATH = /^[0-9a-f-]{36}\/[A-Za-z0-9_-]{1,80}\.png$/;

/**
 * The public URL of the receipt logo, built from this tablet's own server address, or null when there is no logo, the value is not
 * an object path (an old or tampered value), or the tablet is not bound to a server. A tablet never fetches any other address.
 */
export async function logoPublicUrl(deps: Deps, path: string | null | undefined): Promise<string | null> {
  if (!path || !LOGO_PATH.test(path)) return null;
  // Device mode: the picture is stored on the tablet itself.
  if (onDevice()) return resolveDeviceLogo(path);
  const cfg = await syncConfig(deps);
  if (!cfg) return null;
  return `${cfg.url.replace(/\/+$/, '')}/storage/v1/object/public/product-photos/${path}`;
}
