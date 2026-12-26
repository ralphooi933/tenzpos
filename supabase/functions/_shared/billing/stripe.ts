// Minimal Stripe REST client over fetch (form-encoded). No SDK, no keys in code.
import { orderIdOf } from './events.ts';

export type FormValue = string | number | boolean | FormObject | FormValue[] | undefined;
export interface FormObject { [k: string]: FormValue }

/** Stripe's bracket encoding: a[b]=1, items[0][price]=x. */
export function encodeForm(obj: FormObject): string {
  const pairs: string[] = [];
  const walk = (prefix: string, v: FormValue): void => {
    if (v === undefined) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${prefix}[${i}]`, x));
    else if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(`${prefix}[${k}]`, x);
    else pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(v))}`);
  };
  for (const [k, v] of Object.entries(obj)) walk(k, v);
  return pairs.join('&');
}

export interface StripeClient {
  createCustomer(p: { email?: string; name?: string; shopId: string }): Promise<{ id: string }>;
  createCheckoutSession(p: { customerId: string; priceId: string; shopId: string; opId: string; successUrl: string; cancelUrl: string; trialEnd?: string | null }): Promise<{ id: string; url: string }>;
  /** A one-time payment (bank, Event pass, the difference for an upgrade). */
  createPaymentCheckout(p: {
    customerId: string; shopId: string; opId: string; orderId: string; amountSen: number; name: string; methods: string[];
    successUrl: string; cancelUrl: string;
  }): Promise<{ id: string; url: string }>;
  /**
   * Moves a subscription to another price: 'charge_now' bills the difference for the rest of the year at once,
   * 'at_renewal' changes only what the next invoice asks. Returns the invoice page to pay on when the card did not go through.
   */
  changeSubscriptionPrice(subscriptionId: string, priceId: string, when: 'charge_now' | 'at_renewal'): Promise<string | null>;
  /** An invoice emailed with a payment link, for a shop that pays by bank. */
  createRenewalInvoice(p: { customerId: string; orderId: string; amountSen: number; name: string; methods: string[]; dueDate: number }): Promise<{ id: string; url: string }>;
  /** Withdraws an invoice. One already paid or withdrawn is left alone. */
  voidInvoice(id: string): Promise<void>;
  /** Withdraws every unpaid invoice of this customer (or one subscription), so that no card is tried again. */
  voidOpenInvoices(id: string, of?: 'customer' | 'subscription'): Promise<void>;
  expireCheckoutSession(id: string): Promise<void>;
  createPortalSession(p: { customerId: string; returnUrl: string; configuration?: string }): Promise<{ url: string }>;
  /** The id of our customer-portal configuration, whose cancellations take effect at the end of the paid period. */
  periodEndPortalConfiguration(): Promise<string>;
  /** The subscription ends when the paid period does; nothing more is charged. */
  cancelAtPeriodEnd(subscriptionId: string): Promise<void>;
  /**
   * Ends the subscription at once and withdraws its unpaid invoice, so that a failed card is not tried again. False, and
   * nothing done, when its latest invoice has been paid and the server has not heard (`known`: the invoices it has).
   */
  cancelNow(subscriptionId: string, known?: string[]): Promise<boolean>;
  /** Moves the first charge of a subscription still in its trial. */
  setTrialEnd(subscriptionId: string, until: string): Promise<void>;
  /** Every subscription of the customer that can still charge; none for a customer Stripe does not know. */
  liveSubscriptions(customerId: string): Promise<string[]>;
  /** Closes any checkout page still open, so it cannot start a subscription later. */
  expireOpenCheckouts(customerId: string): Promise<void>;
  /** The customer, order, invoice and amount of a charge. The invoice is null for a charge that paid none. */
  chargeInvoice(chargeId: string): Promise<{ customerId: string | null; orderId?: string | null; amount?: number | null; invoice: Record<string, any> | null }>;
  /** Deletes the customer and ends any subscription. Already gone is fine. */
  deleteCustomer(customerId: string): Promise<void>;
}

const PORTAL_MARK = 'cancel_at_period_end';

export function createStripeClient(opts: { secretKey: string; fetch: typeof fetch }): StripeClient {
  let portalConfig: string | null = null;
  async function post<T>(path: string, body: FormObject, idempotencyKey?: string): Promise<T> {
    return answer<T>(path, await opts.fetch(`https://api.stripe.com/v1/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${opts.secretKey}`,
        'content-type': 'application/x-www-form-urlencoded',
        ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      },
      body: encodeForm(body),
    }));
  }
  const read = (path: string) => opts.fetch(`https://api.stripe.com/v1/${path}`, { headers: { authorization: `Bearer ${opts.secretKey}` } });
  /** A list call where an unknown customer means there is nothing to list. */
  async function list<T>(path: string): Promise<T[]> {
    const res = await read(path);
    return res.status === 404 ? [] : (await answer<{ data?: T[] }>(path.split('?')[0]!, res)).data ?? [];
  }
  async function answer<T>(path: string, res: Response): Promise<T> {
    if (!res.ok) {
      // Stable code only: Stripe's message text is not logged or surfaced.
      const e = (await res.json().catch(() => ({}))) as { error?: { type?: string; code?: string } };
      throw new Error(`stripe_${path.split('/')[0]}_failed:${res.status}:${e.error?.code ?? e.error?.type ?? 'error'}`);
    }
    return (await res.json()) as T;
  }
  return {
    createCustomer: (p) =>
      post('customers', { email: p.email, name: p.name, metadata: { shop_id: p.shopId } }, `tenzpos-customer-${p.shopId}`),
    async createCheckoutSession(p) {
      const s = await post<{ id?: string; url?: string }>('checkout/sessions', {
        mode: 'subscription',
        customer: p.customerId,
        client_reference_id: p.shopId,
        line_items: [{ price: p.priceId, quantity: 1 }],
        metadata: { shop_id: p.shopId, price_id: p.priceId, op_id: p.opId },
        subscription_data: {
          metadata: { shop_id: p.shopId, op_id: p.opId },
          // Time already paid by bank: the card is first charged when it ends (Stripe wants at least two days ahead).
          trial_end: p.trialEnd ? Math.floor(Date.parse(p.trialEnd) / 1000) : undefined,
        },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
      }, `tenzpos-checkout-${p.opId}`); // the persisted operation id: a retry reproduces the same key, so the same session
      if (!s.url || !s.id) throw new Error('stripe checkout session has no url');
      return { id: s.id, url: s.url };
    },
    async createPaymentCheckout(p) {
      const s = await post<{ id?: string; url?: string }>('checkout/sessions', {
        mode: 'payment',
        customer: p.customerId,
        client_reference_id: p.shopId,
        payment_method_types: p.methods,
        line_items: [{ price_data: { currency: 'myr', unit_amount: p.amountSen, product_data: { name: p.name } }, quantity: 1 }],
        metadata: { shop_id: p.shopId, order_id: p.orderId, op_id: p.opId },
        payment_intent_data: { metadata: { shop_id: p.shopId, order_id: p.orderId } },
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
      }, `tenzpos-checkout-${p.opId}`);
      if (!s.url || !s.id) throw new Error('stripe checkout session has no url');
      return { id: s.id, url: s.url };
    },
    async changeSubscriptionPrice(id, priceId, when) {
      const path = `subscriptions/${encodeURIComponent(id)}`;
      const sub = await answer<{ items?: { data?: Array<{ id: string; price?: { id?: string } }> } }>('subscriptions', await read(path));
      const item = sub.items?.data?.[0];
      if (!item) throw new Error('stripe subscription has no item');
      if (item.price?.id === priceId) return null; // a repeated request
      const items = [{ id: item.id, price: priceId }];
      if (when === 'at_renewal') {
        await post(path, { items, proration_behavior: 'none' });
        return null;
      }
      // pending_if_incomplete: the plan does not change until the difference is paid.
      const changed = await post<{ pending_update?: unknown; latest_invoice?: { hosted_invoice_url?: string } }>(path, {
        items, proration_behavior: 'always_invoice', payment_behavior: 'pending_if_incomplete', expand: ['latest_invoice'],
      });
      return changed.pending_update ? (changed.latest_invoice?.hosted_invoice_url ?? null) : null;
    },
    async createRenewalInvoice(p) {
      const key = `tenzpos-renew-${p.orderId}`;
      // Stripe forgets an idempotency key after a day. An invoice made for this order whose record was lost is found by
      // the order it names and finished, not made a second time.
      type Invoice = { id: string; status?: string; hosted_invoice_url?: string; lines?: { data?: unknown[] }; metadata?: Record<string, string> };
      const made = (await list<Invoice>(`invoices?customer=${encodeURIComponent(p.customerId)}&limit=100`))
        .find((i) => i.metadata?.order_id === p.orderId && i.status !== 'void');
      if (made?.status === 'paid' && made.hosted_invoice_url) return { id: made.id, url: made.hosted_invoice_url };
      const draft = made ?? await post<Invoice>('invoices', {
        customer: p.customerId,
        collection_method: 'send_invoice',
        due_date: p.dueDate,
        currency: 'myr',
        auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
        payment_settings: { payment_method_types: p.methods },
        metadata: { order_id: p.orderId },
      }, key);
      const invoice = `invoices/${encodeURIComponent(draft.id)}`;
      if ((draft.status ?? 'draft') === 'draft') {
        if (!draft.lines?.data?.length) {
          await post('invoiceitems', { customer: p.customerId, invoice: draft.id, amount: p.amountSen, currency: 'myr', description: p.name }, `${key}-item`);
        }
        await post(`${invoice}/finalize`, {}, `${key}-finalize`);
      }
      const sent = await post<{ hosted_invoice_url?: string }>(`${invoice}/send`, {}, `${key}-send`);
      if (!sent.hosted_invoice_url) throw new Error('stripe invoice has no payment page');
      return { id: draft.id, url: sent.hosted_invoice_url };
    },
    async voidInvoice(id) {
      const path = `invoices/${encodeURIComponent(id)}`;
      try {
        await post(`${path}/void`, {});
      } catch (e) {
        const res = await read(path);
        const status = res.ok ? ((await res.json()) as { status?: string }).status : undefined;
        if (res.status !== 404 && status !== 'paid' && status !== 'void') throw e;
      }
    },
    async voidOpenInvoices(id, of = 'customer') {
      for (const i of await list<{ id: string }>(`invoices?${of}=${encodeURIComponent(id)}&status=open&limit=100`)) {
        await this.voidInvoice(i.id);
      }
    },
    async expireCheckoutSession(id) {
      await post(`checkout/sessions/${encodeURIComponent(id)}/expire`, {});
    },
    async cancelAtPeriodEnd(id) {
      const path = `subscriptions/${encodeURIComponent(id)}`;
      try {
        await post(path, { cancel_at_period_end: true });
      } catch (e) {
        // Gone, or already over (Stripe refuses to change a cancelled subscription): nothing is left to stop.
        if ((e as Error).message.includes(':404:')) return;
        const now = await read(path);
        const status = now.ok ? ((await now.json()) as { status?: string }).status : undefined;
        if (now.status !== 404 && status !== 'canceled' && status !== 'incomplete_expired') throw e;
      }
    },
    async cancelNow(id, known = []) {
      const path = `subscriptions/${encodeURIComponent(id)}`;
      const found = await read(`${path}?expand[]=latest_invoice`);
      if (found.status === 404) return true;
      const sub = await answer<{ status?: string; latest_invoice?: { id?: string; status?: string; amount_paid?: number } | null }>('subscriptions', found);
      if (sub.status !== 'canceled' && sub.status !== 'incomplete_expired') {
        const last = sub.latest_invoice;
        // Stripe may be ahead of us: money just taken is paid time, not something to throw away.
        if (last?.status === 'paid' && (last.amount_paid ?? 1) > 0 && !known.includes(last.id ?? '')) return false;
        const res = await opts.fetch(`https://api.stripe.com/v1/${path}`, { method: 'DELETE', headers: { authorization: `Bearer ${opts.secretKey}` } });
        if (res.status !== 404) await answer('subscriptions', res);
      }
      if (sub.latest_invoice?.status === 'open' && sub.latest_invoice.id) await post(`invoices/${encodeURIComponent(sub.latest_invoice.id)}/void`, {});
      return true;
    },
    async setTrialEnd(id, until) {
      await post(`subscriptions/${encodeURIComponent(id)}`, { trial_end: Math.floor(Date.parse(until) / 1000), proration_behavior: 'none' });
    },
    async liveSubscriptions(customerId) {
      const found = await list<{ id: string; status?: string; cancel_at_period_end?: boolean }>(
        `subscriptions?customer=${encodeURIComponent(customerId)}&status=all&limit=100`);
      return found.filter((s) => s.status !== 'canceled' && s.status !== 'incomplete_expired' && !s.cancel_at_period_end).map((s) => s.id);
    },
    async expireOpenCheckouts(customerId) {
      for (const s of await list<{ id: string }>(`checkout/sessions?customer=${encodeURIComponent(customerId)}&status=open&limit=100`)) {
        await post(`checkout/sessions/${encodeURIComponent(s.id)}/expire`, {});
      }
    },
    async chargeInvoice(chargeId) {
      const charge = await answer<{ customer?: unknown; payment_intent?: unknown; invoice?: unknown; amount?: number; metadata?: Record<string, string> }>(
        'charges', await read(`charges/${encodeURIComponent(chargeId)}`));
      const id = (v: unknown) => (typeof v === 'string' && v !== '' ? v : ((v as { id?: string } | null)?.id ?? null));
      let invoiceId = id(charge.invoice);
      // Newer API versions no longer name the invoice on the charge; the invoice's payments do.
      const intent = id(charge.payment_intent);
      if (!invoiceId && intent) {
        const [paid] = await list<{ invoice?: unknown }>(`invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${encodeURIComponent(intent)}&limit=1`);
        invoiceId = id(paid?.invoice);
      }
      const invoice = invoiceId ? await answer<Record<string, any>>('invoices', await read(`invoices/${encodeURIComponent(invoiceId)}`)) : null;
      return { customerId: id(charge.customer), orderId: orderIdOf(charge), amount: typeof charge.amount === 'number' ? charge.amount : null, invoice };
    },
    async deleteCustomer(id) {
      // Deleting a customer ends its subscriptions but leaves their invoices open.
      await this.voidOpenInvoices(id).catch((e: Error) => {
        if (!e.message.includes('resource_missing')) throw e; // already gone
      });
      const res = await opts.fetch(`https://api.stripe.com/v1/customers/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${opts.secretKey}` },
      });
      if (res.status !== 404) await answer('customers', res);
    },
    async periodEndPortalConfiguration() {
      if (portalConfig) return portalConfig;
      const path = 'billing_portal/configurations';
      const found = await answer<{ data?: Array<{ id: string; metadata?: Record<string, string> }> }>(path, await read(`${path}?active=true&limit=100`));
      let id = found.data?.find((c) => c.metadata?.tenzpos === PORTAL_MARK)?.id;
      id ??= (await post<{ id?: string }>(path, {
        features: {
          subscription_cancel: { enabled: true, mode: 'at_period_end' },
          payment_method_update: { enabled: true },
          invoice_history: { enabled: true },
        },
        metadata: { tenzpos: PORTAL_MARK },
      })).id;
      if (!id) throw new Error('stripe portal configuration has no id');
      return (portalConfig = id);
    },
    async createPortalSession(p) {
      const s = await post<{ url?: string }>('billing_portal/sessions', { customer: p.customerId, return_url: p.returnUrl, configuration: p.configuration });
      if (!s.url) throw new Error('stripe portal session has no url');
      return { url: s.url };
    },
  };
}
