// Pure mapping from a verified Stripe event to the shop columns it changes.
// shop_id is only ever read from the verified event itself (client_reference_id / metadata we set at checkout);
// otherwise the shop is found by stripe_customer_id, and the caller cross-checks both.

import { CATALOG, type Family, type Product } from './catalog.ts';

export type Plan = Exclude<Product, 'event'>;
export type PlanStatus = 'active' | 'past_due' | 'canceled';
export type Kind = 'checkout' | 'subscription' | 'invoice' | 'reversal' | 'order';

/** What an event about a subscription may change. Customer and subscription ids are bound by the database function. */
export interface ShopPatch {
  /** Only a paid invoice (or a paid checkout) says which plan: a change waiting for the renewal must not show early. */
  plan?: Plan;
  family?: Family;
  plan_status?: PlanStatus;
  current_period_end?: string;
  /** Where the invoice's period begins: what was paid for runs from here. */
  period_start?: string;
  /** The paid invoice, so that a later refund can take back exactly what it bought. */
  invoice_id?: string;
  /** Sen on the invoice. Nothing is paid for by one of 0. */
  amount?: number;
  /** Sen: the price of the plan on the invoice's line, and of the plan left when it is a change of plan. */
  list?: number;
  from?: number;
  cancel_at_period_end?: boolean;
}

/** One of our one-time payments (bank, Event pass, difference for an upgrade). */
export interface OrderChange {
  orderId: string;
  state: 'paid' | 'closed';
  amount: number | null;
}

/** A refund or a dispute. Which invoice it was for is asked of Stripe by the handler. */
export interface Reversal {
  kind: 'refund' | 'refund_failed' | 'dispute';
  chargeId: string;
  /** The whole charge was given back, or the dispute over it was lost: the time it paid for ends. */
  ends: boolean;
  /** Sen: what has been refunded so far, or the disputed amount. */
  amount: number | null;
  /** Our order, when the charge itself names it. */
  orderId: string | null;
}

export function mapReversal(event: StripeEvent): Reversal | null {
  const o = event.data?.object ?? {};
  const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  if (event.type === 'charge.refunded') {
    const chargeId = str(o.id);
    return chargeId ? { kind: 'refund', chargeId, ends: o.refunded === true, amount: amount(o.amount_refunded), orderId: orderIdOf(o) } : null;
  }
  // A refund that could not be sent (FPX refunds take days): the money is ours again.
  if (event.type === 'refund.failed') {
    const chargeId = idOf(o.charge);
    return chargeId ? { kind: 'refund_failed', chargeId, ends: false, amount: amount(o.amount), orderId: null } : null;
  }
  if (event.type === 'charge.dispute.created' || event.type === 'charge.dispute.closed') {
    const chargeId = idOf(o.charge);
    return chargeId ? { kind: 'dispute', chargeId, ends: event.type === 'charge.dispute.closed' && o.status === 'lost', amount: amount(o.amount), orderId: null } : null;
  }
  return null;
}

/** The subscription and the period that one of our invoices paid for; null for any other invoice. */
export function paidInvoice(inv: Record<string, any>, prices: Prices): { invoiceId: string; subscriptionId: string | null; periodEnd: string | null } | null {
  const line = invoiceLine(inv, prices);
  const invoiceId = str(inv.id);
  return line && invoiceId ? { invoiceId, subscriptionId: invoiceSubscriptionId(inv), periodEnd: line.end ?? null } : null;
}

export interface Mapped {
  kind: Kind;
  /** Shop id named by the verified event (checkout client_reference_id / our subscription metadata); invoices never name one. */
  shopId: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  /** Checkout operation id our server wrote into the metadata; only a subscription tied to one of the shop's operations may bind. */
  opId: string | null;
  /** Price id from the checkout metadata (checkout events only), checked against the operation's price. */
  priceId: string | null;
  /** event.created, unix seconds. */
  created: number;
  patch: ShopPatch;
  reversal?: Reversal;
  order?: OrderChange;
}

/** Every Stripe price id the server knows, current and old, and what it sells. */
export type Prices = Record<string, Plan>;

export interface StripeEvent {
  id: string;
  type: string;
  created?: number;
  data: { object: Record<string, any> };
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const idOf = (v: unknown): string | null => str(v) ?? str((v as { id?: unknown } | null)?.id);
const iso = (secs: unknown): string | undefined =>
  typeof secs === 'number' && Number.isFinite(secs) ? new Date(secs * 1000).toISOString() : undefined;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** metadata.order_id, only when it has the shape of one of ours. */
export const orderIdOf = (o: Record<string, any> | null | undefined): string | null => {
  const id = str(o?.metadata?.order_id);
  return id && UUID.test(id) ? id : null;
};

export function planFromPrice(priceId: string | null, prices: Prices): Plan | undefined {
  return priceId !== null && priceId !== '' && Object.hasOwn(prices, priceId) ? prices[priceId] : undefined;
}

/** Stripe subscription.status to our plan_status; null = leave the shop unchanged (incomplete). */
export function statusFromStripe(s: unknown): PlanStatus | null {
  switch (s) {
    case 'active':
    case 'trialing': // a card set up while bank time is still running: paid-up access
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return null;
  }
}

function subscriptionPatch(sub: Record<string, any>, prices: Prices): ShopPatch {
  const patch: ShopPatch = {};
  const status = statusFromStripe(sub.status);
  if (status) patch.plan_status = status;
  // The item whose price is one of ours; never blindly items[0].
  const items = (sub.items?.data ?? []) as Array<Record<string, any>>;
  const item = items.map((i) => planFromPrice(idOf(i.price), prices)).find((p) => p !== undefined);
  if (item) patch.family = CATALOG[item].family;
  if (typeof sub.cancel_at_period_end === 'boolean') patch.cancel_at_period_end = sub.cancel_at_period_end;
  // Never current_period_end: Stripe moves a subscription into the new period before the card is charged, so only a
  // paid invoice says what has been paid for. Never the plan either, for the same reason.
  return patch;
}

function invoiceSubscriptionId(inv: Record<string, any>): string | null {
  return idOf(inv.subscription) ?? idOf(inv.parent?.subscription_details?.subscription);
}

/**
 * The recurring invoice line priced with one of our configured prices. Recurring means the line's price has a
 * `recurring` object (classic API) or the line belongs to a subscription item (newer API shape, where the price
 * moved to `pricing.price_details`). One-off lines and unknown prices never qualify.
 */
function invoiceLine(inv: Record<string, any>, prices: Prices): { plan: Plan; start: string | undefined; end: string | undefined; list?: number; from?: number } | null {
  const lines = (inv.lines?.data ?? []) as Array<Record<string, any>>;
  // The furthest period, and on a plan change the line that charges (not the credit for the old plan).
  let best: { plan: Plan; start: number; end: number; amount: number; list?: number } | null = null;
  let from: number | undefined; // the price on the line that gives back the plan left
  for (const l of lines) {
    const priceId = idOf(l.price) ?? idOf(l.pricing?.price_details?.price);
    const recurring = (l.price && typeof l.price === 'object' && l.price.recurring != null) || l.parent?.subscription_item_details != null;
    const plan = recurring ? planFromPrice(priceId, prices) : undefined;
    if (!plan) continue;
    const end = num(l.period?.end) ?? 0;
    const amount = num(l.amount) ?? 0;
    const unit = Number(l.price?.unit_amount ?? l.pricing?.unit_amount_decimal);
    const price = Number.isInteger(unit) && unit > 0 ? unit : undefined;
    if (amount < 0) from = price;
    if (!best || end > best.end || (end === best.end && amount > best.amount)) best = { plan, start: num(l.period?.start) ?? 0, end, amount, list: price };
  }
  return best ? { plan: best.plan, start: best.start ? iso(best.start) : undefined, end: best.end ? iso(best.end) : undefined, list: best.list, from } : null;
}

/** Returns null for event types (or checkout shapes) we do not act on. */
export function mapEvent(event: StripeEvent, prices: Prices): Mapped | null {
  const o = event.data?.object ?? {};
  const created = typeof event.created === 'number' ? event.created : NaN;
  // A missing or invalid event.created is 0 here; the webhook handler rejects such events outright.
  const base = { created: Number.isFinite(created) && created > 0 ? created : 0, opId: null as string | null, priceId: null as string | null };
  const order = (state: 'paid' | 'closed', amount: number | null): Mapped | null => {
    const orderId = orderIdOf(o);
    return orderId
      ? { ...base, kind: 'order', shopId: null, customerId: idOf(o.customer), subscriptionId: null, patch: {}, order: { orderId, state, amount } }
      : null;
  };
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const paid = event.type !== 'checkout.session.completed' || o.payment_status === 'paid' || o.payment_status === 'no_payment_required';
      // A bank payment that is still on its way completes the session unpaid; the money is announced later.
      if (o.mode === 'payment') return paid ? order('paid', num(o.amount_total)) : null;
      if (o.mode !== 'subscription') return null;
      const ref = str(o.client_reference_id);
      const metaShop = str(o.metadata?.shop_id);
      if (ref && metaShop && ref !== metaShop) return null; // our two server-written fields must agree
      const patch: ShopPatch = {};
      // The plan comes from the price id our server put in the metadata, validated against the known prices.
      const plan = planFromPrice(str(o.metadata?.price_id), prices);
      if (plan) {
        patch.family = CATALOG[plan].family;
        if (paid) patch.plan_status = 'active';
      }
      return { ...base, opId: str(o.metadata?.op_id), priceId: str(o.metadata?.price_id), kind: 'checkout', shopId: ref ?? metaShop, customerId: idOf(o.customer), subscriptionId: idOf(o.subscription), patch };
    }
    case 'checkout.session.async_payment_failed':
    case 'checkout.session.expired':
      return o.mode === 'payment' ? order('closed', null) : null;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
      return { ...base, opId: str(o.metadata?.op_id), kind: 'subscription', shopId: str(o.metadata?.shop_id), customerId: idOf(o.customer), subscriptionId: str(o.id), patch: subscriptionPatch(o, prices) };
    case 'customer.subscription.deleted': {
      const patch = subscriptionPatch(o, prices);
      patch.plan_status = 'canceled';
      return { ...base, opId: str(o.metadata?.op_id), kind: 'subscription', shopId: str(o.metadata?.shop_id), customerId: idOf(o.customer), subscriptionId: str(o.id), patch };
    }
    case 'invoice.voided':
    case 'invoice.marked_uncollectible':
      return order('closed', null);
    case 'invoice.payment_failed':
    case 'invoice.paid':
    case 'invoice.payment_succeeded': {
      const failed = event.type === 'invoice.payment_failed';
      if (orderIdOf(o)) return failed ? null : order('paid', num(o.amount_paid));
      // No recognised recurring line of ours: not about our subscription, change nothing.
      const line = invoiceLine(o, prices);
      if (!line) return null;
      const patch: ShopPatch = { plan_status: failed ? 'past_due' : 'active', family: CATALOG[line.plan].family };
      if (!failed) {
        patch.plan = line.plan;
        if (line.end) patch.current_period_end = line.end;
        if (line.start) patch.period_start = line.start;
        if (line.list) patch.list = line.list;
        if (line.from) patch.from = line.from;
        const invoiceId = str(o.id);
        if (invoiceId) patch.invoice_id = invoiceId;
        // total, not amount_paid: a credit on the customer's account can cover an upgrade that was still bought.
        const total = num(o.total) ?? num(o.amount_paid);
        if (total !== null) patch.amount = total;
      }
      return { ...base, kind: 'invoice', shopId: null, customerId: idOf(o.customer), subscriptionId: invoiceSubscriptionId(o), patch };
    }
    default: {
      const reversal = mapReversal(event);
      return reversal && { ...base, kind: 'reversal', shopId: null, customerId: idOf(o.customer), subscriptionId: null, patch: {}, reversal };
    }
  }
}
