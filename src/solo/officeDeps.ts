// The back office's dependencies over the on-device server, signed in as one local user.
import type { PGlite } from '@electric-sql/pglite';
import { realBoDeps, type BoDeps, type SoloHooks } from '../backoffice/deps';
import { blobToDataUrl } from '../backoffice/ui/components/imageResize';
import { GatewayError, type Gateway } from '../backoffice/data/gateway';
import { localGateway } from './gateway';
import { saveFile } from './shop';

const SAVE_FAILED = 'That did not save on this tablet. Tap the button again. If it keeps happening, close the app and open it again.';

/** A database fault is said in plain words; refusals the screens already explain are passed on. */
function plain(gw: Gateway, saved?: () => void): Gateway {
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (e) {
      if (e instanceof GatewayError && e.kind === 'other' && !e.reason.startsWith('This needs an online shop')) {
        console.error(e);
        throw new GatewayError('other', SAVE_FAILED, e.code);
      }
      throw e;
    }
  };
  const write = async <T>(run: () => Promise<T>): Promise<T> => {
    const answer = await guard(run);
    saved?.();
    return answer;
  };
  return {
    select: (t, o) => guard(() => gw.select(t, o)),
    insert: (t, r) => write(() => gw.insert(t, r)),
    upsert: (t, r, c) => write(() => gw.upsert(t, r, c)),
    update: (t, p, f) => write(() => gw.update(t, p, f)),
    remove: (t, f) => write(() => gw.remove(t, f)),
    rpc: <T>(n: string, a?: Record<string, unknown>) => write(() => gw.rpc<T>(n, a)),
    invoke: gw.invoke,
    auth: gw.auth,
  };
}

/** `saved` is told after everything that may have changed something. */
export function officeDeps(db: PGlite, userId: string, logos: Map<string, string>, solo?: SoloHooks, saved?: () => void): BoDeps {
  return {
    ...realBoDeps(plain(localGateway(db, { userId }), saved)),
    billingMode: 'selfhost',
    uploadPhoto: (file) => blobToDataUrl(file),
    async uploadLogo(png, shopId) {
      const path = `${shopId}/logo-${crypto.randomUUID()}.png`;
      const url = await blobToDataUrl(png);
      await saveFile(db, path, url);
      logos.set(path, url);
      return path;
    },
    logoPublicUrl: (path) => logos.get(path) ?? null,
    solo,
  };
}
