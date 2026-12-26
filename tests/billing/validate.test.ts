import { describe, expect, it } from 'vitest';
import { createStripeClient, encodeForm } from '../../supabase/functions/_shared/billing/stripe.ts';
import { isSelfhost, normalizeAppUrl, parseCheckoutRequest, parsePortalRequest, pricesOf, readBearer } from '../../supabase/functions/_shared/billing/validate.ts';

const SHOP = '11111111-1111-4111-8111-111111111111';

describe('validate', () => {
  it('parses checkout requests', () => {
    expect(parseCheckoutRequest({ shop_id: SHOP, product: 'pro', method: 'bank' })).toEqual({ ok: true, shopId: SHOP, product: 'pro', method: 'bank' });
    expect(parseCheckoutRequest({ shop_id: 'nope', product: 'pro', method: 'card' }).ok).toBe(false);
    expect(parseCheckoutRequest({ shop_id: SHOP, product: 'monthly', method: 'card' }).ok).toBe(false);
    expect(parseCheckoutRequest({ shop_id: SHOP, product: 'pro', method: 'cash' }).ok).toBe(false);
    expect(parseCheckoutRequest(null).ok).toBe(false);
    expect(parsePortalRequest({ shop_id: SHOP })).toEqual({ ok: true, shopId: SHOP });
    expect(parsePortalRequest({}).ok).toBe(false);
  });
  it('helpers', () => {
    expect(isSelfhost({ billingMode: ' SelfHost ' })).toBe(true);
    expect(isSelfhost({ billingMode: 'hosted' })).toBe(false);
    const none = { starter: '', pro: '', books: '', books_plus: '' };
    expect(pricesOf({ price: { ...none, starter: 'p1' }, foundingPrice: { ...none, starter: 'f1' }, oldPrices: 'old:pro, bad:gold,' })).toEqual({ p1: 'starter', f1: 'starter', old: 'pro' });
    expect(normalizeAppUrl('https://app.example.com//')).toBe('https://app.example.com');
    expect(normalizeAppUrl('javascript:alert(1)')).toBe('');
    expect(readBearer('Bearer abc')).toBe('abc');
    expect(readBearer(null)).toBeNull();
  });
  it('encodes Stripe bracket form bodies', () => {
    expect(encodeForm({ mode: 'subscription', line_items: [{ price: 'p 1', quantity: 1 }], metadata: { shop_id: 'a' }, skip: undefined })).toBe(
      'mode=subscription&line_items%5B0%5D%5Bprice%5D=p%201&line_items%5B0%5D%5Bquantity%5D=1&metadata%5Bshop_id%5D=a',
    );
  });
});

describe('stripe client errors (finding 7)', () => {
  it('throws a stable code only, never Stripe message text', async () => {
    const f = (async () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', code: 'resource_missing', message: 'No such customer: cus_secret123' } }), { status: 400 })) as typeof fetch;
    const c = createStripeClient({ secretKey: 'sk_test_x', fetch: f });
    const err = await c.createPortalSession({ customerId: 'cus', returnUrl: 'https://a' }).catch((e: Error) => e);
    expect((err as Error).message).toBe('stripe_billing_portal_failed:400:resource_missing');
  });
  it('sends op_id as the idempotency key and in session and subscription metadata', async () => {
    let seen: { headers: Record<string, string>; body: string } | null = null;
    const f = (async (_u: string, init: RequestInit) => {
      seen = { headers: init.headers as Record<string, string>, body: String(init.body) };
      return new Response(JSON.stringify({ id: 'cs_1', url: 'https://c' }), { status: 200 });
    }) as unknown as typeof fetch;
    const c = createStripeClient({ secretKey: 'sk_test_x', fetch: f });
    await c.createCheckoutSession({ customerId: 'cus', priceId: 'price_m', shopId: SHOP, opId: 'op-1', successUrl: 'https://s', cancelUrl: 'https://c' });
    expect(seen!.headers['idempotency-key']).toBe('tenzpos-checkout-op-1');
    const body = decodeURIComponent(seen!.body);
    expect(body).toContain('metadata[op_id]=op-1');
    expect(body).toContain('subscription_data[metadata][op_id]=op-1');
  });
});
