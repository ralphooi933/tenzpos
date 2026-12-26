import { describe, expect, it } from 'vitest';
import { createCheckoutHandler, createPortalHandler, createWebhookHandler, type ApplyResult, type ClaimResult, type OwnerDeps, type WebhookDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { CATALOG } from '../../supabase/functions/_shared/billing/catalog.ts';
import { hmacSha256 } from '../../supabase/functions/_shared/billing/signature.ts';

const SHOP = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const OP = '44444444-4444-4444-8444-444444444444';
const CHK = '33333333-3333-4333-8333-333333333333';
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

type Begin = Awaited<ReturnType<OwnerDeps['begin']>>;

function owner(over: { billingMode?: string; customer?: string | null; role?: string | null; begin?: Begin; begins?: Begin[]; noConfig?: boolean; subscription?: string } = {}) {
  const calls: string[] = [];
  const state = { customer: over.customer === undefined ? null : over.customer };
  const deps: OwnerDeps = {
    env: { billingMode: over.billingMode ?? 'hosted', price: { starter: 'price_m', pro: 'price_y', books: 'price_b', books_plus: 'price_bp' }, foundingPrice: { starter: '', pro: '', books: '', books_plus: '' }, oldPrices: '', bankMethods: '', appUrl: 'https://app.test/' },
    stripe: {
      async createCustomer(p) { calls.push(`customer:${p.shopId}:${p.email}`); return { id: 'cus_new' }; },
      async createCheckoutSession(p) { calls.push(`checkout:${p.customerId}:${p.priceId}:${p.shopId}:${p.opId}:${p.successUrl}:${p.cancelUrl}`); return { id: 'cs_1', url: 'https://checkout.test/s' }; },
      async expireCheckoutSession(id) { calls.push(`expire:${id}`); },
      async cancelAtPeriodEnd(id) { calls.push(`cancel:${id}`); },
      async deleteCustomer(id) { calls.push(`delete:${id}`); },
      async liveSubscriptions() { return []; },
      async expireOpenCheckouts() {},
      async chargeInvoice() { return { customerId: null, invoice: null }; },
      async periodEndPortalConfiguration() { if (over.noConfig) throw new Error('stripe_billing_portal_failed:400:x'); return 'bpc_1'; },
      async createPaymentCheckout(p) { calls.push(`pay:${p.customerId}:${p.orderId}:${p.amountSen}:${p.methods.join('+')}`); return { id: 'cs_2', url: 'https://checkout.test/p' }; },
      async changeSubscriptionPrice(id, price, when) { calls.push(`change:${id}:${price}:${when}`); return null; },
      async createRenewalInvoice() { return { id: 'in_r', url: 'https://invoice.test/r' }; },
      async voidInvoice(id) { calls.push(`void:${id}`); },
      async cancelNow(id) { calls.push(`cancelNow:${id}`); return true; },
      async setTrialEnd(id) { calls.push(`trial:${id}`); },
      async voidOpenInvoices() {},
      async createPortalSession(p) { calls.push(`portal:${p.customerId}:${p.returnUrl}:${p.configuration ?? 'default'}`); return { url: 'https://portal.test/s' }; },
    },
    authenticate: async (t) => (t === 'good' ? { id: 'u1', email: 'o@x.test' } : null),
    getRole: async (shop, user) => (over.role === undefined ? (shop === SHOP && user === 'u1' ? 'owner' : null) : over.role),
    getShop: async (id) => (id === SHOP ? { id, name: 'Shop', stripe_customer_id: state.customer, stripe_subscription_id: over.subscription ?? null } : null),
    begin: async (id, product, method, price) => {
      calls.push(`begin:${id}:${price}`);
      const next = over.begins?.shift() ?? over.begin;
      return next ?? { status: 'ok', op_id: CHK, customer_id: state.customer, mode: 'subscription', order_id: null, amount_sen: CATALOG[product].amountSen, price, trial_end: null };
    },
    setNext: async (id, family, product) => { calls.push(`next:${id}:${family}:${product}`); },
    closeCheckoutOp: async (id, op) => { calls.push(`close:${id}:${op}`); },
    dropCheckouts: async (id) => { calls.push(`drop:${id}`); },
    bindCustomer: async (id, c) => { calls.push(`bind:${id}:${c}`); state.customer = c; return c; },
    saveCheckoutSession: async (id, op, sid, url) => { calls.push(`save:${id}:${op}:${sid}:${url}`); },
  };
  const post = (h: (r: Request) => Promise<Response>, body: unknown, token: string | null = 'good') =>
    h(new Request('https://x.test/f', { method: 'POST', body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} }));
  return { deps, calls, post };
}

describe('billing-checkout', () => {
  it('creates a customer, saves it, and returns the session url', async () => {
    const { deps, calls, post } = owner();
    const res = await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'starter', method: 'card' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: 'https://checkout.test/s' });
    expect(calls).toEqual([
      `begin:${SHOP}:price_m`,
      `customer:${SHOP}:o@x.test`,
      `bind:${SHOP}:cus_new`,
      `checkout:cus_new:price_m:${SHOP}:${CHK}:https://app.test/backoffice.html?billing=success#/billing:https://app.test/backoffice.html?billing=cancel#/billing`,
      `save:${SHOP}:${CHK}:cs_1:https://checkout.test/s`,
    ]);
  });
  it('reuses an existing customer and uses the yearly price', async () => {
    const { deps, calls, post } = owner({ customer: 'cus_old' });
    await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'pro', method: 'card' });
    expect(calls.filter((c) => c.startsWith('customer:') || c.startsWith('bind:'))).toEqual([]);
    expect(calls.find((c) => c.startsWith('checkout:'))).toContain('checkout:cus_old:price_y:');
  });
  it('refuses in selfhost mode with 400', async () => {
    const { deps, calls, post } = owner({ billingMode: 'selfhost' });
    expect((await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'starter', method: 'card' })).status).toBe(400);
    expect(calls).toEqual([]);
  });
  it('401 without a valid JWT, 403 for non-owners and other shops, 400 for bad input', async () => {
    const { deps, calls, post } = owner();
    const h = createCheckoutHandler(deps);
    expect((await post(h, { shop_id: SHOP, product: 'starter', method: 'card' }, null)).status).toBe(401);
    expect((await post(h, { shop_id: SHOP, product: 'starter', method: 'card' }, 'bad')).status).toBe(401);
    expect((await post(h, { shop_id: OTHER, product: 'starter', method: 'card' })).status).toBe(403);
    expect((await post(h, { shop_id: SHOP, product: 'weekly', method: 'card' })).status).toBe(400);
    const staff = owner({ role: 'manager' });
    expect((await staff.post(createCheckoutHandler(staff.deps), { shop_id: SHOP, product: 'starter', method: 'card' })).status).toBe(403);
    expect(calls).toEqual([]);
    expect(staff.calls).toEqual([]);
  });
  it('503 when prices or APP_URL are not configured; 500 hides Stripe errors', async () => {
    const a = owner();
    a.deps.env.price.starter = '';
    expect((await a.post(createCheckoutHandler(a.deps), { shop_id: SHOP, product: 'starter', method: 'card' })).status).toBe(503);
    const b = owner();
    b.deps.stripe.createCheckoutSession = async () => { throw new Error('sk_live_secret exploded'); };
    const res = await b.post(createCheckoutHandler(b.deps), { shop_id: SHOP, product: 'starter', method: 'card' });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('sk_live');
  });
  it('409 when the shop already has a subscription, creating nothing (finding 3)', async () => {
    const { deps, calls, post } = owner({ begin: { status: 'already_subscribed' } });
    expect((await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'starter', method: 'card' })).status).toBe(409);
    expect(calls).toEqual([`begin:${SHOP}:price_m`]);
  });
  it('a repeat click reuses the persisted operation id, so Stripe gets the same idempotency source (finding 1)', async () => {
    const { deps, calls, post } = owner({ customer: 'cus_1' });
    const h = createCheckoutHandler(deps);
    await post(h, { shop_id: SHOP, product: 'starter', method: 'card' });
    await post(h, { shop_id: SHOP, product: 'starter', method: 'card' });
    const sessions = calls.filter((c) => c.startsWith('checkout:'));
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toBe(sessions[1]);
    expect(sessions[0]).toContain(CHK);
  });
  it('same plan with an open session returns that session url and creates nothing', async () => {
    const { deps, calls, post } = owner({ begin: { status: 'open', session_url: 'https://checkout.test/open' } });
    const res = await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'starter', method: 'card' });
    expect(await res.json()).toEqual({ url: 'https://checkout.test/open' });
    expect(calls).toEqual([`begin:${SHOP}:price_m`]);
  });
  it('a different plan while one is in flight is refused with 409 and creates nothing', async () => {
    const { deps, calls, post } = owner({ begin: { status: 'busy' } });
    expect((await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'pro', method: 'card' })).status).toBe(409);
    expect(calls).toEqual([`begin:${SHOP}:price_y`]);
  });
  it('a different plan while one is open expires the open session first, closes the op, only then begins a new one', async () => {
    const { deps, calls, post } = owner({
      customer: 'cus_1',
      begins: [{ status: 'switch', op_id: 'op_old', session_id: 'cs_old' }, { status: 'ok', op_id: CHK, customer_id: 'cus_1', mode: 'subscription', order_id: null, amount_sen: 70800, price: 'price_y', trial_end: null }],
    });
    const res = await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'pro', method: 'card' });
    expect(res.status).toBe(200);
    expect(calls.slice(0, 4)).toEqual([`begin:${SHOP}:price_y`, 'expire:cs_old', `close:${SHOP}:op_old`, `begin:${SHOP}:price_y`]);
    expect(calls.find((c) => c.startsWith('checkout:'))).toContain(CHK);
  });
  it('if the old session cannot be expired, nothing new is created', async () => {
    const { deps, calls, post } = owner({ begins: [{ status: 'switch', op_id: 'op_old', session_id: 'cs_old' }] });
    deps.stripe.expireCheckoutSession = async () => { throw new Error('stripe_checkout_failed:400:x'); };
    expect((await post(createCheckoutHandler(deps), { shop_id: SHOP, product: 'pro', method: 'card' })).status).toBe(409);
    expect(calls.some((c) => c.startsWith('checkout:') || c.startsWith('close:'))).toBe(false);
  });
  it('answers OPTIONS and rejects GET', async () => {
    const { deps } = owner();
    const h = createCheckoutHandler(deps);
    expect((await h(new Request('https://x.test/f', { method: 'OPTIONS' }))).status).toBe(204);
    expect((await h(new Request('https://x.test/f', { method: 'GET' }))).status).toBe(405);
  });
});

describe('billing-portal', () => {
  it('returns a portal url for the owner of a shop with a customer', async () => {
    const { deps, calls, post } = owner({ customer: 'cus_1' });
    const res = await post(createPortalHandler(deps), { shop_id: SHOP });
    expect(await res.json()).toEqual({ url: 'https://portal.test/s' });
    expect(calls).toEqual(['portal:cus_1:https://app.test/backoffice.html#/billing:bpc_1']);
  });
  it('still opens the portal when the configuration cannot be made (the Dashboard setting then applies)', async () => {
    const { deps, calls, post } = owner({ customer: 'cus_1', noConfig: true });
    expect((await post(createPortalHandler(deps), { shop_id: SHOP })).status).toBe(200);
    expect(calls).toEqual(['portal:cus_1:https://app.test/backoffice.html#/billing:default']);
  });
  it('409 without a customer, 403 for non-owner, 400 selfhost', async () => {
    const a = owner();
    expect((await a.post(createPortalHandler(a.deps), { shop_id: SHOP })).status).toBe(409);
    const b = owner({ customer: 'c', role: 'staff' });
    expect((await b.post(createPortalHandler(b.deps), { shop_id: SHOP })).status).toBe(403);
    const c = owner({ billingMode: 'selfhost', customer: 'c' });
    expect((await c.post(createPortalHandler(c.deps), { shop_id: SHOP })).status).toBe(400);
  });
});

describe('billing-webhook', () => {
  const SECRET = 'whsec_x';
  const NOW = 1_800_000_000;
  function hook(over: { claim?: ClaimResult['status']; apply?: ApplyResult; failApply?: boolean } = {}) {
    const applied: Array<Parameters<WebhookDeps['applyEvent']>[0]> = [];
    const log: string[] = [];
    const deps: WebhookDeps = {
      secret: SECRET,
      prices: { price_m: 'starter', price_y: 'pro' } as const,
      now: () => NOW,
      claimEvent: async (id) => { log.push(`claim:${id}`); const st = over.claim ?? 'claimed'; return st === 'claimed' ? { status: 'claimed', token: 'tok_1' } : { status: st }; },
      finishEvent: async (id, tok) => { log.push(`finish:${id}:${tok}`); },
      releaseEvent: async (id, tok) => { log.push(`release:${id}:${tok}`); },
      applyEvent: async (a) => { if (over.failApply) throw new Error('db down'); applied.push(a); return over.apply ?? 'applied'; },
    };
    const send = async (event: unknown, opts: { secret?: string; t?: number } = {}) => {
      const payload = JSON.stringify(event);
      const t = opts.t ?? NOW;
      const sig = hex(await hmacSha256(opts.secret ?? SECRET, `${t}.${payload}`));
      return createWebhookHandler(deps)(new Request('https://x.test/f', { method: 'POST', body: payload, headers: { 'stripe-signature': `t=${t},v1=${sig}` } }));
    };
    return { applied, log, send, deps };
  }
  const checkoutDone = (shop: string, customer = 'cus_1') => ({
    id: 'evt_a', type: 'checkout.session.completed', created: NOW - 5,
    data: { object: { mode: 'subscription', client_reference_id: shop, customer, subscription: 'sub_1', payment_status: 'paid', metadata: { shop_id: shop, price_id: 'price_m', op_id: OP } } },
  });

  it('rejects bad signatures and stale timestamps without touching anything', async () => {
    const h = hook();
    expect((await h.send(checkoutDone(SHOP), { secret: 'wrong' })).status).toBe(400);
    expect((await h.send(checkoutDone(SHOP), { t: NOW - 1000 })).status).toBe(400);
    const unsigned = await createWebhookHandler(h.deps)(new Request('https://x.test/f', { method: 'POST', body: '{}' }));
    expect(unsigned.status).toBe(400);
    expect(h.applied).toEqual([]);
    expect(h.log).toEqual([]);
  });
  it('hands the verified event to the atomic apply with ids, created and the plan patch, then marks processed', async () => {
    const h = hook();
    expect((await h.send(checkoutDone(SHOP))).status).toBe(200);
    expect(h.applied).toEqual([{ kind: 'checkout', eventId: 'evt_a', opId: OP, priceId: 'price_m', shopId: SHOP, customerId: 'cus_1', subscriptionId: 'sub_1', created: NOW - 5, patch: { family: 'hosting', plan_status: 'active' } }]);
    expect(h.log).toEqual(['claim:evt_a', 'finish:evt_a:tok_1']);
  });
  it('a processed duplicate is acknowledged and applies nothing', async () => {
    const h = hook({ claim: 'processed' });
    const res = await h.send(checkoutDone(SHOP));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ duplicate: true });
    expect(h.applied).toEqual([]);
  });
  it('an event another delivery is still processing gets 500 so Stripe retries (finding 2)', async () => {
    const h = hook({ claim: 'processing' });
    expect((await h.send(checkoutDone(SHOP))).status).toBe(500);
    expect(h.applied).toEqual([]);
    expect(h.log).toEqual(['claim:evt_a']); // no finish, no release of someone else's claim
  });
  it('on failure the claim is released and not marked processed', async () => {
    const h = hook({ failApply: true });
    expect((await h.send(checkoutDone(SHOP))).status).toBe(500);
    expect(h.log).toEqual(['claim:evt_a', 'release:evt_a:tok_1']);
  });
  it('database refusals (stale, ignored, unknown shop) are acknowledged, finished, and reported', async () => {
    for (const r of ['stale', 'ignored', 'unknown_shop'] as const) {
      const h = hook({ apply: r });
      const res = await h.send(checkoutDone(SHOP));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ignored: true, reason: r });
      expect(h.log).toContain('finish:evt_a:tok_1');
    }
  });
  it('invoice events reach the database with no shop id, only customer and subscription', async () => {
    const h = hook();
    await h.send({ id: 'evt_i', type: 'invoice.payment_failed', created: NOW, data: { object: { customer: 'cus_1', subscription: 'sub_1', metadata: { shop_id: OTHER }, lines: { data: [{ price: { id: 'price_m', recurring: { product: 'starter', method: 'card' } } }] } } } });
    expect(h.applied[0]).toMatchObject({ kind: 'invoice', shopId: null, customerId: 'cus_1', subscriptionId: 'sub_1', patch: { plan_status: 'past_due' } });
  });
  it('rejects an event with a missing or invalid created timestamp (finding 5)', async () => {
    const h = hook();
    for (const created of [undefined, 0, -5, 'x']) {
      const ev = { ...checkoutDone(SHOP), created };
      if (created === undefined) delete (ev as { created?: number }).created;
      expect((await h.send(ev)).status).toBe(400);
    }
    expect(h.log).toEqual([]);
  });
  it('an invoice without a recognised recurring line is acknowledged and applies nothing (finding 4)', async () => {
    const h = hook();
    const res = await h.send({ id: 'evt_n', type: 'invoice.paid', created: NOW, data: { object: { customer: 'c', subscription: 's', lines: { data: [{ price: { id: 'price_other', recurring: {} } }] } } } });
    expect(await res.json()).toMatchObject({ ignored: true });
    expect(h.applied).toEqual([]);
    expect(h.log).toEqual([]);
  });
  it('acknowledges unhandled event types without claiming, and 503s without a secret', async () => {
    const h = hook();
    expect(await (await h.send({ id: 'evt_x', type: 'charge.succeeded', data: { object: {} } })).json()).toMatchObject({ ignored: true });
    expect(h.log).toEqual([]);
    h.deps.secret = '';
    expect((await createWebhookHandler(h.deps)(new Request('https://x.test/f', { method: 'POST', body: '{}' }))).status).toBe(503);
  });
});

describe('ending the subscription of a shop that is being deleted', () => {
  it('sets cancel at period end for the owner; nothing else is opened', async () => {
    const { deps, calls, post } = owner({ customer: 'cus_1', subscription: 'sub_1' });
    const res = await post(createPortalHandler(deps), { shop_id: SHOP, cancel_at_period_end: true });
    expect(res.status).toBe(200);
    expect(calls).toEqual(['cancel:sub_1']);
  });

  it('is fine for a shop that never subscribed, and never restarts billing', async () => {
    const none = owner({ customer: null });
    expect((await none.post(createPortalHandler(none.deps), { shop_id: SHOP, cancel_at_period_end: true })).status).toBe(200);
    expect(none.calls).toEqual([]);
    const off = owner({ customer: 'cus_1', subscription: 'sub_1' });
    await off.post(createPortalHandler(off.deps), { shop_id: SHOP, cancel_at_period_end: false });
    expect(off.calls.filter((c) => c.startsWith('cancel'))).toEqual([]);
  });
});
