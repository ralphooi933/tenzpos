import { photoCall } from '../../shared/billFiles';
import { GatewayError, rejectedReason } from '../data/gateway';
import type { BoDeps } from '../deps';

/** A call that carries a photo, or asks for one. */
export const photoRpc = <T = unknown>(deps: BoDeps, fn: string, p: Record<string, unknown>): Promise<T> =>
  photoCall(
    deps.gw,
    () => deps.gw.rpc(fn, { p }),
    () => deps.gw.invoke('bill-files', { fn, p }),
    (reason) => {
      const e = new GatewayError('rejected', rejectedReason(`rejected: ${reason}`) ?? reason);
      return deps.gw.shop?.seen(e) ?? e;
    },
  ) as Promise<T>;
