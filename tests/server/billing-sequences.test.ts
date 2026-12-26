// Stripe delivers webhooks late, twice and in any order. These run whole sequences of signed events through the real
// webhook handler and the real database functions: a shop is paid up to the end of the last invoice actually paid,
// never further, whatever the order.
import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createWebhookHandler, type WebhookDeps } from '../../supabase/functions/_shared/billing/handlers.ts';
import { hmacSha256 } from '../../supabase/functions/_shared/billing/signature.ts';
import { addShop, bootServer, resetServer } from './harness';

let db: PGlite;
beforeAll(async () => {
  db = await bootServer({ supabaseDefaults: true });
}, 120_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await resetServer(db);
});

const NOW = 1_800_000_000;
const DAY = 86_400;
const P1 = NOW + 30 * DAY; // end of the first paid month
const P2 = NOW + 60 * DAY; // end of the second
const RENEW = P1; // when Stripe starts the second month
const iso = (s: number) => new Date(s * 1000).toISOString();
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

let clock = NOW;
const deps = (): WebhookDeps => ({
  secret: 'whsec_t',
  prices: { price_m: 'starter', price_y: 'pro' } as const,
  now: () => clock,
  claimEvent: async (id, type) =>
    (await db.query<{ r: { status: 'processed' } }>(`select public.billing_claim_event($1, $2) as r`, [id, type])).rows[0]!.r,
  finishEvent: async (id, token) => void (await db.query(`select public.billing_finish_event($1, $2)`, [id, token])),
  releaseEvent: async (id, token) => void (await db.query(`select public.billing_release_event($1, $2)`, [id, token])),
  applyEvent: async (a) =>
    (
      await db.query<{ r: 'applied' }>(`select public.billing_apply_event($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) as r`, [
        a.kind, a.eventId, a.shopId, a.customerId, a.subscriptionId, iso(a.created), a.opId, a.priceId, JSON.stringify(a.patch),
      ])
    ).rows[0]!.r,
});

interface Ev { id: string; type: string; created: number; data: { object: Record<string, unknown> } }

async function deliver(e: Ev): Promise<number> {
  const body = JSON.stringify(e);
  const v1 = hex(await hmacSha256('whsec_t', `${clock}.${body}`));
  const res = await createWebhookHandler(deps())(
    new Request('https://x.test/w', { method: 'POST', body, headers: { 'stripe-signature': `t=${clock},v1=${v1}` } }),
  );
  return res.status;
}

/** A shop that has opened a monthly checkout, and the events Stripe can send about it. */
async function scenario(n: number) {
  const shop = await addShop(db, `Shop ${n}`);
  const cus = `cus_${n}`;
  const sub = `sub_${n}`;
  await db.query(`update shops set stripe_customer_id = $2 where id = $1`, [shop, cus]);
  const op = (await db.query<{ r: { op_id: string } }>(`select public.billing_begin_checkout($1, 'price_m') as r`, [shop])).rows[0]!.r.op_id;
  const meta = { shop_id: shop, op_id: op };
  const ev = (name: string, type: string, created: number, object: Record<string, unknown>): Ev => ({ id: `evt_${n}_${name}`, type, created, data: { object } });
  const subscription = (name: string, type: string, created: number, status: string, periodEnd: number) =>
    ev(name, type, created, { id: sub, customer: cus, status, metadata: meta, current_period_end: periodEnd, items: { data: [{ price: { id: 'price_m' } }] } });
  const invoice = (name: string, type: string, created: number, end: number) =>
    ev(name, type, created, { customer: cus, subscription: sub, lines: { data: [{ price: { id: 'price_m', recurring: { product: 'starter', method: 'card' } }, period: { end } }] } });
  return {
    shop,
    first: [
      subscription('created', 'customer.subscription.created', NOW, 'incomplete', P1),
      invoice('paid1', 'invoice.paid', NOW, P1),
      ev('checkout', 'checkout.session.completed', NOW, { mode: 'subscription', client_reference_id: shop, customer: cus, subscription: sub, payment_status: 'paid', metadata: { ...meta, price_id: 'price_m' } }),
    ],
    failed: [
      // Stripe moves the subscription into the new period BEFORE it tries the card.
      subscription('roll', 'customer.subscription.updated', RENEW, 'active', P2),
      invoice('failed', 'invoice.payment_failed', RENEW + 3600, P2),
      subscription('pastdue', 'customer.subscription.updated', RENEW + 3601, 'past_due', P2),
    ],
    retried: [invoice('paid2', 'invoice.paid', RENEW + 3 * DAY, P2), subscription('active2', 'customer.subscription.updated', RENEW + 3 * DAY + 1, 'active', P2)],
    deleted: subscription('deleted', 'customer.subscription.deleted', RENEW + 10 * DAY, 'canceled', P2),
  };
}

const state = async (shop: string) => {
  const r = (await db.query<{ plan: string; plan_status: string; current_period_end: Date | null }>(
    `select plan, plan_status, current_period_end from shops where id = $1`, [shop])).rows[0]!;
  return { plan: r.plan, status: r.plan_status, paidUntil: r.current_period_end ? r.current_period_end.toISOString() : null };
};

function permutations<T>(list: T[]): T[][] {
  if (list.length <= 1) return [list];
  return list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((p) => [x, ...p]));
}

const send = async (events: Ev[]) => {
  for (const e of events) expect(await deliver(e)).toBe(200);
};

describe('paid_until moves only when an invoice is paid', () => {
  it('a first payment: every delivery order ends active and paid to the invoice period end', async () => {
    let n = 0;
    for (const order of permutations([0, 1, 2])) {
      const s = await scenario(++n);
      clock = NOW;
      await send(order.map((i) => s.first[i]!));
      expect(await state(s.shop), order.join()).toEqual({ plan: 'starter', status: 'active', paidUntil: iso(P1) });
    }
  }, 60_000);

  it('a failed renewal never moves paid_until, in any order', async () => {
    let n = 100;
    for (const order of permutations([0, 1, 2])) {
      const s = await scenario(++n);
      clock = RENEW + 4000;
      await send(s.first);
      await send(order.map((i) => s.failed[i]!));
      expect(await state(s.shop), order.join()).toEqual({ plan: 'starter', status: 'past_due', paidUntil: iso(P1) });
    }
  }, 60_000);

  it('a retry that succeeds moves it, whatever order the failure and the retry arrive in', async () => {
    let n = 200;
    for (const order of permutations([0, 1, 2, 3, 4])) {
      const s = await scenario(++n);
      clock = RENEW + 4 * DAY;
      await send(s.first);
      const later = [...s.failed, ...s.retried];
      await send(order.map((i) => later[i]!));
      expect(await state(s.shop), order.join()).toEqual({ plan: 'starter', status: 'active', paidUntil: iso(P2) });
    }
  }, 120_000);

  it('duplicates change nothing', async () => {
    const s = await scenario(1);
    clock = RENEW + 4 * DAY;
    const all = [...s.first, ...s.failed, ...s.retried];
    await send(all);
    const before = await state(s.shop);
    await send([...all].reverse());
    await send(all);
    expect(await state(s.shop)).toEqual(before);
    expect(before.paidUntil).toBe(iso(P2));
  });

  it('a cancellation keeps the paid time, even when it arrives before the checkout it cancels', async () => {
    let n = 300;
    for (const order of permutations([0, 1, 2, 3])) {
      const s = await scenario(++n);
      clock = RENEW + 11 * DAY;
      const events = [...s.first, s.deleted];
      await send(order.map((i) => events[i]!));
      expect(await state(s.shop), order.join()).toEqual({ plan: 'starter', status: 'canceled', paidUntil: iso(P1) });
    }
  }, 120_000);

  it('a checkout still waiting for its money gives no paid time', async () => {
    const s = await scenario(1);
    clock = NOW;
    const pending: Ev = { ...s.first[2]!, data: { object: { ...s.first[2]!.data.object, payment_status: 'unpaid' } } };
    await send([s.first[0]!, pending]);
    expect(await state(s.shop)).toEqual({ plan: 'trial', status: 'trialing', paidUntil: null });
  });

  it('a subscription event alone never writes paid_until, even straight into the database', async () => {
    const s = await scenario(1);
    clock = NOW;
    await send(s.first);
    await db.query(
      `select public.billing_apply_event('subscription', 'evt_x', null, 'cus_1', 'sub_1', $1, null, null, $2::jsonb)`,
      [iso(NOW + 10), JSON.stringify({ plan_status: 'active', current_period_end: iso(P2) })],
    );
    expect((await state(s.shop)).paidUntil).toBe(iso(P1));
  });
});
