import type { PayMethod, Product } from '../../../supabase/functions/_shared/billing/catalog';
import { ValidationError } from '../../counter/services/errors';
import { GatewayError } from '../data/gateway';
import type { BoDeps } from '../deps';
import type { Whoami } from './auth';

export type CardProblem = 'failed' | 'stopped' | 'ending';

/** bo_billing_status(): what the Billing page shows. Money in sen, dates as ISO strings. */
export interface BillingStatus {
  plan: string;
  paidUntil: string | null;
  nextPlan: 'starter' | null;
  /** There is a card subscription that is not cancelled. */
  card: boolean;
  /** Why that card is not charging as it should; null when it is. */
  cardProblem?: CardProblem | null;
  edition: 'full' | 'event' | null;
  maxOutlets: number | null;
  maxDevices: number | null;
  outlets: number;
  devices: number;
  foundingUntil: string | null;
  prices: Record<Product, number>;
  books: {
    product: 'books' | 'books_plus' | null;
    paidUntil: string | null;
    nextProduct: 'books' | null;
    card: boolean;
    cardProblem?: CardProblem | null;
    trialUntil: string | null;
    trialOpen: boolean;
    on: boolean;
  };
  /** Invoices waiting to be paid (bank payments do not renew by themselves). */
  invoices: Array<{ product: Product; amountSen: number; url: string; endsAt: string | null }>;
  /** An unfinished payment page for a smaller plan is holding that plan's limits. */
  openPayment?: boolean;
  /** A smaller plan already paid for, after the present one. */
  laterPlan?: 'starter' | null;
  /** What the shop has beyond its plan, to switch off. Nothing is stopped or removed for it. */
  over?: { outlets: number; devices: number; qr: boolean; kitchen: boolean; fullVersion: boolean } | null;
  /** A second card subscription was found: its renewal is stopped, and what it took was added to the paid time. */
  secondSubscription?: boolean;
}

export const billingStatus = (deps: BoDeps): Promise<BillingStatus> => deps.gw.rpc<BillingStatus>('bo_billing_status');
export const startBooksTrial = (deps: BoDeps): Promise<unknown> => deps.gw.rpc('bo_books_trial');

/** Hosted by default; VITE_BILLING_MODE=selfhost switches every billing screen and banner off. */
export const billingEnabled = (deps: Pick<BoDeps, 'billingMode'>): boolean => deps.billingMode !== 'selfhost';

export type BannerKind = 'none' | 'trial' | 'trial-ended' | 'past-due' | 'canceled' | 'lapsed';

export interface BillingState {
  /** Whole days of trial left (0 on the last day); null outside a trial. */
  trialDaysLeft: number | null;
  /** True when the shop is past its grace period: the paywall shows and the back office is read-only. */
  lapsed: boolean;
  banner: BannerKind;
  /** The shop has a paid plan that is not cancelled. */
  subscribed: boolean;
}

const DAY = 86_400_000;

export function trialDaysLeft(trialEndsAt: string | null, now: Date): number | null {
  if (!trialEndsAt) return null;
  const ms = new Date(trialEndsAt).getTime() - now.getTime();
  return Number.isNaN(ms) ? null : Math.max(0, Math.ceil(ms / DAY));
}

/** What to tell the owner about the shop's plan. Every field is off when billing is off (self-host). */
export function billingState(w: Whoami, now: Date, enabled: boolean): BillingState {
  const off: BillingState = { trialDaysLeft: null, lapsed: false, banner: 'none', subscribed: false };
  if (!enabled || w.shopId === null || w.plan === 'selfhost') return off;
  const lapsed = w.canSync === false;
  const trialing = w.planStatus === 'trialing';
  const days = trialing ? trialDaysLeft(w.trialEndsAt, now) : null;
  const subscribed = (w.plan === 'starter' || w.plan === 'pro' || w.plan === 'event') && w.planStatus === 'active';
  let banner: BannerKind = 'none';
  if (lapsed) banner = 'lapsed';
  else if (trialing) banner = w.trialEndsAt !== null && new Date(w.trialEndsAt) <= now ? 'trial-ended' : 'trial';
  else if (w.planStatus === 'past_due') banner = 'past-due';
  else if (w.planStatus === 'canceled') banner = 'canceled';
  return { trialDaysLeft: days, lapsed, banner, subscribed };
}

const STRIPE_HOSTS = new Set(['checkout.stripe.com', 'billing.stripe.com', 'invoice.stripe.com']);

/** Only Stripe's own Checkout, invoice and customer-portal pages: https, exact host, no credentials, default port. */
export function isStripeUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && STRIPE_HOSTS.has(u.hostname) && u.username === '' && u.password === '' && u.port === '';
}

/** A page of Stripe's to go to, or a change the server made at once. */
export type BillingAnswer = { url: string } | { done: 'upgraded' | 'downgrade' | 'kept' | 'dropped' };

async function ask(deps: BoDeps, fn: 'billing-checkout' | 'billing-portal', body: Record<string, unknown>): Promise<BillingAnswer> {
  let res: { url?: unknown; done?: unknown } | null;
  try {
    res = await deps.gw.invoke<{ url?: unknown; done?: unknown } | null>(fn, body);
  } catch (e) {
    if (e instanceof GatewayError && e.kind === 'network') throw new ValidationError('Cannot reach the billing service. Try again.');
    if (e instanceof GatewayError) throw new ValidationError(e.reason || 'Billing is not available right now.');
    throw e;
  }
  if (res?.done === 'upgraded' || res?.done === 'downgrade' || res?.done === 'kept' || res?.done === 'dropped') return { done: res.done };
  if (typeof res?.url !== 'string' || !isStripeUrl(res.url)) {
    throw new ValidationError('Billing is not available right now.');
  }
  return { url: res.url };
}

/** Buy, upgrade, or change from the renewal. The server checks the caller owns the shop and decides what it means. */
export function startCheckout(deps: BoDeps, shopId: string, product: Product, method: PayMethod): Promise<BillingAnswer> {
  return ask(deps, 'billing-checkout', { shop_id: shopId, product, method });
}

/** Gives up the payment pages still unfinished. */
export function dropCheckout(deps: BoDeps, shopId: string): Promise<BillingAnswer> {
  return ask(deps, 'billing-checkout', { shop_id: shopId, drop: true });
}

/** The Stripe customer portal (change card, cancel). */
export function openBillingPortal(deps: BoDeps, shopId: string): Promise<BillingAnswer> {
  return ask(deps, 'billing-portal', { shop_id: shopId });
}

/** Sends the browser to a billing page. Tests and the demo replace deps.redirect. */
export function goTo(deps: BoDeps, url: string): void {
  if (deps.redirect) deps.redirect(url);
  else window.location.assign(url);
}
