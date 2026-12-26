// Pure request validation and env helpers for the billing functions.

import { isProduct, type PayMethod, type Product } from './catalog.ts';
import type { Plan, Prices } from './events.ts';

export interface BillingEnv {
  billingMode: string;
  /** The yearly recurring price ids for new card subscriptions. */
  price: Record<Plan, string>;
  /** What founding shops are subscribed at. Empty: the same as price. */
  foundingPrice: Record<Plan, string>;
  /** Older price ids still being charged, as "price_x:starter,price_y:pro". */
  oldPrices: string;
  /** Stripe payment_method_types that cannot renew by themselves. Comma separated; "fpx" when empty. */
  bankMethods: string;
  appUrl: string;
}

const PLANS: Plan[] = ['starter', 'pro', 'books', 'books_plus'];

export function pricesOf(env: Pick<BillingEnv, 'price' | 'foundingPrice' | 'oldPrices'>): Prices {
  const out: Prices = {};
  for (const entry of env.oldPrices.split(',')) {
    const [id = '', plan = ''] = entry.split(':').map((x) => x.trim());
    if (id && (PLANS as string[]).includes(plan)) out[id] = plan as Plan;
  }
  for (const p of PLANS) for (const id of [env.foundingPrice[p], env.price[p]]) if (id) out[id] = p;
  return out;
}

export function bankMethodsOf(env: Pick<BillingEnv, 'bankMethods'>): string[] {
  const list = env.bankMethods.split(',').map((x) => x.trim()).filter((x) => /^[a-z_]{2,30}$/.test(x));
  return list.length ? list : ['fpx'];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

export function isSelfhost(env: Pick<BillingEnv, 'billingMode'>): boolean {
  return env.billingMode.trim().toLowerCase() === 'selfhost';
}

export function parseCheckoutRequest(
  body: unknown,
): { ok: true; shopId: string; product: Product; method: PayMethod } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'body must be a JSON object' };
  const { shop_id, product, method } = body as Record<string, unknown>;
  if (!isUuid(shop_id)) return { ok: false, error: 'shop_id must be a uuid' };
  if (!isProduct(product)) return { ok: false, error: 'unknown product' };
  if (method !== 'card' && method !== 'bank') return { ok: false, error: "method must be 'card' or 'bank'" };
  return { ok: true, shopId: shop_id, product, method };
}

export function parsePortalRequest(body: unknown): { ok: true; shopId: string } | { ok: false; error: string } {
  if (typeof body !== 'object' || body === null) return { ok: false, error: 'body must be a JSON object' };
  const { shop_id } = body as Record<string, unknown>;
  if (!isUuid(shop_id)) return { ok: false, error: 'shop_id must be a uuid' };
  return { ok: true, shopId: shop_id };
}

/** App URL without trailing slashes; '' when unset or not http(s). */
export function normalizeAppUrl(raw: string): string {
  const t = raw.trim().replace(/\/+$/, '');
  return /^https?:\/\//i.test(t) ? t : '';
}

export function readBearer(header: string | null): string | null {
  return /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1] ?? null;
}
