// Refunds, disputes and stopping a renewal: the handlers and the Stripe client, with fakes.
import { describe, expect, it } from 'vitest';
import { mapEvent } from '../../supabase/functions/_shared/billing/events.ts';
import { createWebhookHandler, stopRenewing, type ReversalArgs, type WebhookDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { hmacSha256 } from '../../supabase/functions/_shared/billing/signature.ts';
import { createStripeClient } from '../../supabase/functions/_shared/billing/stripe.ts';

const prices = { price_m: 'starter', price_y: 'pro' } as const;
const NOW = 1_800_000_000;

/** A Stripe that answers by path. */
function stripe(routes: Record<string, unknown>) {
  const asked: string[] = [];
  const client = createStripeClient({
    secretKey: 'sk_test_x',
    fetch: (async (url: string, init?: RequestInit) => {
      const path = `${init?.method ?? 'GET'} ${String(url).replace('https://api.stripe.com/v1/', '')}`;
      asked.push(path);
      const hit = Object.entries(routes).find(([k]) => path.startsWith(k));
      return new Response(JSON.stringify(hit?.[1] ?? { data: [] }), { status: 200 });
    }) as typeof fetch,
  });
  return { client, asked };
}

const inv = { id: 'in_1', subscription: 'sub_1', lines: { data: [{ price: { id: 'price_m', recurring: {} }, period: { end: NOW + 100 } }] } };

async function deliver(event: Record<string, unknown>, over: Partial<WebhookDeps> = {}) {
  const got: ReversalArgs[] = [];
  const deps: WebhookDeps = {
    secret: 'w',
    prices,
    now: () => NOW,
    claimEvent: async () => ({ status: 'claimed', token: 't' }),
    finishEvent: async () => undefined,
    releaseEvent: async () => undefined,
    applyEvent: async () => 'applied',
    applyReversal: async (a) => (got.push(a), 'applied'),
    stripe: stripe({
      'GET charges/ch_1': { customer: 'cus_1', payment_intent: 'pi_1' },
      'GET invoice_payments': { data: [{ invoice: 'in_1' }] },
      'GET invoices/in_1': inv,
    }).client,
    ...over,
  };
  const body = JSON.stringify({ id: 'evt_1', created: NOW, ...event });
  const v1 = [...(await hmacSha256('w', `${NOW}.${body}`))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const res = await createWebhookHandler(deps)(new Request('https://x', { method: 'POST', body, headers: { 'stripe-signature': `t=${NOW},v1=${v1}` } }));
  return { status: res.status, got };
}

describe('refunds and disputes', () => {
  const refunded = (full: boolean) => ({ type: 'charge.refunded', data: { object: { id: 'ch_1', refunded: full, amount_refunded: 1900 } } });
  const dispute = (type: string, status: string) => ({ type, data: { object: { id: 'dp_1', charge: 'ch_1', status, amount: 1900 } } });

  it('ends the time only for a full refund or a lost dispute', async () => {
    const ends = async (e: Record<string, unknown>) => (await deliver(e)).got[0]?.ends;
    expect(await ends(refunded(true))).toBe(true);
    expect(await ends(refunded(false))).toBe(false);
    expect(await ends(dispute('charge.dispute.created', 'needs_response'))).toBe(false);
    expect(await ends(dispute('charge.dispute.closed', 'lost'))).toBe(true);
    expect(await ends(dispute('charge.dispute.closed', 'won'))).toBe(false);
  });

  it('asks Stripe which invoice the charge paid', async () => {
    const { got } = await deliver(refunded(true));
    expect(got[0]).toMatchObject({ customerId: 'cus_1', invoiceId: 'in_1', subscriptionId: 'sub_1', periodEnd: new Date((NOW + 100) * 1000).toISOString() });
  });

  it('tries again when Stripe cannot be asked', async () => {
    expect((await deliver(refunded(true), { stripe: undefined })).status).toBe(500);
  });

  it('ignores what it does not know', () => {
    expect(mapEvent({ id: 'e', type: 'charge.succeeded', created: NOW, data: { object: { id: 'ch_1' } } }, prices)).toBeNull();
    expect(mapEvent({ id: 'e', type: 'charge.refunded', created: NOW, data: { object: {} } }, prices)).toBeNull();
  });

  it('refuses an event from the other Stripe mode', async () => {
    const e = { ...refunded(true), livemode: false };
    expect((await deliver(e, { livemode: true })).status).toBe(400);
    expect((await deliver(e, { livemode: false })).status).toBe(200);
  });
});

describe('stopping a renewal', () => {
  it('closes open checkouts and stops every subscription Stripe knows of', async () => {
    const s = stripe({
      'GET checkout/sessions': { data: [{ id: 'cs_1' }] },
      'GET subscriptions?customer=cus_1': { data: [{ id: 'sub_late', status: 'active' }, { id: 'sub_old', status: 'canceled' }] },
    });
    await stopRenewing(s.client, 'cus_1', null);
    expect(s.asked).toContain('POST checkout/sessions/cs_1/expire');
    expect(s.asked.filter((a) => a.startsWith('POST subscriptions/'))).toEqual(['POST subscriptions/sub_late']);
  });
});
