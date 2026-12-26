import type { QrCharges, QrTotals } from '../domain/qrQuote';

/*
 * The customer page's three calls, over plain fetch: no Supabase client, so the page stays small on a slow phone.
 * Server: supabase/migrations/20261224100000_qr_ordering.sql.
 */

export interface MenuVariant { id: string; name: string; priceSen: number; soldOut: boolean }
export interface MenuAddon { id: string; name: string; priceSen: number }
export interface MenuItem {
  name: string;
  description: string | null;
  photo: string | null;
  taxed: boolean;
  minQty: number | null;
  maxQty: number | null;
  variants: MenuVariant[];
  addons: MenuAddon[];
}
export interface Menu {
  shopName: string;
  tableName: string;
  charges: QrCharges;
  limits: { maxLines: number; maxQty: number; maxRemark: number; maxName: number };
  categories: Array<{ name: string; items: MenuItem[] }>;
}

export interface PlacedLine {
  itemName: string;
  variantName: string;
  qty: number;
  unitPriceSen: number;
  addons: string[];
  remark: string;
}
export interface PlacedOrder extends QrTotals {
  status: 'pending' | 'accepted' | 'rejected' | 'expired';
  reason: string | null;
  lines: PlacedLine[];
}

export interface OrderBody {
  token: string;
  request_id: string;
  customer_name?: string;
  expected_total_sen: number;
  lines: Array<{ variant_id: string; qty: number; addons: string[]; remark: string }>;
}

export type Refusal = { ok: false; error: string };
export type MenuReply = ({ ok: true } & Menu) | Refusal;
export type OrderReply = { ok: true; order: PlacedOrder } | Refusal;

export interface OrderApi {
  menu(token: string): Promise<MenuReply>;
  place(body: OrderBody): Promise<OrderReply>;
  status(token: string, requestId: string): Promise<OrderReply>;
}

/** The request did not get an answer (offline, timeout, server error). */
export class Unreachable extends Error {}

export function restApi(url: string, anonKey: string, timeoutMs = 15_000): OrderApi {
  const base = `${url.replace(/\/+$/, '')}/rest/v1/rpc/`;
  async function call<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await fetch(base + fn, {
        method: 'POST',
        headers: { apikey: anonKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(args),
        signal: abort.signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      });
      if (!res.ok) throw new Unreachable(`HTTP ${res.status}`);
      return (await res.json()) as T;
    } catch (e) {
      throw e instanceof Unreachable ? e : new Unreachable(String(e));
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    menu: (token) => call('qr_menu', { p_token: token }),
    place: (body) => call('qr_place_order', { p: body }),
    status: (token, requestId) => call('qr_order_status', { p_token: token, p_request_id: requestId }),
  };
}
