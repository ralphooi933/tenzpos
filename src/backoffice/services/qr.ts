import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';

/* QR table ordering in the back office (server: supabase/migrations/20261224100000_qr_ordering.sql). */

export interface QrSettings {
  enabled: boolean;
  autoAccept: boolean;
  maxLines: number;
  maxQty: number;
  maxPending: number;
}
export interface QrTable { tableId: string; name: string; area: string; token: string; enabled: boolean }
export interface QrItem { variantId: string; itemName: string; variantName: string; soldOut: boolean }
export interface QrOrderRow {
  id: string;
  tableName: string;
  customerName: string;
  status: 'pending' | 'accepted' | 'rejected' | 'expired';
  reason: string | null;
  totalSen: number;
  createdAt: string;
  items: string;
}
export interface QrOverview {
  settings: QrSettings;
  dineIn: boolean;
  tables: QrTable[];
  items: QrItem[];
  orders: QrOrderRow[];
}

const REASONS: Record<string, string> = {
  'dine in is off': 'Switch dine-in on in Settings first: QR orders are dine-in orders.',
  'bad payload': 'Items per order are 1 to 50, quantity 1 to 100, and waiting orders per table 1 to 20.',
  'unknown table': 'Unknown table',
};

async function readable<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'rejected') throw new ValidationError(REASONS[e.reason] ?? e.reason);
    throw e;
  }
}

/** The address a table's QR code holds: the code only, after "#" so no web server logs it. */
export const orderUrl = (origin: string, token: string): string => `${origin}/order.html#${token}`;

export function loadQr(deps: BoDeps, outletId: string): Promise<QrOverview> {
  return readable(async () => {
    const r = await deps.gw.rpc<Omit<QrOverview, 'settings'> & { settings: Record<string, unknown> }>('bo_qr_overview', {
      p: { outlet_id: outletId },
    });
    const s = r.settings;
    return {
      ...r,
      settings: {
        enabled: s.enabled === true,
        autoAccept: s.auto_accept === true,
        maxLines: Number(s.max_lines),
        maxQty: Number(s.max_qty),
        maxPending: Number(s.max_pending),
      },
    };
  });
}

export function saveQrSettings(deps: BoDeps, s: QrSettings): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_qr_save_settings', {
      p: { enabled: s.enabled, auto_accept: s.autoAccept, max_lines: s.maxLines, max_qty: s.maxQty, max_pending: s.maxPending },
    });
  });
}

export function changeQrTable(deps: BoDeps, tableId: string, action: 'replace' | 'enable' | 'disable'): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_qr_table', { p: { table_id: tableId, action } });
  });
}

export function setSoldOut(deps: BoDeps, outletId: string, variantId: string, soldOut: boolean): Promise<void> {
  return readable(async () => {
    await deps.gw.rpc('bo_qr_sold_out', { p: { outlet_id: outletId, variant_id: variantId, sold_out: soldOut } });
  });
}
