// The billing handlers' side of the plan, payment and reversal fixes, with fakes.
import { describe, expect, it } from 'vitest';
import { createRenewHandler } from '../../supabase/functions/_shared/billing/renew.ts';
import { runTodos, type Todo } from '../../supabase/functions/_shared/billing/todos.ts';
import { createCheckoutHandler, type OwnerDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { createStripeClient } from '../../supabase/functions/_shared/billing/stripe.ts';
import { mapEvent } from '../../supabase/functions/_shared/billing/events.ts';

const SHOP = '11111111-1111-4111-8111-111111111111';

function checkout(cancel: { subscription_id: string; now: boolean }) {
  const calls: string[] = [];
  const env = { billingMode: 'hosted', price: { starter: 'p_s', pro: 'p_p', books: 'p_b', books_plus: 'p_bp' }, foundingPrice: { starter: '', pro: '', books: '', books_plus: '' }, oldPrices: '', bankMethods: '', appUrl: 'https://app.test' };
  const deps = {
    env,
    stripe: {
      cancelNow: async (id: string) => void calls.push(`cancel:${id}`),
      createPaymentCheckout: async () => { calls.push('pay'); return { id: 'cs', url: 'https://checkout.stripe.com/x' }; },
    },
    authenticate: async () => ({ id: 'u' }),
    getRole: async () => 'owner',
    getShop: async () => ({ id: SHOP, name: 'S', stripe_customer_id: 'cus_1' }),
    begin: async () => ({ status: 'ok', op_id: 'op', customer_id: 'cus_1', mode: 'payment', order_id: 'o', amount_sen: 1, price: 'once:x', trial_end: null, cancel }),
    saveCheckoutSession: async () => {},
    subscriptionStopped: async (id: string) => void calls.push(`stopped:${id}`),
  } as unknown as OwnerDeps;
  const run = () =>
    createCheckoutHandler(deps)(new Request('https://x', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ shop_id: SHOP, product: 'starter', method: 'bank' }) }));
  return { calls, run };
}

describe('a failed card replaced by a bank payment', () => {
  it('is stopped at Stripe before the bank page is made', async () => {
    const h = checkout({ subscription_id: 'sub_1', now: true });
    expect((await h.run()).status).toBe(200);
    expect(h.calls).toEqual(['cancel:sub_1', 'stopped:sub_1', 'pay']);
  });
  it('one already set to end is left to end', async () => {
    const h = checkout({ subscription_id: 'sub_1', now: false });
    await h.run();
    expect(h.calls).toEqual(['pay']);
  });
  it('cancelNow ends the subscription and withdraws the unpaid invoice', async () => {
    const calls: string[] = [];
    const stripe = createStripeClient({
      secretKey: 'sk_test_x',
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url).split('/v1/')[1]}`);
        return new Response(JSON.stringify({ status: 'past_due', latest_invoice: { id: 'in_1', status: 'open' } }), { status: 200 });
      }) as typeof fetch,
    });
    await stripe.cancelNow('sub_1');
    expect(calls).toEqual(['GET subscriptions/sub_1?expand[]=latest_invoice', 'DELETE subscriptions/sub_1', 'POST invoices/in_1/void']);
  });
});

describe('what is still to be done at Stripe', () => {
  it('does each, records only what worked, and retries the rest next time', async () => {
    const list: Todo[] = [
      { kind: 'void', id: 'o1', invoiceId: 'in_1' },
      { kind: 'stop', id: 'sub_2' },
      { kind: 'price', id: 'sub_3', product: 'pro', founding: true },
      { kind: 'trial', id: 'sub_4', until: '2027-01-01T00:00:00Z' },
    ];
    const done: string[] = [];
    const calls: string[] = [];
    const failed = await runTodos({
      stripe: {
        voidInvoice: async (id) => void calls.push(`void:${id}`),
        voidOpenInvoices: async () => {},
        cancelAtPeriodEnd: async () => { throw new Error('down'); },
        changeSubscriptionPrice: async (id, price, when) => { calls.push(`price:${id}:${price}:${when}`); return null; },
        setTrialEnd: async (id) => void calls.push(`trial:${id}`),
      },
      price: { starter: 'p_s', pro: 'p_p', books: 'p_b', books_plus: 'p_bp' },
      foundingPrice: { starter: '', pro: 'p_old', books: '', books_plus: '' },
      list: async () => list,
      done: async (kind, id) => void done.push(`${kind}:${id}`),
    });
    expect(failed).toBe(1);
    expect(calls).toEqual(['void:in_1', 'price:sub_3:p_old:at_renewal', 'trial:sub_4']);
    expect(done).toEqual(['void:o1', 'price:sub_3', 'trial:sub_4']);
  });
});

describe('the daily run', () => {
  it('asks again just before sending, and does not send what is no longer needed', async () => {
    const sent: string[] = [];
    const res = await createRenewHandler({
      cronSecret: 's', bankMethods: ['fpx'], now: () => 0,
      stripe: { createRenewalInvoice: async (p) => { sent.push(p.orderId); return { id: 'in', url: 'u' }; } },
      due: async () => ['a', 'b'].map((orderId) => ({ orderId, customerId: 'c', product: 'pro' as const, amountSen: 1, endsAt: '2027-01-01T00:00:00Z' })),
      needed: async (id) => id === 'b',
      sent: async () => {},
    })(new Request('https://x', { method: 'POST', headers: { 'x-cron-secret': 's' } }));
    expect(await res.json()).toEqual({ sent: 1, failed: 0 });
    expect(sent).toEqual(['b']);
  });
});

it('an invoice says where its period begins', () => {
  const m = mapEvent({ id: 'e', type: 'invoice.paid', created: 100, data: { object: { id: 'in_1', customer: 'c', subscription: 's', total: 34800,
    lines: { data: [{ price: { id: 'p_s', recurring: {} }, period: { start: 1_800_000_000, end: 1_831_536_000 } }] } } } }, { p_s: 'starter' });
  expect(m!.patch.period_start).toBe(new Date(1_800_000_000_000).toISOString());
});
