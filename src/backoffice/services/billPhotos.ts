import { photoCall } from '../../shared/billFiles';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

/** A call that carries a photo, or asks for one. */
export const photoRpc = <T = unknown>(deps: BoDeps, fn: string, p: Record<string, unknown>): Promise<T> =>
  photoCall(
    deps.gw,
    () => deps.gw.rpc(fn, { p }),
    () => deps.gw.invoke('bill-files', { fn, p }),
    (reason) => new GatewayError('rejected', reason),
  ) as Promise<T>;
