// Changing, stopping and refunding a plan at Stripe, with a fake fetch.
import { describe, expect, it } from 'vitest';
import { createStripeClient } from '../../supabase/functions/_shared/billing/stripe.ts';
import { createCheckoutHandler, stopRenewing, type OwnerDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { mapEvent } from '../../supabase/functions/_shared/billing/events.ts';
import { runTodos } from '../../supabase/functions/_shared/billing/todos.ts';

function fake(answer: (method: string, path: string) => unknown) {
  const calls: string[] = [];
  const client = createStripeClient({
    secretKey: 'sk_test_fake',
    fetch: (async (url: string, init?: RequestInit) => {
      const path = String(url).split('/v1/')[1]!;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${path} ${init?.body ?? ''}`.trim());
      return new Response(JSON.stringify(answer(method, path) ?? {}), { status: 200 });
    }) as typeof fetch,
  });
  return { calls, client };
}

describe('cancelNow', () => {
  it('R9: a card that has been charged after all (our server has not heard yet) is not cancelled', async () => {
    const { calls, client } = fake(() => ({ status: 'active', latest_invoice: { id: 'in_1', status: 'paid' } }));
    await client.cancelNow('sub_1').catch(() => {});
    expect(calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
  });
});

describe('leaving with a failed card', () => {
  it('R10: the unpaid subscription invoice is withdrawn too, so the card is not tried again', async () => {
    const { calls, client } = fake((m, p) => {
      if (m !== 'GET') return {};
      if (p.startsWith('invoices?')) return { data: [{ id: 'in_year2', status: 'open', metadata: {} }] };
      if (p.startsWith('subscriptions?')) return { data: [{ id: 'sub_1', status: 'past_due', cancel_at_period_end: false }] };
      if (p.startsWith('subscriptions/')) return { status: 'past_due', latest_invoice: { id: 'in_year2', status: 'open' } };
      return { data: [] };
    });
    await stopRenewing(client, 'cus_1', 'sub_1');
    expect(calls.some((c) => c.startsWith('POST invoices/in_year2/void') || c.startsWith('DELETE subscriptions/sub_1')), calls.join('\n')).toBe(true);
  });
});

describe('F2: cancelNow and a paid invoice the server has already counted', () => {
  it('ends the card, whose last year is over', async () => {
    const { calls, client } = fake(() => ({ status: 'active', latest_invoice: { id: 'in_year1', status: 'paid', amount_paid: 34800 } }));
    expect(await client.cancelNow('sub_1', ['in_year1'])).toBe(true);
    expect(calls).toContain('DELETE subscriptions/sub_1');
  });
});

describe('F1: a card stopped after a refund', () => {
  it('has its renewal switched off and its unpaid invoice withdrawn, and nothing else is charged or dated', async () => {
    const { calls, client } = fake((m, p) => (m === 'GET' && p.startsWith('invoices?') ? { data: [{ id: 'in_open' }] } : {}));
    const done: string[] = [];
    await runTodos({
      stripe: client, price: { starter: 'p_s', pro: 'p_p', books: 'p_b', books_plus: 'p_bp' }, foundingPrice: { starter: '', pro: '', books: '', books_plus: '' },
      list: async () => [{ kind: 'stop', id: 'sub_1' }], done: async (kind) => void done.push(kind),
    });
    expect(calls).toEqual(['POST subscriptions/sub_1 cancel_at_period_end=true', 'GET invoices?subscription=sub_1&status=open&limit=100', 'POST invoices/in_open/void']);
    expect(done).toEqual(['stop']);
  });
});

describe('cancelNow and money that was given back', () => {
  it('ends a subscription whose paid invoice was refunded', async () => {
    const { calls, client } = fake(() => ({ status: 'active', latest_invoice: { id: 'in_1', status: 'paid', amount_paid: 34800 } }));
    expect(await client.cancelNow('sub_1', ['in_1'])).toBe(true);
    expect(calls).toContain('DELETE subscriptions/sub_1');
  });
});

describe('closing', () => {
  it('R10: withdraws open invoices before the customer is deleted', async () => {
    const { calls, client } = fake((m, p) => (m === 'GET' && p.startsWith('invoices?') ? { data: [{ id: 'in_open' }] } : {}));
    await client.deleteCustomer('cus_1');
    expect(calls.map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual(['GET invoices?customer=cus_1&status=open&limit=100', 'POST invoices/in_open/void', 'DELETE customers/cus_1']);
  });
});

describe('a renewal invoice made and not recorded', () => {
  const ask = { customerId: 'cus_1', orderId: 'o1', amountSen: 34800, name: 'Starter', methods: ['fpx'], dueDate: 1 };
  it('is sent again, not made again', async () => {
    const { calls, client } = fake((m, p) => (p.startsWith('invoices?') ? { data: [{ id: 'in_1', status: 'open', metadata: { order_id: 'o1' } }] } : { hosted_invoice_url: 'u' }));
    expect(await client.createRenewalInvoice(ask)).toEqual({ id: 'in_1', url: 'u' });
    expect(calls.filter((c) => c.startsWith('POST')).map((c) => c.split(' ')[1])).toEqual(['invoices/in_1/send']);
  });
  it('one left as a draft is finished', async () => {
    const { calls, client } = fake((m, p) => (p.startsWith('invoices?') ? { data: [{ id: 'in_1', status: 'draft', lines: { data: [] }, metadata: { order_id: 'o1' } }] } : { hosted_invoice_url: 'u' }));
    await client.createRenewalInvoice(ask);
    expect(calls.filter((c) => c.startsWith('POST')).map((c) => c.split(' ')[1])).toEqual(['invoiceitems', 'invoices/in_1/finalize', 'invoices/in_1/send']);
  });
});

describe('the checkout handler', () => {
  const SHOP = '11111111-1111-4111-8111-111111111111';
  function handler(begun: unknown) {
    const calls: string[] = [];
    const deps = {
      env: { billingMode: 'hosted', price: { starter: 'p_s', pro: 'p_p', books: 'p_b', books_plus: 'p_bp' }, foundingPrice: { starter: '', pro: '', books: '', books_plus: '' }, oldPrices: '', bankMethods: '', appUrl: 'https://app.test' },
      stripe: {
        cancelNow: async () => false,
        expireOpenCheckouts: async () => void calls.push('expire'),
        createPaymentCheckout: async () => { calls.push('pay'); return { id: 'cs', url: 'https://checkout.stripe.com/x' }; },
      },
      authenticate: async () => ({ id: 'u' }),
      getRole: async () => 'owner',
      getShop: async () => ({ id: SHOP, name: 'S', stripe_customer_id: 'cus_1' }),
      begin: async () => begun,
      dropCheckouts: async () => void calls.push('drop'),
      subscriptionStopped: async () => void calls.push('stopped'),
    } as unknown as OwnerDeps;
    const run = (body: object) =>
      createCheckoutHandler(deps)(new Request('https://x', { method: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify({ shop_id: SHOP, ...body }) }));
    return { calls, run };
  }
  it('R8: drops the unfinished payment pages, at Stripe first', async () => {
    const h = handler(null);
    expect(await (await h.run({ drop: true })).json()).toEqual({ done: 'dropped' });
    expect(h.calls).toEqual(['expire', 'drop']);
  });
  it('R9: makes no payment page when the card turns out to have been charged', async () => {
    const h = handler({ status: 'ok', op_id: 'op', customer_id: 'cus_1', mode: 'payment', order_id: 'o', amount_sen: 1, price: 'once:x', trial_end: null, cancel: { subscription_id: 'sub_1', now: true } });
    const res = await h.run({ product: 'starter', method: 'bank' });
    expect(res.status).toBe(409);
    expect(h.calls).toEqual([]);
  });
});

it('R3: a change of plan on an invoice carries the prices of both plans', () => {
  const line = (price: string, unit: number, amount: number) =>
    ({ amount, period: { start: 100, end: 200 }, price: { id: price, unit_amount: unit, recurring: {} } });
  const m = mapEvent({ id: 'e', type: 'invoice.paid', created: 100, data: { object: { id: 'in_1', customer: 'cus_1', subscription: 'sub_1', total: 1000,
    lines: { data: [line('p_s', 34800, -900), line('p_p', 70800, 1900)] } } } }, { p_s: 'starter', p_p: 'pro' });
  expect(m!.patch).toMatchObject({ plan: 'pro', list: 70800, from: 34800 });
});
