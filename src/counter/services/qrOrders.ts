import type { SyncTransport } from '../sync/transport';
import { isNetworkFailure, RejectedSyncError } from '../sync/transport';
import type { Deps } from './deps';
import { ValidationError } from './errors';
import { refreshFloor } from './tableOrders';

/*
 * The tablet's side of QR table ordering (server: supabase/migrations/20261224100000_qr_ordering.sql). The outlet's waiting
 * orders come with every sync pull and with a short poll while QR ordering is on. Accepting and rejecting need the server:
 * the server puts an accepted order on the table itself, so an offline tablet only shows what it last heard.
 */

export interface QrOrderLine {
  itemName: string;
  variantName: string;
  qty: number;
  unitPriceSen: number;
  note: string;
  addons: string[];
}

export interface QrOrder {
  id: string;
  tableId: string;
  tableName: string;
  customerName: string;
  totalSen: number;
  createdAt: string;
  lines: QrOrderLine[];
}

export interface QrState {
  enabled: boolean;
  autoAccept: boolean;
  orders: QrOrder[];
}

export const QR_META = 'qrOrders';
export const QR_OFF: QrState = { enabled: false, autoAccept: false, orders: [] };

const asState = (raw: unknown): QrState => {
  const r = (raw ?? {}) as Partial<QrState>;
  return { enabled: r.enabled === true, autoAccept: r.autoAccept === true, orders: Array.isArray(r.orders) ? r.orders : [] };
};

export async function qrState(deps: Deps): Promise<QrState> {
  return asState((await deps.db.meta.get(QR_META))?.value);
}

/** Keeps what the server said; `undefined` (QR ordering off) clears a list kept earlier. */
export async function storeQrState(deps: Deps, raw: unknown): Promise<void> {
  if (raw === undefined && (await deps.db.meta.get(QR_META)) === undefined) return;
  await deps.db.meta.put({ key: QR_META, value: asState(raw) });
}

/** False when the server cannot be reached; what the tablet holds then stays. */
export async function refreshQrOrders(deps: Deps, transport: SyncTransport): Promise<boolean> {
  let raw: unknown;
  try {
    raw = await transport.rpc('sync_qr_orders', {});
  } catch {
    return false;
  }
  await storeQrState(deps, raw);
  return true;
}

export async function decideQrOrder(
  deps: Deps,
  transport: SyncTransport | null,
  args: { id: string; accept: boolean; reason?: string; staffId: string },
): Promise<void> {
  if (!transport) throw new ValidationError('Connect this tablet to the internet to accept or reject orders.');
  let status: string;
  try {
    const r = (await transport.rpc('qr_decide', {
      p: { id: args.id, accept: args.accept, staff_id: args.staffId, ...(args.reason ? { reason: args.reason } : {}) },
    })) as { status?: string };
    status = r.status ?? '';
  } catch (e) {
    if (isNetworkFailure(e)) throw new ValidationError('No connection. The order is still waiting. Try again when you are online.');
    const why = e instanceof RejectedSyncError ? e.reason : '';
    if (why.startsWith('no permission')) throw new ValidationError('Your role may not sell, so you cannot decide on orders.');
    if (why === 'unknown table') throw new ValidationError('That table was switched off. Reject the order and tell the customer.');
    throw new ValidationError('The server did not take that. Check the order and try again.');
  }
  await refreshQrOrders(deps, transport);
  await refreshFloor(deps, transport);
  if (status === 'expired') throw new ValidationError('That order waited too long and has expired.');
  if (status !== (args.accept ? 'accepted' : 'rejected')) {
    throw new ValidationError(`Another tablet already ${status === 'accepted' ? 'accepted' : 'rejected'} that order.`);
  }
}
