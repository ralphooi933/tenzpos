// Leaving, and money given back: the server's side, over the real migrations.
import { describe, expect, it } from 'vitest';
import { as, DEFAULT_SHOP, addUser, sharedServer } from './harness';

const server = sharedServer({ supabaseDefaults: true });
const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await server().query<T>(sql, params)).rows[0]!;
const call = async <T = unknown>(sql: string, params: unknown[] = []) => (await one<{ r: T }>(`select ${sql} as r`, params)).r;
const rpc = <T = unknown>(user: string, sql: string, params: unknown[] = []) =>
  as(server(), user, async (tx) => (await tx.query<{ r: T }>(`select ${sql} as r`, params)).rows[0]!.r);

const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
let n = 0;
const invoice = (id: string, end: string, sub = 'sub_1') =>
  call(`public.billing_apply_event('invoice', $1, null, 'cus_1', $2, now(), null, null, $3::jsonb)`, [
    `evt_${++n}`, sub, JSON.stringify({ plan_status: 'active', plan: 'starter', current_period_end: end, invoice_id: id }),
  ]);
const subscription = (patch: Record<string, unknown>, at = new Date().toISOString()) =>
  call(`public.billing_apply_event('subscription', $1, $2, 'cus_1', 'sub_1', $3, null, null, $4::jsonb)`, [`evt_${++n}`, DEFAULT_SHOP, at, JSON.stringify(patch)]);
const reversal = (invoiceId: string | null, periodEnd: string | null, ends: boolean, eventId = `evt_${++n}`) =>
  call(`public.billing_apply_reversal($1, 'refund', 'cus_1', 'sub_1', $2, $3, 'ch_1', 1900, $4)`, [eventId, invoiceId, periodEnd, ends]);
const shop = () =>
  one<{ writable: boolean; end: string | null; ending: boolean }>(
    `select app.shop_can_sync(id) as writable, current_period_end as "end", cancel_at_period_end as ending from shops where id = $1`, [DEFAULT_SHOP]);
const paying = () =>
  server().query(`update shops set plan = 'starter', plan_status = 'active', stripe_customer_id = 'cus_1', stripe_subscription_id = 'sub_1' where id = $1`, [DEFAULT_SHOP]);

describe('a shop that asked to be deleted', () => {
  it('is listed until Stripe has confirmed, and again when a new subscription turns up', async () => {
    const owner = await addUser(server(), 'owner');
    await paying();
    expect(await rpc(owner, 'bo_deletion_status()')).toMatchObject({ renewal: 'none' });
    expect(await rpc(owner, `bo_request_shop_deletion('Test shop')`)).toMatchObject({ renewal: 'pending' });
    expect(await call('public.shops_renewals_to_stop()')).toEqual([{ shopId: DEFAULT_SHOP, stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' }]);
    await call('public.shop_renewal_stopped($1)', [DEFAULT_SHOP]);
    expect(await rpc(owner, 'bo_deletion_status()')).toMatchObject({ renewal: 'stopped' });
    expect(await call('public.shops_renewals_to_stop()')).toEqual([]);
    await server().query(`update shops set stripe_subscription_id = 'sub_2' where id = $1`, [DEFAULT_SHOP]);
    expect(await rpc(owner, 'bo_deletion_status()')).toMatchObject({ renewal: 'pending' });
  });

  it('starts no checkout', async () => {
    const owner = await addUser(server(), 'owner');
    await rpc(owner, `bo_request_shop_deletion('Test shop')`);
    expect(await call(`public.billing_begin_checkout($1, 'price_m')`, [DEFAULT_SHOP])).toEqual({ status: 'deleting' });
  });

  it('says what happens to the subscription when the shop is kept', async () => {
    const owner = await addUser(server(), 'owner');
    await paying();
    const ask = () => rpc(owner, `bo_request_shop_deletion('Test shop')`);
    await ask();
    expect(await rpc(owner, 'bo_cancel_shop_deletion()')).toMatchObject({ subscription: 'continues' });
    await ask();
    await call('public.shop_renewal_stopped($1)', [DEFAULT_SHOP]);
    expect(await rpc(owner, 'bo_cancel_shop_deletion()')).toMatchObject({ subscription: 'ends' });
  });

  it('cannot be kept once the closing has begun, and a kept shop cannot be claimed', async () => {
    const owner = await addUser(server(), 'owner');
    expect(await call('public.claim_shop_close($1)', [DEFAULT_SHOP])).toBe(false);
    await rpc(owner, `bo_request_shop_deletion('Test shop')`);
    expect(await call('public.claim_shop_close($1)', [DEFAULT_SHOP])).toBe(false); // not due yet
    await server().query(`update app.shop_deletions set purge_after = now() - interval '1 day'`);
    expect(await call('public.claim_shop_close($1)', [DEFAULT_SHOP])).toBe(true);
    await expect(rpc(owner, 'bo_cancel_shop_deletion()')).rejects.toThrow('the deletion has started');
  });
});

describe('money given back', () => {
  it('a full refund of the period being lived on makes the shop read-only at once', async () => {
    await paying();
    await invoice('in_1', iso(30));
    expect((await shop()).writable).toBe(true);
    expect(await reversal('in_1', iso(30), true, 'evt_r')).toBe('applied');
    expect((await shop()).writable).toBe(false);
    expect(await reversal('in_1', iso(30), true, 'evt_r')).toBe('stale');
    // The same invoice.paid again, or late, buys nothing.
    await invoice('in_1', iso(30));
    expect((await shop()).writable).toBe(false);
    // A new payment does.
    await invoice('in_2', iso(60));
    expect((await shop()).writable).toBe(true);
  });

  it('a refund that arrives before its invoice.paid still counts', async () => {
    await paying();
    await reversal('in_1', iso(30), true);
    await invoice('in_1', iso(30));
    expect((await shop()).writable).toBe(false);
  });

  it('a partial refund, or an old period refunded, takes nothing and is recorded', async () => {
    await paying();
    await invoice('in_1', iso(20));
    await invoice('in_2', iso(50));
    const before = (await shop()).end;
    await reversal('in_2', iso(50), false);
    await reversal('in_1', iso(20), true);
    expect((await shop()).end).toEqual(before);
    expect((await one<{ n: number }>(`select count(*)::int as n from billing_reversals`)).n).toBe(2);
  });

  it('refunding the next period leaves the one already paid', async () => {
    await paying();
    await invoice('in_1', iso(20));
    await invoice('in_2', iso(50));
    await reversal('in_2', iso(50), true);
    expect((await shop()).writable).toBe(true);
    expect(new Date((await shop()).end!).getTime()).toBeLessThan(Date.now() + 21 * 86_400_000);
  });

  it('knows nothing of another customer', async () => {
    expect(await call(`public.billing_apply_reversal('e', 'refund', 'cus_nobody', 's', 'i', now(), 'ch', 1, true)`)).toBe('unknown_shop');
  });
});

describe('a plan set to end', () => {
  it('says so, in whatever order the events arrive', async () => {
    await paying();
    const t = Date.now();
    await subscription({ plan_status: 'active', cancel_at_period_end: true }, new Date(t).toISOString());
    expect((await shop()).ending).toBe(true);
    await subscription({ plan_status: 'active', cancel_at_period_end: false }, new Date(t - 60_000).toISOString());
    expect((await shop()).ending).toBe(true);
    await subscription({ plan_status: 'active', cancel_at_period_end: false }, new Date(t + 60_000).toISOString());
    expect((await shop()).ending).toBe(false);
  });
});

describe('an abandoned checkout', () => {
  it('that never reached the browser does not hold the other plan for a day', async () => {
    const begin = (price: string) => call<{ status: string }>(`public.billing_begin_checkout($1, $2)`, [DEFAULT_SHOP, price]);
    expect((await begin('price_m')).status).toBe('ok');
    expect((await begin('price_y')).status).toBe('busy');
    await server().query(`update billing_checkout_ops set created_at = now() - interval '3 minutes'`);
    expect((await begin('price_y')).status).toBe('ok');
  });
});
