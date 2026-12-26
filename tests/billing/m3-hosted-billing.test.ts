// Attack round 3, hosted service: billing, webhook and purge handlers, with fakes.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mapEvent } from '../../supabase/functions/_shared/billing/events.ts';
import { createPortalHandler, type OwnerDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { createStripeClient } from '../../supabase/functions/_shared/billing/stripe.ts';
import { createPurgeHandler } from '../../supabase/functions/_shared/purge/handler.ts';

const SHOP = '11111111-1111-4111-8111-111111111111';
const prices = { price_m: 'starter', price_y: 'pro' } as const;

function stopRenewal(subscription: string | null, stripeStatus = 200, stripeBody: unknown = { id: 'sub_1' }) {
  const asked: string[] = [];
  const stripe = createStripeClient({
    secretKey: 'sk_test_x',
    fetch: (async (url: string) => {
      asked.push(String(url));
      return new Response(JSON.stringify(stripeBody), { status: stripeStatus });
    }) as typeof fetch,
  });
  const deps = {
    env: { billingMode: 'hosted', price: { starter: 'price_m', pro: 'price_y', books: 'price_b', books_plus: 'price_bp' }, foundingPrice: { starter: '', pro: '', books: '', books_plus: '' }, oldPrices: '', bankMethods: '', appUrl: 'https://app.test' },
    stripe,
    authenticate: async () => ({ id: 'u1' }),
    getRole: async () => 'owner',
    getShop: async () => ({ id: SHOP, name: 'Shop', stripe_customer_id: 'cus_1', stripe_subscription_id: subscription }),
  } as unknown as OwnerDeps;
  const run = () =>
    createPortalHandler(deps)(
      new Request('https://x.test/f', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ shop_id: SHOP, cancel_at_period_end: true }) }),
    );
  return { run, asked };
}

describe('m3: stopping the renewal of a shop that is leaving', () => {
  it('H3b: does not say "done" for a Stripe customer whose subscription the server has not learned about yet', async () => {
    const { run, asked } = stopRenewal(null);
    const res = await run();
    // Paid, webhook late or failing: the subscription exists at Stripe, nothing was asked of Stripe, and the answer is ok.
    expect({ ok: res.status === 200, askedStripe: asked.length > 0 }).not.toEqual({ ok: true, askedStripe: false });
  });

  it('H11: a subscription that is already over counts as stopped', async () => {
    const { run } = stopRenewal('sub_dead', 404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
    expect((await run()).status).toBe(200);
  });
});

describe('m3: money taken back', () => {
  it('H6: a refund or a lost dispute is not ignored', () => {
    const ev = (type: string) => mapEvent({ id: 'evt_1', type, created: 1_800_000_000, data: { object: { id: 'x', customer: 'cus_1', charge: 'ch_1', amount_refunded: 20900 } } }, prices);
    expect([ev('charge.refunded'), ev('charge.dispute.created')]).not.toContain(null);
  });
});

describe('m3: deploy settings', () => {
  it('H12: config.toml keeps the JWT gate off for billing-webhook, like the other self-authorizing functions', () => {
    const toml = readFileSync(new URL('../../supabase/config.toml', import.meta.url), 'utf8');
    expect(toml).toMatch(/\[functions\.billing-webhook\]\s*\r?\nverify_jwt = false/);
  });
});

describe('m3: purge', () => {
  it('H10: a shop its owner kept while the run was busy loses nothing', async () => {
    const touched: string[] = [];
    const h = createPurgeHandler({
      cronSecret: 's',
      closeDue: async () => [], claimClose: async () => true, close: async () => undefined, due: async () => [{ shopId: SHOP, stripeCustomerId: 'cus_1' }], // read before the owner pressed "Keep my shop"
      removePhotos: async () => void touched.push('photos'),
      deleteCustomer: async () => void touched.push('stripe customer'),
      purge: async () => {
        throw new Error('purge_shop failed: rejected: no deletion is due'); // what the database answers now
      },
    });
    await h(new Request('https://x.test', { method: 'POST', headers: { 'x-cron-secret': 's' } }));
    expect(touched).toEqual([]);
  });
});
