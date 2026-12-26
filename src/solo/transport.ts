// The counter's link in Solo mode: the same RPC names and errors as the server link, answered by the database on this tablet.
import type { PGlite } from '@electric-sql/pglite';
import { GatewayError } from '../backoffice/data/gateway';
import { classifySyncError, TransientSyncError, type SyncTransport } from '../counter/sync/transport';
import { localGateway } from './gateway';

export function localTransport(db: PGlite, deviceUserId: string): SyncTransport {
  const gw = localGateway(db, { userId: deviceUserId });
  return {
    async rpc(name, args) {
      try {
        return await gw.rpc(name, args);
      } catch (e) {
        // 'rejected: ...' is permanent and everything else is tried again, exactly as with a server.
        if (e instanceof GatewayError) throw classifySyncError(e.message, { code: e.code });
        throw new TransientSyncError(e instanceof Error ? e.message : String(e), { cause: e });
      }
    },
  };
}
