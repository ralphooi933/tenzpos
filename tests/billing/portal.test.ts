// Cancelling a subscription must take effect at the end of the paid period. That is set by the server on the portal it
// opens, not left to a box ticked in the Stripe Dashboard.
import { describe, expect, it } from 'vitest';
import { createStripeClient } from '../../supabase/functions/_shared/billing/stripe.ts';

interface Call { method: string; url: string; body: string }

function fake(existing: unknown[]) {
  const calls: Call[] = [];
  const client = createStripeClient({
    secretKey: 'sk_test_x',
    fetch: (async (url: string, init: RequestInit = {}) => {
      calls.push({ method: init.method ?? 'GET', url: String(url), body: decodeURIComponent(String(init.body ?? '')) });
      if (String(url).includes('billing_portal/configurations') && (init.method ?? 'GET') === 'GET') return new Response(JSON.stringify({ data: existing }));
      if (String(url).endsWith('billing_portal/configurations')) return new Response(JSON.stringify({ id: 'bpc_new' }));
      return new Response(JSON.stringify({ url: 'https://billing.stripe.com/p/1' }));
    }) as typeof fetch,
  });
  return { client, calls };
}

describe('billing portal configuration', () => {
  it('creates one that cancels at period end, once, and opens the portal with it', async () => {
    const { client, calls } = fake([{ id: 'bpc_other', metadata: {} }]);
    const id = await client.periodEndPortalConfiguration();
    expect(id).toBe('bpc_new');
    const made = calls.find((c) => c.method === 'POST')!;
    expect(made.body).toContain('features[subscription_cancel][enabled]=true');
    expect(made.body).toContain('features[subscription_cancel][mode]=at_period_end');
    expect(made.body).toContain('features[payment_method_update][enabled]=true');
    await client.periodEndPortalConfiguration();
    expect(calls).toHaveLength(2); // remembered
    await client.createPortalSession({ customerId: 'cus_1', returnUrl: 'https://app.test', configuration: id });
    expect(calls[2]!.body).toContain('configuration=bpc_new');
  });

  it('reuses the one it made before', async () => {
    const { client, calls } = fake([{ id: 'bpc_old', metadata: { tenzpos: 'cancel_at_period_end' } }]);
    expect(await client.periodEndPortalConfiguration()).toBe('bpc_old');
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });
});
