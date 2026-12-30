// Request handlers for billing-checkout, billing-portal and billing-webhook. Every dependency is injected
// so vitest drives them with fakes; the Deno entry files only wire supabase-js and fetch in.
import { mapEvent, orderIdOf, paidInvoice, type Kind, type Mapped, type Prices, type ShopPatch, type StripeEvent } from './events.ts';
import { CATALOG, type Family, type PayMethod, type Product } from './catalog.ts';
import type { StripeClient } from './stripe.ts';
import { verifyStripeSignature } from './signature.ts';
import {
  isSelfhost,
  bankMethodsOf,
  normalizeAppUrl,
  parseCheckoutRequest,
  parsePortalRequest,
  readBearer,
  type BillingEnv,
} from './validate.ts';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, apikey, x-client-info, x-shop-id',
  'access-control-allow-methods': 'POST, OPTIONS',
};

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });

/** APP_URL is the site's address; Stripe must send people to the back office, not to the counter page at its root. */
const BACK_OFFICE = '/backoffice.html';

export interface ShopRow { id: string; name: string; stripe_customer_id: string | null; stripe_subscription_id?: string | null }

interface Choice {
  subscription_id: string | null;
  founding: boolean;
  /** Invoices for another choice, no longer to be paid. */
  void_invoices?: string[];
}
/** A card subscription this payment replaces, stopped first when `now` (one set to end already has nothing to charge). */
export interface Cancel { subscription_id: string; now: boolean; known?: string[] }
export type BeginCheckout =
  | { status: 'no_shop' | 'already_subscribed' | 'selfhost' | 'busy' | 'deleting' | 'closed_shop' | 'already_paid' | 'need_hosting' | 'need_event_shop' | 'too_far_ahead' }
  | {
      status: 'ok';
      op_id: string;
      customer_id: string | null;
      mode: 'subscription' | 'payment';
      order_id: string | null;
      amount_sen: number;
      price: string;
      trial_end: string | null;
      void_invoices?: string[];
      cancel?: Cancel | null;
    }
  | { status: 'open'; session_url: string; cancel?: Cancel | null }
  | { status: 'switch'; op_id: string; session_id: string }
  | ({ status: 'upgrade_card' | 'downgrade' | 'keep' } & Choice);

export interface OwnerDeps {
  env: BillingEnv;
  stripe: StripeClient;
  /** Verifies the Supabase JWT; null when invalid. */
  authenticate(token: string): Promise<{ id: string; email?: string } | null>;
  /** Role of that user in that shop (service role query on shop_members), null when not a member. */
  getRole(shopId: string, userId: string): Promise<string | null>;
  getShop(shopId: string): Promise<ShopRow | null>;
  /** billing_begin: serialized per shop in the database. A refusal in plain words is thrown as "rejected: ...". */
  begin(shopId: string, product: Product, method: PayMethod, price: string, foundingPrice: string): Promise<BeginCheckout>;
  /** billing_set_next: a downgrade from the renewal, or none. */
  setNext(shopId: string, family: Family, product: Product | null): Promise<void>;
  /** billing_drop_checkouts */
  dropCheckouts(shopId: string): Promise<void>;
  /** billing_bind_customer: links the customer once and returns the one the shop ends up with. */
  bindCustomer(shopId: string, customerId: string): Promise<string>;
  saveCheckoutSession(shopId: string, opId: string, sessionId: string, url: string): Promise<void>;
  /** Marks the shop's live checkout operation expired (after its Stripe session was expired). */
  closeCheckoutOp(shopId: string, opId: string): Promise<void>;
  /** shop_renewal_stopped: Stripe has confirmed that this shop will not be charged again. */
  renewalStopped?(shopId: string): Promise<void>;
  /** billing_subscription_stopped: Stripe has ended it at once. */
  subscriptionStopped?(subscriptionId: string): Promise<void>;
  log?: (line: string) => void;
}

type Gate = { ok: true; shopId: string; user: { id: string; email?: string }; body: Record<string, unknown>; shop: ShopRow } | { ok: false; res: Response };

async function gate(req: Request, deps: OwnerDeps, parse: (b: unknown) => { ok: true; shopId: string } | { ok: false; error: string }): Promise<Gate> {
  if (req.method !== 'POST') return { ok: false, res: json(405, { error: 'method not allowed' }) };
  if (isSelfhost(deps.env)) return { ok: false, res: json(400, { error: 'billing is disabled (BILLING_MODE=selfhost)' }) };
  const token = readBearer(req.headers.get('authorization'));
  if (!token) return { ok: false, res: json(401, { error: 'sign in required' }) };
  const user = await deps.authenticate(token);
  if (!user) return { ok: false, res: json(401, { error: 'sign in required' }) };
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return { ok: false, res: json(400, { error: 'body must be JSON' }) };
  }
  const parsed = parse(body);
  if (!parsed.ok) return { ok: false, res: json(400, { error: parsed.error }) };
  // Owner only. Same answer for "no such shop" and "not yours" so shop ids cannot be probed.
  const role = await deps.getRole(parsed.shopId, user.id);
  if (role !== 'owner') return { ok: false, res: json(403, { error: 'only the shop owner can manage billing' }) };
  const shop = await deps.getShop(parsed.shopId);
  if (!shop) return { ok: false, res: json(403, { error: 'only the shop owner can manage billing' }) };
  return { ok: true, shopId: parsed.shopId, user, body: body as Record<string, unknown>, shop };
}

/**
 * Nothing more is charged to this customer. The server may not have heard of a subscription yet (the webhook is late),
 * so Stripe is asked what the customer has. Throws unless Stripe confirmed every step.
 */
export async function stopRenewing(stripe: StripeClient, customerId: string | null, subscriptionId: string | null | undefined): Promise<void> {
  if (customerId) await stripe.expireOpenCheckouts(customerId);
  if (customerId) await stripe.voidOpenInvoices(customerId);
  if (subscriptionId) await stripe.cancelAtPeriodEnd(subscriptionId);
  if (!customerId) return;
  for (const id of await stripe.liveSubscriptions(customerId)) {
    if (id !== subscriptionId) await stripe.cancelAtPeriodEnd(id);
  }
}

const REFUSALS: Record<string, [number, string]> = {
  deleting: [409, 'this shop is waiting to be deleted; choose "Keep my shop" first'],
  closed_shop: [409, 'this shop is closed; its records can only be read'],
  already_subscribed: [409, 'this shop already pays for this by card; use Manage billing'],
  already_paid: [409, 'this is already paid for; you can pay the next year in the last 60 days'],
  need_hosting: [409, 'bookkeeping is added to a Starter or Pro plan; subscribe to one first'],
  need_event_shop: [409, 'the Event pass is for a shop set to the Event version'],
  too_far_ahead: [409, 'at most 90 days of Event passes can be bought ahead; buy the next one later'],
  busy: [409, 'another checkout is in progress for this shop'],
  switch: [409, 'another checkout is in progress for this shop'],
  selfhost: [400, 'billing is disabled for this shop'],
};

async function voidAll(stripe: StripeClient, ids: string[] | undefined): Promise<void> {
  for (const id of ids ?? []) await stripe.voidInvoice(id);
}

/** Upgrades, downgrades or keeps the running subscription; `price` is what the shop now subscribes at. */
async function changePlan(
  deps: OwnerDeps,
  begun: Extract<BeginCheckout, { status: 'upgrade_card' | 'downgrade' | 'keep' }>,
  o: { shopId: string; family: Family; product: Product; price: string },
): Promise<Response> {
  let url: string | null = null;
  if (begun.subscription_id) {
    url = await deps.stripe.changeSubscriptionPrice(begun.subscription_id, o.price, begun.status === 'upgrade_card' ? 'charge_now' : 'at_renewal');
  }
  await deps.setNext(o.shopId, o.family, begun.status === 'downgrade' ? o.product : null);
  await voidAll(deps.stripe, begun.void_invoices);
  // The card did not go through: Stripe's invoice page finishes it, and the plan changes when it is paid.
  if (url) return json(200, { url });
  return json(200, { done: begun.status === 'upgrade_card' ? 'upgraded' : begun.status === 'downgrade' ? 'downgrade' : 'kept' });
}

export function createCheckoutHandler(deps: OwnerDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      // {drop: true}: give up the unfinished payment pages, so that they hold nothing any more.
      let drop = false;
      const g = await gate(req, deps, (b) => {
        drop = (b as { drop?: unknown } | null)?.drop === true;
        return drop ? parsePortalRequest(b) : parseCheckoutRequest(b);
      });
      if (!g.ok) return g.res;
      if (drop) {
        if (g.shop.stripe_customer_id) await deps.stripe.expireOpenCheckouts(g.shop.stripe_customer_id);
        await deps.dropCheckouts(g.shopId);
        return json(200, { done: 'dropped' });
      }
      const parsed = parseCheckoutRequest(g.body);
      if (!parsed.ok) return json(400, { error: parsed.error });
      const { product, method } = parsed;
      const family = CATALOG[product].family;
      const appUrl = normalizeAppUrl(deps.env.appUrl);
      const price = product === 'event' ? '' : deps.env.price[product];
      const founding = product === 'event' ? '' : deps.env.foundingPrice[product] || price;
      if (appUrl === '' || (product !== 'event' && price === '')) return json(503, { error: 'billing is not configured' });
      // One live operation per shop and family, kept in the database across the Stripe calls. Another choice while one is
      // open means: expire that Stripe session first, close the operation, only then begin a new one.
      let begun = await deps.begin(g.shopId, product, method, price, founding);
      if (begun.status === 'switch') {
        try {
          await deps.stripe.expireCheckoutSession(begun.session_id);
        } catch {
          return json(409, { error: 'finish or cancel your open checkout first' });
        }
        await deps.closeCheckoutOp(g.shopId, begun.op_id);
        begun = await deps.begin(g.shopId, product, method, price, founding);
      }
      // A card that failed or does not cover the shop stops before a payment page is offered. One set to end already has nothing more to charge.
      const stopOld = async (cancel: Cancel | null | undefined) => {
        if (!cancel?.now) return;
        if ((await deps.stripe.cancelNow(cancel.subscription_id, cancel.known)) === false) {
          throw new Error('rejected: your card has just been charged, so it was left running. Refresh this page in a minute');
        }
        await deps.subscriptionStopped?.(cancel.subscription_id);
      };
      if (begun.status === 'open') {
        await stopOld(begun.cancel);
        return json(200, { url: begun.session_url });
      }

      // A change to a subscription that is running: no new checkout.
      if (begun.status === 'upgrade_card' || begun.status === 'downgrade' || begun.status === 'keep') {
        return await changePlan(deps, begun, { shopId: g.shopId, family, product, price: begun.founding ? founding : price });
      }
      if (begun.status !== 'ok') {
        const [status, error] = REFUSALS[begun.status] ?? [403, 'only the shop owner can manage billing'];
        return json(status, { error });
      }

      await voidAll(deps.stripe, begun.void_invoices);
      await stopOld(begun.cancel);
      let customerId = begun.customer_id;
      if (!customerId) {
        const created = await deps.stripe.createCustomer({ email: g.user.email, name: g.shop.name, shopId: g.shopId });
        customerId = await deps.bindCustomer(g.shopId, created.id);
      }
      const successUrl = `${appUrl}${BACK_OFFICE}?billing=success#/billing`;
      const cancelUrl = `${appUrl}${BACK_OFFICE}?billing=cancel#/billing`;
      const common = { customerId, shopId: g.shopId, opId: begun.op_id, successUrl, cancelUrl };
      const session =
        begun.mode === 'subscription'
          ? await deps.stripe.createCheckoutSession({ ...common, priceId: begun.price, trialEnd: begun.trial_end })
          : await deps.stripe.createPaymentCheckout({
              ...common,
              orderId: begun.order_id!,
              amountSen: begun.amount_sen,
              name: CATALOG[product].name,
              methods: product === 'event' ? ['card', ...bankMethodsOf(deps.env)] : method === 'card' ? ['card'] : bankMethodsOf(deps.env),
            });
      await deps.saveCheckoutSession(g.shopId, begun.op_id, session.id, session.url);
      return json(200, { url: session.url });
    } catch (e) {
      const message = (e as Error).message;
      if (message.startsWith('rejected: ')) return json(409, { error: message.slice(10) });
      deps.log?.(`billing-checkout: ${message}`);
      return json(500, { error: 'could not start checkout' });
    }
  };
}

export function createPortalHandler(deps: OwnerDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      const g = await gate(req, deps, parsePortalRequest);
      if (!g.ok) return g.res;
      // A shop that asked to be deleted stops renewing. Only ever switches renewal off: nothing here restarts billing.
      if ('cancel_at_period_end' in g.body) {
        if (g.body.cancel_at_period_end === true) {
          await stopRenewing(deps.stripe, g.shop.stripe_customer_id, g.shop.stripe_subscription_id);
          await deps.renewalStopped?.(g.shopId);
        }
        return json(200, { ok: true });
      }
      const appUrl = normalizeAppUrl(deps.env.appUrl);
      if (appUrl === '') return json(503, { error: 'billing is not configured' });
      if (!g.shop.stripe_customer_id) return json(409, { error: 'this shop has no subscription yet' });
      let configuration: string | undefined;
      try {
        configuration = await deps.stripe.periodEndPortalConfiguration();
      } catch (e) {
        // The portal must stay reachable (a card may need changing); the Stripe Dashboard's own setting then applies.
        deps.log?.(`billing-portal: ${(e as Error).message}`);
      }
      const s = await deps.stripe.createPortalSession({ customerId: g.shop.stripe_customer_id, returnUrl: `${appUrl}${BACK_OFFICE}#/billing`, configuration });
      return json(200, { url: s.url });
    } catch (e) {
      deps.log?.(`billing-portal: ${(e as Error).message}`);
      return json(500, { error: 'could not open the billing portal' });
    }
  };
}

export type ClaimResult = { status: 'claimed'; token: string } | { status: 'processed' } | { status: 'processing' };
export type ApplyResult = 'applied' | 'stale' | 'ignored' | 'unknown_shop';

export interface ReversalArgs {
  eventId: string;
  kind: 'refund' | 'refund_failed' | 'dispute';
  customerId: string;
  subscriptionId: string | null;
  invoiceId: string | null;
  periodEnd: string | null;
  chargeId: string;
  amount: number | null;
  ends: boolean;
  orderId: string | null;
  /** Unix seconds: Stripe's time of the event. */
  created?: number;
  /** Sen: what the charge took. */
  paid?: number | null;
}

export interface OrderArgs {
  eventId: string;
  orderId: string;
  customerId: string;
  amount: number | null;
  state: 'paid' | 'closed';
  created: number;
}

export interface WebhookDeps {
  secret: string;
  /** Whether STRIPE_SECRET_KEY is a live key. An event of the other mode is refused. */
  livemode?: boolean;
  /** For refunds and disputes: asks Stripe which invoice a charge paid. */
  stripe?: Pick<StripeClient, 'chargeInvoice'>;
  /** Afterwards: what the database has decided and Stripe has not done yet (runTodos). The daily run retries a failure. */
  after?(): Promise<unknown>;
  /** billing_apply_reversal */
  applyReversal?(a: ReversalArgs): Promise<ApplyResult>;
  /** billing_order_event */
  applyOrder?(a: OrderArgs): Promise<ApplyResult>;
  prices: Prices;
  /** Unix seconds. */
  now(): number;
  /** billing_claim_event: 'claimed' = process it; 'processed' = already done; 'processing' = another delivery is mid-flight. */
  claimEvent(id: string, type: string): Promise<ClaimResult>;
  /** Mark processed, only after the shop update succeeded. */
  finishEvent(id: string, token: string): Promise<void>;
  /** Forget a claimed event so Stripe's retry is processed again after a failure. */
  releaseEvent(id: string, token: string): Promise<void>;
  /** billing_apply_event: one atomic, conditional update (customer/subscription binding, ordering, plan, status). */
  applyEvent(a: {
    kind: Kind;
    eventId: string;
    opId: string | null;
    priceId: string | null;
    shopId: string | null;
    customerId: string | null;
    subscriptionId: string | null;
    created: number;
    patch: ShopPatch;
  }): Promise<ApplyResult>;
  log?: (line: string) => void;
}

async function reverse(deps: WebhookDeps, eventId: string, m: Mapped): Promise<ApplyResult> {
  const r = m.reversal!;
  if (!deps.stripe || !deps.applyReversal) throw new Error('refunds are not wired up');
  const found = await deps.stripe.chargeInvoice(r.chargeId);
  const customerId = found.customerId ?? m.customerId;
  if (!customerId) return 'ignored';
  const paid = found.invoice ? paidInvoice(found.invoice, deps.prices) : null;
  const orderId = r.orderId ?? found.orderId ?? orderIdOf(found.invoice);
  return deps.applyReversal({
    eventId, kind: r.kind, customerId, subscriptionId: paid?.subscriptionId ?? null, invoiceId: paid?.invoiceId ?? null,
    periodEnd: paid?.periodEnd ?? null, chargeId: r.chargeId, amount: r.amount, ends: r.ends, orderId,
    created: m.created, paid: found.amount ?? null,
  });
}

async function order(deps: WebhookDeps, eventId: string, m: Mapped): Promise<ApplyResult> {
  if (!deps.applyOrder) throw new Error('payments are not wired up');
  if (!m.customerId) return 'ignored';
  return deps.applyOrder({ eventId, orderId: m.order!.orderId, customerId: m.customerId, amount: m.order!.amount, state: m.order!.state, created: m.created });
}

export function createWebhookHandler(deps: WebhookDeps) {
  const log = (l: string) => deps.log?.(`billing-webhook: ${l}`);
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json(405, { error: 'method not allowed' });
    if (deps.secret === '') return json(503, { error: 'webhook secret not configured' });
    const payload = await req.text(); // raw body: the signature covers the exact bytes
    const check = await verifyStripeSignature({ payload, header: req.headers.get('stripe-signature'), secret: deps.secret, now: deps.now() });
    if (!check.ok) {
      log(`rejected (${check.reason})`);
      return json(400, { error: 'invalid signature' });
    }
    let event: StripeEvent;
    try {
      event = JSON.parse(payload) as StripeEvent;
    } catch {
      return json(400, { error: 'invalid body' });
    }
    if (typeof event.id !== 'string' || typeof event.type !== 'string') return json(400, { error: 'invalid event' });

    // A test-mode event must never open a live shop, or the other way round.
    const livemode = (event as { livemode?: unknown }).livemode;
    if (deps.livemode !== undefined && typeof livemode === 'boolean' && livemode !== deps.livemode) {
      log(`${event.type}: wrong mode`);
      return json(400, { error: 'event is from the other Stripe mode' });
    }

    const mapped = mapEvent(event, deps.prices);
    if (!mapped) return json(200, { received: true, ignored: true });

    // Ordering needs a real event.created: refuse anything without one.
    if (mapped.created <= 0) return json(400, { error: 'invalid event' });

    let token: string | null = null;
    try {
      const claim = await deps.claimEvent(event.id, event.type);
      if (claim.status === 'processed') return json(200, { received: true, duplicate: true });
      // Another delivery is still working on it: not a duplicate we may acknowledge, it could yet fail.
      if (claim.status === 'processing') return json(500, { error: 'event is being processed, retry' });
      token = claim.token;

      const result = mapped.kind === 'reversal' ? await reverse(deps, event.id, mapped)
        : mapped.kind === 'order' ? await order(deps, event.id, mapped) : await deps.applyEvent({
        kind: mapped.kind,
        eventId: event.id,
        opId: mapped.opId,
        priceId: mapped.priceId,
        shopId: mapped.shopId,
        customerId: mapped.customerId,
        subscriptionId: mapped.subscriptionId,
        created: mapped.created,
        patch: mapped.patch,
      });
      if (result !== 'applied') log(`${event.type}: ${result}`);
      await deps.finishEvent(event.id, token);
      await deps.after?.().catch((e) => log(`after ${event.type}: ${(e as Error).message}`));
      return json(200, { received: true, ...(result === 'applied' ? {} : { ignored: true, reason: result }) });
    } catch (e) {
      log(`${event.type} failed: ${(e as Error).message}`);
      if (token) await deps.releaseEvent(event.id, token).catch(() => {});
      return json(500, { error: 'processing failed' }); // Stripe retries
    }
  };
}
